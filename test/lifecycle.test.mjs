import assert from "node:assert/strict";
import { test } from "node:test";
import { createServer } from "node:http2";
import grpc from "@grpc/grpc-js";
import { testClient } from "./client.mjs";
import { SandboxStatus } from "../dist/generated/sandbox_pb.js";
import { connected, record, rejection, server } from "./grpc-fixture.mjs";

function client(t, endpoint, token = () => "caller-token") {
  const sdk = testClient({
    endpoint,
    organizationId: "org_test",
    token,
  });
  t.after(() => sdk.close());
  return sdk;
}
const launch = { template: { system: "development" }, ttlSeconds: 600 };
const pending = (_call, done) =>
  done(null, { outcome: { case: "pending", value: record() } });
const running = () => record({ status: SandboxStatus.RUNNING });

// The acceptance/auth/deadline and rejection cases are in grpc.test.mjs.
test("ready creation preserves launch metadata and named-template build pin", async (t) => {
  const fixture = await server(t, {
    createSandbox: (_call, done) =>
      done(null, {
        outcome: {
          case: "ready",
          value: {
            sandbox: record({
              status: SandboxStatus.RUNNING,
              templateBuildId: "stb_pin",
            }),
            launch: {
              workspacePath: "/workspace/app",
              inputFilePaths: ["/workspace/inputs/file"],
            },
          },
        },
      }),
  });
  const sandbox = await client(t, fixture.endpoint).create({
    template: { name: "tools/python", expectedBuildId: "stb_pin" },
    ttlSeconds: 600,
  });
  assert.equal(sandbox.creationPending, false);
  assert.equal(sandbox.launch.workspacePath, "/workspace/app");
  assert.deepEqual(sandbox.launch.inputFilePaths, ["/workspace/inputs/file"]);
  assert.deepEqual(fixture.requests[0].body.template.value, {
    $typeName: "cluster.infra.v1.SandboxNamedTemplate",
    name: "tools/python",
    expectedBuildId: "stb_pin",
  });
});

test("connect, list and delete preserve scope, bigint generation and teardown state", async (t) => {
  const fixture = await server(t, {
    getSandbox: (_call, done) => done(null, { sandbox: running() }),
    listSandboxes: (_call, done) => done(null, { sandboxes: [running()] }),
    deleteSandbox: (_call, done) =>
      done(null, { sandbox: record({ status: SandboxStatus.DESTROYING }) }),
  });
  const sdk = client(t, fixture.endpoint);
  const sandbox = await sdk.connect("sbx_test");
  assert.equal(sandbox.id, "sbx_test");
  assert.equal(sandbox.initial.generation, 1n);
  assert.equal(sandbox.initial.expiresAt, null);
  assert.equal((await sdk.list())[0].id, sandbox.id);
  assert.equal((await sandbox.delete()).status, "destroying");
  assert.equal(fixture.requests[1].body.organizationId, "org_test");
});

test("wait observes running without recreating or replacing the initial receipt", async (t) => {
  const fixture = await server(t, {
    createSandbox: pending,
    getSandbox: (_call, done) => done(null, { sandbox: running() }),
  });
  const sandbox = await client(t, fixture.endpoint).create(launch);
  assert.equal((await sandbox.waitUntilRunning()).status, "running");
  assert.equal(sandbox.initial.status, "creating");
  assert.deepEqual(
    fixture.requests.map((r) => r.method),
    ["createSandbox", "getSandbox"],
  );
});

test("wait rejects every terminal state immediately with cleanup ID and observation", async (t) => {
  for (const status of [
    SandboxStatus.FAILED,
    SandboxStatus.DESTROYING,
    SandboxStatus.DELETED,
  ]) {
    const fixture = await server(t, {
      createSandbox: pending,
      getSandbox: (_call, done) => done(null, { sandbox: record({ status }) }),
    });
    const sandbox = await client(t, fixture.endpoint).create(launch);
    await assert.rejects(sandbox.waitUntilRunning(), (error) => {
      assert.equal(error.code, "terminal_state");
      assert.equal(error.sandboxId, sandbox.id);
      assert.notEqual(error.lastObservation.status, "creating");
      return true;
    });
    assert.equal(fixture.requests.length, 2);
  }
});

test("connect rejects mismatched ID and foreign organization", async (t) => {
  for (const changes of [
    { id: "sbx_other" },
    { organizationId: "org_other" },
  ]) {
    const fixture = await server(t, {
      getSandbox: (_call, done) => done(null, { sandbox: record(changes) }),
    });
    await assert.rejects(client(t, fixture.endpoint).connect("sbx_test"), {
      code: "invalid_response",
      sandboxId: "sbx_test",
    });
  }
});

test("lost create reply reports unknown effects without replay", async (t) => {
  const fixture = await server(t, {
    createSandbox: (_call, done) =>
      done({ code: grpc.status.UNAVAILABLE, details: "private diagnostic" }),
  });
  await assert.rejects(client(t, fixture.endpoint).create(launch), (error) => {
    assert.equal(error.code, "grpc_unavailable");
    assert.equal(error.outcome, "unknown");
    assert.equal(error.sandboxId, undefined);
    assert.ok(!JSON.stringify(error).includes("caller-token"));
    assert.ok(!error.message.includes("private"));
    return true;
  });
  assert.equal(fixture.requests.length, 1);
});

test("already cancelled create sends nothing", async (t) => {
  const fixture = await server(t, { createSandbox: pending });
  const abort = new AbortController();
  abort.abort(new Error("private reason"));
  await assert.rejects(
    client(t, fixture.endpoint).create(launch, { signal: abort.signal }),
    { code: "cancelled", outcome: "not_sent" },
  );
  assert.equal(fixture.requests.length, 0);
});

test("cancelling wait preserves identity and never deletes the resource", async (t) => {
  const abort = new AbortController();
  const fixture = await server(t, {
    createSandbox: pending,
    getSandbox: () => abort.abort(),
  });
  const sandbox = await client(t, fixture.endpoint).create(launch);
  await assert.rejects(sandbox.waitUntilRunning({ signal: abort.signal }), {
    code: "cancelled",
    sandboxId: sandbox.id,
  });
  assert.deepEqual(
    fixture.requests.map((r) => r.method),
    ["createSandbox", "getSandbox"],
  );
});

test("rejects ambiguous templates and persistent named templates before dispatch", async (t) => {
  const fixture = await server(t);
  for (const template of [
    { system: "development", name: "tools/python" },
    { name: "tools/python" },
  ]) {
    await assert.rejects(
      client(t, fixture.endpoint).create({ template, ttlSeconds: 0 }),
      { code: "invalid_options" },
    );
  }
  assert.equal(fixture.requests.length, 0);
});

test("missing response resource preserves requested identity", async (t) => {
  const fixture = await server(t, {
    getSandbox: (_call, done) => done(null, {}),
  });
  await assert.rejects(client(t, fixture.endpoint).connect("sbx_test"), {
    code: "invalid_response",
    sandboxId: "sbx_test",
    outcome: "read_only",
  });
});

test("malformed error details preserve native rejection without raw diagnostics", async (t) => {
  const fixture = await server(t, {
    getSandbox: (_call, done) => {
      const metadata = new grpc.Metadata();
      metadata.set("grpc-status-details-bin", Buffer.from([255]));
      done({
        code: grpc.status.UNAUTHENTICATED,
        details: "private response",
        metadata,
      });
    },
  });
  await assert.rejects(
    client(t, fixture.endpoint).connect("sbx_test"),
    (error) => {
      assert.equal(error.code, "grpc_unauthenticated");
      assert.equal(error.grpcCode, 16);
      assert.equal(error.outcome, "rejected");
      assert.ok(!error.message.includes("private"));
      return true;
    },
  );
});

test("invalid IDs are rejected before dispatch", async (t) => {
  const fixture = await server(t);
  for (const id of ["..", ".", "../another", "id?query"])
    await assert.rejects(client(t, fixture.endpoint).connect(id), {
      code: "invalid_options",
    });
  assert.equal(fixture.requests.length, 0);
});

test("credential resolution is covered by the request deadline", async (t) => {
  const fixture = await server(t);
  await assert.rejects(
    client(t, fixture.endpoint, () => new Promise(() => {})).connect(
      "sbx_test",
      { timeoutMs: 10 },
    ),
    { code: "timeout", outcome: "not_sent", sandboxId: "sbx_test" },
  );
  assert.equal(fixture.requests.length, 0);
});

test("wait timeout preserves last observation and never replays or deletes", async (t) => {
  const fixture = await server(t, {
    createSandbox: pending,
    getSandbox: (_call, done) => done(null, { sandbox: record() }),
  });
  const sandbox = await client(t, fixture.endpoint).create(launch);
  await assert.rejects(sandbox.waitUntilRunning({ timeoutMs: 30 }), (error) => {
    assert.equal(error.code, "timeout");
    assert.equal(error.sandboxId, sandbox.id);
    assert.equal(error.lastObservation.status, "creating");
    return true;
  });
  assert.equal(
    fixture.requests.filter((r) => r.method === "createSandbox").length,
    1,
  );
  assert.equal(
    fixture.requests.filter((r) => r.method === "deleteSandbox").length,
    0,
  );
});

test("HTTP redirects are not followed and do not trigger HTTP fallback", async (t) => {
  const target = await server(t);
  const http = createServer();
  const sessions = new Set();
  let requests = 0;
  http.on("session", (session) => {
    sessions.add(session);
    session.on("close", () => sessions.delete(session));
  });
  http.on("stream", (stream) => {
    requests++;
    stream.respond({ ":status": 307, location: target.endpoint });
    stream.end();
  });
  await new Promise((resolve) => http.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    for (const session of sessions) session.destroy();
    http.close();
  });
  await assert.rejects(
    client(t, `http://127.0.0.1:${http.address().port}`).connect("sbx_test"),
    (error) => {
      assert.ok(error.code.startsWith("grpc_"));
      return true;
    },
  );
  assert.equal(requests, 1);
  assert.equal(target.requests.length, 0);
});

test("deadline bounds a server that never returns a response", async (t) => {
  const fixture = await server(t, { getSandbox: () => {} });
  await assert.rejects(
    client(t, fixture.endpoint).connect("sbx_test", { timeoutMs: 30 }),
    { code: "timeout", sandboxId: "sbx_test" },
  );
});

test("malformed create receipt retains trustworthy organization-scoped ID", async (t) => {
  const fixture = await server(t, {
    createSandbox: (_call, done) =>
      done(null, {
        outcome: { case: "pending", value: record({ status: 99 }) },
      }),
  });
  await assert.rejects(client(t, fixture.endpoint).create(launch), {
    code: "invalid_response",
    outcome: "unknown",
    sandboxId: "sbx_test",
  });
});

test("invalid credentials preserve known identity without dispatch", async (t) => {
  const fixture = await server(t);
  await assert.rejects(client(t, fixture.endpoint, "").connect("sbx_test"), {
    code: "invalid_credentials",
    outcome: "not_sent",
    sandboxId: "sbx_test",
  });
  assert.equal(fixture.requests.length, 0);
});

test("closed clients refuse new operations and do not send requests", async (t) => {
  const fixture = await server(t);
  const sdk = client(t, fixture.endpoint);
  sdk.close();
  await assert.rejects(sdk.connect("sbx_test"), {
    code: "client_closed",
    outcome: "not_sent",
  });
  assert.equal(fixture.requests.length, 0);
});

test("not-found while waiting is surfaced without recreation", async (t) => {
  const fixture = await server(t, {
    createSandbox: pending,
    getSandbox: (_call, done) =>
      done(rejection(grpc.status.NOT_FOUND, "not_found")),
  });
  const sandbox = await client(t, fixture.endpoint).create(launch);
  await assert.rejects(sandbox.waitUntilRunning(), {
    code: "not_found",
    sandboxId: sandbox.id,
  });
  assert.deepEqual(
    fixture.requests.map((r) => r.method),
    ["createSandbox", "getSandbox"],
  );
});

test("list traverses live inventory larger than the receive limit", async (t) => {
  const fixture = await server(t, {
    listSandboxes: (call, done) => {
      const second = call.request.pageToken === "second";
      done(null, {
        sandboxes: [
          record({
            id: second ? "sbx_target" : "sbx_first",
            status: SandboxStatus.RUNNING,
            templateBuildId: "x".repeat(2200000),
          }),
        ],
        nextPageToken: second ? "" : "second",
      });
    },
  });
  const sdk = client(t, fixture.endpoint);
  assert.deepEqual(
    (await sdk.list()).map((s) => s.id),
    ["sbx_first", "sbx_target"],
  );
  const first = await sdk.listPage({ pageSize: 1 });
  const next = await sdk.listPage({ pageToken: first.nextPageToken });
  assert.equal(next.sandboxes[0].id, "sbx_target");
  assert.equal(fixture.requests[2].body.pageSize, 1);
});

test("credential-scoped client creates and lists without an organization selector", async (t) => {
  const fixture = await server(t, {
    createSandbox: pending,
    getSandbox: (_call, done) =>
      done(null, { sandbox: record({ organizationId: "org_other" }) }),
    deleteSandbox: (_call, done) =>
      done(null, { sandbox: record({ organizationId: "org_other" }) }),
    listSandboxes: (_call, done) => done(null, { sandboxes: [running()] }),
  });
  const sdk = testClient({
    endpoint: fixture.endpoint,
    token: "caller-token",
  });
  t.after(() => sdk.close());
  const handle = await sdk.create(launch);
  assert.equal(handle.initial.organizationId, "org_test");
  assert.equal((await sdk.list())[0].initial.organizationId, "org_test");
  assert.deepEqual(
    fixture.requests.map(({ body }) => body.organizationId),
    ["", ""],
  );
  await assert.rejects(handle.get(), { code: "invalid_response" });
  await assert.rejects(handle.delete(), { code: "invalid_response" });
});

test("keyed create survives a lost reply and supports read-only recovery", async (t) => {
  let lost = true;
  const fixture = await server(t, {
    createSandboxOnce: (_call, done) => {
      if (lost) {
        lost = false;
        return done({
          code: grpc.status.UNAVAILABLE,
          details: "response lost",
        });
      }
      done(null, { sandbox: record() });
    },
    getSandboxByKey: (_call, done) => done(null, { sandbox: running() }),
  });
  const options = { ...launch, idempotencyKey: "desktop.1" };
  await assert.rejects(client(t, fixture.endpoint).create(options), {
    outcome: "unknown",
  });
  const restarted = client(t, fixture.endpoint);
  const sandbox = await restarted.create(options);
  assert.equal(sandbox.creationPending, true);
  assert.equal(
    (await restarted.getByKey(options.idempotencyKey)).id,
    sandbox.id,
  );
  for (const key of ["", " ", "a".repeat(129), "a/b"]) {
    await assert.rejects(restarted.create({ ...launch, idempotencyKey: key }), {
      code: "invalid_options",
    });
  }
  assert.deepEqual(
    fixture.requests.map((r) => r.method),
    ["createSandboxOnce", "createSandboxOnce", "getSandboxByKey"],
  );
  for (const { body } of fixture.requests) {
    assert.equal(body.organizationId, "org_test");
    assert.equal(body.idempotencyKey, options.idempotencyKey);
  }
});

test("an older server cannot turn a keyed create into an unkeyed allocation", async (t) => {
  const fixture = await server(t, { createSandbox: pending });
  await assert.rejects(
    client(t, fixture.endpoint).create({ ...launch, idempotencyKey: "job-1" }),
    { code: "grpc_unimplemented" },
  );
  assert.deepEqual(
    fixture.requests.map((r) => r.method),
    ["createSandboxOnce"],
  );
});

test("pause and resume target the same guest without replacing the initial record", async (t) => {
  let vmStatus = "running";
  const { sandbox, requests } = await connected(t, {
    getSandbox: (_, done) =>
      done(null, { sandbox: { ...running(), vmStatus } }),
    pauseSandbox: (_, done) => {
      vmStatus = "paused";
      done(null, {});
    },
    wakeSandbox: (_, done) => {
      vmStatus = "running";
      done(null, {});
    },
  });
  await sandbox.pause();
  const paused = await sandbox.get();
  assert.equal(paused.status, "running");
  assert.equal(paused.vmStatus, "paused");
  assert.equal(sandbox.initial.vmStatus, "running");
  await sandbox.resume();
  assert.equal((await sandbox.get()).vmStatus, "running");
  assert.deepEqual(
    requests.map((r) => r.method),
    ["getSandbox", "pauseSandbox", "getSandbox", "wakeSandbox", "getSandbox"],
  );
  for (const { body } of requests) assert.equal(body.sandboxId, sandbox.id);
});

for (const [action, method, code, reason, outcome] of [
  [
    "pause",
    "pauseSandbox",
    grpc.status.UNAVAILABLE,
    "sandbox_pause_pending",
    "unknown",
  ],
  [
    "resume",
    "wakeSandbox",
    grpc.status.FAILED_PRECONDITION,
    "payment_required",
    "rejected",
  ],
]) {
  test(`${action} preserves ${reason} without replay`, async (t) => {
    const { sandbox, requests } = await connected(t, {
      [method]: (_, done) => done(rejection(code, reason)),
    });
    await assert.rejects(sandbox[action](), {
      code: reason,
      outcome,
      sandboxId: sandbox.id,
    });
    assert.deepEqual(
      requests.map((r) => r.method),
      ["getSandbox", method],
    );
  });
}

test("snapshot and restore get the full guest budget and respect shorter deadlines", async (t) => {
  const ok = (_, done) => done(null, {});
  const { sandbox, requests } = await connected(t, {
    pauseSandbox: ok,
    wakeSandbox: ok,
    deleteSandbox: (_, done) =>
      done(null, { sandbox: record({ status: SandboxStatus.DELETED }) }),
  });
  for (const [action, timeoutMs, options] of [
    ["pause", 840_000],
    ["resume", 840_000],
    ["pause", 5_000, { timeoutMs: 5_000 }],
    ["resume", 5_000, { timeoutMs: 5_000 }],
    ["delete", 120_000],
  ]) {
    const start = Date.now();
    await sandbox[action](options);
    const deadline = requests.at(-1).deadline;
    assert.ok(
      deadline >= start + timeoutMs - 1000 &&
        deadline <= Date.now() + timeoutMs + 1000,
      action,
    );
  }
});
