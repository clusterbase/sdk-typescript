import { SandboxClient } from "../dist/index.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import grpc from "@grpc/grpc-js";
import { testClient } from "./client.mjs";

test("native channels preserve the endpoint scheme's default port", async (t) => {
  const targets = [];
  // Observe the real channel target without reserving privileged port 80.
  t.mock.method(grpc.Client.prototype, "makeUnaryRequest", function (...args) {
    targets.push(this.getChannel().getTarget());
    queueMicrotask(() => args.at(-1)(null, { sandboxes: [] }));
    return { cancel() {} };
  });
  for (const endpoint of [
    "http://127.0.0.1",
    "http://127.0.0.1:80",
    "http://[::1]",
    "http://localhost:8080",
    "https://api.example.test",
    "https://api.example.test:8443",
  ]) {
    const client = testClient({
      endpoint,
      organizationId: "org_test",
      token: "caller-token",
    });
    try {
      assert.deepEqual(await client.list(), []);
    } finally {
      client.close();
    }
  }
  assert.deepEqual(targets, [
    "dns:127.0.0.1:80",
    "dns:127.0.0.1:80",
    "dns:[::1]:80",
    "dns:localhost:8080",
    "dns:api.example.test:443",
    "dns:api.example.test:8443",
  ]);
});

test("public client uses the production channel with just a token", async (t) => {
  t.mock.method(grpc.Client.prototype, "makeUnaryRequest", function (...args) {
    assert.equal(this.getChannel().getTarget(), "dns:api.clusterbase.dev:443");
    queueMicrotask(() => args.at(-1)(null, { sandboxes: [] }));
    return { cancel() {} };
  });
  const client = new SandboxClient({ token: "caller-token" });
  t.after(() => client.close());
  assert.deepEqual(await client.list(), []);
});

test("a retired endpoint option fails before a staging caller can reach production", () => {
  assert.throws(
    () =>
      new SandboxClient({
        token: "fixture",
        endpoint: "https://api.staging.clusterbase.dev",
      }),
    { code: "invalid_options" },
  );
});

test("public client discovers its token and explicit credentials take precedence", async (t) => {
  const previous = process.env.CLUSTERBASE_ACCESS_TOKEN;
  t.after(() => {
    if (previous === undefined) delete process.env.CLUSTERBASE_ACCESS_TOKEN;
    else process.env.CLUSTERBASE_ACCESS_TOKEN = previous;
  });
  process.env.CLUSTERBASE_ACCESS_TOKEN = "env-token";
  const auth = [];
  t.mock.method(grpc.Client.prototype, "makeUnaryRequest", (...args) => {
    auth.push(...args[4].get("authorization"));
    queueMicrotask(() => args.at(-1)(null, { sandboxes: [] }));
    return { cancel() {} };
  });
  for (const options of [
    undefined,
    { token: "explicit" },
    { token: () => "provider" },
  ]) {
    const client = new SandboxClient(options);
    t.after(() => client.close());
    await client.list();
  }
  assert.deepEqual(auth, [
    "Bearer env-token",
    "Bearer explicit",
    "Bearer provider",
  ]);
  delete process.env.CLUSTERBASE_ACCESS_TOKEN;
  const missing = new SandboxClient();
  t.after(() => missing.close());
  await assert.rejects(missing.list(), {
    code: "invalid_credentials",
    outcome: "not_sent",
  });
  assert.equal(auth.length, 3);
});
