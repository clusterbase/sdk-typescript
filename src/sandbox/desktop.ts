import { randomBytes, randomUUID } from "node:crypto";
import { SandboxService } from "../generated/sandbox_pb.js";
import type { SandboxTransport } from "../transport/sandbox-rpc.js";
import type { RequestOptions } from "../transport/options.js";
import { automation } from "./desktop/automation.js";
import { SandboxError } from "./errors.js";

export interface DesktopOptions extends RequestOptions {
  ttlSeconds?: number;
}
export interface DesktopAccess {
  readonly endpoint: string;
  readonly token: string;
  /** Expiry returned with the original grant. renew() returns the new expiry. */
  readonly expiresAt: string;
}
export interface DesktopControlLease extends DesktopAccess {
  renew(options?: DesktopOptions): Promise<string>;
  release(options?: RequestOptions): Promise<void>;
}

function ttl(seconds: number, min: number, max: number): bigint {
  if (!Number.isInteger(seconds) || seconds < min || seconds > max)
    throw new SandboxError("invalid_options");
  return BigInt(seconds);
}

function invalidResponse(sandboxId: string) {
  return new SandboxError("invalid_response", {
    sandboxId,
    outcome: "unknown",
  });
}

function expiry(value: string, sandboxId: string): string {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(
      value,
    ) ||
    !Number.isFinite(Date.parse(value))
  )
    throw invalidResponse(sandboxId);
  // Date.parse normalizes February 30 and 24:00. Check the local parts before applying the offset.
  const local = value.slice(0, 19);
  if (new Date(local + "Z").toISOString().slice(0, 19) !== local)
    throw invalidResponse(sandboxId);
  return value;
}

export function desktop(transport: SandboxTransport, sandboxId: string) {
  const grants = desktopGrants(transport, sandboxId);
  return { ...grants, ...automation(grants, transport.closed) };
}

export function desktopGrants(transport: SandboxTransport, sandboxId: string) {
  const methods = SandboxService.method;
  function access(value: DesktopAccess): DesktopAccess {
    const host = /^wss:\/\/sbx-[0-9a-f]{32}\.([a-z.]+)\/?$/.exec(
      value.endpoint,
    );
    if (
      host?.[1] !== transport.desktopDomain ||
      !/^sbxt_[a-zA-Z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value.token)
    )
      throw invalidResponse(sandboxId);
    const grant = {
      endpoint: value.endpoint,
      expiresAt: expiry(value.expiresAt, sandboxId),
    };
    // Keep the bearer out of JSON, object spreads and ordinary console inspection.
    return Object.defineProperty(grant, "token", {
      value: value.token,
    }) as DesktopAccess;
  }
  return {
    async view({
      ttlSeconds = 60,
      ...options
    }: DesktopOptions = {}): Promise<DesktopAccess> {
      return access(
        await transport.request(
          methods.createSandboxPortAccess,
          { sandboxId, port: "desktop", ttlSeconds: ttl(ttlSeconds, 1, 3600) },
          options,
          true,
          sandboxId,
        ),
      );
    },
    async acquireControl({
      ttlSeconds = 60,
      ...options
    }: DesktopOptions = {}): Promise<DesktopControlLease> {
      const leaseId = "sbxcl_" + randomUUID();
      const token = "sbxt_" + randomBytes(32).toString("base64url");
      const result = await transport.request(
        methods.acquireSandboxControl,
        { sandboxId, leaseId, token, ttlSeconds: ttl(ttlSeconds, 10, 900) },
        options,
        true,
        sandboxId,
      );
      if (
        result.leaseId !== leaseId ||
        result.token !== token ||
        result.fence <= 0n
      )
        throw invalidResponse(sandboxId);
      const identity = { sandboxId, leaseId, fence: result.fence };
      return Object.assign(access(result), {
        async renew({
          ttlSeconds: seconds = ttlSeconds,
          ...options
        }: DesktopOptions = {}) {
          const receipt = await transport.request(
            methods.renewSandboxControl,
            { ...identity, ttlSeconds: ttl(seconds, 10, 900) },
            options,
            true,
            sandboxId,
          );
          return expiry(receipt.expiresAt, sandboxId);
        },
        async release(options: RequestOptions = {}) {
          await transport.request(
            methods.releaseSandboxControl,
            identity,
            options,
            true,
            sandboxId,
          );
        },
      });
    },
  };
}
