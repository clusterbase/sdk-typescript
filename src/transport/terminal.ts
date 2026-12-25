import type { Client, Metadata } from "@grpc/grpc-js";

import {
  create,
  fromBinary,
  toBinary,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import {
  SandboxService,
  type ConnectSandboxPtyResponse,
} from "../generated/sandbox_pb.js";
import { SandboxError } from "../sandbox/errors.js";
import {
  dimensions,
  type Terminal,
  type TerminalEvent,
} from "../sandbox/terminal.js";
import type { RequestOptions } from "./options.js";
import { abortable, abortCode, budget, positiveTimeout } from "./deadline.js";
import { rpcError } from "./rpc-error.js";

const method = SandboxService.method.connectSandboxPty;
type Frame = NonNullable<MessageInitShape<typeof method.input>["frame"]>;
const maximum = 3_600_000;

export async function openTerminal(
  client: Client,
  sandboxId: string,
  open: Frame,
  options: RequestOptions,
  closed: AbortSignal,
  authorize: (signal: AbortSignal) => Promise<Metadata>,
): Promise<Terminal> {
  const encode = (frame: Frame, id = "") => {
    const bytes = toBinary(
      method.input,
      create(method.input, { sandboxId: id, frame }),
    );
    if (bytes.length > 65536)
      throw new SandboxError("invalid_options", { sandboxId });
    return Buffer.from(bytes);
  };
  const first = encode(open, sandboxId);
  const ms = Math.min(positiveTimeout(options.timeoutMs ?? maximum), maximum);
  const expires = Date.now() + ms;
  const timer = budget({ ...options, timeoutMs: ms }, ms);
  const signal = AbortSignal.any([timer.signal, closed]);
  let dispatched = false;
  let attached = false;
  function failure(error: unknown) {
    const outcome = dispatched ? "unknown" : "not_sent";
    if (signal.aborted)
      return new SandboxError(abortCode(closed, options.signal), {
        sandboxId,
        outcome,
      });
    if (error instanceof SandboxError) return error;
    if (!dispatched)
      return new SandboxError("credentials_unavailable", { sandboxId });
    return rpcError(error, { sandboxId, outcome }, attached);
  }
  try {
    const metadata = await authorize(signal);
    signal.throwIfAborted();
    const call = client.makeBidiStreamRequest(
      `/${SandboxService.typeName}/${method.name}`,
      (bytes: Buffer) => bytes,
      (bytes) => fromBinary(method.output, bytes),
      metadata,
      { deadline: new Date(expires) },
    );
    let detached = false;
    const stopped = new AbortController();
    const cancel = () => call.cancel();
    const detach = () => {
      if (!detached) {
        detached = true;
        stopped.abort();
        cancel();
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    call.once("status", () => {
      stopped.abort();
      timer.close();
      signal.removeEventListener("abort", cancel);
    });
    // Keep an error listener even before a consumer starts reading.
    call.on("error", () => {});
    const stream: AsyncIterator<ConnectSandboxPtyResponse, undefined> =
      call[Symbol.asyncIterator]();
    // The server can wake a paused guest before headers arrive.
    let handshakeTimeout = false;
    function expireHandshake() {
      handshakeTimeout = true;
      cancel();
    }
    let handshake = setTimeout(expireHandshake, 840_000);
    call.once("metadata", () => {
      clearTimeout(handshake);
      handshake = setTimeout(expireHandshake, 20_000);
    });
    dispatched = true;
    call.write(first);
    let id: string;
    try {
      const { value } = await stream.next();
      const frame = value?.frame;
      if (
        frame?.case !== "sessionId" ||
        !frame.value ||
        (open.case === "attachId" && frame.value !== open.value)
      )
        throw new SandboxError("invalid_response", {
          sandboxId,
          outcome: "unknown",
        });
      id = frame.value;
      attached = true;
    } catch (error) {
      detach();
      if (handshakeTimeout)
        throw new SandboxError("timeout", { sandboxId, outcome: "unknown" });
      throw error;
    } finally {
      clearTimeout(handshake);
    }
    async function send(frame: Frame) {
      if (
        detached ||
        stopped.signal.aborted ||
        call.destroyed ||
        call.writableEnded
      )
        throw new SandboxError("terminal_closed", { sandboxId });
      const bytes = encode(frame);
      try {
        await abortable(
          new Promise<void>((resolve, reject) =>
            call.write(bytes, (error?: Error | null) =>
              error ? reject(error) : resolve(),
            ),
          ),
          stopped.signal,
        );
      } catch (error) {
        if (detached && !signal.aborted)
          throw new SandboxError("terminal_closed", {
            sandboxId,
            outcome: "unknown",
          });
        throw failure(error);
      }
    }
    let reading = false;
    return {
      id,
      detach,
      async write(data) {
        if (!(data instanceof Uint8Array) || data.byteLength > 65536)
          throw new SandboxError("invalid_options", { sandboxId });
        return send({ case: "input", value: data });
      },
      async resize(size) {
        await send({ case: "resize", value: dimensions(size, sandboxId) });
      },
      async *[Symbol.asyncIterator](): AsyncGenerator<TerminalEvent> {
        if (reading) throw new SandboxError("invalid_options", { sandboxId });
        reading = true;
        try {
          while (!detached) {
            const { value } = await stream.next();
            if (detached) return;
            const frame = value?.frame;
            if (frame?.case === "output")
              yield { type: "output", data: frame.value };
            else if (frame?.case === "exitCode") {
              detach();
              yield { type: "exit", exitCode: frame.value };
              return;
            } else
              throw new SandboxError("terminal_disconnected", {
                sandboxId,
                outcome: "unknown",
              });
          }
        } catch (error) {
          if (!detached) throw failure(error);
        } finally {
          detach();
        }
      },
    };
  } catch (error) {
    timer.close();
    throw failure(error);
  }
}
