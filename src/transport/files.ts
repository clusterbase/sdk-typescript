import { Readable } from "node:stream";
import {
  create,
  fromBinary,
  toBinary,
  type MessageInitShape,
} from "@bufbuild/protobuf";
import type { Client, ClientWritableStream, Metadata } from "@grpc/grpc-js";
import { SandboxService } from "../generated/sandbox_pb.js";
import { SandboxError } from "../sandbox/errors.js";
import { abortable, abortCode, budget } from "./deadline.js";
import type { RequestOptions } from "./options.js";
import { rpcError } from "./rpc-error.js";

export interface UploadStreamOptions extends RequestOptions {
  /** Exact number of bytes the source will produce. */
  size: number;
}
export interface DownloadStreamOptions extends RequestOptions {
  /** Reject larger files before returning any bytes. Zero permits only an empty file. */
  maxBytes?: number;
}

const upload = SandboxService.method.streamSandboxFileUpload;
const download = SandboxService.method.streamSandboxFileDownload;
type Frame = NonNullable<MessageInitShape<typeof upload.input>["frame"]>;
const chunkSize = 64 * 1024;

function sizeOf(value: number, sandboxId: string) {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new SandboxError("invalid_options", { sandboxId });
  return BigInt(value);
}

export function fileStreams(
  client: Client,
  sandboxId: string,
  closed: AbortSignal,
  authorize: (signal: AbortSignal) => Promise<Metadata>,
) {
  async function begin(path: string, options: RequestOptions) {
    if (
      typeof path !== "string" ||
      !path ||
      Buffer.byteLength(path) > 4096 ||
      path.startsWith("/") ||
      path.includes("\0") ||
      path.split("/").includes("..")
    )
      throw new SandboxError("invalid_options", { sandboxId });
    const ms = options.timeoutMs ?? 120_000;
    const deadline = new Date(Date.now() + ms);
    const timer = budget(options, ms);
    const signal = AbortSignal.any([timer.signal, closed]);
    const context = { sandboxId, outcome: "unknown" as const };
    try {
      const metadata = await authorize(signal);
      signal.throwIfAborted();
      return {
        metadata,
        deadline,
        signal,
        close: timer.close,
        failure(error: unknown) {
          if (signal.aborted)
            return new SandboxError(abortCode(closed, options.signal), context);
          if (error instanceof SandboxError) return error;
          return rpcError(error, context);
        },
      };
    } catch (error) {
      timer.close();
      if (signal.aborted)
        throw new SandboxError(abortCode(closed, options.signal), {
          sandboxId,
        });
      if (error instanceof SandboxError) throw error;
      throw new SandboxError("credentials_unavailable", { sandboxId });
    }
  }

  async function uploadSource(
    path: string,
    source: AsyncIterable<Uint8Array>,
    options: UploadStreamOptions,
  ) {
    const size = sizeOf(options?.size, sandboxId);
    if (typeof source?.[Symbol.asyncIterator] !== "function")
      throw new SandboxError("invalid_options", { sandboxId });
    const session = await begin(path, options);
    const stopped = new AbortController();
    const signal = AbortSignal.any([session.signal, stopped.signal]);
    let call: ClientWritableStream<Frame> | undefined;
    try {
      signal.throwIfAborted();
      const result = new Promise<void>((resolve, reject) => {
        call = client.makeClientStreamRequest(
          `/${SandboxService.typeName}/${upload.name}`,
          (frame: Frame) =>
            Buffer.from(
              toBinary(upload.input, create(upload.input, { frame })),
            ),
          (bytes) => fromBinary(upload.output, bytes),
          session.metadata,
          { deadline: session.deadline },
          (error, response) => {
            if (error) reject(error);
            else if (!response || !call?.writableEnded)
              reject(
                new SandboxError("invalid_response", {
                  sandboxId,
                  outcome: "unknown",
                }),
              );
            else resolve();
          },
        );
        call.on("error", reject);
        send(call, source, { sandboxId, path, size }, signal).catch(reject);
      });
      await abortable(result, signal);
    } catch (error) {
      call?.cancel();
      throw session.failure(error);
    } finally {
      stopped.abort();
      session.close();
    }
  }

  return {
    /** Atomically upload a binary stream. The source must produce exactly size bytes. */
    async uploadStream(
      path: string,
      source: AsyncIterable<Uint8Array>,
      options: UploadStreamOptions,
    ): Promise<void> {
      if (!(source instanceof Readable))
        return uploadSource(path, source, options);

      // Node may emit an error before the first read, even during authentication.
      const failed = new AbortController();
      const fail = () => failed.abort();
      source.once("error", fail);
      try {
        const signal = options?.signal
          ? AbortSignal.any([options.signal, failed.signal])
          : failed.signal;
        await uploadSource(path, source, { ...options, signal });
      } catch (error) {
        if (
          failed.signal.aborted &&
          error instanceof SandboxError &&
          error.code === "cancelled"
        )
          throw new SandboxError("upload_source_failed", {
            sandboxId,
            outcome: error.outcome,
          });
        throw error;
      } finally {
        source.destroy();
        if (source.closed) source.off("error", fail);
        else source.once("close", () => source.off("error", fail));
      }
    },

    /** Yield binary chunks. Consume to completion to verify the size and final status. */
    async *downloadStream(
      path: string,
      options: DownloadStreamOptions = {},
    ): AsyncGenerator<Uint8Array> {
      const maxBytes =
        options.maxBytes === undefined
          ? undefined
          : sizeOf(options.maxBytes, sandboxId);
      const session = await begin(path, options);
      const invalid = () =>
        new SandboxError("invalid_response", { sandboxId, outcome: "unknown" });
      let cancel: (() => void) | undefined;
      try {
        session.signal.throwIfAborted();
        const call = client.makeServerStreamRequest(
          `/${SandboxService.typeName}/${download.name}`,
          (request: MessageInitShape<typeof download.input>) =>
            Buffer.from(
              toBinary(download.input, create(download.input, request)),
            ),
          (bytes) => fromBinary(download.output, bytes),
          { sandboxId, path, ...(maxBytes === undefined ? {} : { maxBytes }) },
          session.metadata,
          { deadline: session.deadline },
        );
        cancel = () => call.cancel();
        session.signal.addEventListener("abort", cancel, { once: true });
        let remaining: bigint | undefined;
        for await (const { frame } of call) {
          session.signal.throwIfAborted();
          if (remaining === undefined) {
            if (
              frame.case !== "size" ||
              (maxBytes !== undefined && frame.value > maxBytes)
            )
              throw invalid();
            remaining = frame.value;
            continue;
          }
          if (
            frame.case !== "data" ||
            !frame.value.length ||
            frame.value.length > chunkSize ||
            BigInt(frame.value.length) > remaining
          )
            throw invalid();
          remaining -= BigInt(frame.value.length);
          yield frame.value;
        }
        session.signal.throwIfAborted();
        if (remaining !== 0n) throw invalid();
      } catch (error) {
        throw session.failure(error);
      } finally {
        if (cancel) {
          session.signal.removeEventListener("abort", cancel);
          cancel();
        }
        session.close();
      }
    },
  };
}

async function send(
  call: ClientWritableStream<Frame>,
  source: AsyncIterable<Uint8Array>,
  header: { sandboxId: string; path: string; size: bigint },
  signal: AbortSignal,
) {
  function write(frame: Frame) {
    signal.throwIfAborted();
    return abortable(
      new Promise<void>((resolve, reject) =>
        call.write(frame, (err?: Error | null) =>
          err ? reject(err) : resolve(),
        ),
      ),
      signal,
    );
  }
  const context = { sandboxId: header.sandboxId, outcome: "unknown" as const };
  let remaining = Number(header.size);
  const iterator = source[Symbol.asyncIterator]();
  let done = false;
  try {
    await write({ case: "header", value: header });
    while (true) {
      signal.throwIfAborted();
      let next: IteratorResult<Uint8Array>;
      try {
        next = await abortable(
          Promise.resolve().then(() => {
            signal.throwIfAborted();
            return iterator.next();
          }),
          signal,
        );
      } catch {
        throw new SandboxError("upload_source_failed", context);
      }
      if (next.done) {
        done = true;
        break;
      }
      const data = next.value;
      if (!(data instanceof Uint8Array))
        throw new SandboxError("invalid_options", context);
      remaining -= data.byteLength;
      if (remaining < 0) throw new SandboxError("file_size_mismatch", context);
      for (let start = 0; start < data.length; start += chunkSize)
        await write({
          case: "data",
          value: data.subarray(start, start + chunkSize),
        });
    }
    if (remaining !== 0) throw new SandboxError("file_size_mismatch", context);
    await write({ case: "commit", value: {} });
    call.end();
  } finally {
    // A blocked producer must not hold up cancellation.
    if (!done) void iterator.return?.().catch(() => {});
  }
}
