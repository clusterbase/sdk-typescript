import { test } from "node:test";
import assert from "node:assert/strict";
import grpc from "@grpc/grpc-js";
import { testClient } from "./client.mjs";
import { connected, record, server, rejection } from "./grpc-fixture.mjs";

const size = { rows: 24, cols: 80 };
const session = { frame: { case: "sessionId", value: "tty" } };

test("terminal sends literal arguments, binary input, and resize on one authenticated stream", async (t) => {
  const frames = [];
  const { sandbox, requests } = await connected(t, {
    connectSandboxPty(call) {
      call.on("data", (msg) => {
        frames.push(msg);
        if (msg.frame.case === "start") call.write(session);
        if (msg.frame.case === "input")
          call.write({ frame: { case: "output", value: msg.frame.value } });
        if (msg.frame.case === "resize") {
          call.write({ frame: { case: "exitCode", value: 17 } });
          call.end();
        }
      });
    },
    listSandboxPtys: (_, done) => done(null, { sessionIds: ["tty"] }),
    terminateSandboxPty: (_, done) => done(null, {}),
  });
  const pty = await sandbox.terminals.start("codex", {
    ...size,
    args: ["two words", "--help"],
  });
  assert.equal(pty.id, "tty");
  assert.deepEqual(await sandbox.terminals.list(), ["tty"]);
  const bytes = Uint8Array.of(0, 27, 255);
  await pty.write(bytes);
  await pty.resize({ rows: 33, cols: 101 });
  const events = await Array.fromAsync(pty);
  assert.deepEqual([...events[0].data], [...bytes]);
  assert.deepEqual(events[1], { type: "exit", exitCode: 17 });
  assert.deepEqual(
    frames.map((m) => m.sandboxId),
    ["sbx_test", "", ""],
  );
  assert.deepEqual(frames[0].frame.value.args, ["two words", "--help"]);
  assert.equal(frames[2].frame.value.cols, 101);
  assert.deepEqual(requests[1].metadata.get("authorization"), [
    "Bearer test-token",
  ]);
  await sandbox.terminals.terminate(pty.id);
  assert.equal(requests.at(-1).body.sessionId, "tty");
});

test("attach, detach and caller cancellation do not terminate or replay a session", async (t) => {
  const { sandbox, requests } = await connected(t, {
    connectSandboxPty(call) {
      call.once("data", (m) => {
        assert.equal(m.frame.case, "attachId");
        call.write(session);
      });
    },
  });
  const pty = await sandbox.terminals.attach("tty");
  const pending = pty[Symbol.asyncIterator]().next();
  const interrupted = { code: "terminal_closed", outcome: "unknown" };
  const write = assert.rejects(pty.write(Uint8Array.of(65)), interrupted);
  const resize = assert.rejects(pty.resize(size), interrupted);
  pty.detach();
  await Promise.all([write, resize]);
  assert.equal((await pending).done, true);
  await assert.rejects(pty.write(new Uint8Array()), {
    code: "terminal_closed",
  });
  const controller = new AbortController();
  const again = await sandbox.terminals.attach("tty", {
    signal: controller.signal,
  });
  const read = again[Symbol.asyncIterator]().next();
  controller.abort();
  await assert.rejects(read, { code: "cancelled", outcome: "unknown" });
  assert.deepEqual(
    requests.map((r) => r.method),
    ["getSandbox", "connectSandboxPty", "connectSandboxPty"],
  );
});

test("terminal failures redact diagnostics, bound waits and reject malformed requests", async (t) => {
  const { sandbox, requests } = await connected(t, {
    connectSandboxPty(call) {
      call.once("data", (msg) => {
        if (msg.frame.case === "attachId")
          call.emit("error", rejection(grpc.status.ALREADY_EXISTS, "pty_busy"));
      });
    },
  });
  await assert.rejects(sandbox.terminals.start("sh", { ...size, rows: 0 }), {
    code: "invalid_options",
  });
  await assert.rejects(
    sandbox.terminals.start("sh", { ...size, args: ["x".repeat(65536)] }),
    { code: "invalid_options" },
  );
  assert.equal(requests.length, 1);
  await assert.rejects(
    sandbox.terminals.attach("tty"),
    (e) =>
      e.code === "pty_busy" &&
      e.outcome === "rejected" &&
      !e.message.includes("private"),
  );
  await assert.rejects(
    sandbox.terminals.start("sh", { ...size, timeoutMs: 75 }),
    { code: "timeout", outcome: "unknown" },
  );
  assert.equal(requests.length, 3);
});

test("a missing exit code is an unknown outcome and a second start is never dispatched", async (t) => {
  const { sandbox, requests } = await connected(t, {
    connectSandboxPty(call) {
      call.once("data", () => {
        call.write(session);
        call.end();
      });
    },
  });
  const pty = await sandbox.terminals.start("claude", size);
  await assert.rejects(Array.fromAsync(pty), {
    code: "terminal_disconnected",
    outcome: "unknown",
  });
  assert.equal(
    requests.filter((r) => r.method === "connectSandboxPty").length,
    1,
  );
});

test("reject a mismatched attach receipt and preserve pre-dispatch cancellation", async (t) => {
  const { sandbox, requests } = await connected(t, {
    connectSandboxPty(call) {
      call.once("data", () => call.write(session));
    },
  });
  await assert.rejects(sandbox.terminals.attach("wrong"), {
    code: "invalid_response",
    outcome: "unknown",
  });
  await assert.rejects(
    sandbox.terminals.start("sh", { ...size, signal: AbortSignal.abort() }),
    { code: "cancelled", outcome: "not_sent" },
  );
  assert.equal(requests.length, 2);
});

test("client close interrupts an attached reader and malformed input never reaches the guest", async (t) => {
  const { client, sandbox } = await connected(t, {
    connectSandboxPty(call) {
      call.once("data", () => call.write(session));
    },
  });
  const pty = await sandbox.terminals.attach("tty");
  await assert.rejects(pty.resize({ rows: 0, cols: 1 }), {
    code: "invalid_options",
  });
  await assert.rejects(pty.write(new Uint8Array(65536)), {
    code: "invalid_options",
  });
  const read = pty[Symbol.asyncIterator]().next();
  client.close();
  await assert.rejects(read, { code: "client_closed", outcome: "unknown" });
});

test("the one-hour connection limit includes stalled credential resolution", async (t) => {
  const { endpoint, requests } = await server(t, {
    getSandbox: (_, done) => done(null, { sandbox: record() }),
  });
  let signal;
  const client = testClient({
    endpoint,
    token: (current) => {
      if (!requests.length) return "test-token";
      signal = current;
      return new Promise(() => {});
    },
  });
  t.after(() => client.close());
  const sandbox = await client.connect("sbx_test");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = assert.rejects(
    sandbox.terminals.attach("tty", { timeoutMs: 7_200_000 }),
    { code: "timeout", outcome: "not_sent" },
  );
  await Promise.resolve();
  t.mock.timers.tick(3_599_999);
  assert.equal(signal.aborted, false);
  t.mock.timers.tick(1);
  assert.equal(signal.aborted, true);
  await pending;
  assert.equal(requests.length, 1);
});
