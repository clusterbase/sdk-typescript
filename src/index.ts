import { SandboxError } from "./sandbox/errors.js";
import { SandboxServiceClient } from "./sandbox/client.js";
import { SandboxTransport } from "./transport/sandbox-rpc.js";
import type { ClientOptions } from "./transport/options.js";

export class SandboxClient extends SandboxServiceClient {
  constructor(options: ClientOptions = {}) {
    if ("endpoint" in options) throw new SandboxError("invalid_options");
    const { token = process.env.CLUSTERBASE_ACCESS_TOKEN ?? "" } = options;
    super(
      new SandboxTransport(
        { ...options, token },
        "https://api.clusterbase.dev",
      ),
    );
  }
}
export { Sandbox } from "./sandbox/handle.js";
export { SandboxError };
export type { Outcome } from "./sandbox/errors.js";
export type { ClientOptions, RequestOptions } from "./transport/options.js";
export type {
  CreateOptions,
  Template,
  SandboxRecord,
  SandboxStatus,
  LaunchResult,
} from "./sandbox/types.js";
export type { CommandOptions } from "./sandbox/guest.js";
export type { DesktopControl } from "./sandbox/desktop/automation.js";
export { DesktopLeaseConflictError } from "./sandbox/errors.js";
export type {
  DesktopOptions,
  DesktopAccess,
  DesktopControlLease,
} from "./sandbox/desktop.js";
export type {
  Terminal,
  TerminalEvent,
  TerminalSize,
  TerminalOptions,
} from "./sandbox/terminal.js";
export type {
  UploadStreamOptions,
  DownloadStreamOptions,
} from "./transport/files.js";
