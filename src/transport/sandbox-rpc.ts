import { fileStreams } from "./files.js";
import { withKeepalive } from "./keepalive.cjs";
import { openTerminal } from "./terminal.js";
import { Client, credentials, Metadata } from "@grpc/grpc-js";
import { rpcError } from "./rpc-error.js";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import type {
  DescMessage,
  DescMethod,
  MessageInitShape,
  MessageShape,
} from "@bufbuild/protobuf";
import { SandboxService } from "../generated/sandbox_pb.js";
import { SandboxError } from "../sandbox/errors.js";

import type { Outcome } from "../sandbox/errors.js";
import { abortable, abortCode, budget, positiveTimeout } from "./deadline.js";

import type { ClientOptions, RequestOptions } from "./options.js";

export class SandboxTransport {
  readonly desktopDomain: string;
  readonly organizationId: string;
  readonly #client: Client;
  readonly #token: ClientOptions["token"];
  readonly #closed = new AbortController();

  constructor(options: ClientOptions, origin: string) {
    let endpoint: URL;
    try {
      endpoint = new URL(origin);
    } catch {
      throw new SandboxError("invalid_options");
    }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(
      endpoint.hostname,
    );
    if (
      (endpoint.protocol !== "https:" &&
        !(local && endpoint.protocol === "http:")) ||
      endpoint.username ||
      endpoint.password ||
      endpoint.search ||
      endpoint.hash ||
      endpoint.pathname !== "/" ||
      (options.organizationId !== undefined && !options.organizationId.trim())
    )
      throw new SandboxError("invalid_options");
    this.desktopDomain =
      endpoint.hostname === "api.staging.clusterbase.dev"
        ? "staging.clusterbase.dev"
        : "clusterbase.dev";
    this.organizationId = options.organizationId ?? "";
    this.#token = options.token;
    const port =
      endpoint.port || (endpoint.protocol === "http:" ? "80" : "443");
    this.#client = new Client(
      `${endpoint.hostname}:${port}`,
      endpoint.protocol === "https:"
        ? credentials.createSsl()
        : credentials.createInsecure(),
      withKeepalive({
        "grpc.enable_retries": 0,
        "grpc.service_config_disable_resolution": 1,
        "grpc.enable_http_proxy": 0,
        "grpc.max_receive_message_length": 4 * 1024 * 1024,
        "grpc.max_send_message_length": 4 * 1024 * 1024,
      }),
    );
  }

  close(): void {
    this.#closed.abort();
    this.#client.close();
  }

  async #metadata(
    signal: AbortSignal,
    context: { sandboxId?: string; outcome: Outcome },
  ) {
    signal.throwIfAborted();
    const token = await abortable(
      Promise.resolve().then(() =>
        typeof this.#token === "function" ? this.#token(signal) : this.#token,
      ),
      signal,
    );
    if (
      typeof token !== "string" ||
      !token.trim() ||
      /[^\x21-\x7e]/.test(token)
    )
      throw new SandboxError("invalid_credentials", context);
    signal.throwIfAborted();
    const metadata = new Metadata();
    metadata.set("authorization", `Bearer ${token}`);
    return metadata;
  }

  fileStreams(sandboxId: string) {
    return fileStreams(this.#client, sandboxId, this.#closed.signal, (signal) =>
      this.#metadata(signal, { sandboxId, outcome: "not_sent" }),
    );
  }

  terminal(
    sandboxId: string,
    frame: Parameters<typeof openTerminal>[2],
    options: RequestOptions,
  ) {
    return openTerminal(
      this.#client,
      sandboxId,
      frame,
      options,
      this.#closed.signal,
      (signal) => this.#metadata(signal, { sandboxId, outcome: "not_sent" }),
    );
  }

  async request<I extends DescMessage, O extends DescMessage>(
    method: DescMethod & { input: I; output: O },
    input: MessageInitShape<I>,
    options: RequestOptions,
    mutation: boolean,
    sandboxId?: string,
  ): Promise<MessageShape<O>> {
    const timeoutMs = positiveTimeout(options.timeoutMs ?? 10_000);
    const expires = Date.now() + timeoutMs;
    const deadline = budget(options, timeoutMs);
    const signal = AbortSignal.any([deadline.signal, this.#closed.signal]);
    let dispatched = false;
    const context = () => ({
      outcome: (dispatched
        ? mutation
          ? "unknown"
          : "read_only"
        : "not_sent") as Outcome,
      ...(sandboxId === undefined ? {} : { sandboxId }),
    });
    try {
      const metadata = await this.#metadata(signal, context());
      signal.throwIfAborted();
      dispatched = true;
      return await new Promise<MessageShape<O>>((resolve, reject) => {
        const call = this.#client.makeUnaryRequest(
          `/${SandboxService.typeName}/${method.name}`,
          (value: MessageInitShape<I>) =>
            Buffer.from(toBinary(method.input, create(method.input, value))),
          (bytes) => fromBinary(method.output, bytes),
          input,
          metadata,
          { deadline: new Date(expires) },
          (error, response) => {
            signal.removeEventListener("abort", abort);
            if (error) reject(error);
            else if (response === undefined)
              reject(new SandboxError("invalid_response", context()));
            else resolve(response);
          },
        );
        const abort = () => call.cancel();
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) call.cancel();
      });
    } catch (error) {
      if (signal.aborted)
        throw new SandboxError(
          abortCode(this.#closed.signal, options.signal),
          context(),
        );
      if (error instanceof SandboxError) throw error;
      if (!dispatched)
        throw new SandboxError("credentials_unavailable", context());
      throw rpcError(error, context());
    } finally {
      deadline.close();
    }
  }
}
