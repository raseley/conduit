/**
 * What the log holds while a game server is down: each cause once per outage,
 * with no stack for a failure that was to be expected. These run the real
 * client over fake sockets, so every line a retry brings is counted.
 */

import { EventEmitter } from "node:events";

import {
  AuthError,
  ConnectionError,
  EntityNotFoundError,
  RustPlusClient,
  type RustPlusClientOptions,
} from "@conduit/rustplus-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  BotCore,
  errorForLog,
  failureForLog,
  InMemoryStateStore,
  SERVER_OFFLINE_GRACE_MS,
  type Logger,
  type PairedEntity,
  type PairedServer,
  type StoredCredentials,
} from "./index.js";
import { failureKey } from "./log-error.js";

const HOUR = 60 * 60_000;

type Level = "debug" | "info" | "warn" | "error";
interface Line {
  level: Level;
  fields: Record<string, unknown>;
  msg: string;
}

class RecordingLogger implements Logger {
  readonly lines: Line[] = [];
  private record =
    (level: Level) =>
    (fields: unknown, msg = ""): void => {
      this.lines.push({ level, fields: fields as Line["fields"], msg });
    };
  debug = this.record("debug");
  info = this.record("info");
  warn = this.record("warn");
  error = this.record("error");
  /** Every line the app writes: it logs at info, so debug lines are not written. */
  get written(): Line[] {
    return this.lines.filter((l) => l.level !== "debug");
  }
  /** How often each written line occurs, by message. */
  counts(): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const { msg } of this.written) counts[msg] = (counts[msg] ?? 0) + 1;
    return counts;
  }
  fieldsOf(level: Level, msg: string): Line["fields"][] {
    return this.lines.filter((l) => l.level === level && l.msg === msg).map((l) => l.fields);
  }
}

/** What one dial meets: the socket behaves this way as soon as the client has wired it. */
type Dial =
  | { kind: "fails"; error: Error }
  | { kind: "refuses"; status: number }
  /** Opens, then says nothing. */
  | { kind: "silent" };

class FakeSocket extends EventEmitter {
  binaryType = "nodebuffer";
  constructor(dial: Dial) {
    super();
    queueMicrotask(() => {
      if (dial.kind === "fails") {
        this.emit("error", dial.error);
        this.terminate();
      } else if (dial.kind === "refuses") {
        this.emit("unexpected-response", {}, { statusCode: dial.status });
      } else {
        this.emit("open");
      }
    });
  }
  send(_bytes: Uint8Array, cb?: (err?: Error) => void): void {
    cb?.();
  }
  close(): void {
    this.emit("close", 1000, Buffer.from(""));
  }
  terminate(): void {
    this.emit("close", 1006, Buffer.from(""));
  }
  /** An empty broadcast (field 2, zero length): any frame proves the server is there. */
  frame(): void {
    this.emit("message", Buffer.from([0x12, 0x00]));
  }
}

/** An error as Node raises it: the code beside the message. */
function nodeError(code: string, message = `connect ${code} 10.0.0.1:28017`): Error {
  return Object.assign(new Error(message), { code });
}

/** What Node raises when every address of a host failed: no message of its own. */
function everyAddressFailed(code?: string): AggregateError {
  const errors = [
    nodeError("ECONNREFUSED", "connect ECONNREFUSED ::1:28017"),
    nodeError("ETIMEDOUT", "connect ETIMEDOUT 10.0.0.1:28017"),
  ];
  return Object.assign(new AggregateError(errors), code === undefined ? {} : { code });
}

const ENTITIES: PairedEntity[] = [7, 8, 9].map((entityId) => ({
  serverId: "a",
  entityId,
  entityType: "switch",
}));

const CREDENTIALS: StoredCredentials = {
  fcm: {
    fcm: {},
    gcm: {},
    expoPushToken: "ExponentPushToken[x]",
    steamAuthToken: "steam",
    steamTokenExpiresAt: "2026-07-01T00:00:00.000Z",
  },
  discordBotToken: "bot",
  steamTokenExpiresAt: "2026-07-01T00:00:00.000Z",
};

/** A connect that failed, as the log holds it; "rustplus client error" says what the socket met. */
const CONNECT_FAILED = {
  type: "ConnectionError",
  message: "connection closed before open (1006)",
};

/**
 * Server "a" behind fake sockets, connecting. `dial` says what the n-th dial
 * (counted from 0) meets.
 */
async function connecting(opts: {
  dial: (n: number) => Dial;
  entities?: PairedEntity[];
  client?: Partial<RustPlusClientOptions>;
  server?: Partial<PairedServer>;
  credentials?: StoredCredentials;
  adjust?: (client: RustPlusClient) => void;
}) {
  const server: PairedServer = {
    id: "a",
    name: "Server a",
    desc: "",
    ip: "10.0.0.1",
    port: 28017,
    playerId: "76561198000000000",
    playerToken: "123",
    addedAt: "2026-06-01T00:00:00.000Z",
    ...opts.server,
  };
  const store = new InMemoryStateStore({
    servers: [server],
    entities: opts.entities,
    credentials: opts.credentials,
  });
  const fcm = Object.assign(new EventEmitter(), {
    stopListening: async () => {},
    refresh: async () => ({ ...CREDENTIALS.fcm, steamAuthToken: "renewed" }),
  });
  const logger = new RecordingLogger();
  const sockets: FakeSocket[] = [];
  const core = new BotCore(store, fcm as never, {
    logger,
    clientFactory: (options) => {
      const client = new RustPlusClient({
        ...options,
        // No jitter, so the backoff is exact.
        reconnect: { jitter: 0 },
        ...opts.client,
        webSocketFactory: () => {
          const socket = new FakeSocket(opts.dial(sockets.length));
          sockets.push(socket);
          return socket as never;
        },
      });
      opts.adjust?.(client);
      return client;
    },
  });
  await core.start();
  const connect = async (): Promise<void> => {
    void core.connectServer("a").catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
  };
  await connect();
  return { core, logger, sockets, connect };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("the log while a server is unreachable", () => {
  it("holds the status changes and each cause once, without a stack, however long it lasts", async () => {
    const { core, logger, sockets } = await connecting({
      // Two causes that take turns: "log it when the cause changes" would never stop.
      dial: (n) => ({
        kind: "fails",
        error: n % 2 ? everyAddressFailed("ETIMEDOUT") : nodeError("ECONNREFUSED"),
      }),
    });

    await vi.advanceTimersByTimeAsync(HOUR);

    expect(sockets.length).toBeGreaterThan(100);
    expect(logger.counts()).toEqual({
      "bot-core started": 1,
      "server connecting": 1,
      "rustplus client error": 2,
      "rust+ disconnected": 1,
      "rust+ reconnect scheduled": 1,
      "server offline: not back in time": 1,
    });
    expect(logger.fieldsOf("warn", "rustplus client error").map((f) => f.err)).toEqual([
      {
        type: "ConnectionError",
        message: "connect ECONNREFUSED 10.0.0.1:28017",
        code: "ECONNREFUSED",
      },
      {
        type: "ConnectionError",
        message: "connect ECONNREFUSED ::1:28017; connect ETIMEDOUT 10.0.0.1:28017",
        code: "ETIMEDOUT",
      },
    ]);
    expect(logger.lines.filter((l) => l.fields.err instanceof Error)).toEqual([]);
    // The repeats are there for whoever turns debug on.
    expect(logger.fieldsOf("debug", "rustplus client error").length).toBeGreaterThan(100);

    const afterAnHour = logger.written.length;
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(logger.written).toHaveLength(afterAnHour);
    await core.stop();
  });

  it("an unexpected failure is logged once too, as the error itself, with its stack", async () => {
    const { core, logger } = await connecting({
      dial: () => ({ kind: "fails", error: new Error("Invalid Sec-WebSocket-Accept header") }),
    });
    await vi.advanceTimersByTimeAsync(HOUR);

    const [line, ...more] = logger.fieldsOf("warn", "rustplus client error");
    expect(more).toEqual([]);
    expect(line!.err).toBeInstanceOf(ConnectionError);
    expect((line!.err as Error).stack).toContain("Invalid Sec-WebSocket-Accept header");
    await core.stop();
  });

  it("a stop forgets the outage: the next start logs its causes again", async () => {
    const { core, logger, connect } = await connecting({
      dial: () => ({ kind: "fails", error: nodeError("ECONNREFUSED") }),
    });
    await vi.advanceTimersByTimeAsync(5_000);
    await core.stop();
    await core.start();
    await connect();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(logger.counts()).toMatchObject({
      "rustplus client error": 2,
      "rust+ disconnected": 2,
      "rust+ reconnect scheduled": 2,
    });
    await core.stop();
  });

  it("a refused auth token is logged every time, as it is", async () => {
    const { core, logger, sockets } = await connecting({
      dial: () => ({ kind: "refuses", status: 403 }),
      // No direct address to fall back to.
      server: { ip: undefined, port: undefined },
      credentials: CREDENTIALS,
    });
    await vi.advanceTimersByTimeAsync(60_000);

    // The first dial and the client's three retries.
    expect(sockets).toHaveLength(4);
    const errs = logger.fieldsOf("warn", "rustplus client error").map((f) => f.err);
    expect(errs).toHaveLength(4);
    for (const err of errs) expect(err).toBeInstanceOf(AuthError);
    await core.stop();
  });
});

describe("the log while a server accepts the connection and never answers", () => {
  const GET_INFO_FAILED = "device check: getInfo failed; left for the next connect";
  const RESUBSCRIBE_FAILED = "re-subscribe getEntityInfo failed";

  it.each<[string, Parameters<typeof connecting>[0], string[]]>([
    [
      "every request cut off by the connection check",
      { dial: () => ({ kind: "silent" }), entities: ENTITIES },
      [RESUBSCRIBE_FAILED, "rust+ entities re-subscribed"],
    ],
    [
      // The passes complete on a socket still open, so the device check asks too.
      "requests timing out before the connection check drops the line",
      {
        dial: () => ({ kind: "silent" }),
        entities: ENTITIES,
        client: { requestTimeoutMs: 2_000 },
      },
      [RESUBSCRIBE_FAILED, "rust+ entities re-subscribed", GET_INFO_FAILED],
    ],
    [
      "no device to re-request",
      { dial: () => ({ kind: "silent" }) },
      ["rust+ entities re-subscribed", GET_INFO_FAILED],
    ],
    [
      // A request held back by the rate limit outlives its socket.
      "a pass overtaken by the next connection",
      {
        dial: () => ({ kind: "silent" }),
        entities: ENTITIES,
        client: { rateLimit: { capacity: 1, refillPerSecond: 0.05 } },
      },
      ["rust+ re-subscription overtaken by a new connection: starting over"],
    ],
  ])("stops growing: %s", async (_name, opts, repeating) => {
    const { core, logger, sockets } = await connecting(opts);

    // The outage is under way, offline, and every kind of cycle has been seen.
    await vi.advanceTimersByTimeAsync(SERVER_OFFLINE_GRACE_MS + 10 * 60_000);
    const dials = sockets.length;
    const written = logger.written.length;
    const before = logger.counts();

    await vi.advanceTimersByTimeAsync(HOUR);

    expect(sockets.length).toBeGreaterThan(dials + 50);
    // Any new line that comes back on every cycle fails here.
    expect(logger.counts()).toEqual(before);
    expect(logger.written).toHaveLength(written);
    expect(logger.lines.filter((l) => l.fields.err instanceof Error)).toEqual([]);
    // Each cycle did run what it is meant to: the repeats are at debug.
    for (const msg of ["rust+ connected", "rust+ disconnected", ...repeating]) {
      expect(logger.fieldsOf("debug", msg).length, msg).toBeGreaterThan(10);
    }
    await core.stop();
  });

  it("logs a failed re-subscription once, not for each device", async () => {
    const { core, logger } = await connecting({
      dial: () => ({ kind: "silent" }),
      entities: ENTITIES,
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    // The first device's request dies with the line; the others find it gone.
    const failed = logger.fieldsOf("warn", RESUBSCRIBE_FAILED);
    expect(failed.map((f) => (f.err as { message: string }).message)).toEqual([
      "connection restarted (heartbeat timeout)",
      "not connected",
    ]);
    await core.stop();
  });

  it("a device that is not found is logged every time", async () => {
    const { core, logger, sockets } = await connecting({
      dial: () => ({ kind: "silent" }),
      entities: ENTITIES,
      adjust: (client) => {
        const real = client.getEntityInfo.bind(client);
        client.getEntityInfo = async (entityId) => {
          if (sockets.length < 2) return real(entityId);
          throw new EntityNotFoundError("not_found");
        };
      },
    });
    await vi.advanceTimersByTimeAsync(15_000);

    expect(core.getServerStatus("a").status).toBe("reconnecting");
    const notFound = logger
      .fieldsOf("warn", RESUBSCRIBE_FAILED)
      .filter((f) => f.err instanceof EntityNotFoundError);
    expect(notFound.map((f) => f.entityId)).toEqual([7, 8, 9]);
    await core.stop();
  });

  it("logs its causes again in the next outage, once the server has really been back", async () => {
    const { core, logger, sockets } = await connecting({ dial: () => ({ kind: "silent" }) });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    // The drop itself, then the first redial that went the same way.
    expect(logger.counts()).toMatchObject({
      "rust+ disconnected": 2,
      "rust+ reconnect scheduled": 1,
    });

    // Back: a frame, not just another open socket. Then silent again.
    while (!core.isServerConnected("a")) await vi.advanceTimersByTimeAsync(1_000);
    sockets.at(-1)!.frame();
    expect(core.getServerStatus("a").status).toBe("connected");
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    const second = logger.counts();
    expect(core.getServerStatus("a").status).toBe("offline");
    expect(second).toMatchObject({ "rust+ disconnected": 4, "rust+ reconnect scheduled": 2 });
    expect(second[GET_INFO_FAILED]).toBeGreaterThan(1);

    await vi.advanceTimersByTimeAsync(HOUR);
    expect(logger.counts()).toEqual(second);
    await core.stop();
  });
});

describe("the other lines a server that is down can bring", () => {
  it("a device check cut off by a drop is logged once for the devices left, not for each", async () => {
    const { core, logger, sockets } = await connecting({
      dial: (n) =>
        n === 0 ? { kind: "silent" } : { kind: "fails", error: nodeError("ETIMEDOUT") },
      entities: ENTITIES,
      server: { deviceCheckPending: true },
      adjust: (client) => {
        const real = client.getEntityInfo.bind(client);
        let checking = false;
        client.getEntityInfo = async (entityId) =>
          checking ? real(entityId) : { entityId, type: "switch", value: false, items: [] };
        client.getInfo = async () => {
          checking = true;
          return { wipeTime: 0 } as Awaited<ReturnType<RustPlusClient["getInfo"]>>;
        };
      },
    });
    expect(logger.counts()).toMatchObject({ "device check started": 1 });

    sockets[0]!.terminate();
    await vi.advanceTimersByTimeAsync(0);

    // The request under way dies with the line; the other two find it gone.
    const line = "device check: getEntityInfo failed; device kept";
    expect(logger.fieldsOf("warn", line)).toEqual([
      { err: expect.objectContaining({ type: "ConnectionError" }), serverId: "a", entityId: 7 },
      { err: { type: "ConnectionError", message: "not connected" }, serverId: "a", entityId: 8 },
    ]);
    expect(logger.fieldsOf("debug", line).map((f) => f.entityId)).toEqual([9]);
    await core.stop();
  });

  it("a direct fallback that fails is logged without a stack", async () => {
    const { core, logger } = await connecting({
      // Facepunch refuses the token on the first dial and its three retries.
      dial: (n) =>
        n < 4
          ? { kind: "refuses", status: 403 }
          : { kind: "fails", error: nodeError("ECONNREFUSED") },
      credentials: CREDENTIALS,
    });
    await vi.advanceTimersByTimeAsync(60_000);

    expect(logger.fieldsOf("warn", "direct fallback failed")).toEqual([
      { err: CONNECT_FAILED, serverId: "a" },
    ]);
    await core.stop();
  });

  it("a reconnect with a new Steam token that fails is logged without a stack", async () => {
    const { core, logger } = await connecting({
      dial: () => ({ kind: "fails", error: nodeError("ECONNREFUSED") }),
      credentials: CREDENTIALS,
    });
    await core.refreshCredentials();

    expect(logger.fieldsOf("warn", "reconnect after refresh failed")).toEqual([
      { err: CONNECT_FAILED, serverId: "a" },
    ]);
    await core.stop();
  });

  it("an auto-revert the server never answers is logged without a stack", async () => {
    let answering = true;
    const { core, logger } = await connecting({
      dial: () => ({ kind: "silent" }),
      entities: [{ ...ENTITIES[0]!, autoAction: "off", autoActionDelaySeconds: 5 }],
      adjust: (client) => {
        const real = client.getEntityInfo.bind(client);
        client.getEntityInfo = async (entityId) =>
          answering ? { entityId, type: "switch", value: true, items: [] } : real(entityId);
      },
    });
    // On, so it is due back off in 5 s; by then the server has gone quiet.
    answering = false;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(logger.counts()).toMatchObject({ "auto-revert fired": 1 });
    // A change of its settings asks for the switch's state, unanswered too.
    const changed = core.setSwitchAutoAction("a", 7, "off");
    await vi.advanceTimersByTimeAsync(30_000);
    await changed;

    const err = { type: "ConnectionError", message: expect.stringMatching(/./) };
    for (const line of ["auto-revert toggle failed", "auto-revert re-arm getEntityInfo failed"]) {
      expect(logger.fieldsOf("warn", line), line).toEqual([{ err, serverId: "a", entityId: 7 }]);
      expect(logger.fieldsOf("warn", line)[0]!.err).not.toBeInstanceOf(Error);
    }
    await core.stop();
  });
});

describe("errorForLog", () => {
  it("every address of a host failing: says what failed, with the code", () => {
    const err = new ConnectionError("", { cause: everyAddressFailed("ECONNREFUSED") });
    expect(errorForLog(err)).toEqual({
      type: "ConnectionError",
      message: "connect ECONNREFUSED ::1:28017; connect ETIMEDOUT 10.0.0.1:28017",
      code: "ECONNREFUSED",
    });
  });

  it("takes the code from the errors inside when the AggregateError has none", () => {
    const err = new ConnectionError("", { cause: everyAddressFailed() });
    expect(errorForLog(err)).toMatchObject({ code: "ECONNREFUSED" });
  });

  it("falls back to the code when nothing has a message", () => {
    const err = new ConnectionError("", { cause: nodeError("EHOSTUNREACH", "") });
    expect(errorForLog(err)).toMatchObject({ message: "EHOSTUNREACH", code: "EHOSTUNREACH" });
  });

  it("a failure the client raised itself has no code", () => {
    expect(errorForLog(new ConnectionError("request timed out"))).toEqual({
      type: "ConnectionError",
      message: "request timed out",
    });
  });

  // pino serializes any object with a message as an error and names its type
  // after its constructor, which would log every one of these as "Object".
  it("has no constructor for the logger to take the type from", () => {
    expect((errorForLog(new ConnectionError("gone")) as object).constructor).toBeUndefined();
  });

  it.each<[string, unknown]>([
    [
      "a cause without a code",
      new ConnectionError("failed to construct WebSocket", { cause: new TypeError("bad url") }),
    ],
    ["an unrelated error", nodeError("ENOSPC")],
    ["a refused auth token", new AuthError("refused")],
    ["something thrown that is no error", "boom"],
  ])("leaves %s as it is, stack and all", (_name, err) => {
    expect(errorForLog(err)).toBe(err);
  });

  it("failureForLog gives an error's own code, for failures only the caller knows are expected", () => {
    const err = Object.assign(new Error("Missing Permissions"), { code: 50013 });
    expect(failureForLog(err)).toEqual({
      type: "Error",
      message: "Missing Permissions",
      code: 50013,
    });
  });

  it("failureKey tells causes apart by code, or else by message", () => {
    const refused = (address: string): Error =>
      new ConnectionError(address, { cause: nodeError("ECONNREFUSED", address) });
    expect(failureKey(refused("10.0.0.1"))).toBe(failureKey(refused("10.0.0.2")));
    expect(failureKey(new ConnectionError("HTTP 404"))).not.toBe(
      failureKey(new ConnectionError("HTTP 502")),
    );
  });
});
