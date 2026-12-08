import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { test } from "node:test";
import grpc from "@grpc/grpc-js";
import { testClient } from "./client.mjs";
import { record, server } from "./grpc-fixture.mjs";

async function connected(t, handlers) {
  const fixture = await server(t, {
    getSandbox: (_, done) => done(null, { sandbox: record() }),
    ...handlers,
  });
  const client = testClient({
    endpoint: fixture.endpoint,
    organizationId: "org_test",
    token: "test-token",
  });
  t.after(() => client.close());
  return {
    sandbox: await client.connect("sbx_test"),
    requests: fixture.requests,
  };
}

test("command preserves argv, process status and the RPC output fields", async (t) => {
  const { sandbox, requests } = await connected(t, {
    executeSandbox: (_, done) =>
      done(null, { stdout: "hello", stderr: "warning", exitCode: 7 }),
  });
  const result = await sandbox.commands.run("tool", ["a b"], {
    workingDir: "/workspace",
  });
  assert.equal(result.stdout, "hello");
  assert.equal(result.stderr, "warning");
  assert.equal(result.exitCode, 7);
  assert.deepEqual(requests[1].body.args, ["a b"]);
  assert.equal(requests[1].body.command, "'tool'");
  assert.equal(requests[1].body.workingDir, "/workspace");
  assert.equal(requests[1].body.sandboxId, sandbox.id);
});

test("lost command response has unknown outcome and is never replayed", async (t) => {
  const { sandbox, requests } = await connected(t, {
    executeSandbox: (_, done) => done({ code: grpc.status.UNAVAILABLE }),
  });
  await assert.rejects(sandbox.commands.run("tool"), { outcome: "unknown" });
  assert.equal(requests.length, 2);
});

test("workspace file previews retain byte sizes and truncation", async (t) => {
  const entry = { name: "a", path: "/workspace/a", kind: "file", size: 12n };
  const preview = {
    path: entry.path,
    content: "prefix",
    size: 12n,
    truncated: true,
  };
  const { sandbox, requests } = await connected(t, {
    listSandboxFiles: (_, done) =>
      done(null, { path: "/workspace", entries: [entry], truncated: true }),
    readSandboxFile: (_, done) => done(null, preview),
  });
  assert.deepEqual(await sandbox.files.list("/workspace"), {
    path: "/workspace",
    entries: [entry],
    truncated: true,
  });
  assert.deepEqual(await sandbox.files.read(entry.path), preview);
  assert.deepEqual(
    requests.slice(1).map((r) => r.body.path),
    ["/workspace", entry.path],
  );
});

for (const method of ["list", "read"]) {
  test(`files.${method} reports uncertain guest admission on disconnect`, async (t) => {
    const unavailable = (_, done) => done({ code: grpc.status.UNAVAILABLE });
    const { sandbox, requests } = await connected(t, {
      listSandboxFiles: unavailable,
      readSandboxFile: unavailable,
    });
    await assert.rejects(sandbox.files[method]("/workspace/a"), {
      outcome: "unknown",
    });
    assert.equal(requests.length, 2);
  });
}

test("program paths remain one shell word when the guest evaluates the command field", async (t) => {
  const { sandbox, requests } = await connected(t, {
    executeSandbox: (_, done) => done(null, {}),
  });
  const program = "/workspace/Peter's tool";
  await sandbox.commands.run(program);
  // Parse with the same POSIX shell semantics as the guest, then inspect argv.
  const parsed = execFileSync(
    "sh",
    ["-c", "set -- " + requests[1].body.command + '; printf "%s" "$#" "$1"'],
    { encoding: "utf8" },
  );
  assert.equal(parsed, "1" + program);
});

test("binary transfers preserve empty and non-UTF-8 files across reconnect", async (t) => {
  const saved = new Map();
  const fixture = await server(t, {
    getSandbox: (_, done) => done(null, { sandbox: record() }),
    uploadSandboxFile: ({ request }, done) => {
      saved.set(request.path, request.content);
      done(null, {});
    },
    downloadSandboxFile: ({ request }, done) =>
      done(null, { content: saved.get(request.path) }),
  });
  const client = testClient({
    endpoint: fixture.endpoint,
    organizationId: "org_test",
    token: "test-token",
  });
  t.after(() => client.close());
  const first = await client.connect("sbx_test");
  for (const bytes of [new Uint8Array(), Uint8Array.of(0, 255, 128, 13, 10)]) {
    await first.files.upload("payload.bin", bytes);
    const next = await client.connect(first.id);
    assert.deepEqual(
      [...(await next.files.download("payload.bin"))],
      [...bytes],
    );
  }
});

test("upload rejects oversized buffers before dispatch and never replays a lost reply", async (t) => {
  const { sandbox, requests } = await connected(t, {
    uploadSandboxFile: (_, done) => done({ code: grpc.status.UNAVAILABLE }),
  });
  await assert.rejects(
    sandbox.files.upload("a", new Uint8Array((1 << 20) + 1)),
    {
      code: "file_too_large",
      outcome: "not_sent",
    },
  );
  assert.equal(requests.length, 1);
  await assert.rejects(sandbox.files.upload("a", Uint8Array.of(1)), {
    outcome: "unknown",
  });
  assert.equal(requests.length, 2);
});
