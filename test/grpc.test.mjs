import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http2";
import { test } from "node:test";
import grpc from "@grpc/grpc-js";
import { testClient } from "./client.mjs";
import { server, record, rejection } from "./grpc-fixture.mjs";

test("native gRPC preserves pending identity, explicit TTL, bearer and deadline", async (t) => {
  const fixture = await server(t, {
    createSandbox: (_call, done) =>
      done(null, { outcome: { case: "pending", value: record() } }),
  });
  const client = testClient({
    endpoint: fixture.endpoint,
    organizationId: "org_test",
    token: "caller-token",
  });
  t.after(() => client.close());
  const sandbox = await client.create(
    { template: { system: "development" }, ttlSeconds: 0 },
    { timeoutMs: 1000 },
  );
  assert.equal(sandbox.id, "sbx_test");
  assert.equal(sandbox.creationPending, true);
  assert.equal(fixture.requests.length, 1);
  assert.equal(fixture.requests[0].body.ttlSeconds, 0n);
  assert.deepEqual(fixture.requests[0].body.template, {
    case: "systemTemplateId",
    value: "development",
  });
  assert.deepEqual(fixture.requests[0].metadata.get("authorization"), [
    "Bearer caller-token",
  ]);
  assert.ok(fixture.requests[0].deadline <= Date.now() + 1000);
});

test("native typed rejection preserves product code without replay or raw diagnostics", async (t) => {
  const fixture = await server(t, {
    createSandbox: (_call, done) =>
      done(rejection(grpc.status.FAILED_PRECONDITION, "payment_required")),
  });
  const client = testClient({
    endpoint: fixture.endpoint,
    organizationId: "org_test",
    token: "caller-token",
  });
  t.after(() => client.close());
  await assert.rejects(
    client.create(
      { template: { system: "development" }, ttlSeconds: 60 },
      { timeoutMs: 1000 },
    ),
    (error) => {
      assert.equal(error.code, "payment_required");
      assert.equal(error.outcome, "rejected");
      assert.equal(error.grpcCode, grpc.status.FAILED_PRECONDITION);
      assert.ok(!error.message.includes("private"));
      return true;
    },
  );
  assert.equal(fixture.requests.length, 1);
});

test("the retained SDK connection pings while idle without replaying denials", async (t) => {
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) =>
    schedule(fn, ms === 60_000 ? 100 : ms, ...args),
  );
  const peer = createServer();
  const sessions = new Set();
  let calls = 0;
  peer.on("session", (session) => sessions.add(session));
  peer.on("stream", (stream) => {
    calls++;
    stream.respond(
      {
        ":status": 200,
        "content-type": "application/grpc",
        "grpc-status": "7",
      },
      { endStream: true },
    );
  });
  peer.listen(0, "127.0.0.1");
  await once(peer, "listening");
  const client = testClient({
    endpoint: `http://127.0.0.1:${peer.address().port}`,
    token: "caller-token",
  });
  t.after(() => {
    client.close();
    for (const session of sessions) session.destroy();
    peer.close();
  });
  const denied = () =>
    assert.rejects(client.list({ timeoutMs: 1500 }), {
      grpcCode: grpc.status.PERMISSION_DENIED,
    });
  await denied();
  const [session] = sessions;
  await once(session, "ping", { signal: AbortSignal.timeout(2000) });
  await denied();
  assert.equal(sessions.size, 1);
  assert.equal(calls, 2);
});
