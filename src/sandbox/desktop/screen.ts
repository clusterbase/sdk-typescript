import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import type { DesktopAccess } from "../desktop.js";
export { input } from "./input.js";
import { PNG } from "pngjs";
import { encodings, Framebuffer, RfbClient } from "rfb2";
import WebSocket, { createWebSocketStream } from "ws";

async function open(grant: DesktopAccess, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const socket = new WebSocket(
      new URL("/websockify", grant.endpoint),
      "binary",
      {
        headers: { authorization: `Bearer ${grant.token}` },
        handshakeTimeout: 5000,
        perMessageDeflate: false,
        signal,
      },
    );
    let status: number | undefined;
    socket.once("unexpected-response", (request, response) => {
      status = response.statusCode;
      request.destroy(new Error(`Desktop handshake returned HTTP ${status}`));
    });
    try {
      // The RFB greeting can arrive in the same packet as the upgrade.
      socket.once("open", () => socket.pause());
      await once(socket, "open");
      return socket;
    } catch (error) {
      signal.throwIfAborted();
      // Only retry rejected handshakes during route propagation, never input.
      if (status !== 418 && status !== 502 && status !== 503) throw error;
      await delay(1000, undefined, { signal });
    }
  }
}

export async function withScreen<T>(
  grant: DesktopAccess,
  signal: AbortSignal,
  use: (screen: RfbClient) => Promise<T>,
) {
  const socket = await open(grant, signal);
  // Keep idle WebSocket tunnels alive while a control callback waits.
  const heartbeat = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) socket.ping();
  }, 20_000);
  try {
    const screen = new RfbClient({
      stream: createWebSocketStream(socket),
      initialUpdate: false,
      encodings: [encodings.raw, encodings.pseudoDesktopSize],
      signal,
    });
    socket.resume();
    const disconnected = new Promise<never>((_, reject) => {
      screen.once("error", reject);
      screen.once("close", () => reject(new Error("Desktop disconnected")));
    });
    try {
      await Promise.race([once(screen, "connect"), disconnected]);
      signal.throwIfAborted();
      return await Promise.race([use(screen), disconnected]);
    } finally {
      screen.destroy();
    }
  } finally {
    clearInterval(heartbeat);
    socket.terminate();
  }
}

export async function capture(screen: RfbClient): Promise<Uint8Array> {
  for (;;) {
    const { width, height } = screen;
    if (!width || !height || width * height > 16_777_216)
      throw new RangeError("Unsupported desktop dimensions");
    const update = screen.nextUpdate();
    screen.requestUpdate(false);
    const { rects } = await update;
    if (width !== screen.width || height !== screen.height) continue;

    const frame = new Framebuffer(width, height, screen.pixelFormat);
    // A uniform frame is valid. Check coverage, not color variation.
    const covered = Buffer.alloc(width * height);
    for (const rect of rects) {
      if (rect.type !== "pixels") continue;
      frame.apply(rect);
      for (let row = rect.y; row < rect.y + rect.height; row++) {
        const start = row * width + rect.x;
        covered.fill(1, start, start + rect.width);
      }
    }
    if (covered.includes(0)) continue;
    const image = new PNG({ width, height });
    image.data = Buffer.from(frame.toRgba());
    return PNG.sync.write(image);
  }
}
