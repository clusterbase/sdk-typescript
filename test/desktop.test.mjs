import assert from "node:assert/strict";
import { test } from "node:test";
import grpc from "@grpc/grpc-js";
import * as sdk from "../dist/index.js";
import { connected, rejection } from "./grpc-fixture.mjs";

const expiresAt = "2030-01-01T00:00:00Z";
const grant = {
  endpoint: `wss://sbx-${"a".repeat(32)}.clusterbase.dev`,
  token: `sbxt_${"A".repeat(43)}`,
  expiresAt,
};
const fence = 9007199254740993n;
test("desktop grants use authenticated RPCs and preserve the exact lease fence", async (t) => {
  const { sandbox, requests } = await connected(t, {
    createSandboxPortAccess: (_, done) => done(null, grant),
    acquireSandboxControl: ({ request }, done) =>
      done(null, {
        ...grant,
        token: request.token,
        leaseId: request.leaseId,
        fence,
      }),
    renewSandboxControl: (_, done) => done(null, { expiresAt }),
    releaseSandboxControl: (_, done) => done(null, {}),
  });
  const view = await sandbox.desktop.view();
  assert.equal(view.token, grant.token);
  assert.equal(view.endpoint, grant.endpoint);
  assert.ok(!JSON.stringify(view).includes(grant.token));
  const lease = await sandbox.desktop.acquireControl({ ttlSeconds: 30 });
  assert.match(lease.token, /^sbxt_[A-Za-z0-9_-]{43}$/);
  assert.equal(await lease.renew({ ttlSeconds: 40 }), expiresAt);
  await lease.release();
  const [, viewBody, acquireBody, renewBody, releaseBody] = requests.map(
    (x) => x.body,
  );
  assert.equal(viewBody.port, "desktop");
  assert.equal(viewBody.ttlSeconds, 60n);
  assert.match(acquireBody.leaseId, /^sbxcl_/);
  assert.equal(acquireBody.token, lease.token);
  assert.equal(acquireBody.ttlSeconds, 30n);
  assert.equal(renewBody.ttlSeconds, 40n);
  for (const body of [renewBody, releaseBody]) {
    assert.equal(body.fence, fence);
    assert.equal(body.leaseId, acquireBody.leaseId);
  }
  for (const request of requests.slice(1)) {
    assert.equal(request.body.sandboxId, sandbox.id);
    assert.deepEqual(request.metadata.get("authorization"), [
      "Bearer test-token",
    ]);
  }
});
test("revoked control reports typed conflict and never repeats the mutation", async (t) => {
  const { sandbox, requests } = await connected(t, {
    acquireSandboxControl: ({ request }, done) =>
      done(null, {
        ...grant,
        token: request.token,
        leaseId: request.leaseId,
        fence,
      }),
    renewSandboxControl: (_, done) =>
      done(
        rejection(grpc.status.FAILED_PRECONDITION, "control_lease_conflict"),
      ),
  });
  const lease = await sandbox.desktop.acquireControl();
  await assert.rejects(
    lease.renew(),
    (e) =>
      e instanceof sdk.DesktopLeaseConflictError &&
      e.code === "control_lease_conflict" &&
      e.outcome === "rejected",
  );
  assert.equal(requests.length, 3);
});
test("invalid grant or mismatched acquisition fails closed", async (t) => {
  const { sandbox } = await connected(t, {
    createSandboxPortAccess: (_, done) =>
      done(null, { ...grant, endpoint: "wss://bad.example" }),
    acquireSandboxControl: (_, done) =>
      done(null, { ...grant, leaseId: "other", fence }),
  });
  for (const result of [
    () => sandbox.desktop.view(),
    () => sandbox.desktop.acquireControl(),
  ])
    await assert.rejects(result(), {
      code: "invalid_response",
      outcome: "unknown",
    });
});
test("invalid desktop TTL is rejected before dispatch", async (t) => {
  const { sandbox, requests } = await connected(t, {});
  await assert.rejects(sandbox.desktop.acquireControl({ ttlSeconds: 9 }), {
    code: "invalid_options",
  });
  await assert.rejects(sandbox.desktop.view({ ttlSeconds: 3601 }), {
    code: "invalid_options",
  });
  assert.equal(requests.length, 1);
});

for (const [name, change] of [
  ["noncanonical bearer", { token: `sbxt_${"a".repeat(43)}` }],
  ["non-wire expiry", { expiresAt: "Jan 1 2030 (private detail)" }],
  ["normalized calendar date", { expiresAt: "2030-02-30T00:00:00Z" }],
  ["normalized clock time", { expiresAt: "2030-01-01T24:00:00Z" }],
  [
    "credential from another environment",
    {
      endpoint: grant.endpoint.replace(
        ".clusterbase.",
        ".staging.clusterbase.",
      ),
    },
  ],
]) {
  test(`desktop rejects ${name}`, async (t) => {
    const { sandbox } = await connected(t, {
      createSandboxPortAccess: (_, done) => done(null, { ...grant, ...change }),
    });
    await assert.rejects(sandbox.desktop.view(), {
      code: "invalid_response",
      outcome: "unknown",
    });
  });
}

test("desktop automation respects cancellation and client closure before requesting access", async (t) => {
  const { sandbox, client, requests } = await connected(t, {});
  await assert.rejects(
    sandbox.desktop.screenshot({ signal: AbortSignal.abort() }),
    { code: "cancelled", outcome: "not_sent" },
  );
  await assert.rejects(sandbox.desktop.size({ timeoutMs: 0 }), {
    code: "invalid_options",
  });
  client.close();
  await assert.rejects(
    sandbox.desktop.withControl(async () => assert.fail()),
    { code: "client_closed" },
  );
  assert.equal(requests.length, 1);
});
