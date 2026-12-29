import { terminals } from "./terminal.js";
import { desktop } from "./desktop.js";
import { commands, files } from "./guest.js";
import { setTimeout as delay } from "node:timers/promises";
import { SandboxError } from "./errors.js";
import type { Outcome } from "./errors.js";
import { SandboxTransport } from "../transport/sandbox-rpc.js";
import { budget } from "../transport/deadline.js";
import { SandboxService } from "../generated/sandbox_pb.js";
import type { Sandbox as WireSandbox } from "../generated/sandbox_pb.js";
import { observation } from "./observation.js";
import type { RequestOptions } from "../transport/options.js";
import type { SandboxRecord, LaunchResult } from "./types.js";

export class Sandbox {
  readonly terminals: ReturnType<typeof terminals>;
  readonly desktop: ReturnType<typeof desktop>;
  readonly commands: ReturnType<typeof commands>;
  readonly files: ReturnType<typeof files>;
  readonly #transport: SandboxTransport;
  readonly #id: string;
  /** Original response, including any request-scoped launch metadata. Never replaced by polling. */
  readonly initial: Readonly<SandboxRecord>;
  /** True only when this handle came from a pending create acknowledgement. */
  readonly creationPending: boolean;
  readonly launch: LaunchResult | undefined;

  private constructor(
    transport: SandboxTransport,
    record: SandboxRecord,
    creationPending: boolean,
    launch?: LaunchResult,
  ) {
    this.#transport = transport;
    this.#id = record.id;
    this.terminals = terminals(transport, record.id);
    this.desktop = desktop(transport, record.id);
    this.commands = commands(transport, record.id);
    this.files = files(transport, record.id);
    this.initial = Object.freeze(record);
    this.creationPending = creationPending;
    this.launch = launch;
  }

  /** @internal */
  static fromResponse(
    transport: SandboxTransport,
    value: WireSandbox | undefined,
    creationPending = false,
    expectedId?: string,
    outcome: Outcome = "read_only",
    launch?: LaunchResult,
  ): Sandbox {
    return new Sandbox(
      transport,
      observation(value, transport.organizationId, expectedId, outcome),
      creationPending,
      launch,
    );
  }

  get id(): string {
    return this.#id;
  }

  async get(options: RequestOptions = {}): Promise<SandboxRecord> {
    const result = await this.#transport.request(
      SandboxService.method.getSandbox,
      { sandboxId: this.id },
      options,
      false,
      this.id,
    );
    return observation(result.sandbox, this.initial.organizationId, this.id);
  }

  /** Suspend the guest, keeping its files, processes and original expiry. */
  async pause(options: RequestOptions = {}): Promise<void> {
    await this.#transport.request(
      SandboxService.method.pauseSandbox,
      ...this.#lifecycleMutation(options, 14 * 60_000),
    );
  }

  /** Resume through billing admission or refresh a running guest's idle timer. */
  async resume(options: RequestOptions = {}): Promise<void> {
    await this.#transport.request(
      SandboxService.method.wakeSandbox,
      ...this.#lifecycleMutation(options, 14 * 60_000),
    );
  }

  #lifecycleMutation(options: RequestOptions, defaultTimeoutMs: number) {
    return [
      { sandboxId: this.id },
      { ...options, timeoutMs: options.timeoutMs ?? defaultTimeoutMs },
      true,
      this.id,
    ] as const;
  }

  /** Returns observed teardown state; destroying is not completed deletion. */
  async delete(options: RequestOptions = {}): Promise<SandboxRecord> {
    const result = await this.#transport.request(
      SandboxService.method.deleteSandbox,
      ...this.#lifecycleMutation(options, 120_000),
    );
    return observation(
      result.sandbox,
      this.initial.organizationId,
      this.id,
      "unknown",
    );
  }

  /** Waits for lifecycle state only. Does not prove app readiness or replay creation. */
  async waitUntilRunning(options: RequestOptions = {}): Promise<SandboxRecord> {
    const deadline = budget(options, 120_000);
    let last: SandboxRecord = this.initial;
    try {
      while (true) {
        last = await this.get({ signal: deadline.signal });
        if (last.status === "running") return last;
        if (last.status !== "creating")
          throw new SandboxError("terminal_state", {
            sandboxId: this.id,
            outcome: "read_only",
          });
        await delay(250, undefined, { signal: deadline.signal });
      }
    } catch (cause) {
      const error = deadline.signal.aborted
        ? new SandboxError(options.signal?.aborted ? "cancelled" : "timeout", {
            sandboxId: this.id,
            outcome: "read_only",
          })
        : cause;
      if (error instanceof SandboxError) error.lastObservation = last;
      throw error;
    } finally {
      deadline.close();
    }
  }
}
