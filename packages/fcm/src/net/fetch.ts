/**
 * The `fetch` seam for the Expo and Facepunch calls, with their time limit.
 *
 * Both calls used to wait on the global `fetch` with no limit, so a server that
 * accepted the connection and never answered left the setup wizard (or a
 * credential refresh) waiting forever. Each request now carries
 * `AbortSignal.timeout(15 s)`, as the desktop app's Discord calls do. (Google's
 * calls do not come through here: see `push/http.ts`.)
 */

/** Injectable `fetch` (defaults to Node's global `fetch`). */
export type FetchFn = typeof fetch;

/** How long an Expo or Facepunch request may take, body included. */
export const NET_REQUEST_TIMEOUT_MS = 15_000;

/** Seams for the Expo and Companion calls; all default to the real ones. */
export interface NetDeps {
  /** Defaults to the global `fetch`, read at call time. */
  fetch?: FetchFn;
  /**
   * Builds each request's deadline signal; defaults to `AbortSignal.timeout`.
   * A seam because fake timers do not drive `AbortSignal.timeout`.
   */
  timeoutSignal?: (ms: number) => AbortSignal;
}

/** The resolved seams: what a request needs to run. */
export interface ResolvedNetDeps {
  fetch: FetchFn;
  timeoutSignal: (ms: number) => AbortSignal;
}

export function resolveNetDeps(deps: NetDeps = {}): ResolvedNetDeps {
  return {
    fetch: deps.fetch ?? ((input, init) => fetch(input, init)),
    timeoutSignal: deps.timeoutSignal ?? ((ms) => AbortSignal.timeout(ms)),
  };
}

/** True when `err` is the deadline firing (fetch rejects with the signal's reason). */
export function isTimeout(err: unknown, signal: AbortSignal): boolean {
  return signal.aborted || (err instanceof Error && err.name === "TimeoutError");
}
