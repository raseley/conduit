import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConnectionError } from "../errors.js";
import type { Logger } from "../redact.js";
import { MAX_RETRY_AFTER_MS } from "./checkin.js";
import { CHECKIN_RESPONSES } from "./fixtures/checkin.js";
import { FORM_ENCODING, REGISTER3_ALWAYS_ERROR, REGISTRATION } from "./fixtures/register.js";
import {
  createNodeHttpsRequest,
  type HttpsRequest,
  type HttpsRequestInit,
  type HttpsResponse,
  type NodeRequestFn,
} from "./http.js";
import { LEGACY_IDENTITY, MODERN_IDENTITY, type PushIdentity } from "./identity.js";
import {
  encodeForm,
  generateFid,
  NETWORK_RETRY_DELAYS_MS,
  parseRegister3Reply,
  REGISTER3_RETRIES,
  REGISTER3_RETRY_DELAY_MS,
  REGISTER3_URL,
  registerDevice,
  REGISTRATION_MAX_RETRY_AFTER_MS,
  REGISTRATION_REQUEST_TIMEOUT_MS,
  type RegisterDeviceOptions,
} from "./register.js";

/**
 * The legacy identity, pinned here rather than imported, so the request
 * fixtures stay valid whichever profile `identity.ts` ships.
 */
const PINNED_LEGACY: PushIdentity = {
  name: "legacy",
  checkin: { deviceType: 3, chromePlatform: 2, chromeVersion: "63.0.3234.0", chromeChannel: 1 },
  login: { id: "chrome-63.0.3234.0", networkType: 1 },
  registration: {
    userAgent: "Dalvik/2.1.0 (Linux; U; Android 11; SM-A217F Build/RP1A.200720.012)",
    firebaseClient:
      "android-min-sdk/23 fire-core/20.0.0 device-name/a21snnxx device-brand/samsung device-model/a21s android-installer/com.android.vending fire-android/30 fire-installations/17.0.0 fire-fcm/22.0.0 android-platform/ kotlin/1.9.23 android-target-sdk/34",
    installationLogType: "3",
    register3LogType: "1",
    installationsSdkVersion: "a:17.0.0",
    fidEncoding: "base64",
    register3: {
      appVersion: "1",
      appVersionName: "1",
      osVersion: "29",
      clientLibrary: "fiid-21.1.1",
      gmsVersion: "220217001",
      targetSdk: "31",
    },
  },
};

const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, "hex"));
const text = (body: Uint8Array | undefined): string => Buffer.from(body ?? []).toString("utf8");
const fixedRandom = (): Uint8Array => fromHex(REGISTRATION.fidRandomBytesHex);

/** The secrets registration handles; none may appear in a log line. */
const SECRETS = [
  REGISTRATION.result.gcm.androidId,
  REGISTRATION.result.gcm.securityToken,
  REGISTRATION.result.fcm.token,
  REGISTRATION.installationAuthToken,
];

function reply(
  status: number,
  body: string | Uint8Array,
  headers: Record<string, string> = {},
): HttpsResponse {
  return {
    status,
    headers,
    body: typeof body === "string" ? new TextEncoder().encode(body) : body,
  };
}

const OK = {
  installation: () => reply(200, REGISTRATION.replies.installation),
  checkin: () => reply(200, fromHex(CHECKIN_RESPONSES[REGISTRATION.replies.checkin].hex)),
  register3: () => reply(200, REGISTRATION.replies.register3),
};

type Step = "installation" | "checkin" | "register3";
/** One answer: a response, an error to reject with, or "hang" (never settles). */
type Answer = HttpsResponse | Error | "hang";

/**
 * A fake Google: each step answers from its own list in order (the last entry
 * repeats), defaulting to the captured success replies. Records every request.
 */
function fakeGoogle(answers: Partial<Record<Step, Answer[]>> = {}) {
  const requests: (HttpsRequestInit & { step: Step; at: number })[] = [];
  const counts: Record<Step, number> = { installation: 0, checkin: 0, register3: 0 };
  const httpsRequest: HttpsRequest = (req) => {
    const step: Step = req.url.endsWith("/installations")
      ? "installation"
      : req.url.endsWith("/checkin")
        ? "checkin"
        : "register3";
    requests.push({ ...req, step, at: Date.now() });
    const list = answers[step];
    const index = counts[step]++;
    const answer = list ? list[Math.min(index, list.length - 1)]! : OK[step]();
    if (answer === "hang") return new Promise<never>(() => {});
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve(answer);
  };
  const of = (step: Step) => requests.filter((r) => r.step === step);
  return { httpsRequest, requests, of };
}

function recordingLogger() {
  const lines: { level: string; obj: unknown; msg?: string }[] = [];
  const at =
    (level: string) =>
    (obj: unknown, msg?: string): void => {
      lines.push({ level, obj, msg });
    };
  const logger: Logger = {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
  };
  return { logger, lines };
}

function options(
  httpsRequest: HttpsRequest,
  overrides: Partial<RegisterDeviceOptions> = {},
): RegisterDeviceOptions {
  return {
    httpsRequest,
    config: { ...REGISTRATION.config },
    identity: PINNED_LEGACY,
    randomBytes: fixedRandom,
    ...overrides,
  };
}

/** Run a registration to completion under fake timers; resolves with its outcome. */
async function run(opts: RegisterDeviceOptions): Promise<{ value?: unknown; error?: unknown }> {
  const outcome = registerDevice(opts).then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );
  await vi.runAllTimersAsync();
  return outcome;
}

const transportFailure = (): ConnectionError =>
  new ConnectionError("Request failed before a response arrived", { failure: "network" });

beforeEach(() => {
  vi.useFakeTimers({ now: 0 });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("registerDevice", () => {
  it("makes push-receiver's three calls and returns today's credential shape", async () => {
    const google = fakeGoogle();
    const { logger, lines } = recordingLogger();
    const { value, error } = await run(options(google.httpsRequest, { logger }));

    expect(error).toBeUndefined();
    expect(value).toEqual(REGISTRATION.result);
    expect(google.requests.map((r) => r.step)).toEqual(["installation", "checkin", "register3"]);

    const [installation, checkin, register3] = google.requests;
    const headersOf = (fixture: { headers: readonly (readonly [string, string])[] }) =>
      fixture.headers.filter(
        ([name]) => !["host", "content-length", "connection"].includes(name.toLowerCase()),
      );
    expect(installation!.method).toBe("POST");
    expect(new URL(installation!.url).pathname).toBe(REGISTRATION.installation.path);
    expect(new URL(installation!.url).host).toBe("firebaseinstallations.googleapis.com");
    expect(Object.entries(installation!.headers)).toEqual(headersOf(REGISTRATION.installation));
    expect(text(installation!.body)).toBe(REGISTRATION.installation.body);

    expect(Object.entries(checkin!.headers)).toEqual(headersOf(REGISTRATION.checkin));
    expect(Buffer.from(checkin!.body!).toString("hex")).toBe(REGISTRATION.checkin.bodyHex);

    expect(register3!.url).toBe(REGISTER3_URL);
    expect(new URL(register3!.url).pathname).toBe(REGISTRATION.register3.path);
    expect(Object.entries(register3!.headers)).toEqual(headersOf(REGISTRATION.register3));
    expect(text(register3!.body)).toBe(REGISTRATION.register3.body);

    // Every request carries a signal (its deadline).
    for (const req of google.requests) expect(req.signal).toBeInstanceOf(AbortSignal);

    // Lifecycle is logged; no secret ever is.
    expect(lines.some((l) => l.msg === "fcm: push device registered")).toBe(true);
    const logged = JSON.stringify(lines);
    for (const secret of SECRETS) expect(logged).not.toContain(secret);
  });

  it("retries register3 after Error=, 1 s later, then succeeds", async () => {
    const google = fakeGoogle({
      register3: [reply(200, "Error=PHONE_REGISTRATION_ERROR"), OK.register3()],
    });
    const { logger, lines } = recordingLogger();
    const { value } = await run(options(google.httpsRequest, { logger }));

    expect(value).toEqual(REGISTRATION.result);
    const tries = google.of("register3");
    expect(tries).toHaveLength(2);
    expect(tries[1]!.at - tries[0]!.at).toBe(REGISTER3_RETRY_DELAY_MS);
    expect(text(tries[1]!.body)).toBe(text(tries[0]!.body));
    expect(lines).toContainEqual(
      expect.objectContaining({
        level: "warn",
        obj: { code: "PHONE_REGISTRATION_ERROR", retry: 1, delayMs: 1_000 },
      }),
    );
  });

  it("gives up after Error= on all six tries, as push-receiver did, with the code", async () => {
    const google = fakeGoogle({ register3: [reply(200, REGISTER3_ALWAYS_ERROR.reply)] });
    const { logger, lines } = recordingLogger();
    const { error } = await run(options(google.httpsRequest, { logger }));

    expect(error).toBeInstanceOf(ConnectionError);
    expect(error).toMatchObject({ failure: "refused", code: "PHONE_REGISTRATION_ERROR" });
    const tries = google.of("register3");
    expect(tries).toHaveLength(REGISTER3_ALWAYS_ERROR.register3Tries);
    expect(tries).toHaveLength(REGISTER3_RETRIES + 1);
    // 1 s between each try.
    expect(tries.at(-1)!.at - tries[0]!.at).toBe(REGISTER3_RETRIES * REGISTER3_RETRY_DELAY_MS);
    expect(JSON.stringify(lines)).not.toContain(REGISTRATION.installationAuthToken);
  });

  it("a request with no answer times out after 15 s, and three of them fail typed", async () => {
    const google = fakeGoogle({ installation: ["hang"] });
    const { error } = await run(options(google.httpsRequest));

    expect(error).toBeInstanceOf(ConnectionError);
    expect(error).toMatchObject({ failure: "network" });
    expect((error as Error).message).toBe(
      "The Firebase installation got no response from Google in 3 attempts",
    );
    const attempts = google.of("installation");
    expect(attempts.map((r) => r.at)).toEqual([
      0,
      REGISTRATION_REQUEST_TIMEOUT_MS + NETWORK_RETRY_DELAYS_MS[0]!,
      2 * REGISTRATION_REQUEST_TIMEOUT_MS +
        NETWORK_RETRY_DELAYS_MS[0]! +
        NETWORK_RETRY_DELAYS_MS[1]!,
    ]);
    // The seam's own signal was aborted at each deadline.
    for (const req of attempts) expect(req.signal!.aborted).toBe(true);
    expect(google.of("checkin")).toHaveLength(0);
  });

  it("a timed-out register3 is tried again and can still succeed", async () => {
    const google = fakeGoogle({ register3: ["hang", OK.register3()] });
    const { value } = await run(options(google.httpsRequest));
    expect(value).toEqual(REGISTRATION.result);
    const tries = google.of("register3");
    expect(tries[1]!.at - tries[0]!.at).toBe(
      REGISTRATION_REQUEST_TIMEOUT_MS + NETWORK_RETRY_DELAYS_MS[0]!,
    );
  });

  it("a network error then success: retried 1 s later, logged with the delay", async () => {
    const google = fakeGoogle({ installation: [transportFailure(), OK.installation()] });
    const { logger, lines } = recordingLogger();
    const { value } = await run(options(google.httpsRequest, { logger }));

    expect(value).toEqual(REGISTRATION.result);
    const attempts = google.of("installation");
    expect(attempts).toHaveLength(2);
    expect(attempts[1]!.at - attempts[0]!.at).toBe(1_000);
    expect(lines).toContainEqual(
      expect.objectContaining({
        level: "info",
        obj: { step: "Firebase installation", attempt: 1, delayMs: 1_000 },
      }),
    );
  });

  it("network failures back off 1 s then 2 s, and the check-in is retried too", async () => {
    const google = fakeGoogle({ checkin: [transportFailure(), transportFailure(), OK.checkin()] });
    const { value } = await run(options(google.httpsRequest));
    expect(value).toEqual(REGISTRATION.result);
    const at = google.of("checkin").map((r) => r.at);
    expect([at[1]! - at[0]!, at[2]! - at[1]!]).toEqual([1_000, 2_000]);
  });

  it("a seam error with no failure kind is a network failure too", async () => {
    const google = fakeGoogle({ installation: [new Error("socket hang up"), OK.installation()] });
    const { value } = await run(options(google.httpsRequest));
    expect(value).toEqual(REGISTRATION.result);
    expect(google.of("installation")).toHaveLength(2);
  });

  it("a malformed check-in reply fails typed, before register3", async () => {
    const google = fakeGoogle({ checkin: [reply(200, fromHex("ff"))] });
    const { error } = await run(options(google.httpsRequest));
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error).toMatchObject({ failure: "refused" });
    expect(google.of("checkin")).toHaveLength(1);
    expect(google.of("register3")).toHaveLength(0);
  });

  it.each([
    ["no authToken", JSON.stringify({ fid: "x" })],
    ["authToken without a token", JSON.stringify({ authToken: {} })],
    ["a token that is not a string", JSON.stringify({ authToken: { token: 42 } })],
    ["an empty token", JSON.stringify({ authToken: { token: "" } })],
    ["null", "null"],
  ])("an installation reply with %s fails typed, not retried", async (_name, body) => {
    const google = fakeGoogle({ installation: [reply(200, body)] });
    const { error } = await run(options(google.httpsRequest));
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error).toMatchObject({ failure: "refused" });
    expect((error as Error).message).toBe("Firebase installation reply held no auth token");
    expect(google.requests).toHaveLength(1);
  });

  it("an installation reply that is not JSON fails typed, and the body is not in the error", async () => {
    const google = fakeGoogle({ installation: [reply(200, "<html>secret-ish</html>")] });
    const { error } = await run(options(google.httpsRequest));
    expect(error).toMatchObject({ failure: "refused" });
    expect((error as Error).message).not.toContain("secret-ish");
  });

  it.each([
    ["installation", 400],
    ["installation", 403],
    ["installation", 500],
    ["checkin", 500],
    ["register3", 401],
    ["register3", 500],
  ] as const)("a %s HTTP %i is refused at once, not retried", async (step, status) => {
    const google = fakeGoogle({ [step]: [reply(status, "")] });
    const { error } = await run(options(google.httpsRequest));
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error).toMatchObject({ failure: "refused" });
    expect((error as Error).message).toContain(`HTTP ${status}`);
    expect(google.of(step)).toHaveLength(1);
  });

  it("a check-in 401 is a credentials failure, not retried", async () => {
    const google = fakeGoogle({ checkin: [reply(401, "")] });
    const { error } = await run(options(google.httpsRequest));
    expect(error).toMatchObject({ failure: "credentials" });
    expect(google.of("checkin")).toHaveLength(1);
  });

  it("a Firebase installation HTTP 429 then success: retried 1 s later, logged with the status", async () => {
    const google = fakeGoogle({ installation: [reply(429, "busy-body"), OK.installation()] });
    const { logger, lines } = recordingLogger();
    const { value } = await run(options(google.httpsRequest, { logger }));

    expect(value).toEqual(REGISTRATION.result);
    const attempts = google.of("installation");
    expect(attempts).toHaveLength(2);
    expect(attempts[1]!.at - attempts[0]!.at).toBe(NETWORK_RETRY_DELAYS_MS[0]);
    expect(lines).toContainEqual(
      expect.objectContaining({
        level: "info",
        obj: { step: "Firebase installation", attempt: 1, delayMs: 1_000, status: 429 },
      }),
    );
    // The reply body is never logged.
    expect(JSON.stringify(lines)).not.toContain("busy-body");
  });

  it("a check-in HTTP 503 then success: retried, and registration completes", async () => {
    const google = fakeGoogle({ checkin: [reply(503, ""), OK.checkin()] });
    const { logger, lines } = recordingLogger();
    const { value } = await run(options(google.httpsRequest, { logger }));

    expect(value).toEqual(REGISTRATION.result);
    const at = google.of("checkin").map((r) => r.at);
    expect(at).toHaveLength(2);
    expect(at[1]! - at[0]!).toBe(1_000);
    expect(lines).toContainEqual(
      expect.objectContaining({
        level: "info",
        obj: { step: "check-in", attempt: 1, delayMs: 1_000, status: 503 },
      }),
    );
  });

  it("a register3 HTTP 503 then success: retried, and registration completes", async () => {
    const google = fakeGoogle({ register3: [reply(503, ""), OK.register3()] });
    const { value } = await run(options(google.httpsRequest));
    expect(value).toEqual(REGISTRATION.result);
    expect(google.of("register3")).toHaveLength(2);
  });

  it("HTTP 503 on all 3 attempts fails as refused, 1 s then 2 s apart", async () => {
    const google = fakeGoogle({ register3: [reply(503, "", { "retry-after": "0" })] });
    const { error } = await run(options(google.httpsRequest));

    expect(error).toBeInstanceOf(ConnectionError);
    expect(error).toMatchObject({ failure: "refused", retryAfterMs: 0 });
    expect((error as Error).message).toBe(
      "Google refused the register3 (HTTP 503) on all 3 attempts",
    );
    const at = google.of("register3").map((r) => r.at);
    expect(at).toHaveLength(3);
    expect([at[1]! - at[0]!, at[2]! - at[1]!]).toEqual([1_000, 2_000]);
  });

  it("network failures and 429/503 share one budget of 3 attempts", async () => {
    const google = fakeGoogle({
      installation: [transportFailure(), reply(429, ""), reply(503, ""), OK.installation()],
    });
    const { error } = await run(options(google.httpsRequest));
    expect(error).toMatchObject({ failure: "refused" });
    expect((error as Error).message).toContain("HTTP 503");
    expect(google.of("installation")).toHaveLength(3);
  });

  it.each([
    ["delay-seconds", "5", 5_000],
    ["an HTTP-date", "Thu, 01 Jan 1970 00:00:07 GMT", 7_000],
    ["shorter than the backoff", "0", 1_000],
    ["unreadable", "soon", 1_000],
  ])(
    "a Retry-After as %s is the least wait before the next attempt",
    async (_name, value, wait) => {
      const google = fakeGoogle({
        installation: [reply(429, "", { "retry-after": value }), OK.installation()],
      });
      const { value: device } = await run(options(google.httpsRequest));
      expect(device).toEqual(REGISTRATION.result);
      const attempts = google.of("installation");
      expect(attempts[1]!.at - attempts[0]!.at).toBe(wait);
    },
  );

  it("a check-in Retry-After is honoured, read against the injected clock", async () => {
    const google = fakeGoogle({
      checkin: [reply(503, "", { "retry-after": "Thu, 01 Jan 1970 00:01:00 GMT" }), OK.checkin()],
    });
    // The clock says 30 s past the epoch: 30 s are left of the requested minute.
    const { value } = await run(options(google.httpsRequest, { now: () => 30_000 }));
    expect(value).toEqual(REGISTRATION.result);
    const at = google.of("checkin").map((r) => r.at);
    expect(at[1]! - at[0]!).toBe(30_000);
  });

  it("a Retry-After of exactly the registration cap is waited out", async () => {
    const google = fakeGoogle({
      register3: [
        reply(429, "", { "retry-after": String(REGISTRATION_MAX_RETRY_AFTER_MS / 1000) }),
        OK.register3(),
      ],
    });
    const { logger, lines } = recordingLogger();
    const { value } = await run(options(google.httpsRequest, { logger }));
    expect(value).toEqual(REGISTRATION.result);
    const tries = google.of("register3");
    expect(tries[1]!.at - tries[0]!.at).toBe(REGISTRATION_MAX_RETRY_AFTER_MS);
    expect(lines).toContainEqual(
      expect.objectContaining({
        obj: {
          step: "register3",
          attempt: 1,
          delayMs: REGISTRATION_MAX_RETRY_AFTER_MS,
          status: 429,
        },
      }),
    );
  });

  // The wizard waits on registration and cannot cancel it: a long ask, such as
  // an hour (check-in's own cap, which a day is clamped to), must not hold it.
  it.each([
    ["Firebase installation", "installation", 429, "31", 31_000],
    ["check-in", "checkin", 503, "3600", MAX_RETRY_AFTER_MS],
    ["register3", "register3", 429, "86400", MAX_RETRY_AFTER_MS],
  ] as const)(
    "a %s Retry-After over the registration cap fails at once as refused",
    async (step, call, status, header, retryAfterMs) => {
      const google = fakeGoogle({ [call]: [reply(status, "", { "retry-after": header })] });
      const { error } = await run(options(google.httpsRequest));
      expect(error).toBeInstanceOf(ConnectionError);
      expect(error).toMatchObject({ failure: "refused", retryAfterMs });
      expect((error as Error).message).toBe(
        `Google refused the ${step} (HTTP ${status}) and asked to wait longer than registration waits`,
      );
      expect(google.of(call)).toHaveLength(1);
    },
  );

  it("an abort during a Retry-After wait stops it at once", async () => {
    const controller = new AbortController();
    const google = fakeGoogle({ installation: [reply(429, "", { "retry-after": "20" })] });
    const outcome = registerDevice(
      options(google.httpsRequest, { signal: controller.signal }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(10_000);
    expect(google.of("installation")).toHaveLength(1);
    controller.abort();
    const error = await outcome;
    expect(error).toBeInstanceOf(ConnectionError);
    expect((error as ConnectionError).failure).toBeUndefined();
    await vi.runAllTimersAsync();
    expect(google.of("installation")).toHaveLength(1);
  });

  it.each([
    ["two lines", "token=abc\nError=X"],
    ["a token with whitespace", "token=a b"],
    ["an empty token", "token="],
    ["something else", "Unexpected=1"],
    ["not UTF-8", fromHex("ff")],
  ])("a register3 reply of %s is refused, not retried", async (_name, body) => {
    const google = fakeGoogle({ register3: [reply(200, body)] });
    const { error } = await run(options(google.httpsRequest));
    expect(error).toBeInstanceOf(ConnectionError);
    expect(error).toMatchObject({ failure: "refused" });
    expect(google.of("register3")).toHaveLength(1);
  });

  it("an abort stops it with an error that carries no failure kind", async () => {
    const controller = new AbortController();
    const google = fakeGoogle({ installation: ["hang"] });
    const outcome = registerDevice(
      options(google.httpsRequest, { signal: controller.signal }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(10);
    controller.abort();
    const error = await outcome;
    expect(error).toBeInstanceOf(ConnectionError);
    expect((error as ConnectionError).failure).toBeUndefined();
    expect(google.requests).toHaveLength(1);
  });

  it("an abort during a retry wait stops it at once", async () => {
    const controller = new AbortController();
    const google = fakeGoogle({ register3: [reply(200, "Error=PHONE_REGISTRATION_ERROR")] });
    const outcome = registerDevice(
      options(google.httpsRequest, { signal: controller.signal }),
    ).then(
      () => undefined,
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(10);
    expect(google.of("register3")).toHaveLength(1);
    controller.abort();
    const error = await outcome;
    expect((error as ConnectionError).failure).toBeUndefined();
    await vi.runAllTimersAsync();
    expect(google.of("register3")).toHaveLength(1);
  });

  it("uses the identity it is given", async () => {
    const google = fakeGoogle();
    const other: PushIdentity = {
      ...PINNED_LEGACY,
      registration: { ...PINNED_LEGACY.registration, userAgent: "Test-Agent/1" },
    };
    await run(options(google.httpsRequest, { identity: other }));
    expect(google.requests[0]!.headers["User-Agent"]).toBe("Test-Agent/1");
  });

  it("defaults to the shipped identity", async () => {
    const google = fakeGoogle();
    await run(options(google.httpsRequest, { identity: undefined }));
    expect(google.requests[0]!.headers["User-Agent"]).toBe(LEGACY_IDENTITY.registration.userAgent);
  });

  it("registers under the modern profile, sending its values in the same requests", async () => {
    const google = fakeGoogle();
    const { value, error } = await run(options(google.httpsRequest, { identity: MODERN_IDENTITY }));

    expect(error).toBeUndefined();
    expect(value).toEqual(REGISTRATION.result);
    const [installation, checkin, register3] = google.requests;
    const modern = MODERN_IDENTITY.registration;

    expect(installation!.headers["User-Agent"]).toBe(modern.userAgent);
    expect(installation!.headers["x-firebase-client"]).toBe(modern.firebaseClient);
    const body = JSON.parse(text(installation!.body)) as { fid: string; sdkVersion: string };
    expect(body.sdkVersion).toBe("a:20.0.0");
    expect(body.fid).toBe(generateFid(fixedRandom, modern));
    expect(body.fid).toMatch(/^[A-Za-z0-9_-]{22}$/);

    expect(Buffer.from(checkin!.body!).includes(MODERN_IDENTITY.checkin.chromeVersion)).toBe(true);
    expect(Buffer.from(checkin!.body!).includes("63.0.3234.0")).toBe(false);

    const form = new URLSearchParams(text(register3!.body));
    expect(form.get("app_ver")).toBe(modern.register3.appVersion);
    expect(form.get("X-app_ver")).toBe(modern.register3.appVersion);
    expect(form.get("X-app_ver_name")).toBe("0.0.38");
    expect(form.get("X-osv")).toBe("37");
    expect(form.get("X-cliv")).toBe("fcm-26.0.2");
    expect(form.get("X-gmsv")).toBe("264632035");
    expect(form.get("target_ver")).toBe("36");
    expect(form.get("X-Firebase-Client")).toBe(modern.firebaseClient);
    expect(form.get("X-Firebase-Client-Log-Type")).toBe(modern.register3LogType);
    // What identifies Rust+ is the same under either profile.
    expect(form.get("app")).toBe(REGISTRATION.config.androidPackageName);
    expect(form.get("cert")).toBe(REGISTRATION.config.androidPackageCert);
    expect(form.get("sender")).toBe(REGISTRATION.config.gcmSenderId);
    expect(form.get("X-gms_app_id")).toBe(REGISTRATION.config.gmsAppId);
  });
});

describe("generateFid", () => {
  it("matches push-receiver's FID for the same random bytes", () => {
    expect(generateFid(fixedRandom, PINNED_LEGACY.registration)).toBe(REGISTRATION.fid);
  });

  it("is 23 characters of unpadded standard base64 with the 0111 header", () => {
    for (const first of [0x00, 0x0f, 0x80, 0xff]) {
      const bytes = new Uint8Array(17).fill(0xff);
      bytes[0] = first;
      const fid = generateFid(() => bytes, PINNED_LEGACY.registration);
      expect(fid).toHaveLength(23);
      expect(fid).toMatch(/^[A-Za-z0-9+/]{23}$/);
      const decoded = Buffer.from(fid, "base64");
      expect(decoded[0]! >> 4).toBe(0b0111);
      expect(decoded[0]! & 0x0f).toBe(first & 0x0f);
    }
  });

  it("asks for 17 bytes and leaves the caller's buffer untouched", () => {
    const bytes = new Uint8Array(17).fill(0xff);
    const sizes: number[] = [];
    generateFid((size) => {
      sizes.push(size);
      return bytes;
    }, PINNED_LEGACY.registration);
    expect(sizes).toEqual([17]);
    expect(bytes[0]).toBe(0xff);
  });

  describe("base64url, as the Firebase SDK writes it (the modern profile)", () => {
    const base64url = { ...PINNED_LEGACY.registration, fidEncoding: "base64url" } as const;

    it("is push-receiver's FID in the URL-safe alphabet, cut to 22 characters", () => {
      const legacy = generateFid(fixedRandom, PINNED_LEGACY.registration);
      const expected = legacy.replace(/\+/g, "-").replace(/\//g, "_").slice(0, 22);
      expect(generateFid(fixedRandom, base64url)).toBe(expected);
    });

    it("writes - and _ where standard base64 writes + and /", () => {
      // 0xfb 0xef 0xbe is "++++" in standard base64; 0xff 0xff 0xff is "////".
      const plus = Uint8Array.from({ length: 17 }, (_, i) => [0xfb, 0xef, 0xbe][i % 3]!);
      const slash = new Uint8Array(17).fill(0xff);
      // The first character carries the 0111 header, so it is always "c" to "f".
      expect(generateFid(() => plus, base64url)).toBe(`e${"-".repeat(21)}`);
      expect(generateFid(() => slash, base64url)).toBe(`f${"_".repeat(21)}`);
    });

    it("is 22 characters of unpadded base64url with the 0111 header", () => {
      for (const first of [0x00, 0x0f, 0x80, 0xff]) {
        const bytes = new Uint8Array(17).fill(0xab);
        bytes[0] = first;
        const fid = generateFid(() => bytes, base64url);
        expect(fid).toHaveLength(22);
        expect(fid).toMatch(/^[A-Za-z0-9_-]{22}$/);
        // 22 characters hold 132 bits: the first 16 bytes, then 4 bits of the 17th.
        const decoded = Buffer.from(fid, "base64url");
        expect(decoded[0]! >> 4).toBe(0b0111);
        expect(decoded[0]! & 0x0f).toBe(first & 0x0f);
        expect([...decoded.subarray(1, 16)]).toEqual(new Array(15).fill(0xab));
      }
    });
  });
});

describe("encodeForm", () => {
  it("encodes exactly as the request library did", () => {
    expect(encodeForm(Object.entries(FORM_ENCODING.fields))).toBe(FORM_ENCODING.encoded);
  });

  it("writes * as %2A and a space as %20, unlike URLSearchParams", () => {
    expect(encodeForm([["X-scope", "*"]])).toBe("X-scope=%2A");
    expect(encodeForm([["a", "b c"]])).toBe("a=b%20c");
  });
});

describe("parseRegister3Reply", () => {
  it.each([
    ["token=abc:APA91b_-.x", { token: "abc:APA91b_-.x" }],
    ["token=abc\n", { token: "abc" }],
    ["Error=PHONE_REGISTRATION_ERROR", { code: "PHONE_REGISTRATION_ERROR" }],
    ["Error=TOO_MANY_REGISTRATIONS\n", { code: "TOO_MANY_REGISTRATIONS" }],
  ])("%j", (input, expected) => {
    expect(parseRegister3Reply(input)).toEqual(expected);
  });

  it.each([
    "",
    "token=",
    "token=a=b",
    "token=a&b=c",
    " token=abc",
    "token=abc\n\n",
    "Error=",
    "Error=has space",
    `Error=${"A".repeat(65)}`,
    "error=LOWER_KEY",
    "Something Error=X",
  ])("rejects %j", (input) => {
    expect(parseRegister3Reply(input)).toBeUndefined();
  });
});

/**
 * A local TCP server on 127.0.0.1 that records each raw request and answers by
 * path with the captured replies. Nothing leaves the machine.
 */
async function loopbackGoogle() {
  const requests: Buffer[] = [];
  const sockets = new Set<net.Socket>();
  const answerFor = (path: string): { type: string; body: Buffer } => {
    if (path.endsWith("/installations")) {
      return { type: "application/json", body: Buffer.from(REGISTRATION.replies.installation) };
    }
    if (path === "/checkin") {
      return {
        type: "application/x-protobuf",
        body: Buffer.from(CHECKIN_RESPONSES[REGISTRATION.replies.checkin].hex, "hex"),
      };
    }
    return { type: "text/plain", body: Buffer.from(REGISTRATION.replies.register3) };
  };
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let received = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      received = Buffer.concat([received, chunk]);
      const headEnd = received.indexOf("\r\n\r\n");
      if (headEnd === -1) return;
      const head = received.subarray(0, headEnd).toString("latin1");
      const length = Number(/\r\ncontent-length: *([0-9]+)/i.exec(head)?.[1] ?? 0);
      if (received.byteLength < headEnd + 4 + length) return;
      requests.push(received.subarray(0, headEnd + 4 + length));
      received = received.subarray(headEnd + 4 + length);
      const path = head.split(" ")[1] ?? "";
      const answer = answerFor(path);
      socket.write(
        `HTTP/1.1 200 OK\r\nContent-Type: ${answer.type}\r\n` +
          `Content-Length: ${answer.body.byteLength}\r\n\r\n`,
      );
      socket.write(answer.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  // The module's request options, sent over plain HTTP to the local server.
  const request: NodeRequestFn = (options, callback) =>
    http.request({ ...options, protocol: "http:", hostname: "127.0.0.1", port }, callback);
  return {
    requests,
    httpsRequest: createNodeHttpsRequest({ request }),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function parseRaw(raw: Buffer): { lines: string[]; body: Buffer } {
  const headEnd = raw.indexOf("\r\n\r\n");
  return {
    lines: raw.subarray(0, headEnd).toString("latin1").split("\r\n"),
    body: raw.subarray(headEnd + 4),
  };
}

describe("what Node actually writes (loopback)", () => {
  it("each of the three calls matches push-receiver's raw request line, headers and body", async () => {
    vi.useRealTimers();
    const server = await loopbackGoogle();
    try {
      const device = await registerDevice({
        httpsRequest: server.httpsRequest,
        config: { ...REGISTRATION.config },
        identity: PINNED_LEGACY,
        randomBytes: fixedRandom,
      });
      expect(device).toEqual(REGISTRATION.result);
      expect(server.requests).toHaveLength(3);
      const fixtures = [REGISTRATION.installation, REGISTRATION.checkin, REGISTRATION.register3];
      server.requests.forEach((raw, i) => {
        const fixture = fixtures[i]!;
        const { lines, body } = parseRaw(raw);
        expect(lines).toEqual([
          `${fixture.method} ${fixture.path} HTTP/1.1`,
          ...fixture.headers.map(([name, value]) => `${name}: ${value}`),
        ]);
        if ("bodyHex" in fixture) expect(body.toString("hex")).toBe(fixture.bodyHex);
        else expect(body.toString("utf8")).toBe(fixture.body);
      });
      // Spelled out once, so a fixture change cannot hide a header change.
      expect(
        parseRaw(server.requests[0]!)
          .lines.slice(1)
          .map((l) => l.split(":")[0]),
      ).toEqual([
        "Accept",
        "Content-Type",
        "X-Android-Package",
        "X-Android-Cert",
        "x-firebase-client",
        "x-firebase-client-log-type",
        "x-goog-api-key",
        "User-Agent",
        "host",
        "content-length",
        "Connection",
      ]);
      expect(
        parseRaw(server.requests[2]!)
          .lines.slice(1)
          .map((l) => l.split(":")[0]),
      ).toEqual(["Authorization", "Content-Type", "host", "content-length", "Connection"]);
    } finally {
      await server.close();
    }
  });
});
