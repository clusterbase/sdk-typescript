import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { DesktopLeaseConflictError } from "@clusterbase/sdk";
import { PNG } from "pngjs";
import { keysyms, RfbServerConnection } from "rfb2";
import { WebSocketServer, createWebSocketStream } from "ws";
import { automation } from "../dist/sandbox/desktop/automation.js";

async function fixture(t, onUpdate) {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening");
  t.after(
    () =>
      new Promise((resolve) => {
        for (const socket of server.clients) socket.terminate();
        server.close(resolve);
      }),
  );
  const events = [];
  const auth = [];
  const grant = {
    endpoint: `ws://127.0.0.1:${server.address().port}`,
    token: "view",
    expiresAt: new Date(Date.now() + 60000).toISOString(),
  };
  const lease = {
    ...grant,
    token: "control",
    async renew() {
      throw new Error("unexpected renewal");
    },
    async release() {
      events.push("release");
    },
  };
  server.on("connection", (socket, request) => {
    assert.equal(request.url, "/websockify");
    assert.equal(socket.protocol, "binary");
    auth.push(request.headers.authorization);
    const peer = new RfbServerConnection(createWebSocketStream(socket), {
      width: 3,
      height: 2,
    });
    peer.on("key", (e) => events.push([e.keysym, e.down]));
    peer.on("pointer", (e) => events.push([e.x, e.y, e.buttons]));
    peer.on("updateRequest", (request) => {
      if (onUpdate) onUpdate(peer, request);
      else peer.sendUpdate([pixels(request.width, request.height)]);
    });
  });
  const closed = new AbortController();
  const screen = automation(
    {
      async view() {
        return grant;
      },
      async acquireControl() {
        events.push("acquire");
        return lease;
      },
    },
    closed.signal,
  );
  return { screen, events, auth, lease, closed };
}
function pixels(width, height) {
  return {
    type: "pixels",
    x: 0,
    y: 0,
    width,
    height,
    data: Buffer.alloc(width * height * 4, 42),
  };
}

test("view alone handles resize, incomplete updates and uniform frames", async (t) => {
  let count = 0;
  const { screen, events, auth } = await fixture(t, (peer) => {
    count++;
    if (count === 1)
      peer.sendUpdate([{ type: "desktopSize", width: 2, height: 1 }]);
    if (count === 2) peer.sendUpdate([pixels(1, 1), pixels(1, 1)]);
    if (count === 3) peer.sendUpdate([pixels(2, 1)]);
  });
  assert.deepEqual(await screen.size(), { width: 3, height: 2 });
  const image = PNG.sync.read(await screen.screenshot());
  assert.equal(count, 3);
  assert.deepEqual([...image.data], [42, 42, 42, 255, 42, 42, 42, 255]);
  assert.deepEqual(auth, ["Bearer view", "Bearer view"]);
  assert.deepEqual(events, []);
});

test("control pairs key and pointer events and expires after the callback", async (t) => {
  const { screen, events, auth } = await fixture(t);
  const control = await screen.withControl(async (c) => {
    await assert.rejects(c.keyboard.press("Shift", "unknown"), RangeError);
    await assert.rejects(c.mouse.click(3, 0), RangeError);
    await c.mouse.move(0, 1);
    await c.mouse.click(1, 1);
    await c.mouse.click(1, 0, "right");
    await c.mouse.scroll(2, 0, "down");
    await c.keyboard.press("Ctrl", "Enter");
    return c;
  });
  await assert.rejects(control.keyboard.press("a"), { name: "AbortError" });
  assert.deepEqual(auth, ["Bearer control"]);
  assert.deepEqual(events, [
    "acquire",
    [0, 1, 0],
    [1, 1, 1],
    [1, 1, 0],
    [1, 0, 4],
    [1, 0, 0],
    [2, 0, 16],
    [2, 0, 0],
    [keysyms.ControlLeft, true],
    [keysyms.Return, true],
    [keysyms.Return, false],
    [keysyms.ControlLeft, false],
    "release",
  ]);
});

test("callback errors survive release failure", async (t) => {
  const { screen, lease } = await fixture(t);
  let released = false;
  lease.release = async () => {
    released = true;
    throw new Error("release failed");
  };
  await assert.rejects(
    screen.withControl(async () => {
      throw new Error("caller failed");
    }),
    /caller failed/,
  );
  assert.ok(released);
  await assert.rejects(
    screen.withControl(async () => {}),
    /release failed/,
  );
});

test("abort during a stalled update releases once without replay", async (t) => {
  const stop = new AbortController();
  const { screen, events } = await fixture(t, () => stop.abort());
  await assert.rejects(
    screen.withControl((c) => c.keyboard.press("a"), { signal: stop.signal }),
    { code: "cancelled" },
  );
  assert.deepEqual(events, ["acquire", [97, true], [97, false], "release"]);
});

test("disconnect interrupts the callback and releases control", async (t) => {
  const { screen, events } = await fixture(t, (peer) => peer.destroy());
  await assert.rejects(screen.withControl((c) => c.mouse.move(1, 0)));
  assert.deepEqual(events, ["acquire", [1, 0, 0], "release"]);
});

test("renewal uses the new expiry and stops on conflict without reacquiring", async (t) => {
  const { screen, lease, events } = await fixture(t);
  const now = Date.now();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  lease.expiresAt = new Date(now + 60000).toISOString();
  const lost = new DesktopLeaseConflictError("control_lease_conflict");
  let calls = 0;
  lease.renew = async () => {
    if (++calls === 1) return new Date(now + 90000).toISOString();
    throw lost;
  };
  let stale;
  await assert.rejects(
    screen.withControl(async (c) => {
      stale = c;
      t.mock.timers.tick(30000);
      await Promise.resolve();
      t.mock.timers.tick(30000);
      await new Promise(() => {});
    }),
    (e) => e === lost,
  );
  await assert.rejects(stale.keyboard.press("a"), (e) => e === lost);
  assert.equal(calls, 2);
  assert.deepEqual(events, ["acquire", "release"]);
});

test("view timeout interrupts a stalled frame", async (t) => {
  const { screen, events } = await fixture(t, () => {});
  await assert.rejects(screen.screenshot({ timeoutMs: 150 }), {
    code: "timeout",
  });
  assert.deepEqual(events, []);
});

test("an expired lease never opens a socket", async (t) => {
  const { screen, events, auth, lease } = await fixture(t);
  lease.expiresAt = new Date(0).toISOString();
  await assert.rejects(
    screen.withControl(async () => assert.fail()),
    DesktopLeaseConflictError,
  );
  assert.deepEqual(auth, []);
  assert.deepEqual(events, ["acquire", "release"]);
});

test("closing the client stops a stalled control callback", async (t) => {
  const { screen, events, closed } = await fixture(t);
  await assert.rejects(
    screen.withControl(async () => {
      closed.abort();
      await new Promise(() => {});
    }),
    { code: "client_closed" },
  );
  assert.deepEqual(events, ["acquire", "release"]);
});

test("cancellation during release preserves the original callback error", async (t) => {
  const { screen, lease } = await fixture(t);
  const stop = new AbortController();
  const failure = new Error("callback failed");
  lease.release = async () => {
    stop.abort();
    throw new Error("release failed");
  };
  await assert.rejects(
    screen.withControl(
      async () => {
        throw failure;
      },
      { signal: stop.signal },
    ),
    (error) => error === failure,
  );
  assert.ok(stop.signal.aborted);
});
