export interface RequestOptions {
  /** Total local budget, including credential resolution, in milliseconds. */
  timeoutMs?: number;
  /** Stops waiting, not accepted remote work. */
  signal?: AbortSignal;
}
export interface ClientOptions {
  organizationId?: string;
  token: string | ((signal: AbortSignal) => string | Promise<string>);
}
