import type { SandboxRecord } from "./types.js";
/** Whether this failure proves anything about remote effects. */
export type Outcome = "not_sent" | "rejected" | "unknown" | "read_only";

export class SandboxError extends Error {
  override readonly name: string = "SandboxError";
  readonly code: string;
  readonly grpcCode: number | undefined;
  readonly outcome: Outcome;
  readonly sandboxId: string | undefined;
  lastObservation: SandboxRecord | undefined;

  constructor(
    code: string,
    details: { grpcCode?: number; outcome?: Outcome; sandboxId?: string } = {},
  ) {
    super(`Sandbox operation failed (${code})`);
    this.code = code;
    this.grpcCode = details.grpcCode;
    this.outcome = details.outcome ?? "not_sent";
    this.sandboxId = details.sandboxId;
  }
}

export class DesktopLeaseConflictError extends SandboxError {
  override readonly name = "DesktopLeaseConflictError";
}
