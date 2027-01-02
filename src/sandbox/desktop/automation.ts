import { DesktopLeaseConflictError, SandboxError } from "../errors.js";
import type { desktopGrants, DesktopControlLease } from "../desktop.js";
import type { RequestOptions } from "../../transport/options.js";
import { abortCode, budget } from "../../transport/deadline.js";

type ScreenModule = typeof import("./screen.js");

export interface DesktopControl {
  readonly signal: AbortSignal;
  readonly mouse: {
    move(x: number, y: number): Promise<void>;
    click(x: number, y: number, button?: "left" | "right"): Promise<void>;
    scroll(x: number, y: number, direction: "up" | "down"): Promise<void>;
  };
  readonly keyboard: {
    press(key: string, ...chord: string[]): Promise<void>;
  };
}

async function controlled<T>(
  { withScreen, input }: ScreenModule,
  lease: DesktopControlLease,
  parent: AbortSignal,
  use: (control: DesktopControl) => Promise<T>,
) {
  const scope = new AbortController();
  const signal = AbortSignal.any([scope.signal, parent]);
  let expires = Date.parse(lease.expiresAt);
  let renewal: NodeJS.Timeout | undefined;
  let expiry: NodeJS.Timeout | undefined;

  function expire() {
    scope.abort(new DesktopLeaseConflictError("control_lease_conflict"));
  }
  function checkLease() {
    if (Date.now() >= expires) expire();
    signal.throwIfAborted();
  }
  function schedule() {
    const remaining = expires - Date.now();
    clearTimeout(expiry);
    expiry = setTimeout(expire, remaining);
    renewal = setTimeout(async () => {
      try {
        checkLease();
        const next = await lease.renew({ signal });
        checkLease();
        expires = Date.parse(next);
        checkLease();
        schedule();
      } catch (error) {
        scope.abort(error);
      }
    }, remaining / 2);
  }

  try {
    checkLease();
    schedule();
    const result = await withScreen(lease, signal, (screen) =>
      use(input(screen, signal, checkLease)),
    );
    checkLease();
    return result;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(renewal);
    clearTimeout(expiry);
    scope.abort();
  }
}

export function automation(
  grants: ReturnType<typeof desktopGrants>,
  closed: AbortSignal,
) {
  async function run<T>(
    options: RequestOptions,
    timeoutMs: number,
    operation: (screen: ScreenModule, signal: AbortSignal) => Promise<T>,
  ) {
    const deadline = budget(options, timeoutMs);
    const signal = AbortSignal.any([deadline.signal, closed]);
    let started = false;
    try {
      signal.throwIfAborted();
      // Load optional dependencies before making any request for access.
      const screen = await import("./screen.js").catch(() => {
        throw new SandboxError("desktop_unavailable");
      });
      signal.throwIfAborted();
      started = true;
      return await operation(screen, signal);
    } catch (error) {
      if (signal.aborted)
        throw new SandboxError(abortCode(closed, options.signal), {
          outcome: started ? "unknown" : "not_sent",
        });
      throw error;
    } finally {
      deadline.close();
    }
  }
  return {
    screenshot: (options: RequestOptions = {}) =>
      run(options, 45000, async ({ withScreen, capture }, signal) =>
        withScreen(await grants.view({ signal }), signal, capture),
      ),
    size: (options: RequestOptions = {}) =>
      run(options, 45000, async ({ withScreen }, signal) =>
        withScreen(
          await grants.view({ signal }),
          signal,
          async ({ width, height }) => ({ width, height }),
        ),
      ),
    async withControl<T>(
      use: (control: DesktopControl) => Promise<T>,
      options: RequestOptions = {},
    ) {
      let lease: DesktopControlLease | undefined;
      let completed = false;
      try {
        const result = await run(options, 300_000, async (screen, signal) => {
          lease = await grants.acquireControl({ signal });
          return controlled(screen, lease, signal, use);
        });
        completed = true;
        return result;
      } finally {
        // Release has its own budget and must not mask an earlier failure.
        try {
          await lease?.release();
        } catch (error) {
          if (completed) throw error;
        }
      }
    },
  };
}
