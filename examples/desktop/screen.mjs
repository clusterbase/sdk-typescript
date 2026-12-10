import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { PNG } from "pngjs";
import { connect, Framebuffer, encodings } from "rfb2";
import WebSocket, { createWebSocketStream } from "ws";

async function openSocket(grant, signal) {
  const endpoint = new URL(grant.endpoint);
  if (!/^wss:\/\/sbx-[a-f0-9]{32}\.clusterbase\.dev\/$/.test(endpoint.href))
    throw new Error("Unexpected desktop endpoint");

  // Only retry a rejected handshake while the new route is propagating.
  for (;;) {
    signal.throwIfAborted();
    const socket = new WebSocket(new URL("/websockify", endpoint), "binary", {
      headers: { authorization: `Bearer ${grant.token}` },
      handshakeTimeout: 5000,
      signal,
    });
    let status;
    socket.once("unexpected-response", (request, response) => {
      status = response.statusCode;
      request.destroy(new Error(`Desktop handshake returned HTTP ${status}`));
    });
    try {
      await once(socket, "open");
      return socket;
    } catch (error) {
      if (![418, 502, 503].includes(status)) throw error;
      await delay(1000, undefined, { signal });
    }
  }
}

export async function withScreen(grant, use) {
  const signal = AbortSignal.timeout(45_000);
  const socket = await openSocket(grant, signal);
  try {
    const screen = await connect({
      stream: createWebSocketStream(socket),
      initialUpdate: false,
      encodings: [encodings.raw],
      signal,
    });
    try {
      // rfb2 also emits connection failures while nextUpdate() is pending.
      await Promise.race([
        use(screen),
        once(screen, "error").then(([error]) => {
          throw error;
        }),
      ]);
    } finally {
      await screen.close();
    }
  } finally {
    socket.terminate();
  }
}

export function refreshScreen(screen) {
  const update = screen.nextUpdate();
  screen.requestUpdate(false);
  return update;
}

export async function saveScreenshot(screen) {
  const frame = Framebuffer.attach(screen);
  // The desktop template starts painting after the VNC server accepts connections.
  while (true) {
    await refreshScreen(screen);
    if (frame.data.some((byte, i) => byte !== frame.data[i % 4])) break;
    await delay(250);
  }
  const image = new PNG({ width: screen.width, height: screen.height });
  image.data = Buffer.from(frame.toRgba());
  await writeFile("desktop.png", PNG.sync.write(image), {
    flag: "wx",
    mode: 0o600,
  });
}
