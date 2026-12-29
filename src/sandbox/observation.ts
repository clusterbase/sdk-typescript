import { SandboxStatus } from "../generated/sandbox_pb.js";
import type { Sandbox as WireSandbox } from "../generated/sandbox_pb.js";
import { SandboxError } from "./errors.js";
import type { Outcome } from "./errors.js";
import type { SandboxRecord, SandboxStatus as State } from "./types.js";

const states: Partial<Record<SandboxStatus, State>> = {
  [SandboxStatus.CREATING]: "creating",
  [SandboxStatus.RUNNING]: "running",
  [SandboxStatus.DESTROYING]: "destroying",
  [SandboxStatus.DELETED]: "deleted",
  [SandboxStatus.FAILED]: "failed",
};
export function observation(
  value: WireSandbox | undefined,
  org: string,
  id?: string,
  outcome: Outcome = "read_only",
): SandboxRecord {
  const matchesOrg =
    !!value?.organizationId.trim() && (!org || value.organizationId === org);
  const knownId =
    id ??
    (value && matchesOrg && /^[a-zA-Z0-9_-]+$/.test(value.id)
      ? value.id
      : undefined);
  const state = value === undefined ? undefined : states[value.status];
  if (
    !value ||
    !knownId ||
    (id !== undefined && value.id !== id) ||
    !matchesOrg ||
    !state ||
    value.generation <= 0n ||
    !value.templateBuildId ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    !Number.isFinite(Date.parse(value.updatedAt)) ||
    (value.expiresAt !== undefined &&
      !Number.isFinite(Date.parse(value.expiresAt)))
  ) {
    throw new SandboxError("invalid_response", {
      outcome,
      ...(knownId === undefined ? {} : { sandboxId: knownId }),
    });
  }
  return {
    id: value.id,
    organizationId: value.organizationId,
    templateBuildId: value.templateBuildId,
    status: state,
    ...(value.vmStatus !== undefined && { vmStatus: value.vmStatus }),
    generation: value.generation,
    expiresAt: value.expiresAt ?? null,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
    services: value.services.map(({ name, protocol, url }) => ({
      name,
      protocol,
      url,
    })),
  };
}
