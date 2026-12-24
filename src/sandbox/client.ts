import { SandboxService, SandboxStatus } from "../generated/sandbox_pb.js";
import { SandboxError } from "./errors.js";
import { Sandbox } from "./handle.js";
import { positiveTimeout } from "../transport/deadline.js";
import { SandboxTransport } from "../transport/sandbox-rpc.js";
import type { RequestOptions } from "../transport/options.js";
import type { CreateOptions } from "./types.js";

function validateKey(key: string): void {
  if (typeof key !== "string" || !/^[a-zA-Z0-9_.-]{1,128}$/.test(key))
    throw new SandboxError("invalid_options");
}

export class SandboxServiceClient {
  readonly #transport: SandboxTransport;
  constructor(transport: SandboxTransport) {
    this.#transport = transport;
  }
  /** Release the channel and cancel local calls; never deletes remote resources. */
  close(): void {
    this.#transport.close();
  }

  async create(
    options: CreateOptions,
    request: RequestOptions = {},
  ): Promise<Sandbox> {
    const template = options.template;
    const system = "system" in template;
    if (
      (system && ("name" in template || "expectedBuildId" in template)) ||
      !(system ? template.system?.trim() : template.name?.trim()) ||
      !Number.isSafeInteger(options.ttlSeconds) ||
      !(
        (options.ttlSeconds >= 60 && options.ttlSeconds <= 86400) ||
        (system && options.ttlSeconds === 0)
      )
    )
      throw new SandboxError("invalid_options");
    const input = {
      organizationId: this.#transport.organizationId,
      ttlSeconds: BigInt(options.ttlSeconds),
      template: system
        ? { case: "systemTemplateId" as const, value: template.system! }
        : {
            case: "namedTemplate" as const,
            value: {
              name: template.name,
              expectedBuildId: template.expectedBuildId ?? "",
            },
          },
    };
    const deadline = { timeoutMs: 360_000, ...request };
    if (options.idempotencyKey !== undefined) {
      validateKey(options.idempotencyKey);
      const { sandbox } = await this.#transport.request(
        SandboxService.method.createSandboxOnce,
        { ...input, idempotencyKey: options.idempotencyKey },
        deadline,
        true,
      );
      return Sandbox.fromResponse(
        this.#transport,
        sandbox,
        sandbox?.status === SandboxStatus.CREATING,
        undefined,
        "unknown",
      );
    }
    const result = await this.#transport.request(
      SandboxService.method.createSandbox,
      input,
      deadline,
      true,
    );
    if (result.outcome.case === "pending")
      return Sandbox.fromResponse(
        this.#transport,
        result.outcome.value,
        true,
        undefined,
        "unknown",
      );
    if (result.outcome.case !== "ready")
      throw new SandboxError("invalid_response", { outcome: "unknown" });
    const launch = result.outcome.value.launch;
    return Sandbox.fromResponse(
      this.#transport,
      result.outcome.value.sandbox,
      false,
      undefined,
      "unknown",
      launch && {
        clonedRepos: launch.clonedRepos.map((repo) => ({
          url: repo.url,
          ...(repo.branch === undefined ? {} : { branch: repo.branch }),
          ...(repo.checkoutSha === undefined
            ? {}
            : { checkoutSha: repo.checkoutSha }),
          ...(repo.path === undefined ? {} : { path: repo.path }),
          ...(repo.warning === undefined ? {} : { warning: repo.warning }),
        })),
        ...(launch.workspacePath === undefined
          ? {}
          : { workspacePath: launch.workspacePath }),
        ...(launch.workspaceWarning === undefined
          ? {}
          : { workspaceWarning: launch.workspaceWarning }),
        inputFilePaths: launch.inputFilePaths,
      },
    );
  }

  /** Look up an earlier create without allocating a sandbox. */
  async getByKey(
    idempotencyKey: string,
    options: RequestOptions = {},
  ): Promise<Sandbox> {
    validateKey(idempotencyKey);
    const result = await this.#transport.request(
      SandboxService.method.getSandboxByKey,
      { organizationId: this.#transport.organizationId, idempotencyKey },
      options,
      false,
    );
    return Sandbox.fromResponse(this.#transport, result.sandbox);
  }

  async connect(id: string, options: RequestOptions = {}): Promise<Sandbox> {
    if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new SandboxError("invalid_options");
    const result = await this.#transport.request(
      SandboxService.method.getSandbox,
      { sandboxId: id },
      options,
      false,
      id,
    );
    return Sandbox.fromResponse(this.#transport, result.sandbox, false, id);
  }
  async list(options: RequestOptions = {}): Promise<Sandbox[]> {
    const sandboxes: Sandbox[] = [];
    const expires = Date.now() + positiveTimeout(options.timeoutMs ?? 10000);
    let pageToken = "";
    do {
      const remaining = expires - Date.now();
      if (remaining <= 0)
        throw new SandboxError("timeout", { outcome: "read_only" });
      const page = await this.listPage({
        ...options,
        timeoutMs: remaining,
        pageToken,
      });
      sandboxes.push(...page.sandboxes);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return sandboxes;
  }

  async listPage(
    options: RequestOptions & { pageSize?: number; pageToken?: string } = {},
  ) {
    const pageSize = options.pageSize ?? 0;
    if (!Number.isInteger(pageSize) || pageSize < 0 || pageSize > 100)
      throw new SandboxError("invalid_options");
    const result = await this.#transport.request(
      SandboxService.method.listSandboxes,
      {
        organizationId: this.#transport.organizationId,
        pageSize,
        pageToken: options.pageToken ?? "",
      },
      options,
      false,
    );
    return {
      nextPageToken: result.nextPageToken,
      sandboxes: result.sandboxes.map((value) =>
        Sandbox.fromResponse(this.#transport, value),
      ),
    };
  }
}
