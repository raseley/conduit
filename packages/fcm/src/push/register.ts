/**
 * Device registration with Google: the first-run setup that mints the push
 * credentials Conduit listens with.
 *
 * Portions derived from @liamcottle/push-receiver's `android/fcm.js` (MIT
 * License, Copyright (c) 2017 Matthieu Lemoine;
 * https://github.com/liamcottle/push-receiver): the three calls, their URLs,
 * headers, fields and encodings.
 *
 * Three calls, in order, exactly as push-receiver's `AndroidFCM.register` makes
 * them (the fixtures in `fixtures/register.ts` were captured from it):
 *
 * 1. **Firebase installation** (`firebaseinstallations.googleapis.com`): a new
 *    installation id (FID) for the Rust+ app, answered with an installation
 *    auth token.
 * 2. **GCM check-in** without ids (`checkin.ts`): Google mints the device, an
 *    `androidId` and `securityToken`.
 * 3. **`c2dm/register3`**: registers the Rust+ app on that device, authorised by
 *    the device credentials and the installation token, answered with the FCM
 *    token that Rust+ pushes are addressed to.
 *
 * Unlike push-receiver, which retried every failed request forever, each request
 * here has a 15 s deadline; a request with no response, or answered HTTP 429 or
 * 503, gets 3 attempts (1 s, then 2 s apart, or longer if Google's
 * `Retry-After` asks, up to 30 s; a longer ask fails at once), and every other
 * failure is reported at once as a typed {@link ConnectionError}: the setup
 * wizard is waiting on the answer, and nothing cancels it. Response bodies are
 * never logged: they carry the tokens.
 */

import { randomBytes as nodeRandomBytes } from "node:crypto";

import { ConnectionError } from "../errors.js";
import { noopLogger, type Logger } from "../redact.js";
import { checkIn, parseRetryAfter } from "./checkin.js";
import type { HttpsRequest, HttpsRequestInit, HttpsResponse } from "./http.js";
import { DEFAULT_IDENTITY, type PushIdentity, type RegistrationIdentity } from "./identity.js";
import { defaultTimers, type TimerProvider } from "./timers.js";

/** The Rust+ app's Firebase values (`RUSTPLUS_FCM_CONFIG` in `constants.ts`). */
export interface RegistrationConfig {
  apiKey: string;
  projectId: string;
  gcmSenderId: string;
  gmsAppId: string;
  androidPackageName: string;
  androidPackageCert: string;
}

/**
 * What registration yields: the shape push-receiver returned, so credentials
 * saved under it keep working unchanged. All values are decimal or opaque
 * strings.
 */
export interface RegisteredDevice {
  gcm: { androidId: string; securityToken: string };
  fcm: { token: string };
}

export interface RegisterDeviceOptions {
  httpsRequest: HttpsRequest;
  config: RegistrationConfig;
  /** Who to present as; defaults to the shipped identity. */
  identity?: PushIdentity;
  /** Timers for deadlines and retry delays; defaults to the global timers. */
  timers?: TimerProvider;
  /** Random source for the FID; defaults to `node:crypto`. */
  randomBytes?: (size: number) => Uint8Array;
  /** Clock for an HTTP-date `Retry-After`; defaults to `Date.now`. */
  now?: () => number;
  logger?: Logger;
  /** Cancels the registration at any point. */
  signal?: AbortSignal;
}

export const INSTALLATIONS_URL = "https://firebaseinstallations.googleapis.com/v1/projects";
export const REGISTER3_URL = "https://android.clients.google.com/c2dm/register3";

/** How long one request may take before it counts as no response. */
export const REGISTRATION_REQUEST_TIMEOUT_MS = 15_000;

/**
 * The waits before the second and third attempt of a request that got no
 * response or an HTTP 429 or 503 (for those, at least the reply's
 * `Retry-After`). Three attempts in all: enough to ride out a brief network
 * blip without leaving the wizard waiting long on a machine that is offline.
 */
export const NETWORK_RETRY_DELAYS_MS: readonly number[] = Object.freeze([1_000, 2_000]);

/**
 * The longest `Retry-After` registration waits out. A 429 or 503 asking for
 * longer fails at once as refused, carrying the ask as `retryAfterMs`: the
 * setup wizard is waiting and cannot cancel, so honouring check-in's 1 h cap
 * here would leave it spinning for hours (up to 2 waits per request, and
 * `register3` alone may run 6 times).
 */
export const REGISTRATION_MAX_RETRY_AFTER_MS = 30_000;

/**
 * How many times a `register3` answered with `Error=<CODE>` is tried again, and
 * how long apart: push-receiver's numbers (6 tries in all, 1 s apart). Google
 * answers `PHONE_REGISTRATION_ERROR` now and then for a device it has only
 * just minted, and a retry a moment later usually succeeds.
 */
export const REGISTER3_RETRIES = 5;
export const REGISTER3_RETRY_DELAY_MS = 1_000;

/** The FID is 17 random bytes: a 4-bit header and 132 random bits. */
const FID_BYTES = 17;
/** The Firebase SDK's `FID_LENGTH`: a base64url FID keeps this many characters. */
const FID_LENGTH_BASE64URL = 22;

/**
 * Register a new push device with Google. Resolves with its credentials.
 *
 * A request that gets no response, or an HTTP 429 or 503, is tried again, 3
 * attempts in all: 1 s then 2 s apart, or after the reply's `Retry-After` when
 * that is longer. Each retry is logged at info.
 *
 * Throws {@link ConnectionError}:
 * - `failure: "network"`: a request got no response in 3 attempts;
 * - `failure: "refused"`: Google answered but not usefully (any other non-2xx,
 *   a 429 or 503 on all 3 attempts, which then carries the last reply's
 *   `retryAfterMs` if it had one, a 429 or 503 whose `Retry-After` is over
 *   {@link REGISTRATION_MAX_RETRY_AFTER_MS}, which fails at once carrying it,
 *   a reply without the expected token, or
 *   `register3` answering `Error=<CODE>` on all 6 tries, which also sets
 *   `code`);
 * - `failure: "credentials"`: the check-in was rejected (HTTP 400 or 401);
 * - no failure kind: the caller's signal aborted it, or a programming or
 *   configuration fault (the HTTPS seam's own kind-less rejection of a request
 *   it cannot send, or a random source that gave the wrong number of bytes).
 *   Tell an abort apart by the caller's `signal.aborted`, not by the missing
 *   kind.
 */
export async function registerDevice(options: RegisterDeviceOptions): Promise<RegisteredDevice> {
  const ctx: Context = {
    httpsRequest: options.httpsRequest,
    config: options.config,
    identity: (options.identity ?? DEFAULT_IDENTITY).registration,
    checkinIdentity: options.identity ?? DEFAULT_IDENTITY,
    timers: options.timers ?? defaultTimers,
    randomBytes: options.randomBytes ?? ((size) => new Uint8Array(nodeRandomBytes(size))),
    now: options.now ?? Date.now,
    log: options.logger ?? noopLogger,
    signal: options.signal,
  };
  // The Chrome build presented, so a log shows how old the identity in use was.
  ctx.log.info({ identity: ctx.checkinIdentity.login.id }, "fcm: registering a new push device");

  const installationToken = await withRetry(ctx, "Firebase installation", createInstallation);
  const device = await withRetry(ctx, "check-in", (attemptCtx) =>
    checkIn({
      httpsRequest: attemptCtx.httpsRequest,
      signal: attemptCtx.signal,
      identity: attemptCtx.checkinIdentity,
      timers: attemptCtx.timers,
      now: attemptCtx.now,
    }),
  );
  const token = await requestFcmToken(ctx, device, installationToken);

  ctx.log.info({}, "fcm: push device registered");
  return {
    gcm: { androidId: device.androidId, securityToken: device.securityToken },
    fcm: { token },
  };
}

interface Context {
  httpsRequest: HttpsRequest;
  config: RegistrationConfig;
  identity: RegistrationIdentity;
  checkinIdentity: PushIdentity;
  timers: TimerProvider;
  randomBytes: (size: number) => Uint8Array;
  now: () => number;
  log: Logger;
  signal?: AbortSignal;
}

// ── 1. Firebase installation ────────────────────────────────────────────────

/** Create a Firebase installation; resolves with its auth token. */
async function createInstallation(ctx: Context): Promise<string> {
  const { config, identity } = ctx;
  const body = JSON.stringify({
    fid: generateFid(ctx.randomBytes, identity),
    appId: config.gmsAppId,
    authVersion: "FIS_v2",
    sdkVersion: identity.installationsSdkVersion,
  });
  const response = await send(ctx, "Firebase installation", {
    method: "POST",
    url: `${INSTALLATIONS_URL}/${encodeURIComponent(config.projectId)}/installations`,
    // push-receiver's headers, in its order and spelling (pinned by the fixture).
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-Android-Package": config.androidPackageName,
      "X-Android-Cert": config.androidPackageCert,
      "x-firebase-client": identity.firebaseClient,
      "x-firebase-client-log-type": identity.installationLogType,
      "x-goog-api-key": config.apiKey,
      "User-Agent": identity.userAgent,
    },
    body: new TextEncoder().encode(body),
  });
  requireSuccess(ctx, response, "Firebase installation");

  let token: unknown;
  try {
    const data = JSON.parse(decodeText(response.body)) as unknown;
    token = (data as { authToken?: { token?: unknown } } | null)?.authToken?.token;
  } catch (err) {
    throw new ConnectionError("Firebase installation reply was not JSON", {
      failure: "refused",
      cause: err,
    });
  }
  if (typeof token !== "string" || token === "") {
    throw new ConnectionError("Firebase installation reply held no auth token", {
      failure: "refused",
    });
  }
  return token;
}

/**
 * A new Firebase installation id: 17 random bytes whose first four bits are
 * replaced by the FID header `0111`, written per the identity's `fidEncoding`.
 * `base64` (push-receiver's): standard base64 without its `=` padding, 23
 * characters. `base64url` (the Firebase SDK's `RandomFidGenerator`): URL-safe
 * base64 cut to its first 22 characters, so the last 4 bits are dropped.
 */
export function generateFid(
  randomBytes: (size: number) => Uint8Array,
  identity: RegistrationIdentity,
): string {
  const bytes = Uint8Array.from(randomBytes(FID_BYTES));
  if (bytes.length !== FID_BYTES) {
    throw new ConnectionError(`Random source gave ${bytes.length} bytes, not ${FID_BYTES}`);
  }
  bytes[0] = 0b0111_0000 | (bytes[0]! & 0b0000_1111);
  switch (identity.fidEncoding) {
    case "base64":
      return Buffer.from(bytes).toString("base64").replace(/=/g, "");
    case "base64url":
      return Buffer.from(bytes).toString("base64url").slice(0, FID_LENGTH_BASE64URL);
  }
}

// ── 3. register3 ────────────────────────────────────────────────────────────

/** Register the Rust+ app on the device; resolves with the FCM token. */
async function requestFcmToken(
  ctx: Context,
  device: { androidId: string; securityToken: string },
  installationToken: string,
): Promise<string> {
  const { config, identity } = ctx;
  // push-receiver's fields, in its order. X-scope "*" asks for a token valid
  // for every scope of the sender, which is what FCM's own client asks for.
  const body = encodeForm([
    ["device", device.androidId],
    ["app", config.androidPackageName],
    ["cert", config.androidPackageCert],
    ["app_ver", identity.register3.appVersion],
    ["X-subtype", config.gcmSenderId],
    ["X-app_ver", identity.register3.appVersion],
    ["X-osv", identity.register3.osVersion],
    ["X-cliv", identity.register3.clientLibrary],
    ["X-gmsv", identity.register3.gmsVersion],
    ["X-scope", "*"],
    ["X-Goog-Firebase-Installations-Auth", installationToken],
    ["X-gms_app_id", config.gmsAppId],
    ["X-Firebase-Client", identity.firebaseClient],
    ["X-Firebase-Client-Log-Type", identity.register3LogType],
    ["X-app_ver_name", identity.register3.appVersionName],
    ["target_ver", identity.register3.targetSdk],
    ["sender", config.gcmSenderId],
  ]);
  const request: HttpsRequestInit = {
    method: "POST",
    url: REGISTER3_URL,
    headers: {
      Authorization: `AidLogin ${device.androidId}:${device.securityToken}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new TextEncoder().encode(body),
  };

  for (let retry = 0; ; retry++) {
    const response = await withRetry(ctx, "register3", async (attemptCtx) => {
      const answer = await send(attemptCtx, "register3", request);
      requireSuccess(attemptCtx, answer, "register3");
      return answer;
    });
    const reply = parseRegister3Reply(decodeText(response.body));
    if (reply === undefined) {
      throw new ConnectionError("register3 reply was not understood", { failure: "refused" });
    }
    if ("token" in reply) return reply.token;
    if (retry >= REGISTER3_RETRIES) {
      throw new ConnectionError(
        `Google refused the FCM registration (${reply.code}) on all ${REGISTER3_RETRIES + 1} tries`,
        { failure: "refused", code: reply.code },
      );
    }
    ctx.log.warn(
      { code: reply.code, retry: retry + 1, delayMs: REGISTER3_RETRY_DELAY_MS },
      "fcm: register3 answered with an error; retrying",
    );
    await delay(ctx, REGISTER3_RETRY_DELAY_MS);
  }
}

/** A `register3` reply's two shapes; the body is nothing else. */
const TOKEN_REPLY = /^token=([^\s=&]+)\n?$/;
/** Error codes are upper-case words (`PHONE_REGISTRATION_ERROR`); safe to log. */
const ERROR_REPLY = /^Error=([A-Za-z0-9_.-]{1,64})\n?$/;

/**
 * Parse a `register3` reply strictly: `token=<value>` or `Error=<CODE>`, with
 * at most a trailing newline; anything else is undefined. (push-receiver took
 * any reply without "Error" in it and split it at `=`.)
 */
export function parseRegister3Reply(
  text: string,
): { token: string } | { code: string } | undefined {
  const token = TOKEN_REPLY.exec(text);
  if (token) return { token: token[1]! };
  const error = ERROR_REPLY.exec(text);
  if (error) return { code: error[1]! };
  return undefined;
}

/**
 * Form-encode fields exactly as the `request` library did for push-receiver
 * (through `qs`): every UTF-8 byte except `A-Z a-z 0-9 - . _ ~` percent-encoded
 * in upper-case hex, so `*` is `%2A` and a space `%20` (not `URLSearchParams`'s
 * `*` and `+`), keys as well as values. Pinned by `FORM_ENCODING`.
 */
export function encodeForm(fields: readonly (readonly [string, string])[]): string {
  return fields.map(([key, value]) => `${encodeFormPart(key)}=${encodeFormPart(value)}`).join("&");
}

const UNRESERVED = /^[A-Za-z0-9\-._~]$/;

function encodeFormPart(text: string): string {
  let out = "";
  for (const char of text) {
    if (UNRESERVED.test(char)) {
      out += char;
      continue;
    }
    for (const byte of new TextEncoder().encode(char)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    }
  }
  return out;
}

// ── Shared ──────────────────────────────────────────────────────────────────

/**
 * Anything but a 2xx is a refusal; push-receiver's `request` accepted any 2xx.
 * A 429 or 503 carries its parsed `Retry-After` for {@link withRetry}, read by
 * check-in's parser so all three calls read it the same way.
 */
function requireSuccess(ctx: Context, response: HttpsResponse, step: string): void {
  if (response.status < 200 || response.status > 299) {
    throw new ConnectionError(`Google refused the ${step} (HTTP ${response.status})`, {
      failure: "refused",
      retryAfterMs: OVERLOAD_STATUSES.has(response.status)
        ? parseRetryAfter(response.headers["retry-after"], ctx.now())
        : undefined,
    });
  }
}

function decodeText(body: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch (err) {
    throw new ConnectionError("Registration reply was not UTF-8 text", {
      failure: "refused",
      cause: err,
    });
  }
}

/** The statuses Google answers transient overload with; retried like no response. */
const OVERLOAD_STATUSES: ReadonlySet<number> = new Set([429, 503]);

/**
 * Run `attempt` up to three times while it fails for want of a response
 * (`failure: "network"`) or is refused with HTTP 429 or 503, waiting
 * {@link NETWORK_RETRY_DELAYS_MS} between (after a 429 or 503, at least its
 * `Retry-After`; one over {@link REGISTRATION_MAX_RETRY_AFTER_MS} is thrown at
 * once instead). Any other failure, including an abort, is thrown at once.
 *
 * Why 429 and 503 are retried: Google answers transient overload with them.
 * push-receiver retried every non-2xx forever, which hung the setup wizard;
 * failing at once would fail first-run setup on a brief blip. A bounded retry,
 * sharing the network budget, rides out the blip without hanging.
 *
 * `attempt` gets a context whose `httpsRequest` notes each response's status,
 * since a refused check-in says only `failure: "refused"`, not which status.
 */
async function withRetry<T>(
  ctx: Context,
  step: string,
  attempt: (attemptCtx: Context) => Promise<T>,
): Promise<T> {
  for (let n = 1; ; n++) {
    ctx.log.info({ step, attempt: n }, "fcm: registration request");
    let status: number | undefined;
    const httpsRequest: HttpsRequest = async (init) => {
      const response = await ctx.httpsRequest(init);
      status = response.status;
      return response;
    };
    try {
      return await attempt({ ...ctx, httpsRequest });
    } catch (err) {
      if (!(err instanceof ConnectionError)) throw err;
      const overloaded =
        err.failure === "refused" && status !== undefined && OVERLOAD_STATUSES.has(status);
      if (err.failure !== "network" && !overloaded) throw err;
      if (overloaded && (err.retryAfterMs ?? 0) > REGISTRATION_MAX_RETRY_AFTER_MS) {
        throw new ConnectionError(
          `Google refused the ${step} (HTTP ${status}) and asked to wait longer than registration waits`,
          { failure: "refused", retryAfterMs: err.retryAfterMs, cause: err },
        );
      }
      const backoff = NETWORK_RETRY_DELAYS_MS[n - 1];
      if (backoff === undefined) {
        if (overloaded) {
          throw new ConnectionError(
            `Google refused the ${step} (HTTP ${status}) on all ${n} attempts`,
            { failure: "refused", retryAfterMs: err.retryAfterMs, cause: err },
          );
        }
        throw new ConnectionError(`The ${step} got no response from Google in ${n} attempts`, {
          failure: "network",
          cause: err,
        });
      }
      if (overloaded) {
        const wait = Math.max(backoff, err.retryAfterMs ?? 0);
        ctx.log.info({ step, attempt: n, delayMs: wait, status }, "fcm: Google is busy; retrying");
        await delay(ctx, wait);
      } else {
        ctx.log.info({ step, attempt: n, delayMs: backoff }, "fcm: no response; retrying");
        await delay(ctx, backoff);
      }
    }
  }
}

/** Wait `ms` on the injected timers; an abort ends the wait with a kind-less error. */
function delay(ctx: Context, ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (ctx.signal?.aborted) {
      reject(new ConnectionError("Registration was cancelled", { cause: ctx.signal.reason }));
      return;
    }
    const onAbort = (): void => {
      ctx.timers.clearTimer(timer);
      reject(new ConnectionError("Registration was cancelled", { cause: ctx.signal?.reason }));
    };
    const timer = ctx.timers.setTimer(() => {
      ctx.signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    ctx.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * One request, bounded by {@link REGISTRATION_REQUEST_TIMEOUT_MS} and the
 * caller's signal. A timeout or transport failure is `failure: "network"`; a
 * caller abort has no failure kind (it is not Google's failure).
 */
async function send(ctx: Context, step: string, init: HttpsRequestInit): Promise<HttpsResponse> {
  if (ctx.signal?.aborted) {
    throw new ConnectionError("Registration was cancelled", { cause: ctx.signal.reason });
  }
  const controller = new AbortController();
  let timedOut = false;
  const timer = ctx.timers.setTimer(() => {
    timedOut = true;
    controller.abort();
  }, REGISTRATION_REQUEST_TIMEOUT_MS);
  const onCallerAbort = (): void => controller.abort();
  ctx.signal?.addEventListener("abort", onCallerAbort, { once: true });

  // Settle on abort even if the seam ignores its signal, so the deadline holds.
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(controller.signal.reason);
    if (controller.signal.aborted) onAbort();
    else controller.signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([ctx.httpsRequest({ ...init, signal: controller.signal }), aborted]);
  } catch (err) {
    if (timedOut) {
      throw new ConnectionError(
        `The ${step} got no response within ${REGISTRATION_REQUEST_TIMEOUT_MS} ms`,
        { failure: "network", cause: err },
      );
    }
    if (ctx.signal?.aborted) {
      throw new ConnectionError("Registration was cancelled", { cause: err });
    }
    // The production seam has already classified its own errors.
    if (err instanceof ConnectionError) throw err;
    throw new ConnectionError(`The ${step} got no response from Google`, {
      failure: "network",
      cause: err,
    });
  } finally {
    ctx.timers.clearTimer(timer);
    ctx.signal?.removeEventListener("abort", onCallerAbort);
    if (onAbort) controller.signal.removeEventListener("abort", onAbort);
  }
}
