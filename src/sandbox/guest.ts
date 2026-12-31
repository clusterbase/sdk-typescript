import { SandboxService } from "../generated/sandbox_pb.js";
import type { RequestOptions } from "../transport/options.js";
import type { SandboxTransport } from "../transport/sandbox-rpc.js";
import { SandboxError } from "./errors.js";

export interface CommandOptions extends RequestOptions {
  workingDir?: string;
  /** Guest execution limit, independent of the request deadline (timeoutMs). */
  timeoutSeconds?: number;
}

export function commands(transport: SandboxTransport, sandboxId: string) {
  return {
    async run(
      command: string,
      args: readonly string[] = [],
      options: CommandOptions = {},
    ) {
      const seconds = options.timeoutSeconds;
      if (
        !command.trim() ||
        (seconds !== undefined &&
          (!Number.isSafeInteger(seconds) || seconds <= 0))
      ) {
        throw new SandboxError("invalid_options", { sandboxId });
      }
      const { stdout, stderr, exitCode, duration, timeout, error } =
        await transport.request(
          SandboxService.method.executeSandbox,
          {
            sandboxId,
            // The guest interprets this field as shell text and quotes args separately.
            command: `'${command.replaceAll("'", "'\\''")}'`,
            args: [...args],
            workingDir: options.workingDir ?? "",
            ...(seconds === undefined
              ? {}
              : { timeoutSeconds: BigInt(seconds) }),
          },
          options,
          true,
          sandboxId,
        );
      return { stdout, stderr, exitCode, duration, timedOut: timeout, error };
    },
  };
}

export function files(transport: SandboxTransport, sandboxId: string) {
  function checkSize(bytes: number) {
    if (bytes > 1048576)
      throw new SandboxError("file_too_large", { sandboxId });
  }

  /** Atomically create or replace a workspace-relative file of up to 1 MiB. */
  async function upload(
    path: string,
    content: Uint8Array,
    options: RequestOptions = {},
  ): Promise<void> {
    checkSize(content.byteLength);
    await transport.request(
      SandboxService.method.uploadSandboxFile,
      { sandboxId, path, content },
      options,
      true,
      sandboxId,
    );
  }
  /** Read a complete binary file of up to 1 MiB. */
  async function download(
    path: string,
    options: RequestOptions = {},
  ): Promise<Uint8Array> {
    const result = await transport.request(
      SandboxService.method.downloadSandboxFile,
      { sandboxId, path },
      options,
      true,
      sandboxId,
    );
    return result.content;
  }
  return {
    ...transport.fileStreams(sandboxId),
    upload,
    download,
    async writeText(
      path: string,
      text: string,
      options: RequestOptions = {},
    ): Promise<void> {
      checkSize(Buffer.byteLength(text, "utf8"));
      await upload(path, Buffer.from(text, "utf8"), options);
    },
    async readText(
      path: string,
      options: RequestOptions = {},
    ): Promise<string> {
      const content = await download(path, options);
      return new TextDecoder("utf-8", { ignoreBOM: true }).decode(content);
    },
    async list(path: string, options: RequestOptions = {}) {
      const result = await transport.request(
        SandboxService.method.listSandboxFiles,
        { sandboxId, path },
        options,
        true,
        sandboxId,
      );
      return {
        path: result.path,
        truncated: result.truncated,
        entries: result.entries.map(({ name, path, kind, size }) => ({
          name,
          path,
          kind,
          size,
        })),
      };
    },
    /** Read a bounded UTF-8 workspace preview. Check truncated before using it as a complete file. */
    async read(path: string, options: RequestOptions = {}) {
      const result = await transport.request(
        SandboxService.method.readSandboxFile,
        { sandboxId, path },
        options,
        true,
        sandboxId,
      );
      return {
        path: result.path,
        content: result.content,
        size: result.size,
        truncated: result.truncated,
      };
    },
  };
}
