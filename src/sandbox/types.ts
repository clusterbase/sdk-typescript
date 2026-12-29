export type SandboxStatus =
  | "creating"
  | "running"
  | "destroying"
  | "deleted"
  | "failed";
/** Public observation; running does not attest application readiness. */
export interface SandboxRecord {
  id: string;
  organizationId: string;
  templateBuildId: string;
  status: SandboxStatus;
  /** Guest state on inventory reads. A paused Sandbox retains status "running". */
  vmStatus?: string;
  generation: bigint;
  expiresAt: string | null;
  createdAt: string;
  updatedAt: string;
  services: ReadonlyArray<{ name: string; protocol: string; url: string }>;
}
export interface LaunchResult {
  clonedRepos: ReadonlyArray<{
    url: string;
    branch?: string;
    checkoutSha?: string;
    path?: string;
    warning?: string;
  }>;
  workspacePath?: string;
  workspaceWarning?: string;
  inputFilePaths: readonly string[];
}
export type Template =
  | { system: string; name?: never; expectedBuildId?: never }
  | { name: string; expectedBuildId?: string; system?: never };
export interface CreateOptions {
  template: Template;
  /** Persist one unique key per logical create and reuse it on retries. */
  idempotencyKey?: string;
  /** 60–86400 seconds; zero explicitly requests persistence for system templates. */
  ttlSeconds: number;
}
