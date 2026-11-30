/**
 * The `fetch` seam for the Expo and Facepunch calls, with their time limit.
 *
 * Both calls used to wait on the global `fetch` with no limit, so a server that
 * accepted the connection and never answered left the setup wizard (or a
 * credential refresh) waiting forever. Each request now carries
 * `AbortSignal.timeout(15 s)`, as the desktop app's Discord calls do. (Google's
 * calls do not come through here: see `push/http.ts`.)
 */

import { ConnectionError } from "../errors.js";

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

/**
 * Read a reply's JSON body. A body that arrived whole but is empty or not JSON
 * is `undefined` (the Companion API sometimes answers a bare 200). A body that
 * did not arrive whole (the deadline fired, or the connection dropped part way)
 * is a {@link ConnectionError}: a cut-off reply must never pass for an empty one.
 */
export async function readJsonBody(
  res: Response,
  signal: AbortSignal,
  what: string,
): Promise<unknown> {
  try {
    return (await res.json()) as unknown;
  } catch (cause) {
    if (cause instanceof SyntaxError) return undefined;
    if (isTimeout(cause, signal)) {
      throw new ConnectionError(
        `${what} reply did not arrive within ${NET_REQUEST_TIMEOUT_MS} ms`,
        { cause },
      );
    }
    throw new ConnectionError(`${what} reply was cut off`, { cause });
  }
}

/** True for a plain JSON object (not `null`, an array or a primitive). */
export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
