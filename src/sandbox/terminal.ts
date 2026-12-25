import { SandboxService } from "../generated/sandbox_pb.js";
import type { SandboxTransport } from "../transport/sandbox-rpc.js";
import type { RequestOptions } from "../transport/options.js";
import { SandboxError } from "./errors.js";

export interface TerminalSize {
  rows: number;
  cols: number;
}
export interface TerminalOptions extends RequestOptions, TerminalSize {
  args?: readonly string[];
  cwd?: string;
}
export type TerminalEvent =
  | { type: "output"; data: Uint8Array }
  | { type: "exit"; exitCode: number };
export interface Terminal extends AsyncIterable<TerminalEvent> {
  readonly id: string;
  write(data: Uint8Array): Promise<void>;
  resize(size: TerminalSize): Promise<void>;
  detach(): void;
}

export function dimensions(
  size: TerminalSize,
  sandboxId: string,
): TerminalSize {
  const { rows, cols } = size;
  if (![rows, cols].every((v) => Number.isInteger(v) && v > 0 && v <= 65535))
    throw new SandboxError("invalid_options", { sandboxId });
  return { rows, cols };
}

export function terminals(transport: SandboxTransport, sandboxId: string) {
  const invalid = () => new SandboxError("invalid_options", { sandboxId });
  return {
    async start(program: string, options: TerminalOptions): Promise<Terminal> {
      const { args = [], cwd = "/workspace" } = options;
      if (
        !program ||
        !Array.isArray(args) ||
        [program, cwd, ...args].some(
          (v) => typeof v !== "string" || v.includes("\0"),
        )
      )
        throw invalid();
      const size = dimensions(options, sandboxId);
      return transport.terminal(
        sandboxId,
        { case: "start", value: { program, args: [...args], cwd, size } },
        options,
      );
    },
    async attach(
      sessionId: string,
      options: RequestOptions = {},
    ): Promise<Terminal> {
      if (!sessionId) throw invalid();
      return transport.terminal(
        sandboxId,
        { case: "attachId", value: sessionId },
        options,
      );
    },
    async list(options: RequestOptions = {}): Promise<string[]> {
      const { sessionIds } = await transport.request(
        SandboxService.method.listSandboxPtys,
        { sandboxId },
        { timeoutMs: 840_000, ...options },
        true,
        sandboxId,
      );
      return sessionIds;
    },
    async terminate(
      sessionId: string,
      options: RequestOptions = {},
    ): Promise<void> {
      if (!sessionId) throw invalid();
      await transport.request(
        SandboxService.method.terminateSandboxPty,
        { sandboxId, sessionId },
        { timeoutMs: 840_000, ...options },
        true,
        sandboxId,
      );
    },
  };
}
