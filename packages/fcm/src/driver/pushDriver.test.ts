import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";

import { ConnectionError } from "../errors.js";
import { CHECKIN_RESPONSES } from "../push/fixtures/checkin.js";
import { LOGIN_REQUESTS } from "../push/fixtures/mcs.js";
import { REGISTER3_ALWAYS_ERROR, REGISTRATION } from "../push/fixtures/register.js";
import {
  concatBytes,
  dataMessage,
  loginResponse,
  SERVER_VERSION_BYTE,
} from "../push/fixtures/server-frames.js";
import type { HttpsRequest, HttpsRequestInit, HttpsResponse } from "../push/http.js";
import { PUSH_RECEIVER_IDENTITY } from "../push/fixtures/identity.js";
import { DEFAULT_IDENTITY } from "../push/identity.js";
import type { McsConnectOptions } from "../push/mcs-client.js";
import {
  createMcsDriver,
  samePushDevice,
  type AndroidFcmConfig,
  type DriverStatus,
  type McsDriverOptions,
  type RawPush,
} from "./pushDriver.js";

const config: AndroidFcmConfig = { ...REGISTRATION.config };

/** A fake Google answering each registration call with the captured replies. */
function fakeGoogle(register3Reply: string = REGISTRATION.replies.register3) {
  const requests: HttpsRequestInit[] = [];
  const answer = (body: string | Uint8Array): HttpsResponse => ({
    status: 200,
    headers: {},
    body: typeof body === "string" ? new TextEncoder().encode(body) : body,
  });
  const httpsRequest: HttpsRequest = async (req) => {
    requests.push(req);
    if (req.url.endsWith("/installations")) return answer(REGISTRATION.replies.installation);
    if (req.url.endsWith("/checkin")) {
      return answer(Buffer.from(CHECKIN_RESPONSES[REGISTRATION.replies.checkin].hex, "hex"));
    }
    return answer(register3Reply);
  };
  return { httpsRequest, requests };
}

const fixedRandom = (): Uint8Array =>
  new Uint8Array(Buffer.from(REGISTRATION.fidRandomBytesHex, "hex"));

afterEach(() => {
  vi.useRealTimers();
});

describe("createMcsDriver.register", () => {
  it("registers through fcm's own code", async () => {
    const google = fakeGoogle();
    const driver = createMcsDriver({ httpsRequest: google.httpsRequest, randomBytes: fixedRandom });

    const raw = await driver.register(config);

    // Exactly the shape push-receiver's AndroidFCM.register returned.
    expect(raw).toEqual(REGISTRATION.result);
    expect(google.requests.map((r) => new URL(r.url).pathname)).toEqual([
      REGISTRATION.installation.path,
      REGISTRATION.checkin.path,
      REGISTRATION.register3.path,
    ]);
  });

  it("passes a typed registration failure through unchanged, register3 code included", async () => {
    vi.useFakeTimers();
    const google = fakeGoogle(REGISTER3_ALWAYS_ERROR.reply);
    const driver = createMcsDriver({ httpsRequest: google.httpsRequest, randomBytes: fixedRandom });

    const outcome = driver.register(config).catch((err: unknown) => err);
    await vi.runAllTimersAsync();
    const err = await outcome;

    expect(err).toBeInstanceOf(ConnectionError);
    expect(err).toMatchObject({ failure: "refused", code: "PHONE_REGISTRATION_ERROR" });
  });

  it.each([
    ["the shipped identity by default", undefined, DEFAULT_IDENTITY],
    ["the identity it is given", PUSH_RECEIVER_IDENTITY, PUSH_RECEIVER_IDENTITY],
  ])("registers as %s", async (_, identity, expected) => {
    const google = fakeGoogle();
    const driver = createMcsDriver({
      httpsRequest: google.httpsRequest,
      randomBytes: fixedRandom,
      identity,
    });

    await driver.register(config);

    const [installation, checkin] = google.requests;
    expect(installation!.headers["User-Agent"]).toBe(expected.registration.userAgent);
    expect(Buffer.from(checkin!.body!).includes(expected.checkin.chromeVersion)).toBe(true);
  });

  it("wraps any other failure in a ConnectionError", async () => {
    const google = fakeGoogle();
    const boom = new TypeError("boom");
    const driver = createMcsDriver({
      httpsRequest: google.httpsRequest,
      randomBytes: () => {
        throw boom;
      },
    });

    const err = await driver.register(config).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err).toMatchObject({ message: "FCM/GCM device registration failed", cause: boom });
  });
});

/** A stand-in for the socket to Google: the test plays the server. */
class FakeSocket extends EventEmitter {
  readonly written: Uint8Array[] = [];
  destroyed = false;
  private versionSent = false;

  constructor(readonly options: McsConnectOptions) {
    super();
  }

  write(bytes: Uint8Array): boolean {
    this.written.push(new Uint8Array(bytes));
    return true;
  }

  destroy(): this {
    this.destroyed = true;
    return this;
  }

  open(): void {
    this.emit("connect");
  }

  send(...frames: Uint8Array[]): void {
    const parts = this.versionSent ? frames : [SERVER_VERSION_BYTE, ...frames];
    this.versionSent = true;
    this.emit("data", Buffer.from(concatBytes(parts)));
  }
}

const creds = {
  fcm: { token: "fcm-token-1" },
  gcm: {
    androidId: LOGIN_REQUESTS.noPersistentIds.androidId,
    securityToken: LOGIN_REQUESTS.noPersistentIds.securityToken,
  },
};

const NOW = Date.parse("2026-11-27T12:00:00Z");

/** A driver on fakes, recording every check-in, socket and callback. */
function makeListenHarness(overrides: McsDriverOptions = {}) {
  const checkins: HttpsRequestInit[] = [];
  const sockets: FakeSocket[] = [];
  const pushes: RawPush[] = [];
  const statuses: DriverStatus[] = [];
  const driver = createMcsDriver({
    httpsRequest: async (req) => {
      checkins.push(req);
      return {
        status: 200,
        headers: {},
        body: new Uint8Array(Buffer.from(CHECKIN_RESPONSES.ordinary.hex, "hex")),
      };
    },
    connect: (options) => {
      const socket = new FakeSocket(options);
      sockets.push(socket);
      return socket as unknown as Duplex;
    },
    now: () => Date.now(),
    random: () => 0.5,
    ...overrides,
  });
  const listen = (gcm: unknown = creds.gcm, ids: string[] = []) =>
    driver.listen(
      { fcm: creds.fcm, gcm },
      ids,
      (p) => pushes.push(p),
      (s) => statuses.push(s),
    );
  return { driver, listen, checkins, sockets, pushes, statuses };
}

describe("createMcsDriver.listen", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  it("settles without any network I/O and without calling back", async () => {
    const h = makeListenHarness();

    const connection = await h.listen();

    // Settled, yet nothing has touched the network or reported anything.
    expect(h.checkins).toHaveLength(0);
    expect(h.sockets).toHaveLength(0);
    expect(h.statuses).toHaveLength(0);
    expect(h.pushes).toHaveLength(0);

    // The loop was armed: it checks in and reports "connecting" afterwards.
    await vi.advanceTimersByTimeAsync(0);
    expect(h.checkins).toHaveLength(1);
    expect(h.statuses).toEqual([
      { state: "connecting", consecutiveFailures: 0, consecutiveRejections: 0 },
    ]);
    connection.destroy();
  });

  it("settles at once even when Google cannot be reached", async () => {
    const h = makeListenHarness({
      httpsRequest: () => new Promise<never>(() => {}),
    });

    let settled = false;
    const listening = h.listen().then((c) => {
      settled = true;
      return c;
    });
    await Promise.resolve();
    await Promise.resolve();

    expect(settled).toBe(true);
    (await listening).destroy();
  });

  it.each([
    ["no gcm blob", null],
    ["no ids", {}],
    ["a missing securityToken", { androidId: creds.gcm.androidId }],
    ["a non-decimal androidId", { androidId: "android-1", securityToken: "123" }],
    ["a numeric androidId", { androidId: 4_000_000_000, securityToken: "123" }],
    ["an androidId over 64 bits", { androidId: "18446744073709551616", securityToken: "1" }],
  ])("rejects with a credentials ConnectionError for %s, and runs nothing", async (_, gcm) => {
    const h = makeListenHarness();

    const err = await h.listen(gcm).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConnectionError);
    expect(err).toMatchObject({ failure: "credentials" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.checkins).toHaveLength(0);
    expect(h.sockets).toHaveLength(0);
    expect(h.statuses).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("accepts the snake_case spelling of the stored ids", async () => {
    const h = makeListenHarness();
    const connection = await h.listen({
      android_id: creds.gcm.androidId,
      security_token: creds.gcm.securityToken,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(h.checkins).toHaveLength(1);
    connection.destroy();
  });

  it.each([
    ["the shipped identity by default", undefined, DEFAULT_IDENTITY],
    ["the identity it is given", PUSH_RECEIVER_IDENTITY, PUSH_RECEIVER_IDENTITY],
  ])("checks in and logs in as %s", async (_, identity, expected) => {
    const other = expected === DEFAULT_IDENTITY ? PUSH_RECEIVER_IDENTITY : DEFAULT_IDENTITY;
    const h = makeListenHarness({ identity });
    const connection = await h.listen();
    await vi.advanceTimersByTimeAsync(0);

    const checkin = Buffer.from(h.checkins[0]!.body!);
    expect(checkin.includes(expected.checkin.chromeVersion)).toBe(true);
    expect(checkin.includes(other.checkin.chromeVersion)).toBe(false);

    h.sockets[0]!.open();
    const login = Buffer.concat(h.sockets[0]!.written);
    expect(login.includes(expected.login.id)).toBe(true);
    expect(login.includes(other.login.id)).toBe(false);
    connection.destroy();
  });

  it("delivers pushes with their timing, and reports the connection", async () => {
    const h = makeListenHarness();
    const connection = await h.listen();
    await vi.advanceTimersByTimeAsync(0);

    const socket = h.sockets[0]!;
    expect(socket.options).toMatchObject({ host: "mtalk.google.com", port: 5228 });
    socket.open();
    socket.send(loginResponse());
    expect(h.statuses.at(-1)).toEqual({
      state: "connected",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
      connectedAt: NOW,
      port: 5228,
    });

    const sentMs = BigInt(NOW - 3000);
    socket.send(
      dataMessage({
        persistentId: "p1",
        appData: [
          ["body", '{"type":"server"}'],
          ["from", "sender"],
        ],
        sent: sentMs,
        queued: 2,
      }),
    );

    expect(h.pushes).toEqual([
      {
        persistentId: "p1",
        notification: { data: { body: '{"type":"server"}', from: "sender" } },
        sentAt: Number(sentMs),
        queuedMs: 2000,
        receivedAt: NOW,
      },
    ]);
    connection.destroy();
  });

  it("never calls back after destroy(), even before the first attempt", async () => {
    const h = makeListenHarness();
    const connection = await h.listen();

    connection.destroy();
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(h.checkins).toHaveLength(0);
    expect(h.statuses).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("never calls back after destroy() on a live connection, and leaves no timer", async () => {
    const h = makeListenHarness();
    const connection = await h.listen();
    await vi.advanceTimersByTimeAsync(0);
    const socket = h.sockets[0]!;
    socket.open();
    socket.send(loginResponse());
    const statusesBefore = h.statuses.length;

    connection.destroy();
    connection.destroy();
    socket.send(dataMessage({ persistentId: "late" }));
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(socket.destroyed).toBe(true);
    expect(h.pushes).toHaveLength(0);
    expect(h.statuses).toHaveLength(statusesBefore);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reconnectNow() on a live connection opens a fresh one at once", async () => {
    const h = makeListenHarness();
    const connection = await h.listen();
    await vi.advanceTimersByTimeAsync(0);
    h.sockets[0]!.open();
    h.sockets[0]!.send(loginResponse());
    // A session younger than the minimum age is kept; this one is old enough.
    await vi.advanceTimersByTimeAsync(10_000);

    connection.reconnectNow();
    await vi.advanceTimersByTimeAsync(0);

    expect(h.sockets[0]!.destroyed).toBe(true);
    expect(h.checkins).toHaveLength(2);
    expect(h.sockets).toHaveLength(2);
    connection.destroy();
  });

  it("logs raw push arrivals with the app_data key names but not their values", async () => {
    const info = vi.fn();
    const h = makeListenHarness({
      log: { debug: vi.fn(), info, warn: vi.fn(), error: vi.fn() },
    });
    const connection = await h.listen();
    await vi.advanceTimersByTimeAsync(0);
    h.sockets[0]!.open();
    h.sockets[0]!.send(loginResponse());

    h.sockets[0]!.send(
      dataMessage({
        persistentId: "p1",
        appData: [
          ["body", '{"type":"server","playerToken":"SECRET"}'],
          ["from", "sender"],
        ],
      }),
    );

    expect(info).toHaveBeenCalledWith(
      { persistentId: "p1", appDataKeys: ["body", "from"] },
      "fcm: raw push received",
    );
    expect(JSON.stringify(info.mock.calls)).not.toContain("SECRET");
    connection.destroy();
  });
});

describe("createMcsDriver.testLogin", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  it("checks in, connects, logs in and closes, resolving on a good login", async () => {
    const h = makeListenHarness();
    let settled = false;
    const test = h.driver.testLogin(creds).then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(h.checkins).toHaveLength(1);
    const socket = h.sockets[0]!;
    socket.open();
    expect(settled).toBe(false);
    // A push in the same chunk as the login is never delivered: the test
    // connection closes at the login.
    socket.send(loginResponse(), dataMessage({ persistentId: "p1" }));
    await test;

    expect(socket.destroyed).toBe(true);
    expect(h.pushes).toHaveLength(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with a credentials ConnectionError when Google rejects the login, and does not retry", async () => {
    const h = makeListenHarness();
    const test = h.driver.testLogin(creds).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    h.sockets[0]!.open();
    h.sockets[0]!.send(loginResponse({ error: { code: 1, type: "auth" } }));

    const err = await test;
    expect(err).toBeInstanceOf(ConnectionError);
    expect(err).toMatchObject({ failure: "credentials" });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.checkins).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with a credentials ConnectionError when the check-in is refused with 401", async () => {
    const h = makeListenHarness({
      httpsRequest: async () => ({ status: 401, headers: {}, body: new Uint8Array() }),
    });
    const test = h.driver.testLogin(creds).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);

    expect(await test).toMatchObject({ failure: "credentials" });
    expect(h.sockets).toHaveLength(0);
  });

  it("rejects with a network ConnectionError when Google cannot be reached", async () => {
    const h = makeListenHarness({
      httpsRequest: async () => {
        throw new Error("ENOTFOUND");
      },
    });
    const test = h.driver.testLogin(creds).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);

    expect(await test).toMatchObject({ failure: "network" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects with a refused ConnectionError when the login gets no answer", async () => {
    const h = makeListenHarness();
    const test = h.driver.testLogin(creds).catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    h.sockets[0]!.open();
    await vi.advanceTimersByTimeAsync(30_000);

    expect(await test).toMatchObject({ failure: "refused" });
    expect(h.sockets[0]!.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("refuses unusable device ids at once, opening nothing", async () => {
    const h = makeListenHarness();
    const err = await h.driver.testLogin({ fcm: {}, gcm: {} }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ConnectionError);
    expect(err).toMatchObject({ failure: "credentials" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.checkins).toHaveLength(0);
  });
});

describe("samePushDevice", () => {
  it("compares only the androidId and securityToken, in either spelling", () => {
    const a = { gcm: { androidId: "1", securityToken: "2" }, fcm: { token: "x" } };
    expect(samePushDevice(a, { gcm: { android_id: "1", security_token: "2" } })).toBe(true);
    expect(samePushDevice(a, { gcm: { androidId: "1", securityToken: "2", extra: true } })).toBe(
      true,
    );
    expect(samePushDevice(a, { gcm: { androidId: "1", securityToken: "3" } })).toBe(false);
    expect(samePushDevice(a, { gcm: { androidId: "9", securityToken: "2" } })).toBe(false);
  });
});
