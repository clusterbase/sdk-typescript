import assert from "node:assert/strict";
import { test } from "node:test";
import { Readable } from "node:stream";
import { buffer } from "node:stream/consumers";
import grpc from "@grpc/grpc-js";
import { testClient } from "./client.mjs";
import { connected, rejection, record, server } from "./grpc-fixture.mjs";

const size = (value) => ({ frame: { case: "size", value: BigInt(value) } });
const data = (value) => ({ frame: { case: "data", value } });

test("streams preserve empty and binary files across reconnect, splitting large chunks", async (t) => {
  let bytes;
  const { client, sandbox, requests } = await connected(t, {
    streamSandboxFileUpload(call, done) {
      const frames = [];
      call.on("data", (message) => frames.push(message.frame));
      call.on("end", () => {
        const open = frames.shift();
        assert.equal(open.case, "header");
        assert.equal(open.value.sandboxId, sandbox.id);
        assert.equal(open.value.path, "a.bin");
        assert.equal(frames.pop().case, "commit");
        for (const frame of frames) {
          assert.equal(frame.case, "data");
          assert.ok(frame.value.length > 0 && frame.value.length <= 65536);
        }
        bytes = Buffer.concat(frames.map((f) => f.value));
        assert.equal(open.value.size, BigInt(bytes.length));
        done(null, {});
      });
    },
    streamSandboxFileDownload(call) {
      assert.equal(call.request.maxBytes, BigInt(bytes.length));
      assert.equal(call.request.path, "a.bin");
      assert.equal(call.request.sandboxId, sandbox.id);
      call.write(size(bytes.length));
      for (let offset = 0; offset < bytes.length; offset += 65536)
        call.write(data(bytes.subarray(offset, offset + 65536)));
      call.end();
    },
  });
  for (const length of [0, 65536, 3 * 1024 * 1024 + 1]) {
    const expected = Buffer.alloc(length);
    for (let i = 0; i < length; i++) expected[i] = i % 256;
    await sandbox.files.uploadStream(
      "a.bin",
      Readable.from([Buffer.alloc(0), expected]),
      { size: length },
    );
    const next = await client.connect(sandbox.id);
    const actual = await buffer(
      next.files.downloadStream("a.bin", { maxBytes: length }),
    );
    assert.deepEqual(actual, expected);
  }
  for (const r of requests.filter((r) => r.method.startsWith("stream"))) {
    assert.deepEqual(r.metadata.get("authorization"), ["Bearer test-token"]);
    assert.ok(Number.isFinite(Number(r.deadline)));
  }
});

test("rejects invalid sizes, paths and pre-aborted calls before dispatch", async (t) => {
  const { sandbox, requests } = await connected(t);
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    await assert.rejects(
      sandbox.files.uploadStream("a", Readable.from([]), { size: value }),
      { code: "invalid_options" },
    );
    await assert.rejects(
      sandbox.files.downloadStream("a", { maxBytes: value }).next(),
      { code: "invalid_options" },
    );
  }
  await assert.rejects(sandbox.files.downloadStream("../a").next(), {
    code: "invalid_options",
  });
  await assert.rejects(
    sandbox.files.uploadStream("a", Readable.from([]), {
      size: 0,
      signal: AbortSignal.abort(),
    }),
    { code: "cancelled", outcome: "not_sent" },
  );
  assert.equal(requests.length, 1);
});

test("short, oversized and failing sources never send a commit", async (t) => {
  let commits = 0;
  const { sandbox } = await connected(t, {
    streamSandboxFileUpload(call) {
      call.on("data", (m) => {
        if (m.frame.case === "commit") commits++;
      });
    },
  });
  for (const size of [0, 2]) {
    await assert.rejects(
      sandbox.files.uploadStream("a", Readable.from([Buffer.of(1)]), { size }),
      { code: "file_size_mismatch", outcome: "unknown" },
    );
  }
  async function* fail() {
    yield Buffer.of(1);
    throw new Error("private source error");
  }
  await assert.rejects(sandbox.files.uploadStream("a", fail(), { size: 1 }), {
    code: "upload_source_failed",
  });
  assert.equal(commits, 0);
});

test("a lost upload response is never replayed", async (t) => {
  const { sandbox, requests } = await connected(t, {
    streamSandboxFileUpload(call, done) {
      call.resume();
      call.on("end", () => done({ code: grpc.status.UNAVAILABLE }));
    },
  });
  await assert.rejects(
    sandbox.files.uploadStream("a", Readable.from([]), { size: 0 }),
    { outcome: "unknown", code: "grpc_unavailable" },
  );
  assert.equal(requests.length, 2);
});

test("closing the client stops a blocked producer and asks it to clean up", async (t) => {
  const started = Promise.withResolvers();
  const returned = Promise.withResolvers();
  const { sandbox, client } = await connected(t, {
    streamSandboxFileUpload(call) {
      call.resume();
    },
  });
  const source = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      started.resolve();
      return new Promise(() => {});
    },
    async return() {
      returned.resolve();
      return { done: true };
    },
  };
  const upload = sandbox.files.uploadStream("a", source, { size: 2 });
  await started.promise;
  client.close();
  await assert.rejects(upload, { code: "client_closed", outcome: "unknown" });
  await returned.promise;
});

test("download requires one size, exact nonempty chunks, a byte limit and a successful final status", async (t) => {
  let frames;
  const { sandbox } = await connected(t, {
    streamSandboxFileDownload(call) {
      for (const frame of frames) call.write(frame);
      call.end();
    },
  });
  for (frames of [
    [],
    [data(Buffer.of(0))],
    [size(0), size(0)],
    [size(1)],
    [size(0), data(Buffer.alloc(0))],
    [size(1), data(Buffer.of(1, 2))],
    [size(65537), data(Buffer.alloc(65537))],
  ]) {
    await assert.rejects(buffer(sandbox.files.downloadStream("a")), {
      code: "invalid_response",
    });
  }
  frames = [size(1), data(Buffer.of(1))];
  await assert.rejects(
    buffer(sandbox.files.downloadStream("a", { maxBytes: 0 })),
    { code: "invalid_response" },
  );
});

test("late download errors preserve safe details and early exit cancels the RPC", async (t) => {
  const cancelled = Promise.withResolvers();
  const fail = Promise.withResolvers();
  const { sandbox } = await connected(t, {
    streamSandboxFileDownload(call) {
      call.write(size(1));
      call.write(data(Buffer.of(42)));
      if (call.request.path === "cancel")
        call.on("cancelled", cancelled.resolve);
      else
        fail.promise.then(() =>
          call.emit("error", rejection(grpc.status.ABORTED, "file_changed")),
        );
    },
  });
  const stream = sandbox.files.downloadStream("changed");
  assert.deepEqual([...(await stream.next()).value], [42]);
  fail.resolve();
  await assert.rejects(stream.next(), {
    code: "file_changed",
    message: "Sandbox operation failed (file_changed)",
  });
  for await (const chunk of sandbox.files.downloadStream("cancel")) {
    assert.equal(chunk[0], 42);
    break;
  }
  await cancelled.promise;
});

test("server rejection stops a blocked upload without replay", async (t) => {
  const { sandbox, requests } = await connected(t, {
    streamSandboxFileUpload(call, done) {
      call.once("data", () =>
        done(rejection(grpc.status.PERMISSION_DENIED, "access_denied")),
      );
    },
  });
  const source = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return new Promise(() => {});
    },
  };
  await assert.rejects(sandbox.files.uploadStream("a", source, { size: 1 }), {
    code: "access_denied",
    outcome: "rejected",
  });
  assert.equal(requests.length, 2);
});

test("caller can cancel a stalled download and a deadline stops a blocked upload", async (t) => {
  const opened = Promise.withResolvers();
  const { sandbox } = await connected(t, {
    streamSandboxFileDownload(call) {
      call.write(size(1));
      opened.resolve();
    },
    streamSandboxFileUpload(call) {
      call.resume();
    },
  });
  const controller = new AbortController();
  const next = sandbox.files
    .downloadStream("a", { signal: controller.signal })
    .next();
  await opened.promise;
  controller.abort();
  await assert.rejects(next, { code: "cancelled", outcome: "unknown" });
  const source = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      return new Promise(() => {});
    },
  };
  await assert.rejects(
    sandbox.files.uploadStream("a", source, { size: 1, timeoutMs: 200 }),
    { code: "timeout", outcome: "unknown" },
  );
});

test("a Node source failure interrupts stalled credentials before upload dispatch", async (t) => {
  const fixture = await server(t, {
    getSandbox: (_, done) => done(null, { sandbox: record() }),
  });
  const input = new Readable({ read() {} });
  let first = true;
  const client = testClient({
    endpoint: fixture.endpoint,
    token: () => {
      if (first) {
        first = false;
        return "token";
      }
      input.destroy(new Error("private file path"));
      return new Promise(() => {});
    },
  });
  t.after(() => client.close());
  const sandbox = await client.connect("sbx_test");
  await assert.rejects(sandbox.files.uploadStream("a", input, { size: 1 }), {
    code: "upload_source_failed",
    outcome: "not_sent",
    message: "Sandbox operation failed (upload_source_failed)",
  });
  assert.equal(fixture.requests.length, 1);
});

test("cancelling inside next consumes a concurrent producer rejection", async (t) => {
  const { sandbox } = await connected(t, {
    streamSandboxFileUpload(call) {
      call.resume();
    },
  });
  const controller = new AbortController();
  const source = {
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      controller.abort();
      return Promise.reject(new Error("private source error"));
    },
  };
  await assert.rejects(
    sandbox.files.uploadStream("a", source, {
      size: 1,
      signal: controller.signal,
    }),
    { code: "cancelled", outcome: "unknown" },
  );
  // Let Node report any orphaned rejection while this test is active.
  await new Promise((resolve) => setImmediate(resolve));
});
