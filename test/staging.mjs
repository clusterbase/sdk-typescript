// Explicit staging-only qualification of the packaged lifecycle surface.
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { testClient } from "./client.mjs";

const endpoint = "https://api.staging.clusterbase.dev";
function stagingToken() {
  if (process.env.E2E_STAGING_AUTH_TOKEN)
    return process.env.E2E_STAGING_AUTH_TOKEN;
  const env = { ...process.env };
  for (const key of [
    "CCP_SESSION_TOKEN",
    "CCP_API_URL",
    "CCP_STORAGE_API_URL",
    "CCP_DOMAINS_URL",
  ])
    delete env[key];
  try {
    return execFileSync(
      "ccp",
      ["auth", "print-access-token", "--context", "staging"],
      {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 30_000,
      },
    ).trim();
  } catch {
    throw new Error(
      "A staging user session or E2E_STAGING_AUTH_TOKEN is required",
    );
  }
}
const token = stagingToken();
const organizationId = process.env.E2E_ORG_ID;
const client = testClient({ endpoint, organizationId, token });
const denied = testClient({
  endpoint,
  organizationId,
  token: "invalid-test-token",
});
const start = {
  template: { system: "development" },
  ttlSeconds: 600,
  idempotencyKey: crypto.randomUUID(),
};
const allocated = new Map();
function track(sandbox) {
  allocated.set(sandbox.id, sandbox);
  return sandbox;
}
async function remove(sandbox) {
  let observed = await sandbox.delete();
  const deadline = Date.now() + 120_000;
  while (observed.status !== "deleted" && Date.now() < deadline) {
    await delay(1000);
    observed = await sandbox.get();
  }
  assert.equal(
    observed.status,
    "deleted",
    `Cleanup incomplete for ${sandbox.id}`,
  );
  console.log(`Observed completed deletion for ${sandbox.id}`);
}

try {
  await assert.rejects(denied.list(), (error) => error.grpcCode === 16);
  await assert.rejects(client.connect("sbx_sdk_missing_resource"), {
    code: "not_found",
    grpcCode: 5,
    outcome: "rejected",
  });
  const original = testClient({ endpoint, organizationId, token });
  try {
    // Discard the reply, as a process that died before persisting the ID would.
    await original.create(start);
  } finally {
    original.close();
  }
  const sandbox = track(await client.getByKey(start.idempotencyKey));
  const retries = await Promise.allSettled(
    [client.create(start), client.create(start)].map((result) =>
      result.then(track),
    ),
  );
  for (const retry of retries) {
    if (retry.status === "rejected") throw retry.reason;
    assert.equal(retry.value.id, sandbox.id);
  }
  console.log(`Accepted staging Sandbox ${sandbox.id}`);
  assert.equal((await sandbox.waitUntilRunning()).status, "running");
  await sandbox.pause();
  await sandbox.pause();
  const paused = await sandbox.get();
  assert.equal(paused.status, "running");
  assert.equal(paused.vmStatus, "paused");
  const recovered = await client.getByKey(start.idempotencyKey);
  assert.equal(recovered.initial.vmStatus, "paused");
  await recovered.resume();
  assert.equal((await sandbox.get()).vmStatus, "running");
  const terminal = await sandbox.terminals.start("/bin/sh", {
    rows: 24,
    cols: 80,
    args: ["-c", 'read line && printf "pty:%s" "$line"; exit 17'],
    timeoutMs: 30_000,
  });
  assert.ok((await sandbox.terminals.list()).includes(terminal.id));
  await terminal.resize({ rows: 31, cols: 92 });
  await terminal.write(Buffer.from("ready\n"));
  const events = await Array.fromAsync(terminal);
  assert.deepEqual(events.at(-1), { type: "exit", exitCode: 17 });
  assert.match(
    Buffer.concat(
      events.filter((e) => e.type === "output").map((e) => e.data),
    ).toString(),
    /pty:ready/,
  );
  await sandbox.files.writeText("hello.txt", "hello\n");
  const result = await sandbox.commands.run("cat", ["/workspace/hello.txt"]);
  assert.equal(result.stdout, "hello\n");
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.error, "");
  const program = "/workspace/Peter's tool";
  const linked = await sandbox.commands.run("ln", ["-s", "/bin/echo", program]);
  assert.equal(linked.exitCode, 0);
  const echoed = await sandbox.commands.run(program, ["literal argument"]);
  assert.equal(echoed.exitCode, 0);
  assert.equal(echoed.stdout.trimEnd(), "literal argument");
  const bytes = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => i % 256);
  await sandbox.files.upload("roundtrip.bin", bytes);
  const reconnected = await client.connect(sandbox.id);
  assert.deepEqual(
    Buffer.from(await reconnected.files.download("roundtrip.bin")),
    Buffer.from(bytes),
  );
  const large = Buffer.concat([bytes, bytes, Buffer.of(42)]);
  await sandbox.files.uploadStream("stream.bin", Readable.from([large]), {
    size: large.length,
  });
  assert.deepEqual(
    await buffer(
      reconnected.files.downloadStream("stream.bin", {
        maxBytes: large.length,
      }),
    ),
    large,
  );
  await reconnected.files.upload("roundtrip.bin", new Uint8Array());
  assert.equal(
    (await reconnected.files.download("roundtrip.bin")).byteLength,
    0,
  );
  await assert.rejects(reconnected.files.download("../outside"), {
    code: "invalid_path",
  });
  assert.equal(await reconnected.files.readText("hello.txt"), "hello\n");
  const directory = await reconnected.files.list("/workspace");
  assert.ok(directory.entries.some((entry) => entry.name === "hello.txt"));
  const file = await reconnected.files.read("/workspace/hello.txt");
  assert.equal(file.truncated, false);
  assert.equal(file.content, "hello\n");
  assert.ok((await client.list()).some((item) => item.id === sandbox.id));
  console.log(
    "SDK lifecycle, execution, workspace previews and authentication checks passed",
  );
} finally {
  try {
    if (!allocated.size) {
      await client
        .getByKey(start.idempotencyKey)
        .then(track)
        .catch((error) => {
          if (error.code !== "not_found") throw error;
        });
    }
    const results = await Promise.allSettled(
      Array.from(allocated.values(), remove),
    );
    for (const result of results)
      if (result.status === "rejected") throw result.reason;
  } finally {
    denied.close();
    client.close();
  }
}
