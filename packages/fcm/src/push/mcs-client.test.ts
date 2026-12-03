import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ConnectionError } from "../errors.js";
import type { Logger } from "../redact.js";
import { CHECKIN_URL, MAX_RETRY_AFTER_MS } from "./checkin.js";
import { CHECKIN_RESPONSES } from "./fixtures/checkin.js";
import { LOGIN_REQUESTS } from "./fixtures/mcs.js";
import {
  closeFrame,
  concatBytes,
  dataMessage,
  heartbeatAck,
  heartbeatPing,
  iqStanza,
  loginPersistentIds,
  loginResponse,
  rawFrame,
  SERVER_VERSION_BYTE,
  streamError,
} from "./fixtures/server-frames.js";
import { createFramer, type Frame } from "./framer.js";
import type { HttpsRequest, HttpsRequestInit, HttpsResponse } from "./http.js";
import { PUSH_RECEIVER_IDENTITY } from "./fixtures/identity.js";
import type { PushIdentity } from "./identity.js";
import {
  checkDeviceCredentials,
  DEFAULT_MCS_TIMING,
  MAX_SESSION_PERSISTENT_IDS,
  MCS_HOST,
  McsClient,
  plausibleSentAt,
  type McsClientOptions,
  type McsConnectOptions,
} from "./mcs-client.js";
import { decodeHeartbeatAck, decodeHeartbeatPing, McsTag } from "./messages.js";
import type { McsStatus, RawPush } from "./types.js";

const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, "hex"));
const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * Move the wall clock without running any timer, as a sleep does: the clock
 * jumps across it while every timer stays where it was.
 */
function wallClockJump(ms: number): void {
  vi.setSystemTime(Date.now() + ms);
}

/** A DataMessageStanza that does not decode: an app_data entry with a key and no value. */
const UNDECODABLE_APP_DATA = Uint8Array.of(0x3a, 0x03, 0x0a, 0x01, 0x6b);

/** Pinned here so the login fixtures stay valid whatever identity ships. */
const PINNED_LEGACY: PushIdentity = {
  checkin: { deviceType: 3, chromePlatform: 2, chromeVersion: "63.0.3234.0", chromeChannel: 1 },
  login: { id: "chrome-63.0.3234.0", networkType: 1 },
  registration: PUSH_RECEIVER_IDENTITY.registration,
};

const CREDENTIALS = {
  androidId: LOGIN_REQUESTS.noPersistentIds.androidId,
  securityToken: LOGIN_REQUESTS.noPersistentIds.securityToken,
};

/** A stand-in for the socket: records writes, and the test plays the server. */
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

  /** The TCP connection opens. */
  open(): void {
    this.emit("connect");
  }

  /** The server sends bytes, prefixed by its version byte the first time. */
  send(...frames: Uint8Array[]): void {
    const parts = this.versionSent ? frames : [SERVER_VERSION_BYTE, ...frames];
    this.versionSent = true;
    this.emit("data", Buffer.from(concatBytes(parts)));
  }

  /** Every frame the client has written, the login first. */
  frames(): Frame[] {
    return createFramer().push(concatBytes(this.written));
  }

  framesWithTag(tag: number): Frame[] {
    return this.frames().filter((f) => f.tag === tag);
  }
}

interface LogLine {
  level: "debug" | "info" | "warn" | "error";
  obj: unknown;
  msg?: string;
}

function okCheckin(): HttpsResponse {
  return { status: 200, headers: {}, body: fromHex(CHECKIN_RESPONSES.ordinary.hex) };
}

function makeHarness(overrides: Partial<McsClientOptions> = {}) {
  const sockets: FakeSocket[] = [];
  const statuses: McsStatus[] = [];
  const pushes: RawPush[] = [];
  const logs: LogLine[] = [];
  const checkins: HttpsRequestInit[] = [];
  /** Answers each check-in; replace to script failures. */
  let checkinReply: (req: HttpsRequestInit) => Promise<HttpsResponse> = async () => okCheckin();
  const httpsRequest: HttpsRequest = (req) => {
    checkins.push(req);
    return checkinReply(req);
  };
  const log: Logger = {
    debug: (obj, msg) => logs.push({ level: "debug", obj, msg }),
    info: (obj, msg) => logs.push({ level: "info", obj, msg }),
    warn: (obj, msg) => logs.push({ level: "warn", obj, msg }),
    error: (obj, msg) => logs.push({ level: "error", obj, msg }),
  };
  const client = new McsClient({
    credentials: CREDENTIALS,
    persistentIds: [],
    onPush: (p) => pushes.push(p),
    onStatus: (s) => statuses.push(s),
    httpsRequest,
    connect: (options) => {
      const socket = new FakeSocket(options);
      sockets.push(socket);
      return socket as unknown as Duplex;
    },
    // 0.5 means no spread, so every wait is exact.
    random: () => 0.5,
    log,
    identity: PINNED_LEGACY,
    ...overrides,
  });
  const lastSocket = (): FakeSocket => {
    const socket = sockets.at(-1);
    if (!socket) throw new Error("no socket yet");
    return socket;
  };
  return {
    client,
    sockets,
    statuses,
    pushes,
    logs,
    checkins,
    lastSocket,
    lastStatus: (): McsStatus | undefined => statuses.at(-1),
    setCheckin(reply: (req: HttpsRequestInit) => Promise<HttpsResponse>): void {
      checkinReply = reply;
    },
    /** Let promises and due timers run. */
    async tick(ms = 0): Promise<void> {
      await vi.advanceTimersByTimeAsync(ms);
    },
    /** Start and run up to a connected, logged-in session. */
    async online(response: Uint8Array = loginResponse()): Promise<FakeSocket> {
      if (client.state === "idle") client.start();
      await vi.advanceTimersByTimeAsync(0);
      const socket = lastSocket();
      socket.open();
      socket.send(response);
      expect(client.state).toBe("online");
      return socket;
    },
    logsMatching(re: RegExp): LogLine[] {
      return logs.filter((l) => l.msg !== undefined && re.test(l.msg));
    },
  };
}

const networkError = async (): Promise<HttpsResponse> => {
  throw new ConnectionError("no route", { failure: "network" });
};
const status =
  (code: number, headers: Record<string, string> = {}) =>
  async () => ({
    status: code,
    headers,
    body: new Uint8Array(0),
  });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-27T12:00:00Z"));
});

afterEach(() => {
  vi.useRealTimers();
});

describe("credentials and the listen() contract", () => {
  it.each([
    ["a missing androidId", { androidId: undefined, securityToken: "1" }],
    ["a non-decimal androidId", { androidId: "12ab", securityToken: "1" }],
    ["a zero securityToken", { androidId: "1", securityToken: "0" }],
    ["an androidId over 64 bits", { androidId: "18446744073709551616", securityToken: "1" }],
    ["a numeric securityToken", { androidId: "1", securityToken: 5 }],
  ])("rejects %s with a credentials ConnectionError, opening nothing", (_label, creds) => {
    const connect = vi.fn();
    const httpsRequest = vi.fn();
    let thrown: unknown;
    try {
      new McsClient({
        credentials: creds as never,
        persistentIds: [],
        onPush: () => {},
        onStatus: () => {},
        httpsRequest,
        connect,
      });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConnectionError);
    expect((thrown as ConnectionError).failure).toBe("credentials");
    expect(vi.getTimerCount()).toBe(0);
    expect(connect).not.toHaveBeenCalled();
    expect(httpsRequest).not.toHaveBeenCalled();
  });

  it("accepts the largest 64-bit ids", () => {
    expect(checkDeviceCredentials("18446744073709551615", "1")).toEqual({
      androidId: "18446744073709551615",
      securityToken: "1",
    });
  });

  it("calls back nothing until start() has returned and a macrotask has passed", async () => {
    const h = makeHarness();
    h.client.start();
    expect(h.statuses).toEqual([]);
    expect(h.checkins).toEqual([]);
    await Promise.resolve();
    expect(h.statuses).toEqual([]);
    await h.tick();
    expect(h.statuses).toEqual([
      { state: "connecting", consecutiveFailures: 0, consecutiveRejections: 0 },
    ]);
    expect(h.checkins).toHaveLength(1);
  });

  it("start() twice arms one loop", async () => {
    const h = makeHarness();
    h.client.start();
    h.client.start();
    await h.tick();
    expect(h.checkins).toHaveLength(1);
  });
});

describe("one attempt", () => {
  it("checks in with the stored ids, connects to 5228 and logs in", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    expect(h.client.state).toBe("connecting");
    expect(h.checkins[0]?.url).toBe(CHECKIN_URL);
    expect(h.checkins[0]?.signal).toBeInstanceOf(AbortSignal);

    const socket = h.lastSocket();
    expect(socket.options).toEqual({
      host: MCS_HOST,
      port: 5228,
      servername: MCS_HOST,
      timeoutMs: 10_000,
    });
    socket.open();
    expect(h.client.state).toBe("logging-in");
    // The version byte and the LoginRequest, byte for byte as push-receiver sends them.
    expect(toHex(concatBytes(socket.written))).toBe(LOGIN_REQUESTS.noPersistentIds.frameHex);

    socket.send(loginResponse());
    expect(h.client.state).toBe("online");
    expect(h.lastStatus()).toEqual({
      state: "connected",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
      connectedAt: Date.now(),
      port: 5228,
    });
  });

  it("logs the attempt, the port and the server's heartbeat interval at info", async () => {
    const h = makeHarness();
    await h.online(loginResponse({ heartbeatIntervalMs: 120_000 }));
    expect(h.logsMatching(/attempt$/)[0]).toMatchObject({ level: "info", obj: { attempt: 1 } });
    expect(h.logsMatching(/connected on port 5228/)[0]?.level).toBe("info");
    expect(h.logsMatching(/online/)[0]).toMatchObject({
      level: "info",
      obj: { port: 5228, serverHeartbeatMs: 120_000, heartbeatMs: 120_000 },
    });
  });

  it("never logs the device's ids or token", async () => {
    const h = makeHarness();
    const socket = await h.online();
    socket.send(dataMessage({ persistentId: "p1", appData: [["body", "secret-payload"]] }));
    socket.emit("close");
    await h.tick(10 * MINUTE);
    const text = JSON.stringify(h.logs);
    expect(text).not.toContain(CREDENTIALS.androidId);
    expect(text).not.toContain(CREDENTIALS.securityToken);
    expect(text).not.toContain("secret-payload");
  });

  it("fails a login that gets no response within 30 s, on the slow speed", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    h.lastSocket().open();
    await h.tick(29_999);
    expect(h.client.state).toBe("logging-in");
    await h.tick(1);
    expect(h.client.state).toBe("backoff");
    expect(h.lastSocket().destroyed).toBe(true);
    expect(h.lastStatus()).toMatchObject({ consecutiveFailures: 1, lastFailure: "refused" });
    await h.tick(4_999);
    expect(h.checkins).toHaveLength(1);
    await h.tick(1);
    expect(h.checkins).toHaveLength(2);
  });

  it("counts a socket that closes before the login response as refused", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    h.lastSocket().open();
    h.lastSocket().emit("close");
    expect(h.client.state).toBe("backoff");
    expect(h.lastStatus()).toMatchObject({ lastFailure: "refused" });
  });

  it("treats a LoginResponse error with code 0 as a successful login, as Chromium does", async () => {
    const h = makeHarness();
    await h.online(loginResponse({ error: { code: 0 } }));
    expect(h.lastStatus()).toMatchObject({
      state: "connected",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
    });
  });

  it("treats a LoginResponse error as rejected credentials", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    h.lastSocket().open();
    h.lastSocket().send(loginResponse({ error: { code: 401, type: "made-up" } }));
    expect(h.client.state).toBe("backoff");
    expect(h.lastStatus()).toMatchObject({
      state: "connecting",
      consecutiveFailures: 1,
      consecutiveRejections: 1,
      lastFailure: "credentials",
    });
  });
});

describe("port fallback", () => {
  it("tries 443 with the normal timeout when 5228 errors", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    h.lastSocket().emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    expect(h.sockets[0]?.destroyed).toBe(true);
    expect(h.lastSocket().options).toMatchObject({ port: 443, timeoutMs: 15_000 });
    h.lastSocket().open();
    h.lastSocket().send(loginResponse());
    expect(h.lastStatus()).toMatchObject({ state: "connected", port: 443 });
    expect(h.logsMatching(/connected on port 443/)[0]?.level).toBe("info");
  });

  it("tries 443 when 5228 has not connected within 10 s", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    await h.tick(9_999);
    expect(h.sockets).toHaveLength(1);
    await h.tick(1);
    expect(h.sockets[0]?.destroyed).toBe(true);
    expect(h.lastSocket().options.port).toBe(443);
  });

  it("fails the attempt on the slow speed when 443 fails too, and starts at 5228 next time", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    h.lastSocket().emit("close");
    await h.tick(15_000);
    expect(h.sockets.map((s) => s.options.port)).toEqual([5228, 443]);
    expect(h.client.state).toBe("backoff");
    expect(h.lastStatus()).toMatchObject({ lastFailure: "refused", consecutiveFailures: 1 });
    await h.tick(5_000);
    expect(h.checkins).toHaveLength(2);
    expect(h.lastSocket().options.port).toBe(5228);
  });

  it("treats a connect seam that throws as a failed connect", async () => {
    let calls = 0;
    const h = makeHarness({
      connect: () => {
        calls++;
        throw new Error("no sockets today");
      },
    });
    h.client.start();
    await h.tick();
    expect(calls).toBe(2);
    expect(h.client.state).toBe("backoff");
  });
});

describe("heartbeats", () => {
  it("pings every 5 minutes with the frame count, and an ack keeps the connection", async () => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(5 * MINUTE - 1);
    expect(socket.framesWithTag(McsTag.HeartbeatPing)).toHaveLength(0);
    await h.tick(1);
    const pings = socket.framesWithTag(McsTag.HeartbeatPing);
    expect(pings).toHaveLength(1);
    // The login response is frame 1, and nothing else has arrived.
    expect(decodeHeartbeatPing(pings[0]!.payload).lastStreamIdReceived).toBe(1);

    await h.tick(59 * SECOND);
    socket.send(heartbeatAck());
    await h.tick(2 * MINUTE);
    expect(socket.destroyed).toBe(false);
    expect(h.client.state).toBe("online");
  });

  it("rebuilds the connection at once when nothing arrives within a minute of a ping", async () => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(5 * MINUTE);
    await h.tick(MINUTE - 1);
    expect(socket.destroyed).toBe(false);
    await h.tick(1);
    expect(socket.destroyed).toBe(true);
    expect(h.logsMatching(/heartbeat timeout/)[0]?.level).toBe("info");
    // Immediately: a new check-in without any backoff wait, and no failure counted.
    await h.tick();
    expect(h.checkins).toHaveLength(2);
    expect(h.lastStatus()).toEqual({
      state: "connecting",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
    });
  });

  it("counts any frame as proof of life and restarts the interval", async () => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(4 * MINUTE);
    socket.send(iqStanza());
    await h.tick(4 * MINUTE);
    expect(socket.framesWithTag(McsTag.HeartbeatPing)).toHaveLength(0);
    await h.tick(MINUTE);
    expect(socket.framesWithTag(McsTag.HeartbeatPing)).toHaveLength(1);
    // A push answers the ping as well as an ack would.
    await h.tick(30 * SECOND);
    socket.send(dataMessage({ persistentId: "p1" }));
    await h.tick(MINUTE);
    expect(socket.destroyed).toBe(false);
  });

  it("answers Google's ping at once with the frame count", async () => {
    const h = makeHarness();
    const socket = await h.online();
    socket.send(dataMessage({ persistentId: "p1" }), heartbeatPing());
    const acks = socket.framesWithTag(McsTag.HeartbeatAck);
    expect(acks).toHaveLength(1);
    // Login response 1, push 2, ping 3.
    expect(decodeHeartbeatAck(acks[0]!.payload).lastStreamIdReceived).toBe(3);
  });

  it("restarts the frame count on every connection", async () => {
    const h = makeHarness();
    const first = await h.online();
    first.send(iqStanza(), iqStanza());
    first.emit("close");
    await h.tick(5 * SECOND);
    const second = h.lastSocket();
    second.open();
    second.send(loginResponse(), heartbeatPing());
    const ack = second.framesWithTag(McsTag.HeartbeatAck)[0]!;
    expect(decodeHeartbeatAck(ack.payload).lastStreamIdReceived).toBe(2);
  });

  it.each([
    [120_000, 120_000],
    [60_000, 60_000],
    [300_000, 300_000],
    [59_999, 300_000],
    [600_000, 300_000],
    [0, 300_000],
    [-5, 300_000],
  ])("with a server interval of %i ms, pings every %i ms", async (server, used) => {
    const h = makeHarness();
    const socket = await h.online(loginResponse({ heartbeatIntervalMs: server }));
    await h.tick(used - 1);
    expect(socket.framesWithTag(McsTag.HeartbeatPing)).toHaveLength(0);
    await h.tick(1);
    expect(socket.framesWithTag(McsTag.HeartbeatPing)).toHaveLength(1);
    expect(h.logsMatching(/online/)[0]?.obj).toMatchObject({
      serverHeartbeatMs: server,
      heartbeatMs: used,
    });
  });

  it("logs that the server sent no interval", async () => {
    const h = makeHarness();
    await h.online();
    expect(h.logsMatching(/online/)[0]?.obj).toMatchObject({
      serverHeartbeatMs: null,
      heartbeatMs: DEFAULT_MCS_TIMING.heartbeatIntervalMs,
    });
  });
});

describe("backoff", () => {
  /** The waits between check-ins, measured by stepping the clock. */
  async function waits(h: ReturnType<typeof makeHarness>, count: number): Promise<number[]> {
    const out: number[] = [];
    h.client.start();
    await h.tick();
    for (let i = 0; i < count; i++) {
      const before = h.checkins.length;
      let waited = 0;
      while (h.checkins.length === before) {
        await h.tick(100);
        waited += 100;
      }
      out.push(waited);
    }
    return out;
  }

  it("retries fast when Google never answered: 1 s doubling to 30 s", async () => {
    const h = makeHarness();
    h.setCheckin(networkError);
    expect(await waits(h, 8)).toEqual([1, 2, 4, 8, 16, 30, 30, 30].map((s) => s * SECOND));
    expect(h.lastStatus()).toMatchObject({ lastFailure: "network", consecutiveFailures: 9 });
  });

  it("counts a check-in that times out as no answer", async () => {
    const h = makeHarness();
    h.setCheckin(() => new Promise(() => {}));
    h.client.start();
    await h.tick();
    await h.tick(15_000);
    expect(h.lastStatus()).toMatchObject({ lastFailure: "network" });
    await h.tick(1_000);
    expect(h.checkins).toHaveLength(2);
  });

  it("retries slowly when Google answered: 5 s doubling to 10 min", async () => {
    const h = makeHarness();
    h.setCheckin(status(500));
    expect(await waits(h, 9)).toEqual(
      [5, 10, 20, 40, 80, 160, 320, 600, 600].map((s) => s * SECOND),
    );
    expect(h.lastStatus()).toMatchObject({ lastFailure: "refused" });
  });

  it("spreads each wait by up to ±30%", async () => {
    const low = makeHarness({ random: () => 0 });
    low.setCheckin(networkError);
    expect(await waits(low, 2)).toEqual([700, 1400]);
    const high = makeHarness({ random: () => 0.9999999 });
    high.setCheckin(status(500));
    expect(await waits(high, 1)).toEqual([6_500]);
  });

  it("starts the slow speed at its first step after a run of fast failures", async () => {
    const h = makeHarness();
    const replies = [networkError, networkError, networkError, status(500), networkError];
    h.setCheckin(() => (replies.shift() ?? networkError)());
    // The fast step carries on where it was after the slow failure.
    expect(await waits(h, 5)).toEqual([1, 2, 4, 5, 8].map((s) => s * SECOND));
    expect(h.lastStatus()).toMatchObject({ consecutiveFailures: 6 });
  });

  it("keeps a step per speed, so interleaved failures climb each one's own, the slow one to its cap", async () => {
    const h = makeHarness();
    let n = 0;
    h.setCheckin(() => (n++ % 2 === 0 ? networkError() : status(500)()));
    expect(await waits(h, 18)).toEqual(
      [1, 5, 2, 10, 4, 20, 8, 40, 16, 80, 30, 160, 30, 320, 30, 600, 30, 600].map(
        (s) => s * SECOND,
      ),
    );
  });

  it("resets both speeds' steps when a session that held ends", async () => {
    const h = makeHarness();
    let n = 0;
    h.setCheckin(() => (n++ % 2 === 0 ? networkError() : status(500)()));
    // Both speeds two steps in: the fifth check-in failed fast and waits 4 s.
    expect(await waits(h, 4)).toEqual([1, 5, 2, 10].map((s) => s * SECOND));
    h.setCheckin(async () => okCheckin());
    await h.tick(4 * SECOND);
    const socket = await h.online();
    await h.tick(10 * SECOND);
    const replies = [networkError, status(500)];
    h.setCheckin(() => (replies.shift() ?? networkError)());
    socket.emit("close");
    expect(await waits(h, 2)).toEqual([1, 5].map((s) => s * SECOND));
  });

  it("judges a session the stable timer marked as held, even after the clock steps back", async () => {
    const h = makeHarness();
    h.setCheckin(status(500));
    h.client.start();
    await h.tick();
    h.setCheckin(async () => okCheckin());
    await h.tick(5 * SECOND);
    const socket = await h.online();
    await h.tick(10 * SECOND);
    // The wall clock steps back an hour (a time sync) during the session.
    vi.setSystemTime(Date.now() - HOUR);
    socket.emit("close");
    // Held: a fresh attempt at once, with no failure counted.
    expect(h.client.state).toBe("checking-in");
    await h.tick();
    expect(h.checkins).toHaveLength(3);
    expect(h.lastStatus()).toEqual({
      state: "connecting",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
    });
  });

  it("honours Retry-After on a 429 or 503 as a minimum wait", async () => {
    const h = makeHarness();
    h.setCheckin(status(503, { "retry-after": "120" }));
    expect(await waits(h, 1)).toEqual([120 * SECOND]);
  });

  it("does not shorten a longer backoff to Retry-After", async () => {
    const h = makeHarness();
    h.setCheckin(status(429, { "retry-after": "1" }));
    expect(await waits(h, 1)).toEqual([5 * SECOND]);
  });

  it("clamps Retry-After to an hour", async () => {
    const h = makeHarness();
    h.setCheckin(status(503, { "retry-after": String(5 * 60 * 60) }));
    h.client.start();
    await h.tick();
    await h.tick(MAX_RETRY_AFTER_MS - 1);
    expect(h.checkins).toHaveLength(1);
    await h.tick(1);
    expect(h.checkins).toHaveLength(2);
  });

  it("logs each retry, and sends retries after the first five at the fast cap to debug", async () => {
    const h = makeHarness();
    h.setCheckin(networkError);
    await waits(h, 12);
    const retries = h.logsMatching(/retrying in/);
    expect(retries[0]).toMatchObject({
      level: "info",
      obj: { attempt: 1, nextAttempt: 2, delayMs: 1000, speed: "fast", failure: "network" },
    });
    // Waits 1, 2, 4, 8, 16 s, then the cap: five at the cap at info, then debug.
    expect(retries.slice(0, 10).every((l) => l.level === "info")).toBe(true);
    expect(retries[10]?.level).toBe("debug");
  });

  it("writes no info line per attempt past the fifth retry at the fast cap", async () => {
    const h = makeHarness();
    h.setCheckin(networkError);
    // Ten attempts reach the fifth retry at the cap; then a long outage.
    await waits(h, 10);
    const infoBefore = h.logs.filter((l) => l.level === "info").length;
    await waits(h, 50);
    expect(h.logs.filter((l) => l.level === "info").length).toBe(infoBefore);
    expect(h.logsMatching(/attempt$/).at(-1)?.level).toBe("debug");
    // A good login ends the outage: the lines are back at info.
    h.setCheckin(async () => okCheckin());
    await h.tick(30 * SECOND);
    h.lastSocket().open();
    h.lastSocket().send(loginResponse());
    await h.tick(10 * SECOND);
    h.lastSocket().emit("close");
    await h.tick();
    expect(h.logsMatching(/attempt$/).at(-1)?.level).toBe("info");
  });

  it("says once at info when the retries go quiet, and again after a recovery and a new outage", async () => {
    const h = makeHarness();
    h.setCheckin(networkError);
    const quietLines = (): LogLine[] => h.logsMatching(/still failing/);
    await waits(h, 20);
    // Failures 1 to 5 climb to the cap, 6 to 10 are the first five at it.
    expect(quietLines()).toEqual([
      {
        level: "info",
        obj: { attempt: 11, failure: "network" },
        msg: "fcm: push connection still failing; retrying about every 30 s, further attempts logged at debug",
      },
    ]);
    // A slow failure in between does not start a new quiet run.
    h.setCheckin(status(500));
    h.client.reconnectNow();
    await h.tick();
    expect(h.lastStatus()).toMatchObject({ lastFailure: "refused" });
    h.setCheckin(networkError);
    await h.tick(10 * MINUTE);
    expect(quietLines()).toHaveLength(1);

    // A session that holds ends the run; the next outage says so again.
    h.setCheckin(async () => okCheckin());
    h.client.reconnectNow();
    await h.tick();
    h.lastSocket().open();
    h.lastSocket().send(loginResponse());
    await h.tick(10 * SECOND);
    h.setCheckin(networkError);
    h.lastSocket().emit("close");
    await h.tick(10 * MINUTE);
    expect(quietLines()).toHaveLength(2);
  });

  it("retries rejected credentials forever on the slow speed, counting rejections", async () => {
    const h = makeHarness();
    h.setCheckin(status(401));
    await waits(h, 4);
    await h.tick();
    expect(h.client.state).toBe("backoff");
    expect(h.lastStatus()).toMatchObject({
      consecutiveRejections: 5,
      consecutiveFailures: 5,
      lastFailure: "credentials",
    });
  });

  it("resets the rejection count on a good login", async () => {
    const h = makeHarness();
    h.setCheckin(status(400));
    h.client.start();
    await h.tick();
    expect(h.lastStatus()).toMatchObject({ consecutiveRejections: 1 });
    h.setCheckin(async () => okCheckin());
    await h.tick(5 * SECOND);
    await h.online();
    expect(h.lastStatus()).toMatchObject({
      state: "connected",
      consecutiveRejections: 0,
      consecutiveFailures: 1,
      lastFailure: "credentials",
    });
  });

  it("clears the failure count and last failure once a login has held for 10 s", async () => {
    const h = makeHarness();
    h.setCheckin(status(500));
    h.client.start();
    await h.tick();
    h.setCheckin(async () => okCheckin());
    await h.tick(5 * SECOND);
    await h.online();
    await h.tick(10 * SECOND - 1);
    expect(h.lastStatus()).toMatchObject({ consecutiveFailures: 1, lastFailure: "refused" });
    await h.tick(1);
    expect(h.lastStatus()).toEqual({
      state: "connected",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
      connectedAt: expect.any(Number),
      port: 5228,
    });
  });
});

describe("the flap guard", () => {
  it("counts a drop within 10 s of login as a slow-speed failure", async () => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(9_999);
    socket.emit("close");
    expect(h.client.state).toBe("backoff");
    expect(h.lastStatus()).toMatchObject({ consecutiveFailures: 1, lastFailure: "refused" });
    await h.tick(4_999);
    expect(h.checkins).toHaveLength(1);
    await h.tick(1);
    expect(h.checkins).toHaveLength(2);
  });

  it("reconnects at once and resets every counter after a login that held 10 s", async () => {
    const h = makeHarness();
    // Build up a failure streak on the slow speed first.
    h.setCheckin(status(500));
    h.client.start();
    await h.tick();
    await h.tick(5 * SECOND);
    expect(h.lastStatus()).toMatchObject({ consecutiveFailures: 2 });
    h.setCheckin(async () => okCheckin());
    await h.tick(10 * SECOND);
    const socket = await h.online();
    await h.tick(10 * SECOND);
    socket.emit("close");
    await h.tick();
    expect(h.checkins).toHaveLength(4);
    expect(h.lastStatus()).toEqual({
      state: "connecting",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
    });
    // The next failure starts the slow speed from its first step again.
    h.lastSocket().open();
    h.lastSocket().emit("close");
    await h.tick(4_999);
    expect(h.checkins).toHaveLength(4);
    await h.tick(1);
    expect(h.checkins).toHaveLength(5);
  });

  it("judges a socket error, a Close and a stream error the same way", async () => {
    for (const end of [
      (s: FakeSocket) => s.emit("error", new Error("reset")),
      (s: FakeSocket) => s.send(closeFrame()),
      (s: FakeSocket) => s.send(streamError("made-up-type", "made-up text")),
    ]) {
      const h = makeHarness();
      const socket = await h.online();
      await h.tick(MINUTE);
      end(socket);
      expect(socket.destroyed).toBe(true);
      await h.tick();
      expect(h.checkins).toHaveLength(2);
      expect(h.lastStatus()).toMatchObject({ consecutiveFailures: 0 });
    }
  });
});

describe("frames", () => {
  it("delivers a push with its app_data folded into { data }", async () => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(3 * SECOND);
    const sent = Date.now() - 2000;
    socket.send(
      dataMessage({
        persistentId: "0:1764000000000001%0000000000000000",
        appData: [
          ["body", '{"type":"server"}'],
          ["channelId", "pairing"],
        ],
        sent: BigInt(sent),
        queued: 1,
      }),
    );
    expect(h.pushes).toEqual([
      {
        persistentId: "0:1764000000000001%0000000000000000",
        notification: { data: { body: '{"type":"server"}', channelId: "pairing" } },
        sentAt: sent,
        queuedMs: 1000,
        receivedAt: Date.now(),
      },
    ]);
    expect(h.logsMatching(/raw push received/)[0]?.obj).toEqual({
      persistentId: "0:1764000000000001%0000000000000000",
      appDataKeys: ["body", "channelId"],
    });
  });

  it("delivers a push split across many chunks once, whole", async () => {
    const h = makeHarness();
    const socket = await h.online();
    const bytes = dataMessage({ persistentId: "p1", appData: [["body", "x".repeat(300)]] });
    for (let i = 0; i < bytes.length; i += 7) socket.emit("data", bytes.subarray(i, i + 7));
    expect(h.pushes).toHaveLength(1);
    expect(h.pushes[0]?.notification).toEqual({ data: { body: "x".repeat(300) } });
  });

  it("leaves out an absent queued time and a push without a persistent id has none", async () => {
    const h = makeHarness();
    const socket = await h.online();
    socket.send(dataMessage({}));
    expect(h.pushes[0]).toEqual({
      notification: { data: { body: "{}" } },
      receivedAt: Date.now(),
    });
  });

  it("drops a replay of a push already received this session", async () => {
    const h = makeHarness();
    const socket = await h.online();
    socket.send(dataMessage({ persistentId: "p1" }), dataMessage({ persistentId: "p1" }));
    expect(h.pushes).toHaveLength(1);
  });

  it("passes an encrypted push through, logging field names only", async () => {
    const h = makeHarness();
    const socket = await h.online();
    socket.send(
      dataMessage({
        persistentId: "p1",
        appData: [
          ["crypto-key", "dh=made-up-key"],
          ["encryption", "salt=made-up-salt"],
        ],
      }),
      dataMessage({ persistentId: "p2", appData: [], rawData: Uint8Array.of(1, 2, 3) }),
    );
    expect(h.pushes.map((p) => p.persistentId)).toEqual(["p1", "p2"]);
    const lines = h.logsMatching(/encrypted push/);
    expect(lines.map((l) => l.obj)).toEqual([
      { persistentId: "p1", appDataKeys: ["crypto-key", "encryption"], hasRawData: false },
      { persistentId: "p2", appDataKeys: [], hasRawData: true },
    ]);
    expect(JSON.stringify(h.logs)).not.toContain("made-up-key");
  });

  it("ignores an IqStanza", async () => {
    const h = makeHarness();
    const socket = await h.online();
    socket.send(iqStanza());
    expect(h.client.state).toBe("online");
    expect(h.pushes).toEqual([]);
  });

  it("skips unknown tags, logging each tag once", async () => {
    const h = makeHarness();
    const socket = await h.online();
    socket.send(rawFrame(99), rawFrame(99), rawFrame(42), dataMessage({ persistentId: "p1" }));
    expect(h.client.state).toBe("online");
    expect(h.pushes).toHaveLength(1);
    const lines = h.logsMatching(/unknown push frame/);
    expect(lines.map((l) => [l.level, l.obj])).toEqual([
      ["info", { tag: 99 }],
      ["info", { tag: 42 }],
    ]);
  });

  it("logs a stream error's type and text, and rebuilds", async () => {
    const h = makeHarness();
    const socket = await h.online();
    socket.send(streamError("made-up-type", "made-up text"));
    expect(socket.destroyed).toBe(true);
    expect(h.logsMatching(/stream error/)[0]?.obj).toMatchObject({
      type: "made-up-type",
      text: "made-up text",
    });
  });

  it("rebuilds on a frame over the size cap, and on a malformed control message", async () => {
    for (const bad of [
      // Tag 8 with a size of 64 KiB + 1.
      Uint8Array.of(8, 0x81, 0x80, 0x04),
      // A StreamErrorStanza whose type has the wrong wire type.
      rawFrame(McsTag.StreamErrorStanza, Uint8Array.of(0x08, 0x00)),
    ]) {
      const h = makeHarness();
      const socket = await h.online();
      await h.tick(MINUTE);
      socket.send(bad);
      expect(socket.destroyed).toBe(true);
      expect(h.pushes).toEqual([]);
      // The session ends as a protocol error, not through the stream error's
      // own handling, which would end it even had the stanza decoded.
      expect(h.logsMatching(/^fcm: push stream protocol error$/)).toHaveLength(1);
      expect(h.logsMatching(/Google reported a push stream error/)).toEqual([]);
      await h.tick();
      expect(h.checkins).toHaveLength(2);
    }
  });

  it("skips a push that does not decode, keeps the session, and acknowledges its id", async () => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(MINUTE);
    // An app_data entry with a key and no value, then persistent_id "bad-1".
    const badStanza = concatBytes([
      UNDECODABLE_APP_DATA,
      Uint8Array.of(0x4a, 0x05),
      new TextEncoder().encode("bad-1"),
    ]);
    socket.send(rawFrame(McsTag.DataMessageStanza, badStanza), dataMessage({ persistentId: "p1" }));
    expect(socket.destroyed).toBe(false);
    expect(h.client.state).toBe("online");
    expect(h.pushes.map((p) => p.persistentId)).toEqual(["p1"]);
    expect(h.logsMatching(/could not be decoded/)[0]).toMatchObject({
      level: "warn",
      obj: { tag: McsTag.DataMessageStanza, persistentId: "bad-1" },
    });
    await h.tick();
    expect(h.checkins).toHaveLength(1);
    // Both ids are acknowledged at the next login, so Google stops resending the bad one.
    h.client.reconnectNow();
    await h.tick();
    h.lastSocket().open();
    expect(loginPersistentIds(h.lastSocket().frames()[0]!.payload)).toEqual(["bad-1", "p1"]);
  });

  it("counts a skipped push in the stream ids of the next ack and ping", async () => {
    const h = makeHarness();
    const socket = await h.online();
    // Login response 1, the skipped push 2, Google's ping 3.
    socket.send(rawFrame(McsTag.DataMessageStanza, UNDECODABLE_APP_DATA), heartbeatPing());
    const ack = socket.framesWithTag(McsTag.HeartbeatAck)[0]!;
    expect(decodeHeartbeatAck(ack.payload).lastStreamIdReceived).toBe(3);
    await h.tick(5 * MINUTE);
    const ping = socket.framesWithTag(McsTag.HeartbeatPing)[0]!;
    expect(decodeHeartbeatPing(ping.payload).lastStreamIdReceived).toBe(3);
  });

  it("skips a push with no readable persistent id, keeps the session, and acknowledges nothing for it", async () => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(MINUTE);
    socket.send(rawFrame(McsTag.DataMessageStanza, UNDECODABLE_APP_DATA));
    expect(socket.destroyed).toBe(false);
    expect(h.client.state).toBe("online");
    expect(h.pushes).toEqual([]);
    expect(h.logsMatching(/could not be decoded/)[0]).toMatchObject({
      level: "warn",
      obj: {
        tag: McsTag.DataMessageStanza,
        bytes: UNDECODABLE_APP_DATA.length,
        persistentId: null,
      },
    });
    h.client.reconnectNow();
    await h.tick();
    h.lastSocket().open();
    expect(loginPersistentIds(h.lastSocket().frames()[0]!.payload)).toEqual([]);
  });

  it.each([
    ["HeartbeatPing", McsTag.HeartbeatPing],
    ["HeartbeatAck", McsTag.HeartbeatAck],
  ])("skips a %s that does not decode, still as proof of life", async (_name, tag) => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(5 * MINUTE);
    expect(socket.framesWithTag(McsTag.HeartbeatPing)).toHaveLength(1);
    // Its stream_id has the wrong wire type.
    socket.send(rawFrame(tag, Uint8Array.of(0x0a, 0x00)));
    expect(socket.destroyed).toBe(false);
    expect(h.client.state).toBe("online");
    expect(h.logsMatching(/heartbeat frame that could not be decoded/)).toEqual([
      {
        level: "warn",
        obj: { tag, bytes: 2, error: "ProtocolError" },
        msg: "fcm: skipping a heartbeat frame that could not be decoded",
      },
    ]);
    if (tag === McsTag.HeartbeatPing) {
      // A ping is still answered, with our own count: login response 1, the ping 2.
      const acks = socket.framesWithTag(McsTag.HeartbeatAck);
      expect(acks).toHaveLength(1);
      expect(decodeHeartbeatAck(acks[0]!.payload).lastStreamIdReceived).toBe(2);
    }
    // It answered our ping: the ack timeout does not end the session.
    await h.tick(MINUTE);
    expect(socket.destroyed).toBe(false);
    expect(h.checkins).toHaveLength(1);
  });

  it("delivers the good frames of a chunk before a bad one", async () => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(MINUTE);
    socket.send(dataMessage({ persistentId: "p1" }), Uint8Array.of(8, 0x81, 0x80, 0x04));
    expect(h.pushes).toHaveLength(1);
    expect(socket.destroyed).toBe(true);
  });

  it("fails the attempt on a bad version byte from the server", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    h.lastSocket().open();
    h.lastSocket().emit("data", Buffer.from([7]));
    expect(h.client.state).toBe("backoff");
    expect(h.lastStatus()).toMatchObject({ lastFailure: "refused" });
  });

  it("keeps the connection when the push handler throws", async () => {
    const h = makeHarness({
      onPush: () => {
        throw new Error("consumer bug");
      },
    });
    const socket = await h.online();
    socket.send(dataMessage({ persistentId: "p1" }));
    expect(h.client.state).toBe("online");
    expect(h.logsMatching(/push handler threw/)[0]?.level).toBe("error");
  });
});

describe("plausibleSentAt", () => {
  const now = Date.parse("2026-11-27T12:00:00Z");

  // Google sends `sent` in milliseconds, although mcs.proto documents seconds.
  it.each([
    ["absent", undefined, undefined],
    ["zero", "0", undefined],
    ["negative", "-5", undefined],
    ["not a number", "soon", undefined],
    ["a second ago", String(now - 1000), now - 1000],
    ["half a second ahead (clocks disagree)", String(now + 500), now + 500],
    ["just under a day ahead", String(now + DAY), now + DAY],
    ["more than a day ahead", String(now + DAY + 1), undefined],
    ["28 days ago", String(now - 28 * DAY), now - 28 * DAY],
    ["more than 28 days ago", String(now - 28 * DAY - 1), undefined],
    ["in seconds, as mcs.proto documents", String(Math.floor(now / 1000)), undefined],
  ])("%s", (_label, sent, expected) => {
    expect(plausibleSentAt(sent, now)).toBe(expected);
  });
});

describe("persistent ids", () => {
  it("sends the ids passed in at the first login, then only ids from the last session", async () => {
    const h = makeHarness({ persistentIds: ["old-1", "old-2"] });
    const first = await h.online();
    expect(loginPersistentIds(first.frames()[0]!.payload)).toEqual(["old-1", "old-2"]);
    first.send(dataMessage({ persistentId: "new-1" }), dataMessage({ persistentId: "new-2" }));
    first.emit("close");
    await h.tick(5 * SECOND);
    const second = h.lastSocket();
    second.open();
    expect(loginPersistentIds(second.frames()[0]!.payload)).toEqual(["new-1", "new-2"]);
    second.send(loginResponse());
    second.emit("close");
    await h.tick(10 * SECOND);
    h.lastSocket().open();
    expect(loginPersistentIds(h.lastSocket().frames()[0]!.payload)).toEqual([]);
  });

  it(`reconnects on purpose once a session holds ${MAX_SESSION_PERSISTENT_IDS} ids, to acknowledge them`, async () => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(MINUTE);
    const ids = Array.from({ length: MAX_SESSION_PERSISTENT_IDS }, (_, i) => `p${i}`);
    socket.send(...ids.slice(0, -1).map((persistentId) => dataMessage({ persistentId })));
    expect(socket.destroyed).toBe(false);
    socket.send(dataMessage({ persistentId: ids.at(-1)! }));
    expect(h.pushes).toHaveLength(MAX_SESSION_PERSISTENT_IDS);
    expect(socket.destroyed).toBe(true);
    // Not a failure: straight to a fresh attempt.
    expect(h.client.state).toBe("checking-in");
    await h.tick();
    h.lastSocket().open();
    expect(loginPersistentIds(h.lastSocket().frames()[0]!.payload)).toEqual(ids);
    h.lastSocket().send(loginResponse());
    expect(h.lastStatus()).toMatchObject({ state: "connected", consecutiveFailures: 0 });
  });

  it("keeps the list when a login fails before its response", async () => {
    const h = makeHarness({ persistentIds: ["old-1"] });
    h.client.start();
    await h.tick();
    h.lastSocket().open();
    h.lastSocket().send(loginResponse({ error: { code: 401 } }));
    await h.tick(5 * SECOND);
    h.lastSocket().open();
    expect(loginPersistentIds(h.lastSocket().frames()[0]!.payload)).toEqual(["old-1"]);
  });
});

describe("destroy()", () => {
  /** Drive a fresh client to `state`, returning the harness. */
  async function inState(state: string) {
    const h = makeHarness();
    switch (state) {
      case "idle":
        break;
      case "start pending":
        h.client.start();
        break;
      case "checking-in":
        h.setCheckin(() => new Promise(() => {}));
        h.client.start();
        await h.tick();
        break;
      case "connecting":
        h.client.start();
        await h.tick();
        break;
      case "logging-in":
        h.client.start();
        await h.tick();
        h.lastSocket().open();
        break;
      case "online":
        await h.online();
        break;
      case "backoff":
        h.setCheckin(networkError);
        h.client.start();
        await h.tick();
        break;
    }
    if (state !== "idle" && state !== "start pending") expect(h.client.state).toBe(state);
    return h;
  }

  it.each([
    "idle",
    "start pending",
    "checking-in",
    "connecting",
    "logging-in",
    "online",
    "backoff",
  ])("in %s leaves no socket, timer or callback behind", async (state) => {
    const h = await inState(state);
    const statusCount = h.statuses.length;
    h.client.destroy();
    expect(h.client.state).toBe("destroyed");
    expect(h.sockets.every((s) => s.destroyed)).toBe(true);
    if (state === "checking-in") expect(h.checkins[0]?.signal?.aborted).toBe(true);
    await h.tick();
    expect(vi.getTimerCount()).toBe(0);
    // Late events from the old socket change nothing.
    for (const s of h.sockets) {
      s.emit("connect");
      s.send(loginResponse(), dataMessage({ persistentId: "late" }));
      s.emit("error", new Error("late"));
      s.emit("close");
    }
    await h.tick(DAY);
    expect(h.statuses).toHaveLength(statusCount);
    expect(h.pushes).toEqual([]);
    expect(h.checkins.length).toBeLessThanOrEqual(1);
    h.client.destroy();
    h.client.reconnectNow();
    h.client.start();
    await h.tick(DAY);
    expect(h.client.state).toBe("destroyed");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("from inside a status callback stops everything", async () => {
    const holder: { client?: McsClient } = {};
    const h = makeHarness({
      onStatus: (s) => {
        if (s.state === "connected") holder.client?.destroy();
      },
    });
    holder.client = h.client;
    h.client.start();
    await h.tick();
    h.lastSocket().open();
    h.lastSocket().send(loginResponse(), dataMessage({ persistentId: "p1" }));
    expect(h.client.state).toBe("destroyed");
    expect(h.pushes).toEqual([]);
    await h.tick(DAY);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("reconnectNow()", () => {
  it("does nothing before start() and after destroy()", async () => {
    const h = makeHarness();
    h.client.reconnectNow();
    await h.tick(MINUTE);
    expect(h.checkins).toEqual([]);
    h.client.destroy();
    h.client.reconnectNow();
    await h.tick(MINUTE);
    expect(h.checkins).toEqual([]);
  });

  it("keeps a young attempt that is checking in, connecting or logging in: never two sockets", async () => {
    const h = makeHarness();
    let answer: (r: HttpsResponse) => void = () => {};
    h.setCheckin(() => new Promise((resolve) => (answer = resolve)));
    h.client.start();
    await h.tick();
    h.client.reconnectNow();
    await h.tick();
    expect(h.checkins).toHaveLength(1);
    answer(okCheckin());
    await h.tick();
    expect(h.client.state).toBe("connecting");
    h.client.reconnectNow();
    expect(h.sockets).toHaveLength(1);
    h.lastSocket().open();
    h.client.reconnectNow();
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]?.destroyed).toBe(false);
    h.lastSocket().send(loginResponse());
    expect(h.client.state).toBe("online");
  });

  it("online, keeps a session younger than 10 s, and replaces an older one at once", async () => {
    const h = makeHarness();
    const socket = await h.online();
    await h.tick(10 * SECOND - 1);
    h.client.reconnectNow();
    expect(socket.destroyed).toBe(false);
    expect(h.client.state).toBe("online");
    expect(h.logsMatching(/moments ago/)[0]?.level).toBe("debug");
    await h.tick(1);
    h.client.reconnectNow();
    expect(socket.destroyed).toBe(true);
    expect(h.client.state).toBe("checking-in");
    await h.tick();
    expect(h.checkins).toHaveLength(2);
    expect(h.sockets).toHaveLength(2);
    // A requested reconnect is not a failure.
    expect(h.lastStatus()).toMatchObject({ state: "connecting", consecutiveFailures: 0 });
  });

  it("online, replaces a session the wall clock says began before a sleep", async () => {
    const h = makeHarness();
    const socket = await h.online();
    wallClockJump(HOUR);
    h.client.reconnectNow();
    expect(socket.destroyed).toBe(true);
    await h.tick();
    expect(h.checkins).toHaveLength(2);
  });

  it("online, a burst of calls makes one fresh attempt", async () => {
    const h = makeHarness();
    await h.online();
    await h.tick(MINUTE);
    for (let i = 0; i < 5; i++) h.client.reconnectNow();
    await h.tick();
    expect(h.checkins).toHaveLength(2);
    expect(h.sockets).toHaveLength(2);
  });

  it("checking in, keeps a young attempt and takes over an old one", async () => {
    const h = makeHarness();
    const answers: ((r: HttpsResponse) => void)[] = [];
    h.setCheckin(() => new Promise((resolve) => answers.push(resolve)));
    h.client.start();
    await h.tick();
    expect(h.client.state).toBe("checking-in");
    h.client.reconnectNow();
    await h.tick();
    expect(h.checkins).toHaveLength(1);
    expect(h.checkins[0]?.signal?.aborted).toBe(false);
    expect(h.logsMatching(/already under way/)[0]?.level).toBe("debug");

    wallClockJump(HOUR);
    h.client.reconnectNow();
    expect(h.checkins[0]?.signal?.aborted).toBe(true);
    expect(h.logsMatching(/stale/)[0]?.level).toBe("info");
    await h.tick();
    expect(h.checkins).toHaveLength(2);
    // The abandoned check-in's late answer opens nothing.
    answers[0]!(okCheckin());
    await h.tick();
    expect(h.sockets).toHaveLength(0);
    expect(h.client.state).toBe("checking-in");
    answers[1]!(okCheckin());
    await h.tick();
    expect(h.sockets).toHaveLength(1);
    expect(h.lastStatus()).toEqual({
      state: "connecting",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
    });
  });

  it("checking in, a burst of calls on an old attempt makes one fresh attempt", async () => {
    const h = makeHarness();
    h.setCheckin(() => new Promise(() => {}));
    h.client.start();
    await h.tick();
    wallClockJump(HOUR);
    for (let i = 0; i < 5; i++) h.client.reconnectNow();
    await h.tick();
    expect(h.checkins).toHaveLength(2);
  });

  it("connecting, keeps a young attempt and takes over an old one: one live socket", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    expect(h.client.state).toBe("connecting");
    h.client.reconnectNow();
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]?.destroyed).toBe(false);

    wallClockJump(HOUR);
    h.client.reconnectNow();
    expect(h.sockets[0]?.destroyed).toBe(true);
    expect(h.client.state).toBe("checking-in");
    await h.tick();
    expect(h.checkins).toHaveLength(2);
    expect(h.sockets.filter((s) => !s.destroyed)).toHaveLength(1);
    // The abandoned socket connecting late changes nothing.
    h.sockets[0]!.open();
    expect(h.client.state).toBe("connecting");
    expect(h.sockets[0]!.written).toEqual([]);
    h.lastSocket().open();
    h.lastSocket().send(loginResponse());
    expect(h.lastStatus()).toMatchObject({ state: "connected", consecutiveFailures: 0 });
  });

  it("logging in, keeps a young attempt and takes over an old one: one live socket", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    h.lastSocket().open();
    expect(h.client.state).toBe("logging-in");
    h.client.reconnectNow();
    expect(h.sockets[0]?.destroyed).toBe(false);

    wallClockJump(HOUR);
    h.client.reconnectNow();
    expect(h.sockets[0]?.destroyed).toBe(true);
    await h.tick();
    expect(h.sockets).toHaveLength(2);
    expect(h.sockets.filter((s) => !s.destroyed)).toHaveLength(1);
    // A late login response on the abandoned socket is ignored.
    h.sockets[0]!.send(loginResponse());
    expect(h.client.state).toBe("connecting");
    expect(h.statuses.some((s) => s.state === "connected")).toBe(false);
    h.lastSocket().open();
    h.lastSocket().send(loginResponse());
    expect(h.lastStatus()).toMatchObject({ state: "connected", consecutiveFailures: 0 });
  });

  it("keeps an attempt in flight when the clock has stepped backwards", async () => {
    const h = makeHarness();
    h.client.start();
    await h.tick();
    h.lastSocket().open();
    vi.setSystemTime(Date.now() - HOUR);
    h.client.reconnectNow();
    expect(h.sockets).toHaveLength(1);
    expect(h.sockets[0]?.destroyed).toBe(false);
    expect(h.client.state).toBe("logging-in");
  });

  it("a take-over leaves the failure counts and the backoff steps as they were", async () => {
    const h = makeHarness();
    const answers: ((r: HttpsResponse) => void)[] = [];
    h.setCheckin(status(401));
    h.client.start();
    await h.tick();
    const failed = { consecutiveFailures: 1, consecutiveRejections: 1, lastFailure: "credentials" };
    expect(h.lastStatus()).toMatchObject(failed);
    h.setCheckin(() => new Promise((resolve) => answers.push(resolve)));
    await h.tick(5 * SECOND);
    expect(h.client.state).toBe("checking-in");

    wallClockJump(HOUR);
    h.client.reconnectNow();
    await h.tick();
    expect(h.checkins).toHaveLength(3);
    expect(h.lastStatus()).toMatchObject(failed);
    // The slow step carries on: the next refusal waits 10 s, not 5 s.
    answers[1]!(await status(500)());
    await h.tick();
    expect(h.lastStatus()).toMatchObject({ consecutiveFailures: 2, lastFailure: "refused" });
    await h.tick(10 * SECOND - 1);
    expect(h.checkins).toHaveLength(3);
    await h.tick(1);
    expect(h.checkins).toHaveLength(4);
  });

  it.each(["checking-in", "logging-in"])(
    "destroy() after taking over an attempt %s leaves no socket or timer",
    async (state) => {
      const h = makeHarness();
      if (state === "checking-in") h.setCheckin(() => new Promise(() => {}));
      h.client.start();
      await h.tick();
      if (state === "logging-in") h.lastSocket().open();
      expect(h.client.state).toBe(state);
      wallClockJump(HOUR);
      h.client.reconnectNow();
      await h.tick();
      if (state === "logging-in") h.lastSocket().open();
      h.client.destroy();
      expect(h.sockets.every((s) => s.destroyed)).toBe(true);
      if (state === "checking-in") {
        expect(h.checkins.every((c) => c.signal?.aborted)).toBe(true);
      }
      await h.tick();
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("in backoff, skips the wait", async () => {
    const h = makeHarness();
    h.setCheckin(status(500));
    h.client.start();
    await h.tick();
    expect(h.client.state).toBe("backoff");
    h.client.reconnectNow();
    await h.tick();
    expect(h.checkins).toHaveLength(2);
    // The failure that follows continues the backoff where it was.
    await h.tick(9_999);
    expect(h.checkins).toHaveLength(2);
    await h.tick(1);
    expect(h.checkins).toHaveLength(3);
  });

  it("in backoff, still waits out Google's Retry-After, but no longer than it", async () => {
    const h = makeHarness();
    // Retry-After 2 min on a 429, then a second one with a short Retry-After
    // under a longer backoff wait.
    const replies = [status(429, { "retry-after": "120" }), status(503, { "retry-after": "1" })];
    h.setCheckin(() => (replies.shift() ?? status(500))());
    h.client.start();
    await h.tick();
    await h.tick(MINUTE);
    h.client.reconnectNow();
    await h.tick(MINUTE - 1);
    expect(h.checkins).toHaveLength(1);
    await h.tick(1);
    expect(h.checkins).toHaveLength(2);
    // Backoff is 10 s now, Retry-After 1 s: reconnectNow() waits out only the 1 s.
    await h.tick(500);
    h.client.reconnectNow();
    await h.tick(499);
    expect(h.checkins).toHaveLength(2);
    await h.tick(1);
    expect(h.checkins).toHaveLength(3);
  });
});
