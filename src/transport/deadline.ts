import { SandboxError } from "../sandbox/errors.js";
import type { RequestOptions } from "./options.js";
export function abortCode(closed: AbortSignal, caller?: AbortSignal) {
  if (closed.aborted) return "client_closed";
  return caller?.aborted ? "cancelled" : "timeout";
}

export function positiveTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > 2_147_483_647) {
    throw new SandboxError("invalid_options");
  }
  return value;
}

export function budget(options: RequestOptions, fallback: number) {
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    positiveTimeout(options.timeoutMs ?? fallback),
  );
  const signal = options.signal
    ? AbortSignal.any([options.signal, controller.signal])
    : controller.signal;
  return { signal, close: () => clearTimeout(timer) };
}

/** Bound token providers as well as network reads, even if the provider ignores its signal. */
export async function abortable<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(new Error("aborted"));
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
      }),
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
