/**
 * Focused suite for the {@link BotCore} coordinator.
 *
 * `index.test.ts` exercises the public surface end to end (one happy path per
 * operation). This file targets the orchestration details that a regression
 * would otherwise only surface indirectly: the typed-error contract, lifecycle
 * resilience, multi-server event fan-out, interest (re-)subscription, the
 * pairing wait, credential refresh, and the auto-revert timer bookkeeping.
 */

import { EventEmitter } from "node:events";

import {
  AuthError,
  ConnectionError,
  EntityNotFoundError,
  RustPlusClient,
} from "@conduit/rustplus-client";
import {
  AuthError as FcmAuthError,
  ConnectionError as FcmConnectionError,
  type DeviceCandidate,
  type PushStatus,
} from "@conduit/fcm";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ALARM_FRAME_WINDOW_MS,
  ALARM_PUSH_HOLD_MS,
  AUTH_RENEWAL_MILESTONES_MS,
  authRenewalMilestone,
  BotCore,
  BotCoreError,
  CameraUnavailableError,
  DEFAULT_PAIRING_TIMEOUT_MS,
  InMemoryStateStore,
  MAX_PERSISTENT_IDS,
  nextAuthRenewalMilestoneAt,
  PUSH_AUTO_RECOVERY_INTERVAL_MS,
  PUSH_HELD_MS,
  PUSH_NOTICE_MIN_INTERVAL_MS,
  PUSH_OFFLINE_GRACE_MS,
  PUSH_RECOVERY_DWELL_MS,
  PUSH_RECOVERY_REGISTER_RETRY_MS,
  PUSH_RECOVERY_WRITE_RETRY_INITIAL_MS,
  PUSH_REJECTIONS_FOR_RECOVERY,
  PushRecoveryError,
  PushRecoveryStoppedError,
  StateError,
  SERVER_OFFLINE_GRACE_MS,
  SWITCH_AUTO_DELAY_DEFAULT,
  SWITCH_AUTO_DELAY_MAX,
  SWITCH_AUTO_DELAY_MIN,
  SWITCH_GROUP_MAX_MEMBERS,
  ValidationError,
  type AlarmNotification,
  type AlarmPushShown,
  type AlarmWatchNotice,
  type AppConfig,
  type BotCoreEventMap,
  type ClientFactory,
  type EntityChange,
  type EntityInfo,
  type FcmCredentials,
  type Logger,
  type PairedEntity,
  type PairedServer,
  type PairingNotification,
  type PushNotice,
  type PushoverNotifier,
  type StoredCredentials,
  type TeamChatMessage,
  type TimerProvider,
} from "./index.js";

// ── fakes ────────────────────────────────────────────────────────────────────

type ClientOptions = Parameters<ClientFactory>[0];

/**
 * A fake RustPlusClient: an emitter with spied protocol methods. It models the
 * real client's re-subscription contract: every `getEntityInfo` tracks the
 * entity, `untrackEntity` drops it, and an automatic reconnect re-requests
 * whatever is still tracked, unless `resubscribeOnReconnect: false` (bot-core
 * then re-subscribes itself, on `connected`).
 */
class FakeClient extends EventEmitter {
  connected = false;
  route: "companion" | "direct" | undefined = "companion";
  /** Entity ids the client would re-request on an automatic reconnect. */
  readonly tracked = new Set<number>();
  constructor(readonly options: ClientOptions) {
    super();
    this.on("disconnected", () => {
      this.connected = false;
    });
  }
  untrackEntity = vi.fn((entityId: number): void => {
    this.tracked.delete(entityId);
  });
  reconnectNow = vi.fn((_reason: string): void => {});
  /** A dropped socket coming back by itself, as the real client's backoff does. */
  async simulateAutoReconnect(): Promise<void> {
    this.emit("disconnected", { code: 1006, reason: "" });
    this.connected = true;
    this.emit("connected");
    if (this.options.resubscribeOnReconnect !== false) {
      for (const entityId of [...this.tracked]) await this.getEntityInfo(entityId);
    }
    await flushMicrotasks();
  }
  connect = vi.fn(async () => {
    this.connected = true;
    this.emit("connected");
  });
  disconnect = vi.fn(async () => {
    this.emit("disconnected", { code: 1000, reason: "bye" });
  });
  setEntityValue = vi.fn(async (_id: number, _on: boolean) => {});
  getEntityInfo = vi.fn(async (entityId: number): Promise<EntityInfo> => {
    this.tracked.add(entityId);
    return { entityId, type: "switch", value: false, items: [] };
  });
  getInfo = vi.fn(async () => ({ name: "srv" }) as never);
  getTime = vi.fn(async () => ({ time: 12 }) as never);
  getTeamInfo = vi.fn(async () => ({ leaderSteamId: "1", members: [] }));
  sendTeamMessage = vi.fn(async (_m: string) => {});
  getCameraFrame = vi.fn(async (_identifier: string, _frame: number) => new Uint8Array([1]));
}

/** A fake FcmService: an emitter with stubbed lifecycle methods. */
class FakeFcm extends EventEmitter {
  startListening = vi.fn(async (_c: FcmCredentials, _ids?: string[]) => {});
  stopListening = vi.fn(async () => {});
  reconnectNow = vi.fn((): void => {});
  refresh = vi.fn(async (c: FcmCredentials): Promise<FcmCredentials> => ({
    ...c,
    steamAuthToken: "rotated",
    steamTokenExpiresAt: "2099-01-01T00:00:00.000Z",
  }));
  renew = vi.fn(
    async (c: FcmCredentials, opts: { onSteamLogin: (url: string) => Promise<void> }) => {
      await opts.onSteamLogin("https://login.example/");
      const renewed = {
        ...c,
        steamAuthToken: "renewed",
        steamTokenExpiresAt: "2099-02-01T00:00:00.000Z",
      };
      this.emit("credentialsRefreshed", renewed);
      return renewed;
    },
  );
  register = vi.fn(async (opts: { onSteamLogin: (url: string) => Promise<void> }) => {
    await opts.onSteamLogin("https://login.example/");
    return makeFcmCreds({
      fcm: { token: "new-device" },
      gcm: { androidId: "new" },
      expoPushToken: "ExponentPushToken[new]",
      steamAuthToken: "registered",
      steamTokenExpiresAt: "2099-03-01T00:00:00.000Z",
    });
  });
  prepareDevice = vi.fn(async (): Promise<DeviceCandidate> => makeCandidate());
  testDevice = vi.fn(async (_candidate: DeviceCandidate): Promise<void> => {});
  completeRegistration = vi.fn(
    async (candidate: DeviceCandidate, steamAuthToken: string): Promise<FcmCredentials> =>
      makeFcmCreds({
        fcm: candidate.fcm,
        gcm: candidate.gcm,
        expoPushToken: candidate.expoPushToken,
        steamAuthToken,
        steamTokenExpiresAt: "2099-04-01T00:00:00.000Z",
      }),
  );
}

/** A new push device as `prepareDevice` hands it back (Google and Expo done). */
function makeCandidate(): DeviceCandidate {
  return {
    fcm: { token: "candidate" },
    gcm: { androidId: "4000", securityToken: "5000" },
    expoPushToken: "ExponentPushToken[candidate]",
  };
}

/** A promise with its resolve/reject exposed, to hold a step open in a test. */
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** One-shot timer source that records each armed delay and fires on demand. */
/** The fixed clock every test core reads (a dropped server's `lastSeenAt`). */
const CLOCK_NOW = Date.UTC(2026, 10, 16, 10, 43, 45);

class RecordingTimers implements TimerProvider {
  private seq = 0;
  readonly pending = new Map<number, { cb: () => void; ms: number }>();
  /** Every delay ever armed, in order. */
  readonly armedDelays: number[] = [];
  setTimer = (cb: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.pending.set(id, { cb, ms });
    this.armedDelays.push(ms);
    return id;
  };
  clearTimer = (handle: unknown): void => {
    this.pending.delete(handle as number);
  };
  get armed(): number {
    return this.pending.size;
  }
  /** Armed timers other than a dropped server's offline grace timer. */
  get autoReverts(): number {
    return [...this.pending.values()].filter((t) => t.ms !== SERVER_OFFLINE_GRACE_MS).length;
  }
  /** Fire (and consume) every pending callback armed with this delay. */
  fire(ms: number): void {
    for (const [id, timer] of [...this.pending]) {
      if (timer.ms !== ms) continue;
      this.pending.delete(id);
      timer.cb();
    }
  }
  /** Fire every pending callback once, then let the async toggle settle. */
  async fireAll(): Promise<void> {
    const entries = [...this.pending.values()];
    this.pending.clear();
    for (const { cb } of entries) cb();
    await flushMicrotasks();
  }
}

/** A logger that records warnings so tests can assert a failure was absorbed. */
class CapturingLogger implements Logger {
  readonly warnings: { obj: unknown; msg?: string }[] = [];
  /** Every info/debug line, for the success-path logging. */
  readonly lines: { level: "info" | "debug"; obj: unknown; msg?: string }[] = [];
  debug = (obj: unknown, msg?: string): void => {
    this.lines.push({ level: "debug", obj, msg });
  };
  info = (obj: unknown, msg?: string): void => {
    this.lines.push({ level: "info", obj, msg });
  };
  /** The fields of the `level` line with this message, if one was logged. */
  logged(level: "info" | "debug", msg: string): unknown[] {
    return this.lines.filter((l) => l.level === level && l.msg === msg).map((l) => l.obj);
  }
  /** Every error line's message. */
  readonly errors: (string | undefined)[] = [];
  error = (_obj: unknown, msg?: string): void => {
    this.errors.push(msg);
  };
  warn = (obj: unknown, msg?: string): void => {
    this.warnings.push({ obj, msg });
  };
  warned(fragment: string): boolean {
    return this.warnings.some((w) => w.msg?.includes(fragment));
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

// ── fixture factories ────────────────────────────────────────────────────────

function makeServer(id: string, overrides: Partial<PairedServer> = {}): PairedServer {
  return {
    id,
    name: `Server ${id}`,
    desc: "",
    ip: `10.0.0.${id.length}`,
    port: 28017,
    playerId: "76561198000000000",
    playerToken: `tok-${id}`,
    addedAt: "2026-06-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeEntity(
  serverId: string,
  entityId: number,
  overrides: Partial<PairedEntity> = {},
): PairedEntity {
  return { serverId, entityId, entityType: "switch", ...overrides };
}

function makeFcmCreds(overrides: Partial<FcmCredentials> = {}): FcmCredentials {
  return {
    fcm: {},
    gcm: {},
    expoPushToken: "ExponentPushToken[x]",
    steamAuthToken: "steam",
    steamTokenExpiresAt: "2026-07-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeStoredCreds(): StoredCredentials {
  return {
    fcm: makeFcmCreds(),
    discordBotToken: "bot",
    steamTokenExpiresAt: "2026-07-01T00:00:00.000Z",
  };
}

function makePairing(overrides: Partial<PairingNotification> = {}): PairingNotification {
  return {
    type: "server",
    id: "a",
    name: "Server a",
    desc: "",
    ip: "10.0.0.1",
    port: 28017,
    playerId: "76561198000000000",
    playerToken: "tok-a",
    receivedAt: 1_000,
    ...overrides,
  } as PairingNotification;
}

function change(entityId: number, value: boolean): EntityChange {
  return { entityId, value, items: [] };
}

interface Seed {
  config?: AppConfig;
  servers?: PairedServer[];
  entities?: PairedEntity[];
  credentials?: StoredCredentials;
  persistentIds?: string[];
}

/** Build a BotCore over fakes. Every created client is recorded in `clients`. */
function setup(
  seed: Seed = {},
  opts: {
    pushover?: PushoverNotifier;
    offlineGraceMs?: number;
    /** Use bot-core's default timers (`setTimeout`), for tests on `vi.useFakeTimers()`. */
    defaultTimers?: boolean;
    /** bot-core's clock; defaults to the fixed {@link CLOCK_NOW}. */
    now?: () => number;
    /** Build each client instead of a {@link FakeClient} (e.g. a real one over fake sockets). */
    makeClient?: (options: ClientOptions) => unknown;
    /** Adjust each {@link FakeClient} as it is built, before it connects. */
    configureClient?: (client: FakeClient) => void;
    /** Build the store from the seed instead of a plain {@link InMemoryStateStore}. */
    makeStore?: (seed: Seed) => InMemoryStateStore;
  } = {},
) {
  const store = opts.makeStore ? opts.makeStore(seed) : new InMemoryStateStore(seed);
  const fcm = new FakeFcm();
  const clients: FakeClient[] = [];
  const clientFactory = vi.fn((options: ClientOptions) => {
    if (opts.makeClient) return opts.makeClient(options) as never;
    const client = new FakeClient(options);
    opts.configureClient?.(client);
    clients.push(client);
    return client as never;
  });
  const timers = new RecordingTimers();
  const logger = new CapturingLogger();
  const core = new BotCore(store, fcm as never, {
    clientFactory,
    timers: opts.defaultTimers ? undefined : timers,
    logger,
    pairingTimeoutMs: 50,
    pushover: opts.pushover,
    offlineGraceMs: opts.offlineGraceMs,
    now: opts.now ?? (() => CLOCK_NOW),
  });
  /** The most recently created client for a server (by its connection token). */
  const clientFor = (serverId: string): FakeClient => {
    const match = clients.filter((c) => c.options.playerToken === `tok-${serverId}`).at(-1);
    if (!match) throw new Error(`no client was created for ${serverId}`);
    return match;
  };
  return { store, fcm, clients, clientFactory, clientFor, timers, logger, core };
}

afterEach(() => {
  vi.useRealTimers();
});

// ── typed errors ─────────────────────────────────────────────────────────────

describe("BotCore typed errors", () => {
  it("StateError and ValidationError are BotCoreErrors with stable names and a cause", () => {
    const cause = new Error("root");
    const state = new StateError("s", { cause });
    const validation = new ValidationError("v");

    expect(state).toBeInstanceOf(BotCoreError);
    expect(state).toBeInstanceOf(Error);
    expect(state.name).toBe("StateError");
    expect((state as { cause?: unknown }).cause).toBe(cause);
    expect(validation).toBeInstanceOf(BotCoreError);
    expect(validation.name).toBe("ValidationError");
    expect(validation).not.toBeInstanceOf(StateError);
    expect(new BotCoreError("b").name).toBe("BotCoreError");
  });

  it("every client-backed operation throws StateError while the server is not connected", async () => {
    const { core } = setup({ servers: [makeServer("a")] });
    await core.start();

    const attempts: [string, () => Promise<unknown>][] = [
      ["toggleEntity", () => core.toggleEntity("a", 1, true)],
      ["getEntity", () => core.getEntity("a", 1)],
      ["registerEntityInterest", () => core.registerEntityInterest("a", 1)],
      ["getCameraFrame", () => core.getCameraFrame("a", "CAM1")],
      ["getServerInfo", () => core.getServerInfo("a")],
      ["getServerTime", () => core.getServerTime("a")],
      ["getTeam", () => core.getTeam("a")],
      ["sendTeamMessage", () => core.sendTeamMessage("a", "hi")],
    ];
    for (const [label, attempt] of attempts) {
      const err = await attempt().then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err, label).toBeInstanceOf(StateError);
      expect((err as Error).message, label).toMatch(/not connected/i);
    }
  });

  it("unknown servers and entities throw StateError", async () => {
    const { core } = setup({ servers: [makeServer("a")] });
    await core.start();

    await expect(core.connectServer("ghost")).rejects.toBeInstanceOf(StateError);
    await expect(core.addCamera("ghost", "CAM1")).rejects.toBeInstanceOf(StateError);
    await expect(core.setServerPanelIds("ghost", { server: "m" })).rejects.toBeInstanceOf(
      StateError,
    );
    await expect(core.clearLegacyPanelIds("ghost", { status: true })).rejects.toBeInstanceOf(
      StateError,
    );
    await expect(core.setEntityLabel("a", 404, "x")).rejects.toBeInstanceOf(StateError);
    await expect(core.setEntityWatch("a", 404, true)).rejects.toBeInstanceOf(StateError);
    await expect(core.setAlarmPushoverSeverity("a", 404, "high")).rejects.toBeInstanceOf(
      StateError,
    );
    await expect(core.setAlarmNotificationLevel("a", 404, "active")).rejects.toBeInstanceOf(
      StateError,
    );
    await expect(core.setSwitchAutoAction("a", 404, "off")).rejects.toBeInstanceOf(StateError);
    await expect(core.setSwitchAutoDelaySeconds("a", 404, 60)).rejects.toBeInstanceOf(StateError);
  });

  it("a setting applied to the wrong entity kind throws StateError and persists nothing", async () => {
    const { core, store } = setup({
      servers: [makeServer("a")],
      entities: [
        makeEntity("a", 1, { entityType: "switch" }),
        makeEntity("a", 2, { entityType: "alarm" }),
      ],
    });
    await core.start();

    await expect(core.setAlarmPushoverSeverity("a", 1, "high")).rejects.toBeInstanceOf(StateError);
    await expect(core.setAlarmNotificationLevel("a", 1, "active")).rejects.toBeInstanceOf(
      StateError,
    );
    await expect(core.setSwitchAutoAction("a", 2, "off")).rejects.toBeInstanceOf(StateError);
    await expect(core.setSwitchAutoDelaySeconds("a", 2, 60)).rejects.toBeInstanceOf(StateError);

    expect(store.getEntity("a", 1)?.pushoverSeverity).toBeUndefined();
    expect(store.getEntity("a", 1)?.notificationLevel).toBeUndefined();
    expect(store.getEntity("a", 2)?.autoAction).toBeUndefined();
    expect(store.getEntity("a", 2)?.autoActionDelaySeconds).toBeUndefined();
  });

  it("rejected input throws ValidationError before any state lookup", async () => {
    const { core } = setup({ servers: [makeServer("a")], entities: [makeEntity("a", 1)] });
    await core.start();

    await expect(core.addCamera("a", "   ")).rejects.toBeInstanceOf(ValidationError);
    // An empty identifier is reported as such even when the server is unknown too.
    await expect(core.addCamera("ghost", "")).rejects.toBeInstanceOf(ValidationError);

    for (const seconds of [SWITCH_AUTO_DELAY_MIN - 1, SWITCH_AUTO_DELAY_MAX + 1, 60.5, NaN]) {
      await expect(
        core.setSwitchAutoDelaySeconds("a", 1, seconds),
        String(seconds),
      ).rejects.toBeInstanceOf(ValidationError);
      // …and likewise when the entity is unknown: the range check comes first.
      await expect(
        core.setSwitchAutoDelaySeconds("a", 404, seconds),
        String(seconds),
      ).rejects.toBeInstanceOf(ValidationError);
    }
  });

  it("accepts the inclusive delay bounds", async () => {
    const { core, store } = setup({ servers: [makeServer("a")], entities: [makeEntity("a", 1)] });
    await core.start();

    await core.setSwitchAutoDelaySeconds("a", 1, SWITCH_AUTO_DELAY_MIN);
    expect(store.getEntity("a", 1)?.autoActionDelaySeconds).toBe(SWITCH_AUTO_DELAY_MIN);
    await core.setSwitchAutoDelaySeconds("a", 1, SWITCH_AUTO_DELAY_MAX);
    expect(store.getEntity("a", 1)?.autoActionDelaySeconds).toBe(SWITCH_AUTO_DELAY_MAX);
  });

  it("pairing and refresh without stored credentials reject with AuthError", async () => {
    const { core, fcm } = setup();
    await core.start();

    await expect(core.beginPairing()).rejects.toMatchObject({ name: "AuthError" });
    await expect(core.refreshCredentials()).rejects.toMatchObject({ name: "AuthError" });
    expect(fcm.startListening).not.toHaveBeenCalled();
    expect(fcm.refresh).not.toHaveBeenCalled();
  });
});

// ── lifecycle ────────────────────────────────────────────────────────────────

describe("BotCore lifecycle", () => {
  it("start() is idempotent: fcm listeners are wired exactly once", async () => {
    const { core, fcm } = setup();
    const paired: PairedServer[] = [];
    core.on("serverPaired", (s) => paired.push(s));

    await core.start();
    await core.start();
    fcm.emit("serverPairing", makePairing());
    await flushMicrotasks();

    expect(paired).toHaveLength(1);
    expect(fcm.listenerCount("serverPairing")).toBe(1);
  });

  it("stop() keeps going when a client disconnect or the fcm listener fails", async () => {
    const { core, fcm, clientFor, logger } = setup({
      servers: [makeServer("a"), makeServer("bb")],
    });
    await core.start();
    await core.connectServer("a");
    await core.connectServer("bb");
    clientFor("a").disconnect.mockRejectedValueOnce(new Error("socket already gone"));
    fcm.stopListening.mockRejectedValueOnce(new Error("listener already gone"));

    await expect(core.stop()).resolves.toBeUndefined();

    expect(clientFor("bb").disconnect).toHaveBeenCalledTimes(1);
    expect(logger.warned("disconnect failed")).toBe(true);
    expect(logger.warned("fcm.stopListening failed")).toBe(true);
  });

  it("stop() forgets every client and clears armed auto-revert timers", async () => {
    const { core, clientFor, timers } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 5, { autoAction: "off" })],
    });
    await core.start();
    await core.connectServer("a");
    clientFor("a").emit("entityChanged", change(5, true));
    expect(timers.armed).toBe(1);

    await core.stop();

    expect(timers.armed).toBe(0);
    expect(core.isServerConnected("a")).toBe(false);
    await expect(core.getServerInfo("a")).rejects.toBeInstanceOf(StateError);
  });
});

// ── connecting & interest ────────────────────────────────────────────────────

describe("BotCore connectServer and entity interest", () => {
  it("hands the paired server's connection details to the client factory", async () => {
    const server = makeServer("a", { ip: "203.0.113.7", port: 28083, playerId: "765" });
    const { core, clientFactory } = setup({ servers: [server], credentials: makeStoredCreds() });
    await core.start();
    await core.connectServer("a");

    expect(clientFactory).toHaveBeenCalledTimes(1);
    expect(clientFactory).toHaveBeenCalledWith({
      companion: { serverId: "a", getAuthToken: expect.any(Function) },
      ip: "203.0.113.7",
      port: 28083,
      playerId: "765",
      playerToken: "tok-a",
      // bot-core re-subscribes itself on reconnect, re-arming auto-revert timers.
      resubscribeOnReconnect: false,
    });
  });

  // Regression (live test 2026-11-16): current servers' pairings carry no
  // ip/port, so the only route is Facepunch's companion socket by server id.
  it("routes a server with no ip/port through the companion socket with the Steam token", async () => {
    const server = makeServer("a", { ip: undefined, port: undefined });
    const { core, clientFactory } = setup({ servers: [server], credentials: makeStoredCreds() });
    await core.start();
    await core.connectServer("a");

    const opts = clientFactory.mock.calls[0]![0];
    expect(opts.companion?.serverId).toBe("a");
    expect(opts.companion?.getAuthToken()).toBe("steam");
    expect(opts.ip).toBeUndefined();
  });

  it("hands clients the refreshed Steam token after a credential refresh", async () => {
    const { core, clientFactory } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    const getAuthToken = clientFactory.mock.calls[0]![0].companion!.getAuthToken;

    await core.refreshCredentials();

    expect(getAuthToken()).toBe("rotated");
  });

  // Regression (live test 2026-11-16): a pairing push replayed during startup
  // connected the same server while the startup connect was still in flight.
  it("shares one attempt between overlapping calls: one client, one connect", async () => {
    const { core, clientFactory, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1)],
      credentials: makeStoredCreds(),
    });
    await core.start();

    await Promise.all([core.connectServer("a"), core.connectServer("a")]);

    expect(clientFactory).toHaveBeenCalledTimes(1);
    expect(clientFor("a").connect).toHaveBeenCalledTimes(1);
    expect(clientFor("a").getEntityInfo).toHaveBeenCalledTimes(1);
  });

  it("starts a fresh attempt once the previous one has settled", async () => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    await core.connectServer("a");
    expect(clientFor("a").connect).toHaveBeenCalledTimes(2);
  });

  it("shares a failure with every overlapping caller, then allows a retry", async () => {
    const { core, clientFactory, clientFor } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    client.connect.mockRejectedValueOnce(new Error("handshake refused"));

    const outcomes = await Promise.allSettled([core.connectServer("a"), core.connectServer("a")]);
    expect(outcomes.map((o) => o.status)).toEqual(["rejected", "rejected"]);
    expect(client.connect).toHaveBeenCalledTimes(2);

    await core.connectServer("a");
    expect(client.connect).toHaveBeenCalledTimes(3);
    expect(clientFactory).toHaveBeenCalledTimes(1);
  });

  it("is idempotent: a second call reuses the client and re-subscribes", async () => {
    const { core, clientFactory, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1), makeEntity("a", 2)],
    });
    await core.start();
    await core.connectServer("a");
    await core.connectServer("a");

    const client = clientFor("a");
    expect(clientFactory).toHaveBeenCalledTimes(1);
    expect(client.connect).toHaveBeenCalledTimes(2);
    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([1, 2, 1, 2]);
  });

  it("does not double-wire broadcasts when connectServer is called twice", async () => {
    const { core, clientFor } = setup({ servers: [makeServer("a")] });
    const seen: EntityChange[] = [];
    core.on("entityChanged", ({ change: c }) => seen.push(c));
    await core.start();
    await core.connectServer("a");
    await core.connectServer("a");

    clientFor("a").emit("entityChanged", change(9, true));

    expect(seen).toHaveLength(1);
  });

  it("seeds interest from persisted entities but never subscribes to cameras", async () => {
    const { core, clientFor } = setup({ servers: [makeServer("a")] });
    await core.start();
    const camera = await core.addCamera("a", "CAM1");
    expect(camera.entityId).toBeLessThan(0);
    await core.setEntityLabel("a", camera.entityId, "Gate cam");
    await core.connectServer("a");

    expect(clientFor("a").getEntityInfo).not.toHaveBeenCalled();
  });

  it("one entity failing to re-subscribe does not stop the others", async () => {
    const { core, clientFor, logger } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1), makeEntity("a", 2), makeEntity("a", 3)],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    client.getEntityInfo.mockClear();
    client.getEntityInfo.mockImplementation(async (entityId: number) => {
      if (entityId === 2) throw new Error("not_found");
      return { entityId, type: "switch", value: false, items: [] };
    });

    // A reconnect re-subscribes everything; entity 2 is gone from the server.
    await expect(core.connectServer("a")).resolves.toBeUndefined();

    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([1, 2, 3]);
    expect(logger.warned("re-subscribe getEntityInfo failed")).toBe(true);
    expect(logger.warnings).toHaveLength(1);
    expect(logger.warnings[0]!.obj).toMatchObject({ serverId: "a", entityId: 2 });
  });

  it("toggleEntity returns the fresh info and keeps the entity subscribed across reconnects", async () => {
    const { core, clientFor } = setup({ servers: [makeServer("a")] });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    client.getEntityInfo.mockResolvedValueOnce({
      entityId: 7,
      type: "switch",
      value: true,
      items: [],
    });

    const info = await core.toggleEntity("a", 7, true);

    expect(client.setEntityValue).toHaveBeenCalledWith(7, true);
    expect(info).toEqual({ entityId: 7, type: "switch", value: true, items: [] });

    client.getEntityInfo.mockClear();
    await core.connectServer("a");
    expect(client.getEntityInfo).toHaveBeenCalledWith(7);
  });

  it("a failed toggle propagates the client's error unchanged", async () => {
    const { core, clientFor } = setup({ servers: [makeServer("a")] });
    await core.start();
    await core.connectServer("a");
    const failure = Object.assign(new Error("gone"), { name: "EntityNotFoundError" });
    clientFor("a").setEntityValue.mockRejectedValueOnce(failure);

    await expect(core.toggleEntity("a", 7, true)).rejects.toBe(failure);
  });

  it("a removed entity is no longer re-subscribed on reconnect", async () => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1), makeEntity("a", 2)],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");

    await core.removeEntity("a", 1);
    client.getEntityInfo.mockClear();
    await core.connectServer("a");

    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([2]);
  });

  it("a removed entity is untracked on the client, so its own reconnect skips it too", async () => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1), makeEntity("a", 2)],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    expect([...client.tracked]).toEqual([1, 2]);

    await core.removeEntity("a", 1);

    expect(client.untrackEntity.mock.calls).toEqual([[1]]);
    // An automatic reconnect must not request the removed entity again, from
    // either layer's set.
    client.getEntityInfo.mockClear();
    await client.simulateAutoReconnect();
    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([2]);
  });

  it("a server that is down when the app starts is picked up once the client gets through", async () => {
    // The PC started before the game server did: the first connect fails, and
    // the client then keeps retrying by itself.
    const { core, clientFactory, logger } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1), makeEntity("a", 2)],
      credentials: makeStoredCreds(),
    });
    await core.start();
    const unreachable = new ConnectionError("companion socket can't reach the game server");
    clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      client.connect.mockRejectedValueOnce(unreachable);
      return client as never;
    });
    const statuses: string[] = [];
    core.on("serverStatusChanged", (e) => statuses.push(`${e.previous}→${e.status}`));
    const refreshed: number[] = [];
    core.on("entityRefreshed", (e) => refreshed.push(e.entityId));

    // The caller is told why; the server is in its start-up grace meanwhile.
    await expect(core.connectServer("a")).rejects.toBe(unreachable);
    expect(core.getServerStatus("a")).toEqual({
      status: "reconnecting",
      connectingSince: CLOCK_NOW,
    });
    const client = clientFactory.mock.results[0]!.value as FakeClient;
    expect(client.getEntityInfo).not.toHaveBeenCalled();

    // One of the client's own retries connects: nobody called connectServer.
    client.connected = true;
    client.emit("connected");
    await flushMicrotasks();

    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(statuses).toEqual(["offline→reconnecting", "reconnecting→connected"]);
    expect(core.isServerConnected("a")).toBe(true);
    // Its paired devices are requested, so the server broadcasts their changes.
    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([1, 2]);
    expect(refreshed).toEqual([1, 2]);
    expect(logger.logged("info", "rust+ entities re-subscribed")).toEqual([
      { serverId: "a", requested: 2, refreshed: 2, failed: 0 },
    ]);
  });

  it("removing an entity on a server that was never connected touches no client", async () => {
    const { core, clients, store } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1)],
    });
    await core.start();

    await expect(core.removeEntity("a", 1)).resolves.toBeUndefined();

    expect(clients).toEqual([]);
    expect(store.getEntity("a", 1)).toBeUndefined();
  });

  it("removing an unknown entity does not untrack anything", async () => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1)],
    });
    await core.start();
    await core.connectServer("a");

    await core.removeEntity("a", 999);

    expect(clientFor("a").untrackEntity).not.toHaveBeenCalled();
  });

  it("getCameraFrame asks the client for frame 0 of the given identifier", async () => {
    const { core, clientFor } = setup({ servers: [makeServer("a")] });
    await core.start();
    await core.connectServer("a");

    const frame = await core.getCameraFrame("a", "CAM1");

    expect(clientFor("a").getCameraFrame).toHaveBeenCalledWith("CAM1", 0);
    expect(frame).toEqual(new Uint8Array([1]));
  });

  it("getCameraFrame passes the client's CameraUnavailableError through unchanged", async () => {
    const { core, clientFor } = setup({ servers: [makeServer("a")] });
    await core.start();
    await core.connectServer("a");
    const refusal = new CameraUnavailableError("server error: player_online", {
      reason: "playerOnline",
    });
    clientFor("a").getCameraFrame.mockRejectedValueOnce(refusal);

    const err = await core.getCameraFrame("a", "CAM1").catch((e: unknown) => e);

    expect(err).toBe(refusal);
    expect(err).toMatchObject({ name: "CameraUnavailableError", reason: "playerOnline" });
  });
});

// ── start-on-login preference ────────────────────────────────────────────────

/**
 * A store whose config writes reject without applying anything, as the
 * `StateStore` contract has a failed write leave later reads.
 */
class RefusingConfigStore extends InMemoryStateStore {
  constructor(
    seed: Seed,
    private readonly failure: Error,
  ) {
    super(seed);
  }

  override async setConfig(_config: AppConfig): Promise<void> {
    throw this.failure;
  }
}

/**
 * A store whose config writes apply and then reject: what the `StateStore`
 * contract allows when another write overtook the failing save and kept it.
 */
class OvertakenConfigStore extends InMemoryStateStore {
  constructor(
    seed: Seed,
    private readonly failure: Error,
  ) {
    super(seed);
  }

  override async setConfig(config: AppConfig): Promise<void> {
    await super.setConfig(config);
    throw this.failure;
  }
}

describe("BotCore start-on-login preference", () => {
  it.each([true, false])("persists %s and announces it to the host", async (enabled) => {
    const { core, store } = setup({
      config: { startOnLogin: !enabled, roleCapabilities: { admin: ["A"], user: [] } },
    });
    await core.start();
    const announced: { enabled: boolean }[] = [];
    core.on("startOnLoginChanged", (e) => announced.push(e));

    await core.setStartOnLogin(enabled);

    expect(core.getConfig().startOnLogin).toBe(enabled);
    expect(store.getConfig().startOnLogin).toBe(enabled);
    expect(announced).toEqual([{ enabled }]);
  });

  it("leaves the rest of the config untouched", async () => {
    const config: AppConfig = {
      startOnLogin: false,
      controlChannelId: "chan",
      loggingChannelId: "log",
      roleCapabilities: { admin: ["A"], user: ["U"] },
      pushover: { appToken: "app", userKey: "user" },
    };
    const { core } = setup({ config });
    await core.start();

    await core.setStartOnLogin(true);

    expect(core.getConfig()).toEqual({ ...config, startOnLogin: true });
  });

  it("announces only after the preference is persisted", async () => {
    const { core, store } = setup();
    await core.start();
    const persistedWhenAnnounced: boolean[] = [];
    core.on("startOnLoginChanged", () => {
      persistedWhenAnnounced.push(store.getConfig().startOnLogin);
    });

    await core.setStartOnLogin(true);

    expect(persistedWhenAnnounced).toEqual([true]);
  });

  it("a save the store refuses is rethrown, announces nothing and leaves the stored value", async () => {
    const failure = new Error("disk full");
    const { core, store } = setup(
      { config: { startOnLogin: false, roleCapabilities: { admin: ["A"], user: [] } } },
      { makeStore: (seed) => new RefusingConfigStore(seed, failure) },
    );
    await core.start();
    const announced: { enabled: boolean }[] = [];
    core.on("startOnLoginChanged", (e) => announced.push(e));

    await expect(core.setStartOnLogin(true)).rejects.toBe(failure);

    expect(store.getConfig().startOnLogin).toBe(false);
    expect(core.getConfig().startOnLogin).toBe(false);
    expect(announced).toEqual([]);
  });

  it("a failed save whose change stayed stored is announced, so the login item follows it, then rethrown", async () => {
    const failure = new Error("EPERM: rename");
    const { core, store } = setup(
      { config: { startOnLogin: false, roleCapabilities: { admin: ["A"], user: [] } } },
      { makeStore: (seed) => new OvertakenConfigStore(seed, failure) },
    );
    await core.start();
    const announced: { enabled: boolean }[] = [];
    core.on("startOnLoginChanged", (e) => announced.push(e));

    await expect(core.setStartOnLogin(true)).rejects.toBe(failure);

    expect(store.getConfig().startOnLogin).toBe(true);
    expect(announced).toEqual([{ enabled: true }]);
  });
});

// ── event fan-out ────────────────────────────────────────────────────────────

describe("BotCore event fan-out", () => {
  it("tags each client's broadcasts with its own server id", async () => {
    const { core, clientFor } = setup({ servers: [makeServer("a"), makeServer("bb")] });
    const changes: { serverId: string; entityId: number }[] = [];
    const chats: { serverId: string; text: string }[] = [];
    core.on("entityChanged", ({ serverId, change: c }) =>
      changes.push({ serverId, entityId: c.entityId }),
    );
    core.on("teamChat", ({ serverId, message }) => chats.push({ serverId, text: message.message }));
    await core.start();
    await core.connectServer("a");
    await core.connectServer("bb");

    const chat: TeamChatMessage = {
      steamId: "1",
      name: "n",
      message: "from bb",
      color: "",
      time: 0,
    };
    clientFor("bb").emit("entityChanged", change(1, true));
    clientFor("a").emit("entityChanged", change(1, false));
    clientFor("bb").emit("teamChat", chat);

    expect(changes).toEqual([
      { serverId: "bb", entityId: 1 },
      { serverId: "a", entityId: 1 },
    ]);
    expect(chats).toEqual([{ serverId: "bb", text: "from bb" }]);
  });

  it("reports connect and disconnect per server, carrying the close reason", async () => {
    const { core, clientFor } = setup({ servers: [makeServer("a"), makeServer("bb")] });
    const statuses: { serverId: string; status: string; reason?: string }[] = [];
    core.on("serverStatusChanged", (s) => statuses.push(s));
    await core.start();
    await core.connectServer("a");
    await core.connectServer("bb");

    clientFor("a").emit("disconnected", { code: 1006, reason: "socket dropped" });

    expect(statuses).toEqual([
      { serverId: "a", status: "reconnecting", previous: "offline", connectingSince: CLOCK_NOW },
      { serverId: "a", status: "connected", previous: "reconnecting" },
      { serverId: "bb", status: "reconnecting", previous: "offline", connectingSince: CLOCK_NOW },
      { serverId: "bb", status: "connected", previous: "reconnecting" },
      {
        serverId: "a",
        status: "reconnecting",
        previous: "connected",
        lastSeenAt: CLOCK_NOW,
        reason: "socket dropped",
      },
    ]);
    expect(core.isServerConnected("a")).toBe(false);
    expect(core.isServerConnected("bb")).toBe(true);
  });

  it("absorbs a client 'error' event instead of crashing the process", async () => {
    const { core, clientFor, logger } = setup({ servers: [makeServer("a")] });
    await core.start();
    await core.connectServer("a");

    expect(() => clientFor("a").emit("error", new Error("decode failed"))).not.toThrow();
    expect(logger.warned("rustplus client error")).toBe(true);
  });

  it("re-pairing a server keeps its addedAt and panel message ids", async () => {
    const original = makeServer("a", {
      addedAt: "2026-01-01T00:00:00.000Z",
      panelMessageIds: { server: "server-msg", switches: ["switches-msg"] },
      statusPanelMessageId: "status-msg",
      teamPanelMessageId: "team-msg",
    });
    const { core, fcm, store } = setup({ servers: [original] });
    const paired: PairedServer[] = [];
    core.on("serverPaired", (s) => paired.push(s));
    await core.start();

    fcm.emit("serverPairing", makePairing({ name: "Renamed", playerToken: "rotated-token" }));
    await flushMicrotasks();

    expect(paired).toHaveLength(1);
    expect(store.getServer("a")).toMatchObject({
      name: "Renamed",
      playerToken: "rotated-token",
      addedAt: "2026-01-01T00:00:00.000Z",
      panelMessageIds: { server: "server-msg", switches: ["switches-msg"] },
      statusPanelMessageId: "status-msg",
      teamPanelMessageId: "team-msg",
    });
  });

  it("maps the pairing payload's entity type number to a logical kind", async () => {
    const { core, fcm, store } = setup({ servers: [makeServer("a")] });
    await core.start();

    const cases: [number | undefined, PairedEntity["entityType"]][] = [
      [1, "switch"],
      [2, "alarm"],
      [3, "storageMonitor"],
      [undefined, "switch"],
    ];
    for (const [index, [raw]] of cases.entries()) {
      fcm.emit(
        "entityPairing",
        makePairing({ type: "entity", entityId: 100 + index, entityType: raw }),
      );
    }
    await flushMicrotasks();

    for (const [index, [, kind]] of cases.entries()) {
      expect(store.getEntity("a", 100 + index)?.entityType, String(index)).toBe(kind);
    }
  });

  it("a Pushover delivery failure is logged, not thrown into the broadcast path", async () => {
    const pushover = vi.fn<PushoverNotifier>(async () => {
      throw new Error("pushover 500");
    });
    const { core, clientFor, logger } = setup(
      {
        config: {
          startOnLogin: false,
          roleCapabilities: { admin: [], user: [] },
          pushover: { appToken: "app", userKey: "user" },
        } as AppConfig,
        servers: [makeServer("a")],
        entities: [makeEntity("a", 3, { entityType: "alarm", pushoverSeverity: "high" })],
      },
      { pushover },
    );
    const seen: EntityChange[] = [];
    core.on("entityChanged", ({ change: c }) => seen.push(c));
    await core.start();
    await core.connectServer("a");

    clientFor("a").emit("entityChanged", change(3, true));
    await flushMicrotasks();

    expect(seen).toHaveLength(1);
    expect(pushover).toHaveBeenCalledTimes(1);
    expect(pushover.mock.calls[0]![0]).toMatchObject({
      appToken: "app",
      userKey: "user",
      priority: 1,
    });
    expect(logger.warned("pushover: send failed")).toBe(true);
  });
});

// ── handled push ids ─────────────────────────────────────────────────────────

describe("BotCore handled push id persistence", () => {
  it("persists each handled push id so the next listener start seeds it", async () => {
    const { core, fcm, store } = setup({ credentials: makeStoredCreds() });
    const add = vi.spyOn(store, "addPersistentIds");
    await core.start();

    fcm.emit("pushHandled", "push-1");
    fcm.emit("pushHandled", "push-2");
    await flushMicrotasks();

    expect(add.mock.calls).toEqual([[["push-1"]], [["push-2"]]]);

    // The ids reach the next listener start (what a restart's start does).
    vi.useFakeTimers();
    const wait = core.beginPairing();
    await vi.advanceTimersByTimeAsync(50);
    await wait;
    expect(fcm.startListening).toHaveBeenLastCalledWith(makeFcmCreds(), ["push-1", "push-2"]);
  });

  it("a failing store write is logged, not thrown", async () => {
    const { core, fcm, store, logger } = setup();
    vi.spyOn(store, "addPersistentIds").mockRejectedValue(new Error("disk full"));
    await core.start();

    fcm.emit("pushHandled", "push-1");
    await flushMicrotasks();

    expect(logger.warned("fcm: failed to persist push id")).toBe(true);
  });

  it("the store keeps only the newest MAX_PERSISTENT_IDS ids", async () => {
    const { core, fcm, store } = setup({ persistentIds: ["oldest"] });
    await core.start();

    for (let i = 0; i < MAX_PERSISTENT_IDS; i++) fcm.emit("pushHandled", `push-${i}`);
    await flushMicrotasks();

    const ids = await store.getPersistentIds();
    expect(ids).toHaveLength(MAX_PERSISTENT_IDS);
    expect(ids).not.toContain("oldest");
    expect(ids[0]).toBe("push-0");
    expect(ids.at(-1)).toBe(`push-${MAX_PERSISTENT_IDS - 1}`);
  });
});

// A handled push id belongs to the device that received it. The stored list
// names no device and was handed back whole at every listener start, so a newly
// registered device logged in with the old device's ids.
describe("BotCore handled push ids on a new device", () => {
  const CLEARED = "handled push ids cleared: a new push device was saved";

  it("registering a new device over stored credentials clears the ids, and the re-opened listener gets none", async () => {
    const { core, fcm, store, logger } = setup({
      credentials: makeStoredCreds(),
      persistentIds: ["old-1", "old-2"],
    });
    await core.start();
    await core.startPushListener();
    expect(fcm.startListening).toHaveBeenLastCalledWith(makeFcmCreds(), ["old-1", "old-2"]);

    const creds = await core.registerCredentials({ onSteamLogin: async () => {} });

    expect(await store.getPersistentIds()).toEqual([]);
    expect(fcm.startListening).toHaveBeenCalledTimes(2);
    expect(fcm.startListening).toHaveBeenLastCalledWith(creds, []);
    // The count only, never the ids.
    expect(logger.logged("info", CLEARED)).toEqual([{ job: "register", cleared: 2 }]);
  });

  it("a first registration, with no credentials stored, also ends with no ids", async () => {
    const { core, fcm, store } = setup({ persistentIds: ["stray-1"] });
    await core.start();

    const creds = await core.registerCredentials(
      { onSteamLogin: async () => {} },
      { discordBotToken: "bot" },
    );

    expect(await store.getPersistentIds()).toEqual([]);
    await core.startPushListener();
    expect(fcm.startListening).toHaveBeenCalledWith(creds, []);
  });

  it("ids handled on the new device are kept from then on", async () => {
    const { core, fcm, store } = setup({
      credentials: makeStoredCreds(),
      persistentIds: ["old-1"],
    });
    await core.start();
    await core.registerCredentials({ onSteamLogin: async () => {} });

    fcm.emit("pushHandled", "new-1");
    await flushMicrotasks();
    // A write that keeps the device keeps them.
    await core.refreshCredentials();

    expect(await store.getPersistentIds()).toEqual(["new-1"]);
  });

  it("only a new device clears them: a refresh, a renewal and a bot token save keep the ids", async () => {
    const { core, store, logger } = setup({
      credentials: makeStoredCreds(),
      persistentIds: ["old-1", "old-2"],
    });
    const clear = vi.spyOn(store, "clearPersistentIds");
    await core.start();

    await core.refreshCredentials();
    await core.renewCredentials({ onSteamLogin: async () => {} });
    await core.saveDiscordBotToken("bot-2");

    expect(clear).not.toHaveBeenCalled();
    expect(await store.getPersistentIds()).toEqual(["old-1", "old-2"]);
    expect(logger.logged("info", CLEARED)).toEqual([]);

    // The same store, once a write does change the device.
    await core.registerCredentials({ onSteamLogin: async () => {} });
    expect(clear).toHaveBeenCalledTimes(1);
    expect(await store.getPersistentIds()).toEqual([]);
  });

  // Credentials first: a crash between the two then leaves the new device with
  // the old ids (harmless), never the old device with its ids forgotten.
  it("saves the credentials before it clears the ids, and clears nothing when the save fails", async () => {
    const { core, store } = setup({ credentials: makeStoredCreds(), persistentIds: ["old-1"] });
    await core.start();
    const save = vi.spyOn(store, "setCredentials");
    /** The Steam token stored at the moment the ids are cleared. */
    const storedAtClear: (string | undefined)[] = [];
    const clearIds = store.clearPersistentIds.bind(store);
    const clear = vi.spyOn(store, "clearPersistentIds").mockImplementation(async () => {
      storedAtClear.push((await store.getCredentials())?.fcm.steamAuthToken);
      await clearIds();
    });

    save.mockRejectedValueOnce(new Error("disk full"));
    await expect(core.registerCredentials({ onSteamLogin: async () => {} })).rejects.toThrow(
      "disk full",
    );
    expect(clear).not.toHaveBeenCalled();
    expect(await store.getPersistentIds()).toEqual(["old-1"]);

    await core.registerCredentials({ onSteamLogin: async () => {} });

    expect(clear).toHaveBeenCalledTimes(1);
    expect(save.mock.invocationCallOrder[1]!).toBeLessThan(clear.mock.invocationCallOrder[0]!);
    expect(storedAtClear).toEqual(["registered"]);
    expect(await store.getPersistentIds()).toEqual([]);
  });

  it("a failing clear is logged and does not fail the registration", async () => {
    const { core, fcm, store, logger } = setup({
      credentials: makeStoredCreds(),
      persistentIds: ["old-1"],
    });
    vi.spyOn(store, "clearPersistentIds").mockRejectedValue(new Error("disk full"));
    await core.start();
    await core.startPushListener();
    const changes: unknown[] = [];
    core.on("credentialsChanged", (c) => changes.push(c));

    const creds = await core.registerCredentials({ onSteamLogin: async () => {} });

    expect(logger.warned("clearing the handled push ids for a new push device failed")).toBe(true);
    // The job went on as if it had worked: saved, re-opened, announced.
    expect((await store.getCredentials())?.fcm).toEqual(creds);
    expect(fcm.startListening).toHaveBeenLastCalledWith(creds, ["old-1"]);
    expect(changes).toEqual([{ steamTokenChanged: true, deviceChanged: true }]);
    expect(core.credentialJobRunning).toBe(false);
  });
});

// ── pairing wait ─────────────────────────────────────────────────────────────

describe("BotCore pairing wait", () => {
  it("resolves on its own after the pairing timeout and detaches its listeners", async () => {
    vi.useFakeTimers();
    const { core, fcm } = setup({ credentials: makeStoredCreds(), persistentIds: ["p1"] });
    await core.start();
    const baseline = fcm.listenerCount("serverPairing");

    let settled = false;
    const wait = core.beginPairing().then(() => {
      settled = true;
    });
    await vi.advanceTimersByTimeAsync(0); // let the listener arm before the clock moves
    await vi.advanceTimersByTimeAsync(49);
    expect(settled).toBe(false);
    expect(fcm.listenerCount("serverPairing")).toBe(baseline + 1);

    await vi.advanceTimersByTimeAsync(1);
    await wait;

    expect(settled).toBe(true);
    expect(fcm.startListening).toHaveBeenCalledWith(makeFcmCreds(), ["p1"]);
    expect(fcm.listenerCount("serverPairing")).toBe(baseline);
    expect(fcm.listenerCount("entityPairing")).toBe(baseline);
  });

  it("an entity pairing settles the wait and leaves no timer behind", async () => {
    vi.useFakeTimers();
    const { core, fcm } = setup({ credentials: makeStoredCreds(), servers: [makeServer("a")] });
    await core.start();

    const wait = core.beginPairing();
    await vi.advanceTimersByTimeAsync(0);
    fcm.emit("entityPairing", makePairing({ type: "entity", entityId: 4, entityType: 1 }));
    await wait;

    expect(vi.getTimerCount()).toBe(0);
  });

  it("can be armed again after a previous wait has settled", async () => {
    vi.useFakeTimers();
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();

    const first = core.beginPairing();
    await vi.advanceTimersByTimeAsync(0);
    fcm.emit("serverPairing", makePairing());
    await first;

    let secondSettled = false;
    const second = core.beginPairing().then(() => {
      secondSettled = true;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(secondSettled).toBe(false);
    fcm.emit("serverPairing", makePairing());
    await second;

    // The listener stayed armed between the waits: it is armed once.
    expect(fcm.startListening).toHaveBeenCalledTimes(1);
    expect(fcm.stopListening).not.toHaveBeenCalled();
  });
});

// ── credential refresh ───────────────────────────────────────────────────────

describe("BotCore credential refresh", () => {
  it("replaces every client with a fresh one after a refresh", async () => {
    const { core, clients, clientFactory, store } = setup({
      credentials: makeStoredCreds(),
      servers: [makeServer("a"), makeServer("bb")],
    });
    await core.start();
    await core.connectServer("a");
    await core.connectServer("bb");
    const [oldA, oldB] = clients;

    const refreshed = await core.refreshCredentials();

    expect(refreshed.steamAuthToken).toBe("rotated");
    expect(await store.getCredentials()).toMatchObject({
      discordBotToken: "bot",
      steamTokenExpiresAt: "2099-01-01T00:00:00.000Z",
      fcm: { steamAuthToken: "rotated" },
    });
    expect(oldA!.disconnect).toHaveBeenCalledTimes(1);
    expect(oldB!.disconnect).toHaveBeenCalledTimes(1);
    expect(clientFactory).toHaveBeenCalledTimes(4);
    expect(core.isServerConnected("a")).toBe(true);
    expect(core.isServerConnected("bb")).toBe(true);
  });

  it("one server failing to reconnect does not strand the others", async () => {
    const { core, clientFactory, logger } = setup({
      credentials: makeStoredCreds(),
      servers: [makeServer("a"), makeServer("bb")],
    });
    await core.start();
    await core.connectServer("a");
    await core.connectServer("bb");
    // The replacement client for "a" (first to be rebuilt) refuses to connect.
    clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      client.connect.mockRejectedValue(new Error("refused"));
      return client as never;
    });

    await expect(core.refreshCredentials()).resolves.toMatchObject({ steamAuthToken: "rotated" });

    expect(logger.warned("reconnect after refresh failed")).toBe(true);
    expect(core.isServerConnected("a")).toBe(false);
    expect(core.isServerConnected("bb")).toBe(true);
  });

  // bot-core's own jobs are the only writers: fcm's event is not a second one.
  it("writes nothing on fcm's own credentialsRefreshed event", async () => {
    const { core, fcm, store } = setup({ credentials: makeStoredCreds() });
    const set = vi.spyOn(store, "setCredentials");
    await core.start();

    fcm.emit(
      "credentialsRefreshed",
      makeFcmCreds({ steamAuthToken: "pushed", steamTokenExpiresAt: "2030-01-01T00:00:00.000Z" }),
    );
    await flushMicrotasks();

    expect(set).not.toHaveBeenCalled();
    expect(await store.getCredentials()).toEqual(makeStoredCreds());
  });

  it("ignores an fcm credential refresh when nothing is stored yet", async () => {
    const { core, fcm, store } = setup();
    await core.start();

    fcm.emit("credentialsRefreshed", makeFcmCreds({ steamAuthToken: "pushed" }));
    await flushMicrotasks();

    expect(await store.getCredentials()).toBeUndefined();
  });
});

// ── credential queue (bot-core is the only writer) ──────────────────────────

describe("BotCore credential queue", () => {
  /** Record every `credentialsChanged` the core emits. */
  function changesOf(core: BotCore): BotCoreEventMap["credentialsChanged"][0][] {
    const changes: BotCoreEventMap["credentialsChanged"][0][] = [];
    core.on("credentialsChanged", (c) => changes.push(c));
    return changes;
  }

  it("a refresh in flight across a renewal does not write the older token back", async () => {
    const { core, fcm, store, clientFactory } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    const network = deferred<FcmCredentials>();
    fcm.refresh.mockImplementationOnce(() => network.promise);

    const refreshing = core.refreshCredentials();
    await flushMicrotasks();
    await core.renewCredentials({ onSteamLogin: async () => {} });
    // Facepunch answers the refresh, started from the token the renewal replaced.
    network.resolve(makeFcmCreds({ steamAuthToken: "rotated", steamTokenExpiresAt: "2098" }));
    const result = await refreshing;

    expect(result.steamAuthToken).toBe("renewed");
    expect(await store.getCredentials()).toEqual({
      ...makeStoredCreds(),
      fcm: makeFcmCreds({
        steamAuthToken: "renewed",
        steamTokenExpiresAt: "2099-02-01T00:00:00.000Z",
      }),
      steamTokenExpiresAt: "2099-02-01T00:00:00.000Z",
    });
    expect(clientFactory.mock.calls.at(-1)![0].companion!.getAuthToken()).toBe("renewed");
  });

  it("a renewal still signing in across a refresh writes its newer token last", async () => {
    const { core, store } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const window = deferred();

    const renewing = core.renewCredentials({ onSteamLogin: () => window.promise });
    await flushMicrotasks();
    await core.refreshCredentials();
    expect((await store.getCredentials())?.fcm.steamAuthToken).toBe("rotated");
    window.resolve();
    await renewing;

    expect((await store.getCredentials())?.fcm.steamAuthToken).toBe("renewed");
  });

  it("serialises writes: each job reads the bundle the previous one wrote", async () => {
    const { core, store } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const disk = deferred();
    const set = vi.spyOn(store, "setCredentials");
    // The renewal's write is slow to reach the disk.
    set.mockImplementationOnce(async (c) => {
      await disk.promise;
      return InMemoryStateStore.prototype.setCredentials.call(store, c);
    });

    const renewing = core.renewCredentials({ onSteamLogin: async () => {} });
    await vi.waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    const saving = core.saveDiscordBotToken("bot-2");
    await flushMicrotasks();
    // The token save waits for the renewal's write instead of reading around it.
    expect(set).toHaveBeenCalledTimes(1);
    disk.resolve();
    await Promise.all([renewing, saving]);

    expect(set).toHaveBeenCalledTimes(2);
    expect(await store.getCredentials()).toMatchObject({
      discordBotToken: "bot-2",
      fcm: { steamAuthToken: "renewed" },
    });
  });

  it("is not held while the Steam window is open", async () => {
    const { core, store } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const window = deferred();

    const renewing = core.renewCredentials({ onSteamLogin: () => window.promise });
    await flushMicrotasks();
    // Another job goes through while the person is still signing in.
    await expect(core.saveDiscordBotToken("bot-2")).resolves.toBe(true);
    expect((await store.getCredentials())?.discordBotToken).toBe("bot-2");

    window.resolve();
    await renewing;

    // The renewal re-read the bundle and wrote only its own fields.
    expect(await store.getCredentials()).toMatchObject({
      discordBotToken: "bot-2",
      fcm: { steamAuthToken: "renewed" },
    });
  });

  it("a failed write rejects its job and does not stall the queue", async () => {
    const { core, store } = setup({ credentials: makeStoredCreds() });
    await core.start();
    vi.spyOn(store, "setCredentials").mockRejectedValueOnce(new Error("disk full"));

    await expect(core.refreshCredentials()).rejects.toThrow("disk full");
    await expect(core.saveDiscordBotToken("bot-2")).resolves.toBe(true);

    expect((await store.getCredentials())?.discordBotToken).toBe("bot-2");
  });

  it("a refresh in flight across a reset writes nothing back", async () => {
    const { core, fcm, store } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const network = deferred<FcmCredentials>();
    fcm.refresh.mockImplementationOnce(() => network.promise);

    const refreshing = core.refreshCredentials();
    await flushMicrotasks();
    await core.reset();
    network.resolve(makeFcmCreds({ steamAuthToken: "rotated" }));

    await expect(refreshing).rejects.toBeInstanceOf(StateError);
    expect(await store.getCredentials()).toBeUndefined();
  });

  it("credentialsChanged says what a write changed, without secrets", async () => {
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const changes = changesOf(core);

    await core.refreshCredentials();
    await core.saveDiscordBotToken("bot-2");
    fcm.refresh.mockImplementationOnce(async (c) => ({ ...c, steamTokenExpiresAt: "2099-05" }));
    await core.refreshCredentials();
    await core.registerCredentials({ onSteamLogin: async () => {} });

    expect(changes).toEqual([
      { steamTokenChanged: true, deviceChanged: false },
      { steamTokenChanged: false, deviceChanged: false },
      { steamTokenChanged: false, deviceChanged: false },
      { steamTokenChanged: true, deviceChanged: true },
    ]);
  });

  it("reports a first registration as both a new token and a new device", async () => {
    const { core } = setup();
    await core.start();
    const changes = changesOf(core);

    await core.registerCredentials({ onSteamLogin: async () => {} }, { discordBotToken: "bot" });

    expect(changes).toEqual([{ steamTokenChanged: true, deviceChanged: true }]);
  });

  // Saving credentials used to reconnect every game server, even with the same token.
  it("a refresh that leaves the Steam token unchanged reconnects no server", async () => {
    const { core, fcm, store, clientFactory, clientFor } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    fcm.refresh.mockImplementationOnce(async (c) => ({ ...c, steamTokenExpiresAt: "2099-05" }));

    await core.refreshCredentials();

    expect((await store.getCredentials())?.steamTokenExpiresAt).toBe("2099-05");
    expect(clientFor("a").disconnect).not.toHaveBeenCalled();
    expect(clientFactory).toHaveBeenCalledTimes(1);
    expect(core.isServerConnected("a")).toBe(true);
  });

  it("an unchanged token the companion socket had refused still reconnects the servers", async () => {
    const { core, fcm, clientFactory, clientFor } = setup({
      servers: [makeServer("a", { ip: undefined, port: undefined })],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    clientFor("a").emit("authRejected", new AuthError("HTTP 403", { credential: "authToken" }));
    await flushMicrotasks();
    fcm.refresh.mockImplementationOnce(async (c) => ({ ...c }));

    await core.refreshCredentials();

    expect(clientFactory).toHaveBeenCalledTimes(2);
    expect(clientFactory.mock.calls[1]![0].companion!.getAuthToken()).toBe("steam");
  });

  it("a Discord bot token save reconnects no server, even while the Steam token is refused", async () => {
    const { core, clientFactory, clientFor } = setup({
      servers: [makeServer("a", { ip: undefined, port: undefined })],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    clientFor("a").emit("authRejected", new AuthError("HTTP 403", { credential: "authToken" }));
    await flushMicrotasks();

    await core.saveDiscordBotToken("bot-2");

    expect(clientFactory).toHaveBeenCalledTimes(1);
    expect(await core.checkAuthToken(Date.parse("2026-06-01T00:00:00.000Z"))).toBe("rejected");
  });

  it("saveDiscordBotToken writes nothing and says so when nothing is stored yet", async () => {
    const { core, store } = setup();
    await core.start();
    const changes = changesOf(core);

    await expect(core.saveDiscordBotToken("bot")).resolves.toBe(false);
    await expect(core.saveDiscordBotToken("")).rejects.toBeInstanceOf(ValidationError);

    expect(await store.getCredentials()).toBeUndefined();
    expect(changes).toEqual([]);
  });

  it("registerCredentials stores the new device with the bot token the wizard holds", async () => {
    const { core, fcm, store } = setup();
    await core.start();
    const onSteamLogin = vi.fn(async () => {});

    const creds = await core.registerCredentials({ onSteamLogin }, { discordBotToken: "bot-w" });

    expect(fcm.register).toHaveBeenCalledWith({ onSteamLogin });
    expect(onSteamLogin).toHaveBeenCalledOnce();
    expect(await store.getCredentials()).toEqual({
      fcm: creds,
      discordBotToken: "bot-w",
      steamTokenExpiresAt: "2099-03-01T00:00:00.000Z",
    });
  });

  it("registerCredentials keeps the stored bot token when the wizard holds none", async () => {
    const { core, store } = setup({ credentials: makeStoredCreds() });
    await core.start();

    await core.registerCredentials({ onSteamLogin: async () => {} });

    expect(await store.getCredentials()).toMatchObject({
      discordBotToken: "bot",
      fcm: { steamAuthToken: "registered", expoPushToken: "ExponentPushToken[new]" },
    });
  });

  it("registerCredentials re-opens an armed listener on the new device", async () => {
    const { core, fcm } = setup({ credentials: makeStoredCreds(), persistentIds: ["p1"] });
    await core.start();
    await core.startPushListener();

    const creds = await core.registerCredentials({ onSteamLogin: async () => {} });

    expect(fcm.startListening).toHaveBeenCalledTimes(2);
    // With none of the old device's handled push ids.
    expect(fcm.startListening).toHaveBeenLastCalledWith(creds, []);
  });

  it("a refresh or renewal leaves the listener alone (same device)", async () => {
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();
    await core.startPushListener();

    await core.refreshCredentials();
    await core.renewCredentials({ onSteamLogin: async () => {} });

    expect(fcm.startListening).toHaveBeenCalledTimes(1);
    expect(fcm.stopListening).not.toHaveBeenCalled();
  });
});

// ── push listener ownership ─────────────────────────────────────────────────

describe("BotCore push listener ownership", () => {
  it("startPushListener arms the listener once, with the stored credentials and push ids", async () => {
    const { core, fcm, logger } = setup({ credentials: makeStoredCreds(), persistentIds: ["p1"] });
    await core.start();

    await core.startPushListener();
    await core.startPushListener();

    expect(fcm.startListening).toHaveBeenCalledTimes(1);
    expect(fcm.startListening).toHaveBeenCalledWith(makeFcmCreds(), ["p1"]);
    expect(logger.logged("info", "push listener armed")).toEqual([
      { by: "runtime", persistentIds: 1 },
    ]);
  });

  it("startPushListener rejects with AuthError when nothing is stored", async () => {
    const { core, fcm } = setup();
    await core.start();

    await expect(core.startPushListener()).rejects.toMatchObject({ name: "AuthError" });
    expect(fcm.startListening).not.toHaveBeenCalled();
  });

  it("a failed start leaves it unarmed, so the next call tries again", async () => {
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();
    fcm.startListening.mockRejectedValueOnce(new Error("push service unreachable"));

    await expect(core.startPushListener()).rejects.toThrow("push service unreachable");
    await core.startPushListener();

    expect(fcm.startListening).toHaveBeenCalledTimes(2);
  });

  it("the wizard's pairing does not re-arm a listener the runtime armed", async () => {
    vi.useFakeTimers();
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();
    await core.startPushListener();

    const wait = core.beginPairing();
    await vi.advanceTimersByTimeAsync(0);
    fcm.emit("serverPairing", makePairing());
    await wait;

    expect(fcm.startListening).toHaveBeenCalledTimes(1);
  });

  it("the wizard's pairing arms the listener when the runtime has not, and the runtime keeps it", async () => {
    vi.useFakeTimers();
    const { core, fcm, logger } = setup({ credentials: makeStoredCreds() });
    await core.start();

    const wait = core.beginPairing();
    await vi.advanceTimersByTimeAsync(50); // the wait times out
    await wait;
    await core.startPushListener();

    expect(fcm.startListening).toHaveBeenCalledTimes(1);
    expect(fcm.stopListening).not.toHaveBeenCalled();
    expect(logger.logged("info", "push listener armed")).toEqual([
      { by: "wizard", persistentIds: 0 },
    ]);
  });

  it("overlapping arms share one start", async () => {
    vi.useFakeTimers();
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const opening = deferred();
    fcm.startListening.mockImplementationOnce(() => opening.promise);

    const runtime = core.startPushListener();
    const wizard = core.beginPairing();
    await vi.advanceTimersByTimeAsync(0);
    opening.resolve();
    await runtime;
    await vi.advanceTimersByTimeAsync(50);
    await wizard;

    expect(fcm.startListening).toHaveBeenCalledTimes(1);
  });

  it("only stop or reset disarm it", async () => {
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();
    await core.startPushListener();

    await core.stop();
    expect(fcm.stopListening).toHaveBeenCalledTimes(1);
    await core.startPushListener();
    expect(fcm.startListening).toHaveBeenCalledTimes(2);

    await core.reset();
    expect(fcm.stopListening).toHaveBeenCalledTimes(2);
    await expect(core.startPushListener()).rejects.toMatchObject({ name: "AuthError" });
  });
});

// ── credential jobs in flight, and resets ───────────────────────────────────

describe("BotCore credential jobs in flight", () => {
  it("counts a job as running from its start to its end, its Steam window included", async () => {
    const { core } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const window = deferred();
    expect(core.credentialJobRunning).toBe(false);

    const renewing = core.renewCredentials({ onSteamLogin: () => window.promise });
    expect(core.credentialJobRunning).toBe(true);
    await flushMicrotasks();
    expect(core.credentialJobRunning).toBe(true);
    window.resolve();
    await renewing;

    expect(core.credentialJobRunning).toBe(false);
  });

  it("counts the wizard's registration while its Steam window is open, and a failed one ends", async () => {
    const { core } = setup();
    await core.start();
    const window = deferred();

    const registering = core.registerCredentials({ onSteamLogin: () => window.promise });
    await flushMicrotasks();
    expect(core.credentialJobRunning).toBe(true);
    window.reject(new Error("window closed"));

    await expect(registering).rejects.toThrow("window closed");
    expect(core.credentialJobRunning).toBe(false);
  });

  it("counts overlapping jobs until the last one ends", async () => {
    const { core } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const window = deferred();

    const renewing = core.renewCredentials({ onSteamLogin: () => window.promise });
    await core.saveDiscordBotToken("bot-2");
    expect(core.credentialJobRunning).toBe(true);
    window.resolve();
    await renewing;

    expect(core.credentialJobRunning).toBe(false);
  });

  it("a wizard registration in flight across a reset writes nothing after it", async () => {
    const { core, store } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const window = deferred();

    const registering = core.registerCredentials({ onSteamLogin: () => window.promise });
    await flushMicrotasks();
    await core.reset();
    window.resolve();

    await expect(registering).rejects.toBeInstanceOf(StateError);
    expect(await store.getCredentials()).toBeUndefined();
    // A registration started after the reset saves as usual.
    await core.registerCredentials({ onSteamLogin: async () => {} }, { discordBotToken: "bot" });
    expect((await store.getCredentials())?.fcm.steamAuthToken).toBe("registered");
  });

  it("a refresh in flight across a registration is dropped", async () => {
    const { core, fcm, store } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const network = deferred<FcmCredentials>();
    fcm.refresh.mockImplementationOnce(() => network.promise);

    const refreshing = core.refreshCredentials();
    await flushMicrotasks();
    const registered = await core.registerCredentials({ onSteamLogin: async () => {} });
    network.resolve(makeFcmCreds({ steamAuthToken: "rotated" }));

    await expect(refreshing).resolves.toEqual(registered);
    expect((await store.getCredentials())?.fcm).toEqual(registered);
  });

  it("emits credentialsChanged after the reconnect, and a throwing listener does not fail the job", async () => {
    const { core, clientFactory, logger } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    const clientsAtEvent: number[] = [];
    core.on("credentialsChanged", () => {
      clientsAtEvent.push(clientFactory.mock.calls.length);
      throw new Error("listener bug");
    });

    await expect(core.refreshCredentials()).resolves.toMatchObject({ steamAuthToken: "rotated" });

    expect(clientsAtEvent).toEqual([2]);
    expect(core.isServerConnected("a")).toBe(true);
    expect(logger.warned("credentialsChanged listener threw")).toBe(true);
  });
});

// ── push listener: stops, restarts and arms that overlap ────────────────────

describe("BotCore push listener overlaps", () => {
  it("a stop during an arm in flight waits for it, then closes the new connection", async () => {
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const opening = deferred();
    fcm.startListening.mockImplementationOnce(() => opening.promise);

    const arming = core.startPushListener();
    await vi.waitFor(() => expect(fcm.startListening).toHaveBeenCalledTimes(1));
    const stopping = core.stop();
    await flushMicrotasks();
    expect(fcm.stopListening).not.toHaveBeenCalled();
    opening.resolve();
    await arming;
    await stopping;

    expect(fcm.stopListening).toHaveBeenCalledTimes(1);
    // Disarmed: the next arm opens a connection again.
    await core.startPushListener();
    expect(fcm.startListening).toHaveBeenCalledTimes(2);
  });

  it("a reset during an arm in flight waits for it, then closes the new connection", async () => {
    const { core, fcm, store } = setup({ credentials: makeStoredCreds() });
    await core.start();
    const opening = deferred();
    fcm.startListening.mockImplementationOnce(() => opening.promise);

    const arming = core.startPushListener();
    await vi.waitFor(() => expect(fcm.startListening).toHaveBeenCalledTimes(1));
    const resetting = core.reset();
    await flushMicrotasks();
    expect(fcm.stopListening).not.toHaveBeenCalled();
    opening.resolve();
    await arming;
    await resetting;

    expect(fcm.stopListening).toHaveBeenCalledTimes(1);
    expect(await store.getCredentials()).toBeUndefined();
    await expect(core.startPushListener()).rejects.toMatchObject({ name: "AuthError" });
  });

  it("an arm that arrives while a stop is closing waits for it, then opens afresh", async () => {
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();
    await core.startPushListener();
    const closing = deferred();
    fcm.stopListening.mockImplementationOnce(() => closing.promise);

    const stopping = core.stop();
    await flushMicrotasks();
    expect(fcm.stopListening).toHaveBeenCalledTimes(1);
    let armed = false;
    const arming = core.startPushListener().then(() => {
      armed = true;
    });
    await flushMicrotasks();
    // Not "armed" on a connection that is being destroyed.
    expect(armed).toBe(false);
    expect(fcm.startListening).toHaveBeenCalledTimes(1);
    closing.resolve();
    await stopping;
    await arming;

    expect(fcm.startListening).toHaveBeenCalledTimes(2);
  });

  it("a stop during a re-open on a new device waits for it, then closes it", async () => {
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();
    await core.startPushListener();
    const reopening = deferred();
    fcm.startListening.mockImplementationOnce(() => reopening.promise);

    const registering = core.registerCredentials({ onSteamLogin: async () => {} });
    await vi.waitFor(() => expect(fcm.startListening).toHaveBeenCalledTimes(2));
    const stopping = core.stop();
    await flushMicrotasks();
    expect(fcm.stopListening).not.toHaveBeenCalled();
    reopening.resolve();
    await stopping;
    await registering;

    expect(fcm.stopListening).toHaveBeenCalledTimes(1);
    await core.startPushListener();
    expect(fcm.startListening).toHaveBeenCalledTimes(3);
  });

  it("a failed re-open keeps the listener owned, and the next arm opens it again", async () => {
    const { core, fcm, logger } = setup({ credentials: makeStoredCreds(), persistentIds: ["p1"] });
    await core.start();
    await core.startPushListener();
    fcm.startListening.mockRejectedValueOnce(new Error("push service unreachable"));

    // The registration itself succeeded; only the listener's re-open failed.
    const creds = await core.registerCredentials({ onSteamLogin: async () => {} });
    expect(logger.errors).toEqual(["push listener re-open failed; the next arm opens it again"]);
    expect(fcm.stopListening).not.toHaveBeenCalled();

    await core.startPushListener();
    expect(fcm.startListening).toHaveBeenCalledTimes(3);
    expect(fcm.startListening).toHaveBeenLastCalledWith(creds, []);
    // Still the runtime's, and open: a further arm changes nothing.
    expect(logger.logged("info", "push listener re-opened on the stored device")).toEqual([
      { by: "runtime" },
    ]);
    await core.startPushListener();
    expect(fcm.startListening).toHaveBeenCalledTimes(3);
  });

  it("an arm after a failed re-open that fails again reports why", async () => {
    const { core, fcm } = setup({ credentials: makeStoredCreds() });
    await core.start();
    await core.startPushListener();
    fcm.startListening
      .mockRejectedValueOnce(new Error("push service unreachable"))
      .mockRejectedValueOnce(new Error("still unreachable"));
    await core.registerCredentials({ onSteamLogin: async () => {} });

    await expect(core.startPushListener()).rejects.toThrow("still unreachable");
    await core.startPushListener();
    expect(fcm.startListening).toHaveBeenCalledTimes(4);
  });
});

// ── auto-revert timers ───────────────────────────────────────────────────────

// The client reconnects by itself after a server restart; bot-core must
// re-request its entities then, re-arming auto-revert and refreshing panels.
describe("BotCore automatic reconnect", () => {
  it("re-arms a switch's auto-revert after an automatic reconnect, and it fires", async () => {
    const { core, clientFor, timers } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1, { autoAction: "off", autoActionDelaySeconds: 30 })],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    // The switch is ON: the auto-off countdown is armed.
    client.getEntityInfo.mockImplementation(async (entityId: number) => ({
      entityId,
      type: "switch",
      value: true,
      items: [],
    }));
    client.emit("entityChanged", change(1, true));
    expect(timers.armed).toBe(1);

    await client.simulateAutoReconnect();

    expect(timers.armed).toBe(1);
    await timers.fireAll();
    expect(client.setEntityValue).toHaveBeenCalledWith(1, false);
  });

  it("emits entityRefreshed with each tracked entity's current value", async () => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1), makeEntity("a", 2, { entityType: "alarm" })],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    const refreshed: unknown[] = [];
    core.on("entityRefreshed", (e) => refreshed.push(e));
    client.getEntityInfo.mockImplementation(async (entityId: number) => ({
      entityId,
      type: "switch",
      value: entityId === 1,
      items: [],
    }));

    await client.simulateAutoReconnect();

    expect(refreshed).toEqual([
      { serverId: "a", entityId: 1, info: expect.objectContaining({ value: true }) },
      { serverId: "a", entityId: 2, info: expect.objectContaining({ value: false }) },
    ]);
  });

  it("requests each tracked entity once per automatic reconnect", async () => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1), makeEntity("a", 2)],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    client.getEntityInfo.mockClear();

    await client.simulateAutoReconnect();

    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([1, 2]);
  });

  it("a connectServer after a disconnect requests each entity once, not twice", async () => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1), makeEntity("a", 2)],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    client.emit("disconnected", { code: 1006, reason: "" });
    client.getEntityInfo.mockClear();

    await core.connectServer("a");

    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([1, 2]);
  });

  // The server broadcasts an entity's changes only on the socket that asked
  // for it. A pass over many devices waits on the client's rate limit, so it
  // can still be running when the line drops and comes back: the entities it
  // had already done were asked for on the socket that is gone.
  describe("a reconnect that lands while a re-subscription pass is still running", () => {
    /** Server "a" with three switches, connected, then a pass held at entity 2. */
    async function passHeldAtSecondEntity() {
      const h = setup({
        servers: [makeServer("a")],
        entities: [makeEntity("a", 1), makeEntity("a", 2), makeEntity("a", 3)],
      });
      await h.core.start();
      await h.core.connectServer("a");
      const client = h.clientFor("a");
      /** Every request, tagged with the socket it was answered on. */
      const requests: string[] = [];
      let socket = 1;
      const hold = deferred();
      let held = false;
      client.getEntityInfo.mockImplementation(async (entityId: number) => {
        if (entityId === 2 && !held) {
          // As a request waiting in the client's rate limit does: it goes out
          // once it is let through, on whichever socket is open by then.
          held = true;
          await hold.promise;
        }
        requests.push(`socket ${socket}: ${entityId}`);
        return { entityId, type: "switch", value: false, items: [] };
      });
      const reconnect = (): void => {
        client.emit("disconnected", { code: 1006, reason: "" });
        socket += 1;
        client.connected = true;
        client.emit("connected");
      };
      // A drop and a reconnect start a pass, which stops at entity 2.
      reconnect();
      await flushMicrotasks();
      expect(requests).toEqual(["socket 2: 1"]);
      return { ...h, client, requests, reconnect, release: hold.resolve };
    }

    it("requests every entity on the new socket, also the ones the pass had done", async () => {
      const h = await passHeldAtSecondEntity();
      const refreshed: number[] = [];

      h.reconnect();
      h.core.on("entityRefreshed", (e) => refreshed.push(e.entityId));
      h.release();
      await flushMicrotasks();

      // Entity 1 was last asked for on socket 2, which is gone.
      expect(h.requests.filter((r) => r.startsWith("socket 3"))).toEqual([
        "socket 3: 2", // the held request, let through after the reconnect
        "socket 3: 1",
        "socket 3: 2",
        "socket 3: 3",
      ]);
      expect(refreshed).toEqual([2, 1, 2, 3]);
      expect(
        h.logger.logged(
          "info",
          "rust+ re-subscription overtaken by a new connection: starting over",
        ),
      ).toEqual([{ serverId: "a", requested: 3, done: 2 }]);
      expect(h.logger.logged("info", "rust+ entities re-subscribed").at(-1)).toEqual({
        serverId: "a",
        requested: 3,
        refreshed: 3,
        failed: 0,
      });
    });

    it("a connectServer that joins the pass resolves only after the full pass on the new socket", async () => {
      const h = await passHeldAtSecondEntity();

      h.reconnect();
      let settled = false;
      const joined = h.core.connectServer("a").then(() => (settled = true));
      await flushMicrotasks();
      expect(settled).toBe(false);
      h.release();
      await joined;

      expect(h.requests.slice(-3)).toEqual(["socket 3: 1", "socket 3: 2", "socket 3: 3"]);
    });

    it("a pass no socket opened under runs once", async () => {
      const h = await passHeldAtSecondEntity();

      h.release();
      await flushMicrotasks();

      expect(h.requests).toEqual(["socket 2: 1", "socket 2: 2", "socket 2: 3"]);
      expect(
        h.logger.logged(
          "info",
          "rust+ re-subscription overtaken by a new connection: starting over",
        ),
      ).toEqual([]);
    });
  });

  it("a first connect does not re-subscribe from the connected event as well", async () => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1)],
    });
    await core.start();
    await core.connectServer("a");
    await flushMicrotasks();
    expect(clientFor("a").getEntityInfo).toHaveBeenCalledTimes(1);
  });
});

// An entity the server cannot reach leaves bot-core's interest set too, or a
// reconnect would re-request what the client already untracked.
describe("BotCore interest after EntityNotFoundError", () => {
  function notFoundFor(client: FakeClient, gone: number): void {
    client.getEntityInfo.mockImplementation(async (entityId: number) => {
      if (entityId === gone) {
        client.tracked.delete(entityId); // as the real client untracks it
        throw new EntityNotFoundError(`entity ${entityId} not_found`);
      }
      client.tracked.add(entityId);
      return { entityId, type: "switch", value: false, items: [] };
    });
  }

  it("a second connectServer does not request an entity that was not found", async () => {
    const { core, clients, clientFor, clientFactory } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1), makeEntity("a", 2)],
    });
    await core.start();
    // Fail entity 1 from the very first request.
    clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      notFoundFor(client, 1);
      clients.push(client);
      return client as never;
    });
    await core.connectServer("a");
    const client = clientFor("a");
    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([1, 2]);
    client.getEntityInfo.mockClear();

    await core.connectServer("a");
    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([2]);

    await client.simulateAutoReconnect();
    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([2, 2]);
  });

  it("keeps the persisted entity: removing a device stays the operator's decision", async () => {
    const { core, clientFor, store } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1)],
    });
    await core.start();
    await core.connectServer("a");
    notFoundFor(clientFor("a"), 1);

    await core.connectServer("a");
    expect(store.getEntity("a", 1)).toBeDefined();
  });

  it("a later getEntity registers interest again", async () => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1)],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    notFoundFor(client, 1);
    await core.connectServer("a"); // 1 is dropped

    // The device is reachable again (the player re-authorised on the TC).
    notFoundFor(client, -999);
    await core.getEntity("a", 1);
    client.getEntityInfo.mockClear();

    await core.connectServer("a");
    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([1]);
  });

  it.each<[string, (core: BotCore) => Promise<unknown>]>([
    ["getEntity", (core) => core.getEntity("a", 1)],
    ["toggleEntity", (core) => core.toggleEntity("a", 1, true)],
  ])("%s drops interest on EntityNotFoundError", async (_name, call) => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1)],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    notFoundFor(client, 1);

    await expect(call(core)).rejects.toBeInstanceOf(EntityNotFoundError);
    client.getEntityInfo.mockClear();
    await core.connectServer("a");
    expect(client.getEntityInfo).not.toHaveBeenCalled();
  });

  it("keeps interest on other failures (AuthError, timeouts)", async () => {
    const { core, clientFor } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1)],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    client.getEntityInfo.mockRejectedValueOnce(new AuthError("not_found: bad token"));

    await core.connectServer("a");
    client.getEntityInfo.mockClear();
    await core.connectServer("a");
    expect(client.getEntityInfo.mock.calls.map(([id]) => id)).toEqual([1]);
  });
});

// The companion auth token (Steam sign-in) lasts 14 days, and Facepunch refuses
// to refresh an expired one.
describe("BotCore Steam sign-in renewal", () => {
  const DAY = 24 * 60 * 60 * 1000;
  const NOW = Date.parse("2026-11-16T00:00:00.000Z");

  function credsExpiringAt(iso: string): StoredCredentials {
    return { ...makeStoredCreds(), steamTokenExpiresAt: iso };
  }

  function companionTokenOf(clientFactory: ReturnType<typeof setup>["clientFactory"]) {
    return clientFactory.mock.calls[0]![0].companion!.getAuthToken;
  }

  it("checkAuthToken: ok far from expiry, expiring inside the schedule, expired after", async () => {
    const at = (ms: number) => new Date(NOW + ms).toISOString();
    for (const [expiry, state, milestoneMs] of [
      [at(10 * DAY), "ok", undefined],
      [at(2 * DAY - 1), "expiring", 2 * DAY],
      [at(-1), "expired", 0],
    ] as const) {
      const { core } = setup({ credentials: credsExpiringAt(expiry) });
      const notices: unknown[] = [];
      core.on("authRenewalNeeded", (n) => notices.push(n));
      expect(await core.checkAuthToken(NOW)).toBe(state);
      expect(notices).toEqual(
        state === "ok" ? [] : [{ reason: state, expiresAt: expiry, milestoneMs }],
      );
    }
  });

  // Escalating reminders (48h before expiry down to expired) instead of one
  // "expires soon" line.
  describe("reminder milestones", () => {
    const MIN = 60 * 1000;
    const HOUR = 60 * MIN;
    const EXPIRY = NOW + 3 * DAY;
    const EXPIRES_AT = new Date(EXPIRY).toISOString();

    it("the schedule is 48h, 24h, 12h, 4h, 3h, 2h, 1h, 30 min, 5 min, 1 min", () => {
      expect(AUTH_RENEWAL_MILESTONES_MS).toEqual([
        48 * HOUR,
        24 * HOUR,
        12 * HOUR,
        4 * HOUR,
        3 * HOUR,
        2 * HOUR,
        HOUR,
        30 * MIN,
        5 * MIN,
        MIN,
      ]);
    });

    it("authRenewalMilestone is the smallest milestone at or above the time left", () => {
      expect(authRenewalMilestone(EXPIRES_AT, EXPIRY - 49 * HOUR)).toBeUndefined();
      expect(authRenewalMilestone(EXPIRES_AT, EXPIRY - 48 * HOUR)).toBe(48 * HOUR);
      expect(authRenewalMilestone(EXPIRES_AT, EXPIRY - 13 * HOUR)).toBe(24 * HOUR);
      expect(authRenewalMilestone(EXPIRES_AT, EXPIRY - 45 * MIN)).toBe(HOUR);
      expect(authRenewalMilestone(EXPIRES_AT, EXPIRY - 1)).toBe(MIN);
      expect(authRenewalMilestone(EXPIRES_AT, EXPIRY)).toBe(0);
      expect(authRenewalMilestone("not a date", NOW)).toBe(0);
    });

    it("nextAuthRenewalMilestoneAt is the next milestone instant strictly after now", () => {
      expect(nextAuthRenewalMilestoneAt(EXPIRES_AT, NOW)).toBe(EXPIRY - 48 * HOUR);
      expect(nextAuthRenewalMilestoneAt(EXPIRES_AT, EXPIRY - 48 * HOUR)).toBe(EXPIRY - 24 * HOUR);
      expect(nextAuthRenewalMilestoneAt(EXPIRES_AT, EXPIRY - 10 * MIN)).toBe(EXPIRY - 5 * MIN);
      expect(nextAuthRenewalMilestoneAt(EXPIRES_AT, EXPIRY - MIN)).toBe(EXPIRY);
      expect(nextAuthRenewalMilestoneAt(EXPIRES_AT, EXPIRY)).toBeUndefined();
      expect(nextAuthRenewalMilestoneAt(undefined, NOW)).toBeUndefined();
      expect(nextAuthRenewalMilestoneAt("not a date", NOW)).toBeUndefined();
    });

    it("emits once per milestone, in order, ending in expired", async () => {
      const { core } = setup({ credentials: credsExpiringAt(EXPIRES_AT) });
      const notices: { reason: string; milestoneMs?: number }[] = [];
      core.on("authRenewalNeeded", (n) => notices.push(n));

      // Check at each milestone, just after it, and well before the next.
      for (const milestone of [...AUTH_RENEWAL_MILESTONES_MS, 0]) {
        await core.checkAuthToken(EXPIRY - milestone);
        await core.checkAuthToken(EXPIRY - milestone + 1);
        await core.checkAuthToken(EXPIRY - milestone + 10 * 1000);
      }
      await core.checkAuthToken(EXPIRY + DAY);

      expect(notices.map((n) => n.milestoneMs)).toEqual([...AUTH_RENEWAL_MILESTONES_MS, 0]);
      expect(notices.map((n) => n.reason)).toEqual([
        ...AUTH_RENEWAL_MILESTONES_MS.map(() => "expiring"),
        "expired",
      ]);
    });

    it("sends only the current milestone when several were skipped", async () => {
      const { core } = setup({ credentials: credsExpiringAt(EXPIRES_AT) });
      const notices: { reason: string; milestoneMs?: number }[] = [];
      core.on("authRenewalNeeded", (n) => notices.push(n));

      await core.checkAuthToken(EXPIRY - 47 * HOUR); // 48h
      await core.checkAuthToken(EXPIRY - 50 * MIN); // asleep through 24h … 2h, 1h
      await core.checkAuthToken(EXPIRY + HOUR); // asleep through 30, 5 and 1 min

      expect(notices).toEqual([
        { reason: "expiring", expiresAt: EXPIRES_AT, milestoneMs: 48 * HOUR },
        { reason: "expiring", expiresAt: EXPIRES_AT, milestoneMs: HOUR },
        { reason: "expired", expiresAt: EXPIRES_AT, milestoneMs: 0 },
      ]);
    });

    it("persists the last reminder with its expiry, so a restart does not repeat it", async () => {
      const { core, store } = setup({ credentials: credsExpiringAt(EXPIRES_AT) });
      await core.checkAuthToken(EXPIRY - 3 * HOUR);
      expect(store.getConfig().steamRenewalReminder).toEqual({
        reason: "expiring",
        expiresAt: EXPIRES_AT,
        milestoneMs: 3 * HOUR,
      });

      // A restart: a new BotCore over the same persisted state.
      const restarted = new BotCore(store, new FakeFcm() as never, {
        clientFactory: vi.fn() as never,
        timers: new RecordingTimers(),
      });
      const notices: { milestoneMs?: number }[] = [];
      restarted.on("authRenewalNeeded", (n) => notices.push(n));

      await restarted.checkAuthToken(EXPIRY - 3 * HOUR + MIN);
      expect(notices).toEqual([]);
      await restarted.checkAuthToken(EXPIRY - 2 * HOUR);
      expect(notices.map((n) => n.milestoneMs)).toEqual([2 * HOUR]);
    });

    it("a stored reminder for another expiry does not hold back this one", async () => {
      const { core } = setup({
        credentials: credsExpiringAt(EXPIRES_AT),
        config: {
          startOnLogin: false,
          roleCapabilities: { admin: [], user: [] },
          steamRenewalReminder: {
            reason: "expiring",
            expiresAt: "2026-01-01T00:00:00.000Z",
            milestoneMs: 48 * HOUR,
          },
        },
      });
      const notices: unknown[] = [];
      core.on("authRenewalNeeded", (n) => notices.push(n));

      await core.checkAuthToken(EXPIRY - 48 * HOUR);
      expect(notices).toHaveLength(1);
    });

    it("starts over at 48h after a refreshed sign-in brings a new expiry", async () => {
      const { core, fcm } = setup({ credentials: credsExpiringAt(EXPIRES_AT) });
      const notices: { expiresAt?: string; milestoneMs?: number }[] = [];
      core.on("authRenewalNeeded", (n) => notices.push(n));
      await core.checkAuthToken(EXPIRY - 47 * HOUR);
      await core.checkAuthToken(EXPIRY - 23 * HOUR);

      const renewedExpiry = EXPIRY + 14 * DAY;
      const renewedAt = new Date(renewedExpiry).toISOString();
      fcm.refresh.mockResolvedValueOnce(makeFcmCreds({ steamTokenExpiresAt: renewedAt }));
      await core.refreshCredentials();
      expect(await core.checkAuthToken(EXPIRY - 22 * HOUR)).toBe("ok");
      await core.checkAuthToken(renewedExpiry - 47 * HOUR);

      expect(notices.map((n) => [n.expiresAt, n.milestoneMs])).toEqual([
        [EXPIRES_AT, 48 * HOUR],
        [EXPIRES_AT, 24 * HOUR],
        [renewedAt, 48 * HOUR],
      ]);
    });

    it("rejected emits once, whatever milestones pass, and is not repeated after a restart", async () => {
      const { core, store, clientFactory } = setup({
        servers: [makeServer("a")],
        credentials: credsExpiringAt(EXPIRES_AT),
      });
      await core.start();
      const notices: { reason: string }[] = [];
      core.on("authRenewalNeeded", (n) => notices.push(n));
      const refused = new AuthError("HTTP 403", { credential: "authToken" });
      clientFactory.mockImplementationOnce((options: ClientOptions) => {
        const client = new FakeClient(options);
        client.connect.mockRejectedValueOnce(refused);
        return client as never;
      });
      await expect(core.connectServer("a")).rejects.toBe(refused);
      // The client's retries were refused too.
      (clientFactory.mock.results[0]!.value as FakeClient).emit("authRejected", refused);
      await flushMicrotasks();

      for (const milestone of [...AUTH_RENEWAL_MILESTONES_MS, 0]) {
        expect(await core.checkAuthToken(EXPIRY - milestone)).toBe("rejected");
      }
      expect(notices.map((n) => n.reason)).toEqual(["rejected"]);
      expect(store.getConfig().steamRenewalReminder).toEqual({
        reason: "rejected",
        expiresAt: EXPIRES_AT,
      });
    });
  });

  it("checkAuthToken reports missing credentials without a notice", async () => {
    const { core } = setup();
    const notices: unknown[] = [];
    core.on("authRenewalNeeded", (n) => notices.push(n));
    expect(await core.checkAuthToken(NOW)).toBe("missing");
    expect(notices).toEqual([]);
  });

  it("sends each notice once, however often it is checked, and again when the state changes", async () => {
    const expiry = new Date(NOW + DAY).toISOString();
    const { core } = setup({ credentials: credsExpiringAt(expiry) });
    const notices: { reason: string }[] = [];
    core.on("authRenewalNeeded", (n) => notices.push(n));

    await core.checkAuthToken(NOW);
    await core.checkAuthToken(NOW + 1000);
    await core.checkAuthToken(NOW + 2 * DAY);
    await core.checkAuthToken(NOW + 3 * DAY);

    expect(notices.map((n) => n.reason)).toEqual(["expiring", "expired"]);
  });

  it("one refused handshake is not yet a refused token: nothing is withdrawn or announced", async () => {
    const { core, clientFactory } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    const notices: unknown[] = [];
    core.on("authRenewalNeeded", (n) => notices.push(n));
    const refused = new AuthError("companion socket rejected the auth token (HTTP 403)", {
      credential: "authToken",
    });
    clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      client.connect.mockRejectedValueOnce(refused);
      return client as never;
    });

    // The caller is told why the connect failed; the client retries by itself.
    await expect(core.connectServer("a")).rejects.toBe(refused);
    const client = clientFactory.mock.results[0]!.value as FakeClient;
    client.emit("error", refused);
    await flushMicrotasks();

    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(companionTokenOf(clientFactory)()).toBe("steam");
    expect(notices).toEqual([]);
    expect(await core.checkAuthToken(Date.parse("2026-06-01T00:00:00.000Z"))).toBe("ok");
  });

  it("a token refused on every retry is withdrawn, announced once, and the server falls back to its direct address", async () => {
    const { core, clientFactory } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    const notices: unknown[] = [];
    core.on("authRenewalNeeded", (n) => notices.push(n));
    const refused = new AuthError("companion socket rejected the auth token (HTTP 403)", {
      credential: "authToken",
    });
    clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      client.connect.mockRejectedValueOnce(refused);
      return client as never;
    });
    await expect(core.connectServer("a")).rejects.toBe(refused);
    const client = clientFactory.mock.results[0]!.value as FakeClient;

    // The client's retries were refused too: it stops and says so.
    client.emit("authRejected", refused);
    await flushMicrotasks();

    // The second connect dials the direct address: the token is withdrawn.
    expect(client.connect).toHaveBeenCalledTimes(2);
    expect(companionTokenOf(clientFactory)()).toBeUndefined();
    expect(core.isServerConnected("a")).toBe(true);
    expect(notices).toEqual([
      { reason: "rejected", expiresAt: makeStoredCreds().steamTokenExpiresAt },
    ]);
    expect(await core.checkAuthToken()).toBe("rejected");
    expect(notices).toHaveLength(1);
  });

  it("a refused token on a server with no direct address fails the connect, with nothing to fall back to", async () => {
    const { core, clientFactory } = setup({
      servers: [makeServer("a", { ip: undefined, port: undefined })],
      credentials: makeStoredCreds(),
    });
    await core.start();
    const notices: unknown[] = [];
    core.on("authRenewalNeeded", (n) => notices.push(n));
    const refused = new AuthError("HTTP 403", { credential: "authToken" });
    clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      client.connect.mockRejectedValueOnce(refused);
      return client as never;
    });

    await expect(core.connectServer("a")).rejects.toBe(refused);
    const client = clientFactory.mock.results[0]!.value as FakeClient;
    client.emit("authRejected", refused);
    await flushMicrotasks();

    expect(client.connect).toHaveBeenCalledTimes(1);
    expect(notices).toHaveLength(1);
  });

  it("a token refused on every retry during an automatic reconnect is withdrawn too", async () => {
    const { core, clientFactory, clientFor } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    const notices: unknown[] = [];
    core.on("authRenewalNeeded", (n) => notices.push(n));
    expect(companionTokenOf(clientFactory)()).toBe("steam");
    const refused = new AuthError("HTTP 403", { credential: "authToken" });

    // Each refused retry is reported as an error; that alone changes nothing.
    clientFor("a").emit("error", refused);
    await flushMicrotasks();
    expect(companionTokenOf(clientFactory)()).toBe("steam");
    expect(notices).toEqual([]);

    clientFor("a").emit("authRejected", refused);
    await flushMicrotasks();

    expect(companionTokenOf(clientFactory)()).toBeUndefined();
    expect(notices).toHaveLength(1);
  });

  it("a rejected playerToken is not a Steam sign-in problem", async () => {
    const { core, clientFactory, clientFor } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    const notices: unknown[] = [];
    core.on("authRenewalNeeded", (n) => notices.push(n));

    clientFor("a").emit("error", new AuthError("not_found", { credential: "playerToken" }));
    await flushMicrotasks();

    expect(companionTokenOf(clientFactory)()).toBe("steam");
    expect(notices).toEqual([]);
  });

  it("renewCredentials signs in again, persists the new token, and reconnects with it", async () => {
    const { core, fcm, store, clientFactory, clientFor } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    clientFor("a").emit("error", new AuthError("HTTP 403", { credential: "authToken" }));
    await flushMicrotasks();
    const onSteamLogin = vi.fn(async () => {});

    await core.renewCredentials({ onSteamLogin });

    expect(fcm.renew).toHaveBeenCalledOnce();
    expect(onSteamLogin).toHaveBeenCalledOnce();
    expect((await store.getCredentials())?.fcm.steamAuthToken).toBe("renewed");
    expect((await store.getCredentials())?.steamTokenExpiresAt).toBe("2099-02-01T00:00:00.000Z");
    // A fresh client for the server, offering the new token.
    expect(clientFactory).toHaveBeenCalledTimes(2);
    expect(clientFactory.mock.calls[1]![0].companion!.getAuthToken()).toBe("renewed");
    expect(clientFor("a").connect).toHaveBeenCalledOnce();
    expect(await core.checkAuthToken(NOW)).toBe("ok");
  });

  it("a refreshed token also clears a rejection", async () => {
    const { core, clientFactory, clientFor } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    clientFor("a").emit("authRejected", new AuthError("HTTP 403", { credential: "authToken" }));
    await flushMicrotasks();
    expect(companionTokenOf(clientFactory)()).toBeUndefined();

    await core.refreshCredentials();

    expect(companionTokenOf(clientFactory)()).toBe("rotated");
    expect(await core.checkAuthToken(NOW)).toBe("ok");
  });
});

// Successful lifecycle events leave a readable trace in the log, not just failures.
describe("BotCore success-path logging", () => {
  it("logs a connect with its route, and the re-subscription count", async () => {
    const { core, logger } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1), makeEntity("a", 2)],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");

    expect(logger.logged("info", "rust+ connected")).toEqual([
      { serverId: "a", route: "companion" },
    ]);
    expect(logger.logged("info", "rust+ entities re-subscribed")).toEqual([
      { serverId: "a", requested: 2, refreshed: 2, failed: 0 },
    ]);
  });

  it("logs a disconnect and the reconnect attempt that follows", async () => {
    const { core, clientFor, logger } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");

    clientFor("a").emit("disconnected", { code: 1006, reason: "" });
    clientFor("a").emit("reconnecting", { attempt: 1, delayMs: 1000 });

    expect(logger.logged("info", "rust+ disconnected")).toEqual([
      { serverId: "a", route: "companion", code: 1006, reason: "" },
    ]);
    expect(logger.logged("info", "rust+ reconnect scheduled")).toEqual([
      { serverId: "a", attempt: 1, delayMs: 1000 },
    ]);
  });

  it("logs an entity broadcast at debug", async () => {
    const { core, clientFor, logger } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");

    clientFor("a").emit("entityChanged", change(7, true));

    expect(logger.logged("debug", "rust+ entity changed")).toEqual([
      { serverId: "a", entityId: 7, value: true },
    ]);
  });

  it("logs a storage monitor broadcast's shape and upkeep, never its contents", async () => {
    const { core, clientFor, logger } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");

    clientFor("a").emit("entityChanged", {
      entityId: 9,
      value: false,
      items: [{ itemId: -151838493, quantity: 451, itemIsBlueprint: false }],
      capacity: 24,
      hasProtection: true,
      protectionExpiry: 1_800_000_000,
    });

    expect(logger.logged("debug", "rust+ entity changed")).toEqual([
      {
        serverId: "a",
        entityId: 9,
        value: false,
        items: 1,
        capacity: 24,
        hasProtection: true,
        protectionExpiry: 1_800_000_000,
      },
    ]);
  });

  it("logs server and device pairings by id, never the playerToken", async () => {
    const { core, fcm, logger } = setup({ credentials: makeStoredCreds() });
    await core.start();

    fcm.emit("serverPairing", makePairing({ id: "srv", name: "My Server" }));
    await flushMicrotasks();
    fcm.emit(
      "entityPairing",
      makePairing({ id: "srv", type: "entity", entityId: 42, entityType: 1 }),
    );
    await flushMicrotasks();

    expect(logger.logged("info", "server paired")).toEqual([
      { serverId: "srv", name: "My Server", repaired: false },
    ]);
    expect(logger.logged("info", "device paired")).toEqual([
      { serverId: "srv", entityId: 42, entityType: "switch", repaired: false },
    ]);
    expect(JSON.stringify(logger.lines)).not.toContain("tok-a");
  });
});

// Live test 2026-11-16: after `app.regeneratetoken` and an in-game re-pair,
// the running client kept sending the old playerToken.
describe("BotCore re-pair with new credentials", () => {
  it("replaces the client so the next connect uses the new playerToken", async () => {
    const { core, fcm, clientFactory, clients, logger } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");
    const old = clients[0]!;

    fcm.emit("serverPairing", makePairing({ id: "a", playerToken: "tok-new" }));
    await flushMicrotasks();
    expect(old.disconnect).toHaveBeenCalledOnce();

    await core.connectServer("a"); // what the coordinator does on serverPaired
    expect(clientFactory).toHaveBeenCalledTimes(2);
    expect(clientFactory.mock.calls[1]![0].playerToken).toBe("tok-new");
    expect(logger.logged("info", "rust+ client replaced: re-paired with new credentials")).toEqual([
      { serverId: "a" },
    ]);
  });

  it("keeps the client when a re-pair carries the same credentials", async () => {
    const { core, fcm, clientFactory, clients } = setup({
      servers: [makeServer("a")],
      credentials: makeStoredCreds(),
    });
    await core.start();
    await core.connectServer("a");

    fcm.emit("serverPairing", makePairing({ id: "a" }));
    await flushMicrotasks();
    await core.connectServer("a");

    expect(clients[0]!.disconnect).not.toHaveBeenCalled();
    expect(clientFactory).toHaveBeenCalledTimes(1);
  });
});

describe("BotCore auto-revert timers", () => {
  it("arms with the configured delay, or the default when none is set", async () => {
    const { core, clientFor, timers } = setup({
      servers: [makeServer("a")],
      entities: [
        makeEntity("a", 1, { autoAction: "off", autoActionDelaySeconds: 45 }),
        makeEntity("a", 2, { autoAction: "off" }),
      ],
    });
    await core.start();
    await core.connectServer("a");

    clientFor("a").emit("entityChanged", change(1, true));
    clientFor("a").emit("entityChanged", change(2, true));

    // After the start-up's offline grace, cleared by the connect.
    expect(timers.armedDelays).toEqual([
      SERVER_OFFLINE_GRACE_MS,
      45_000,
      SWITCH_AUTO_DELAY_DEFAULT * 1000,
    ]);
  });

  it("auto-on mirrors auto-off: OFF is the trigger and the revert turns it ON", async () => {
    const { core, clientFor, timers, logger } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1, { autoAction: "on", autoActionDelaySeconds: 30 })],
    });
    await core.start();
    await core.connectServer("a"); // reported OFF on connect → already armed
    expect(timers.armed).toBe(1);

    clientFor("a").emit("entityChanged", change(1, true)); // at target → disarm
    expect(timers.armed).toBe(0);

    clientFor("a").emit("entityChanged", change(1, false));
    expect(timers.armed).toBe(1);
    await timers.fireAll();

    expect(clientFor("a").setEntityValue).toHaveBeenCalledWith(1, true);
    expect(logger.logged("info", "auto-revert fired")).toEqual([
      { serverId: "a", entityId: 1, target: "on" },
    ]);
  });

  it("a repeated trigger report restarts the countdown rather than stacking timers", async () => {
    const { core, clientFor, timers } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1, { autoAction: "off", autoActionDelaySeconds: 60 })],
    });
    await core.start();
    await core.connectServer("a");

    clientFor("a").emit("entityChanged", change(1, true));
    clientFor("a").emit("entityChanged", change(1, true));

    expect(timers.armed).toBe(1);
    // The start-up's offline grace, then the countdown twice.
    expect(timers.armedDelays).toEqual([SERVER_OFFLINE_GRACE_MS, 60_000, 60_000]);
  });

  it("a disconnect clears only that server's timers", async () => {
    const { core, clientFor, timers } = setup({
      servers: [makeServer("a"), makeServer("bb")],
      entities: [
        makeEntity("a", 1, { autoAction: "off" }),
        makeEntity("bb", 1, { autoAction: "off" }),
      ],
    });
    await core.start();
    await core.connectServer("a");
    await core.connectServer("bb");
    clientFor("a").emit("entityChanged", change(1, true));
    clientFor("bb").emit("entityChanged", change(1, true));
    expect(timers.armed).toBe(2);

    clientFor("a").emit("disconnected", { code: 1006, reason: "dropped" });
    expect(timers.autoReverts).toBe(1);

    await timers.fireAll();
    expect(clientFor("bb").setEntityValue).toHaveBeenCalledWith(1, false);
    expect(clientFor("a").setEntityValue).not.toHaveBeenCalled();
  });

  it("a failing revert is logged and never rejects", async () => {
    const { core, clientFor, timers, logger } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1, { autoAction: "off" })],
    });
    await core.start();
    await core.connectServer("a");
    clientFor("a").setEntityValue.mockRejectedValueOnce(new Error("rate limited"));
    clientFor("a").emit("entityChanged", change(1, true));

    await timers.fireAll();

    expect(logger.warned("auto-revert toggle failed")).toBe(true);
    expect(timers.armed).toBe(0);
  });

  it("clearing the auto action disarms a pending timer", async () => {
    const { core, clientFor, timers, store } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1, { autoAction: "off" })],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    client.emit("entityChanged", change(1, true));
    expect(timers.armed).toBe(1);
    client.getEntityInfo.mockResolvedValue({ entityId: 1, type: "switch", value: true, items: [] });

    await core.setSwitchAutoAction("a", 1, null);

    expect(store.getEntity("a", 1)?.autoAction).toBeUndefined();
    expect(timers.armed).toBe(0);
  });

  it("changing a setting while offline persists it and arms nothing until reconnect", async () => {
    const { core, clientFor, timers, store } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1)],
    });
    await core.start();
    await core.connectServer("a");
    const client = clientFor("a");
    client.emit("disconnected", { code: 1006, reason: "dropped" });
    client.getEntityInfo.mockClear();

    await core.setSwitchAutoAction("a", 1, "off");

    expect(store.getEntity("a", 1)?.autoAction).toBe("off");
    expect(client.getEntityInfo).not.toHaveBeenCalled();
    expect(timers.autoReverts).toBe(0);

    // Back online with the switch already ON → the countdown starts now.
    client.getEntityInfo.mockResolvedValue({ entityId: 1, type: "switch", value: true, items: [] });
    await core.connectServer("a");
    expect(timers.autoReverts).toBe(1);
  });

  it("a re-arm lookup failure is logged and leaves the setting persisted", async () => {
    const { core, clientFor, timers, store, logger } = setup({
      servers: [makeServer("a")],
      entities: [makeEntity("a", 1)],
    });
    await core.start();
    await core.connectServer("a");
    clientFor("a").getEntityInfo.mockRejectedValueOnce(new Error("timeout"));

    await expect(core.setSwitchAutoAction("a", 1, "off")).resolves.toBeUndefined();

    expect(store.getEntity("a", 1)?.autoAction).toBe("off");
    expect(logger.warned("auto-revert re-arm getEntityInfo failed")).toBe(true);
    expect(timers.armed).toBe(0);
  });

  it("removing an entity cancels its countdown and leaves its neighbours armed", async () => {
    const { core, clientFor, timers } = setup({
      servers: [makeServer("a")],
      entities: [
        makeEntity("a", 1, { autoAction: "off" }),
        makeEntity("a", 2, { autoAction: "off" }),
      ],
    });
    const removed: { serverId: string; entityId: number }[] = [];
    core.on("entityRemoved", (r) => removed.push(r));
    await core.start();
    await core.connectServer("a");
    clientFor("a").emit("entityChanged", change(1, true));
    clientFor("a").emit("entityChanged", change(2, true));

    await core.removeEntity("a", 1);

    expect(removed).toEqual([{ serverId: "a", entityId: 1 }]);
    expect(timers.armed).toBe(1);
    await timers.fireAll();
    expect(clientFor("a").setEntityValue.mock.calls).toEqual([[2, false]]);
  });
});

// ── server connection status: reconnecting before offline ───────────────────

describe("BotCore server connection status", () => {
  type StatusEvent = BotCoreEventMap["serverStatusChanged"][0];

  async function connected() {
    const h = setup({ servers: [makeServer("a")] });
    const events: StatusEvent[] = [];
    h.core.on("serverStatusChanged", (e) => events.push(e));
    await h.core.start();
    await h.core.connectServer("a");
    return { ...h, events, statuses: () => events.map((e) => e.status) };
  }

  it("is offline before the first connect, and connected after it", async () => {
    const { core } = setup({ servers: [makeServer("a")] });
    expect(core.getServerStatus("a")).toEqual({ status: "offline" });
    await core.start();
    await core.connectServer("a");
    expect(core.getServerStatus("a")).toEqual({ status: "connected" });
  });

  it("a short drop is reconnecting, then connected: never offline", async () => {
    const h = await connected();

    h.clientFor("a").emit("disconnected", { code: 1006, reason: "proxy restarting" });
    expect(h.core.getServerStatus("a")).toEqual({ status: "reconnecting", lastSeenAt: CLOCK_NOW });

    h.clientFor("a").connected = true;
    h.clientFor("a").emit("connected");

    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting", "connected"]);
    expect(h.events.at(-1)).toEqual({
      serverId: "a",
      status: "connected",
      previous: "reconnecting",
    });
    // The grace timer is gone: it can never report offline later.
    expect(h.timers.armedDelays).toContain(SERVER_OFFLINE_GRACE_MS);
    h.timers.fire(SERVER_OFFLINE_GRACE_MS);
    expect(h.statuses()).not.toContain("offline");
    expect(h.core.getServerStatus("a")).toEqual({ status: "connected" });
  });

  it("a drop that outlasts the grace period is offline, keeping when it was last seen", async () => {
    const h = await connected();

    h.clientFor("a").emit("disconnected", { code: 1006, reason: "" });
    h.timers.fire(SERVER_OFFLINE_GRACE_MS);

    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting", "offline"]);
    expect(h.events.at(-1)).toEqual({
      serverId: "a",
      status: "offline",
      previous: "reconnecting",
      lastSeenAt: CLOCK_NOW,
    });
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline", lastSeenAt: CLOCK_NOW });

    // Recovery from offline says so.
    h.clientFor("a").connected = true;
    h.clientFor("a").emit("connected");
    expect(h.events.at(-1)).toEqual({ serverId: "a", status: "connected", previous: "offline" });
  });

  it("reports each change once: repeated drops and connects emit nothing new", async () => {
    const h = await connected();

    h.clientFor("a").emit("connected");
    h.clientFor("a").emit("disconnected", { code: 1006, reason: "" });
    h.clientFor("a").emit("disconnected", { code: 1006, reason: "" });

    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting"]);
    // The start-up's grace, and the one drop's.
    expect(h.timers.armedDelays.filter((ms) => ms === SERVER_OFFLINE_GRACE_MS)).toHaveLength(2);
  });

  it("honours an injected grace period", async () => {
    const { core, clientFor, timers } = setup(
      { servers: [makeServer("a")] },
      { offlineGraceMs: 5_000 },
    );
    await core.start();
    await core.connectServer("a");

    clientFor("a").emit("disconnected", { code: 1006, reason: "" });
    timers.fire(5_000);

    expect(core.getServerStatus("a")).toEqual({ status: "offline", lastSeenAt: CLOCK_NOW });
  });

  it("a reconnect for new credentials is reconnecting, and offline if it then fails", async () => {
    const h = setup({ servers: [makeServer("a")], credentials: makeStoredCreds() });
    const events: StatusEvent[] = [];
    h.core.on("serverStatusChanged", (e) => events.push(e));
    await h.core.start();
    await h.core.connectServer("a");
    // The fresh client's connect fails.
    h.clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      client.connect.mockRejectedValue(new Error("unreachable"));
      return client as never;
    });

    await h.core.refreshCredentials();
    expect(events.map((e) => e.status)).toEqual(["reconnecting", "connected", "reconnecting"]);

    h.timers.fire(SERVER_OFFLINE_GRACE_MS);
    expect(events.map((e) => e.status)).toEqual([
      "reconnecting",
      "connected",
      "reconnecting",
      "offline",
    ]);
  });

  it("stop() disarms the grace timer and forgets every status", async () => {
    const h = await connected();
    h.clientFor("a").emit("disconnected", { code: 1006, reason: "" });

    await h.core.stop();

    h.timers.fire(SERVER_OFFLINE_GRACE_MS);
    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting"]);
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline" });
  });
});

// ── wake from sleep ──────────────────────────────────────────────────────────

describe("BotCore resumeFromSleep", () => {
  type StatusEvent = BotCoreEventMap["serverStatusChanged"][0];
  type ResumeEvent = BotCoreEventMap["systemResumed"][0];

  async function twoServers(opts: Parameters<typeof setup>[1] = {}) {
    const h = setup({ servers: [makeServer("a"), makeServer("b")] }, opts);
    const statuses: StatusEvent[] = [];
    const resumed: ResumeEvent[] = [];
    h.core.on("serverStatusChanged", (e) => statuses.push(e));
    h.core.on("systemResumed", (e) => resumed.push(e));
    await h.core.start();
    await h.core.connectServer("a");
    await h.core.connectServer("b");
    return { ...h, statuses, resumed };
  }

  it("reconnects every server's client at once, logs the count and emits systemResumed", async () => {
    const h = await twoServers();

    h.core.resumeFromSleep({ suspendedAt: CLOCK_NOW - 3_600_000 });

    expect(h.clientFor("a").reconnectNow).toHaveBeenCalledWith("resume");
    expect(h.clientFor("b").reconnectNow).toHaveBeenCalledWith("resume");
    expect(h.logger.logged("info", "system resumed: reconnecting every server")).toEqual([
      { servers: 2, pushListener: false, sleptMs: 3_600_000 },
    ]);
    expect(h.resumed).toEqual([{ suspendedAt: CLOCK_NOW - 3_600_000, resumedAt: CLOCK_NOW }]);
  });

  it("without a recorded suspend time, reports only when it resumed", async () => {
    const h = await twoServers();

    h.core.resumeFromSleep({});

    expect(h.logger.logged("info", "system resumed: reconnecting every server")).toEqual([
      { servers: 2, pushListener: false },
    ]);
    expect(h.resumed).toEqual([{ resumedAt: CLOCK_NOW }]);
  });

  it("emits systemResumed after every client was told to reconnect", async () => {
    const h = await twoServers();
    const calledBefore: number[] = [];
    h.core.on("systemResumed", () => {
      calledBefore.push(
        h.clientFor("a").reconnectNow.mock.calls.length,
        h.clientFor("b").reconnectNow.mock.calls.length,
      );
    });

    h.core.resumeFromSleep({});

    expect(calledBefore).toEqual([1, 1]);
  });

  it("restarts a pending grace period from the wake", async () => {
    vi.useFakeTimers();
    const h = await twoServers({ defaultTimers: true });
    h.clientFor("a").emit("disconnected", { code: 1006, reason: "" });

    // Asleep for most of the grace period (fake time stands in for the sleep).
    await vi.advanceTimersByTimeAsync(50_000);
    h.core.resumeFromSleep({});

    // The timer armed before the sleep would have fired 10 s after the wake.
    await vi.advanceTimersByTimeAsync(59_999);
    expect(h.core.getServerStatus("a").status).toBe("reconnecting");
    // A full grace period after the wake, it is offline.
    await vi.advanceTimersByTimeAsync(1);
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline", lastSeenAt: CLOCK_NOW });
    expect(h.statuses.filter((e) => e.serverId === "a").map((e) => e.status)).toEqual([
      "reconnecting",
      "connected",
      "reconnecting",
      "offline",
    ]);
  });

  it("keeps one grace timer for a server the resume itself dropped", async () => {
    const h = await twoServers();
    // The real client terminates the socket; its close reports the drop.
    h.clientFor("a").reconnectNow.mockImplementation((reason: string) => {
      h.clientFor("a").emit("disconnected", { code: 1006, reason });
    });

    h.core.resumeFromSleep({});

    expect(h.core.getServerStatus("a")).toEqual({ status: "reconnecting", lastSeenAt: CLOCK_NOW });
    expect(h.statuses.at(-1)).toMatchObject({ serverId: "a", status: "reconnecting" });
    const graces = [...h.timers.pending.values()].filter((t) => t.ms === SERVER_OFFLINE_GRACE_MS);
    expect(graces).toHaveLength(1);
    h.timers.fire(SERVER_OFFLINE_GRACE_MS);
    expect(h.core.getServerStatus("a").status).toBe("offline");
  });

  it("leaves an offline server offline: its notice went out before the sleep", async () => {
    const h = await twoServers();
    h.clientFor("a").emit("disconnected", { code: 1006, reason: "" });
    h.timers.fire(SERVER_OFFLINE_GRACE_MS);
    expect(h.core.getServerStatus("a").status).toBe("offline");
    const before = h.statuses.length;

    h.core.resumeFromSleep({});

    expect(h.core.getServerStatus("a")).toEqual({ status: "offline", lastSeenAt: CLOCK_NOW });
    expect(h.statuses).toHaveLength(before);
    expect([...h.timers.pending.values()].some((t) => t.ms === SERVER_OFFLINE_GRACE_MS)).toBe(
      false,
    );
    // Its client is still told to reconnect: it may be back.
    expect(h.clientFor("a").reconnectNow).toHaveBeenCalledWith("resume");
  });

  it("leaves a connected server's status alone", async () => {
    const h = await twoServers();
    const before = h.statuses.length;

    h.core.resumeFromSleep({});

    expect(h.core.getServerStatus("b")).toEqual({ status: "connected" });
    expect(h.statuses).toHaveLength(before);
  });

  it("one client failing to reconnect does not stop the rest of the resume", async () => {
    const h = await twoServers();
    h.clientFor("b").emit("disconnected", { code: 1006, reason: "" });
    h.clientFor("a").reconnectNow.mockImplementation(() => {
      throw new Error("boom");
    });
    const gracesBefore = h.timers.armedDelays.filter((ms) => ms === SERVER_OFFLINE_GRACE_MS);

    h.core.resumeFromSleep({});

    expect(h.clientFor("b").reconnectNow).toHaveBeenCalledWith("resume");
    expect(h.logger.warned("reconnect on resume failed")).toBe(true);
    // b's grace was still restarted, and the wake still reported.
    expect(h.timers.armedDelays.filter((ms) => ms === SERVER_OFFLINE_GRACE_MS)).toHaveLength(
      gracesBefore.length + 1,
    );
    expect(h.resumed).toEqual([{ resumedAt: CLOCK_NOW }]);
  });

  it("re-reads every entity once the client is back, so panels are refreshed", async () => {
    const h = setup({ servers: [makeServer("a")], entities: [makeEntity("a", 1)] });
    await h.core.start();
    await h.core.connectServer("a");
    const client = h.clientFor("a");
    // A client that really reconnects: the drop, then the socket back.
    client.reconnectNow.mockImplementation(() => void client.simulateAutoReconnect());
    const refreshed: number[] = [];
    h.core.on("entityRefreshed", (e) => refreshed.push(e.entityId));

    h.core.resumeFromSleep({});
    await flushMicrotasks();

    expect(refreshed).toEqual([1]);
    expect(h.core.getServerStatus("a").status).toBe("connected");
  });

  it("a grace timer that fires on waking, before the resume, restarts instead of going offline", async () => {
    let clock = CLOCK_NOW;
    const h = setup({ servers: [makeServer("a")] }, { now: () => clock });
    await h.core.start();
    await h.core.connectServer("a");
    h.clientFor("a").emit("disconnected", { code: 1006, reason: "" });

    // Three hours asleep; the grace timer fires as the PC wakes.
    clock += 3 * 60 * 60 * 1000;
    h.timers.fire(SERVER_OFFLINE_GRACE_MS);

    expect(h.core.getServerStatus("a").status).toBe("reconnecting");
    expect(h.logger.logged("info", "grace period slept through: restarting it from now")).toEqual([
      { serverId: "a", elapsedMs: 3 * 60 * 60 * 1000, graceMs: SERVER_OFFLINE_GRACE_MS },
    ]);
    // A full grace period after the wake, it is offline.
    clock += SERVER_OFFLINE_GRACE_MS;
    h.timers.fire(SERVER_OFFLINE_GRACE_MS);
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline", lastSeenAt: CLOCK_NOW });
  });

  it("an awake grace timer, a little late, still reports offline", async () => {
    let clock = CLOCK_NOW;
    const h = setup({ servers: [makeServer("a")] }, { now: () => clock });
    await h.core.start();
    await h.core.connectServer("a");
    h.clientFor("a").emit("disconnected", { code: 1006, reason: "" });

    clock += SERVER_OFFLINE_GRACE_MS + 2_000;
    h.timers.fire(SERVER_OFFLINE_GRACE_MS);

    expect(h.core.getServerStatus("a").status).toBe("offline");
  });

  // ── the push listener on wake ──────────────────────────────────────────────

  describe("the push listener", () => {
    async function armed() {
      const h = setup({
        servers: [makeServer("a"), makeServer("b")],
        credentials: makeStoredCreds(),
      });
      const resumed: ResumeEvent[] = [];
      h.core.on("systemResumed", (e) => resumed.push(e));
      await h.core.start();
      await h.core.connectServer("a");
      await h.core.connectServer("b");
      await h.core.startPushListener();
      return { ...h, resumed };
    }

    it("is reconnected too while the runtime holds it armed", async () => {
      const h = await armed();

      h.core.resumeFromSleep({});

      expect(h.fcm.reconnectNow).toHaveBeenCalledTimes(1);
      expect(h.logger.logged("info", "system resumed: reconnecting every server")).toEqual([
        { servers: 2, pushListener: true },
      ]);
      // A reconnect of the connection it has, never a new start.
      expect(h.fcm.startListening).toHaveBeenCalledTimes(1);
    });

    it("is reconnected when the wizard's pairing step armed it", async () => {
      vi.useFakeTimers();
      const h = setup({ credentials: makeStoredCreds() });
      await h.core.start();
      const wait = h.core.beginPairing();
      await vi.advanceTimersByTimeAsync(50); // the wait times out; the listener stays armed
      await wait;

      h.core.resumeFromSleep({});

      expect(h.fcm.reconnectNow).toHaveBeenCalledTimes(1);
    });

    it("is left alone when it was never armed", async () => {
      const h = await twoServers();

      h.core.resumeFromSleep({});

      expect(h.fcm.reconnectNow).not.toHaveBeenCalled();
      expect(h.fcm.startListening).not.toHaveBeenCalled();
      // The servers are still reconnected.
      expect(h.clientFor("a").reconnectNow).toHaveBeenCalledWith("resume");
    });

    it("is left alone while its first start is still in flight", async () => {
      const h = setup({ credentials: makeStoredCreds() });
      await h.core.start();
      const opening = deferred();
      h.fcm.startListening.mockImplementationOnce(() => opening.promise);
      const arming = h.core.startPushListener();
      await vi.waitFor(() => expect(h.fcm.startListening).toHaveBeenCalledTimes(1));

      h.core.resumeFromSleep({});
      expect(h.fcm.reconnectNow).not.toHaveBeenCalled();

      opening.resolve();
      await arming;
      h.core.resumeFromSleep({});
      expect(h.fcm.reconnectNow).toHaveBeenCalledTimes(1);
    });

    it("a failing push reconnect costs nothing else: the graces restart and the wake is reported", async () => {
      const h = await armed();
      h.clientFor("b").emit("disconnected", { code: 1006, reason: "" });
      h.fcm.reconnectNow.mockImplementation(() => {
        throw new Error("push boom");
      });
      const gracesBefore = h.timers.armedDelays.filter((ms) => ms === SERVER_OFFLINE_GRACE_MS);

      expect(() => h.core.resumeFromSleep({})).not.toThrow();

      expect(h.logger.warned("push listener reconnect on resume failed")).toBe(true);
      expect(h.clientFor("a").reconnectNow).toHaveBeenCalledWith("resume");
      expect(h.clientFor("b").reconnectNow).toHaveBeenCalledWith("resume");
      // Server b's grace and the push listener's (still connecting) restart.
      expect(h.timers.armedDelays.filter((ms) => ms === SERVER_OFFLINE_GRACE_MS)).toHaveLength(
        gracesBefore.length + 2,
      );
      expect(h.resumed).toEqual([{ resumedAt: CLOCK_NOW }]);
    });

    it("a failing client reconnect does not cost the push listener its own", async () => {
      const h = await armed();
      h.clientFor("a").reconnectNow.mockImplementation(() => {
        throw new Error("boom");
      });

      h.core.resumeFromSleep({});

      expect(h.fcm.reconnectNow).toHaveBeenCalledTimes(1);
    });
  });

  // ── a wake beside a stop or a reset ────────────────────────────────────────

  // The host reports a wake at once, not behind its own shutdown, so one can
  // land at any point of a stop or reset. It must not bring anything back.
  describe("beside a stop or a reset", () => {
    async function running() {
      const h = setup({
        servers: [makeServer("a"), makeServer("b")],
        credentials: makeStoredCreds(),
      });
      const statuses: StatusEvent[] = [];
      const resumed: ResumeEvent[] = [];
      h.core.on("serverStatusChanged", (e) => statuses.push(e));
      h.core.on("systemResumed", (e) => resumed.push(e));
      await h.core.start();
      await h.core.connectServer("a");
      await h.core.connectServer("b");
      await h.core.startPushListener();
      // A client that really reconnects when told to, as the real one does
      // unless it was disconnected on purpose.
      for (const id of ["a", "b"]) {
        const client = h.clientFor(id);
        let disconnected = false;
        client.disconnect.mockImplementation(async () => {
          disconnected = true;
        });
        client.reconnectNow.mockImplementation(() => {
          if (!disconnected) void client.simulateAutoReconnect();
        });
      }
      return { ...h, statuses, resumed };
    }

    /** What a wake did: who was told to reconnect, and what was started. */
    function touched(h: Awaited<ReturnType<typeof running>>) {
      return {
        clients: h.clients.map((c) => c.reconnectNow.mock.calls.length),
        push: h.fcm.reconnectNow.mock.calls.length,
        starts: h.fcm.startListening.mock.calls.length,
        connects: h.clients.map((c) => c.connect.mock.calls.length),
        built: h.clientFactory.mock.calls.length,
      };
    }

    it("after stop(): touches nothing, reports no server, and still says it woke", async () => {
      const h = await running();
      await h.core.stop();
      const before = touched(h);
      const statusesBefore = h.statuses.length;

      expect(() => h.core.resumeFromSleep({})).not.toThrow();
      await flushMicrotasks();

      expect(touched(h)).toEqual(before);
      expect(h.statuses).toHaveLength(statusesBefore);
      expect(h.timers.armed).toBe(0);
      expect(h.core.getServerStatus("a")).toEqual({ status: "offline" });
      expect(h.core.isServerConnected("a")).toBe(false);
      expect(h.logger.logged("info", "system resumed: reconnecting every server")).toEqual([
        { servers: 0, pushListener: false },
      ]);
      expect(h.resumed).toEqual([{ resumedAt: CLOCK_NOW }]);
    });

    it("during a stop(): a client still waiting to close is not reconnected", async () => {
      const h = await running();
      // The first client's close takes a while; the wake lands meanwhile.
      const closing = deferred();
      h.clientFor("a").disconnect.mockImplementation(() => closing.promise);
      const stopping = h.core.stop();
      await flushMicrotasks();
      const statusesBefore = h.statuses.length;

      h.core.resumeFromSleep({});
      await flushMicrotasks();

      expect(h.clientFor("a").reconnectNow).not.toHaveBeenCalled();
      expect(h.clientFor("b").reconnectNow).not.toHaveBeenCalled();
      expect(h.statuses).toHaveLength(statusesBefore);

      closing.resolve();
      await stopping;
      expect(h.clientFor("b").disconnect).toHaveBeenCalledTimes(1);
      expect(h.core.getServerStatus("b")).toEqual({ status: "offline" });
      expect(h.fcm.stopListening).toHaveBeenCalledTimes(1);
      expect(h.timers.armed).toBe(0);
    });

    it("stop() tells every client to disconnect before it waits for any close", async () => {
      const h = await running();
      const closing = deferred();
      h.clientFor("a").disconnect.mockImplementation(() => closing.promise);

      const stopping = h.core.stop();

      // Synchronously, before the first close has settled.
      expect(h.clientFor("a").disconnect).toHaveBeenCalledTimes(1);
      expect(h.clientFor("b").disconnect).toHaveBeenCalledTimes(1);
      closing.resolve();
      await stopping;
    });

    it("after reset(): touches nothing", async () => {
      const h = await running();
      await h.core.stop();
      await h.core.reset();
      const before = touched(h);

      expect(() => h.core.resumeFromSleep({ suspendedAt: CLOCK_NOW - 1_000 })).not.toThrow();
      await flushMicrotasks();

      expect(touched(h)).toEqual(before);
      expect(await h.store.getCredentials()).toBeUndefined();
      expect(h.resumed).toEqual([{ suspendedAt: CLOCK_NOW - 1_000, resumedAt: CLOCK_NOW }]);
    });

    it("during a reset(): the listener being stopped is not reconnected", async () => {
      const h = await running();
      const closing = deferred();
      h.fcm.stopListening.mockImplementationOnce(() => closing.promise);
      const resetting = h.core.reset();
      await flushMicrotasks();

      h.core.resumeFromSleep({});

      expect(h.fcm.reconnectNow).not.toHaveBeenCalled();
      closing.resolve();
      await resetting;
      expect(h.fcm.startListening).toHaveBeenCalledTimes(1);
    });

    it("before start(): touches nothing", () => {
      const h = setup({ servers: [makeServer("a")], credentials: makeStoredCreds() });

      expect(() => h.core.resumeFromSleep({})).not.toThrow();

      expect(h.clientFactory).not.toHaveBeenCalled();
      expect(h.fcm.reconnectNow).not.toHaveBeenCalled();
      expect(h.fcm.startListening).not.toHaveBeenCalled();
    });

    it("during a first connect in flight: that client is told to reconnect, and the connect still settles", async () => {
      const h = setup({ servers: [makeServer("a")] });
      await h.core.start();
      const opening = deferred();
      h.clientFactory.mockImplementationOnce((options: ClientOptions) => {
        const client = new FakeClient(options);
        client.connect.mockImplementationOnce(async () => {
          await opening.promise;
          client.connected = true;
          client.emit("connected");
        });
        h.clients.push(client);
        return client as never;
      });
      const connecting = h.core.connectServer("a");
      await flushMicrotasks();

      h.core.resumeFromSleep({});

      // The real client restarts a handshake in flight and carries the pending
      // connect() over to the new socket.
      expect(h.clientFor("a").reconnectNow).toHaveBeenCalledWith("resume");
      expect(h.clientFactory).toHaveBeenCalledTimes(1);
      opening.resolve();
      await connecting;
      expect(h.core.getServerStatus("a")).toEqual({ status: "connected" });
    });
  });
});

// ── a stop beside servers being connected ────────────────────────────────────

/**
 * `stop()` disconnects every client in one turn and forgets them. Work that
 * was connecting servers when it was asked for (the reconnect after a
 * credential write, which runs off every queue; a `connectServer` reading the
 * stored credentials) must build no client afterwards: nothing would ever stop
 * it, and after a reset it would stay connected with the old player token.
 */
describe("BotCore stop() while servers are being connected", () => {
  type StatusEvent = BotCoreEventMap["serverStatusChanged"][0];

  async function running() {
    const h = setup({
      servers: [makeServer("a"), makeServer("b")],
      credentials: makeStoredCreds(),
    });
    const statuses: StatusEvent[] = [];
    h.core.on("serverStatusChanged", (e) => statuses.push(e));
    await h.core.start();
    await h.core.connectServer("a");
    await h.core.connectServer("b");
    return { ...h, statuses };
  }

  it("a reconnect with a new Steam token, waiting on a client's close, reconnects nothing after the stop", async () => {
    const h = await running();
    const [oldA, oldB] = h.clients;
    const closing = deferred();
    oldA!.disconnect.mockImplementation(() => closing.promise);
    const changes: unknown[] = [];
    h.core.on("credentialsChanged", (e) => changes.push(e));

    // The refresh saves the rotated token, then starts replacing the clients.
    const refreshing = h.core.refreshCredentials();
    await flushMicrotasks();
    expect(oldA!.disconnect).toHaveBeenCalledTimes(1);
    expect(oldB!.disconnect).not.toHaveBeenCalled();

    const stopping = h.core.stop();
    await flushMicrotasks();
    const statusesAtStop = h.statuses.length;
    closing.resolve();
    await stopping;
    await expect(refreshing).resolves.toMatchObject({ steamAuthToken: "rotated" });
    await flushMicrotasks();

    // No replacement client, for the server it was on or the one still to come.
    expect(h.clientFactory).toHaveBeenCalledTimes(2);
    expect(oldB!.disconnect).toHaveBeenCalledTimes(1);
    expect(h.statuses).toHaveLength(statusesAtStop);
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline" });
    expect(h.core.getServerStatus("b")).toEqual({ status: "offline" });
    expect(h.logger.warned("reconnect: disconnect failed")).toBe(false);
    // The write itself landed, and is still reported.
    expect((await h.store.getCredentials())?.fcm.steamAuthToken).toBe("rotated");
    expect(changes).toEqual([{ steamTokenChanged: true, deviceChanged: false }]);

    // So a wake afterwards finds nothing to dial.
    h.core.resumeFromSleep({});
    expect(h.clients.map((c) => c.reconnectNow.mock.calls.length)).toEqual([0, 0]);
    expect(h.timers.armed).toBe(0);
  });

  it("a connectServer still reading the stored credentials builds no client after the stop", async () => {
    const h = setup({ servers: [makeServer("a")], credentials: makeStoredCreds() });
    await h.core.start();
    const reading = deferred<StoredCredentials | undefined>();
    vi.spyOn(h.store, "getCredentials").mockImplementationOnce(() => reading.promise);

    const connecting = h.core.connectServer("a");
    const failure = connecting.catch((err: unknown) => err);
    await flushMicrotasks();
    await h.core.stop();
    reading.resolve(makeStoredCreds());

    expect(await failure).toMatchObject({
      name: "StateError",
      message: "Conduit was stopped while connecting to server a",
    });
    expect(h.clientFactory).not.toHaveBeenCalled();
    expect(h.core.isServerConnected("a")).toBe(false);

    // Started again, the same server connects as usual.
    await h.core.start();
    await h.core.connectServer("a");
    expect(h.clientFactory).toHaveBeenCalledTimes(1);
    expect(h.core.isServerConnected("a")).toBe(true);
  });
});

// ── proof of life after a silent drop ────────────────────────────────────────

/**
 * A server that accepts the socket and then never answers looks connected at
 * every redial. After the client drops a silent line, bot-core reports the
 * server back only on its first frame, so such a server goes offline once.
 * These run the real client over fake sockets that open by themselves.
 */
describe("BotCore after a silent drop (real client, fake sockets)", () => {
  type StatusEvent = BotCoreEventMap["serverStatusChanged"][0];

  /**
   * A socket that opens as soon as the client has wired it, and says nothing,
   * unless it is `healthy`: it then answers each request with a frame.
   */
  class SilentSocket extends EventEmitter {
    binaryType = "nodebuffer";
    open = false;
    /** How many requests were written to this socket. */
    requests = 0;
    constructor(private readonly healthy = false) {
      super();
      queueMicrotask(() => {
        this.open = true;
        this.emit("open");
      });
    }
    send(_bytes: Uint8Array, cb?: (err?: Error) => void): void {
      this.requests += 1;
      cb?.();
      if (this.healthy) queueMicrotask(() => this.answer());
    }
    close(): void {
      this.emit("close", 1000, Buffer.from(""));
    }
    terminate(): void {
      this.emit("close", 1006, Buffer.from(""));
    }
    /** An empty broadcast: field 2, zero length. Any frame proves the server is there. */
    answer(): void {
      this.emit("message", Buffer.from([0x12, 0x00]));
    }
  }

  /**
   * Server "a" behind sockets that open and say nothing. `healthyFrom` is the
   * first socket (counted from 0) that answers its requests: a server that
   * stalled and then came back.
   */
  async function silentServer(opts: { entities?: PairedEntity[]; healthyFrom?: number } = {}) {
    vi.useFakeTimers();
    const sockets: SilentSocket[] = [];
    const h = setup(
      { servers: [makeServer("a")], entities: opts.entities },
      {
        defaultTimers: true,
        makeClient: (options) =>
          new RustPlusClient({
            ...options,
            // Default heartbeat (20 s / 10 s); no jitter, so the backoff is exact.
            reconnect: { jitter: 0 },
            webSocketFactory: () => {
              const socket = new SilentSocket(sockets.length >= (opts.healthyFrom ?? Infinity));
              sockets.push(socket);
              return socket as never;
            },
          }),
      },
    );
    const events: StatusEvent[] = [];
    h.core.on("serverStatusChanged", (e) => events.push(e));
    await h.core.start();
    // The first connect's own requests go unanswered (the socket is silent).
    const connecting = h.core.connectServer("a").catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    if (!opts.entities) await connecting;
    return { ...h, sockets, statuses: () => events.map((e) => e.status) };
  }

  it("goes offline once after the grace period, without flapping", async () => {
    const h = await silentServer();
    expect(h.statuses()).toEqual(["reconnecting", "connected"]);

    // Dropped at 10 s (the device check's getInfo after the first pass,
    // unanswered for 10 s); every redial opens and stays silent.
    await vi.advanceTimersByTimeAsync(30_000 + 100);
    expect(h.sockets.length).toBeGreaterThan(1);
    expect(h.core.getServerStatus("a").status).toBe("reconnecting");

    await vi.advanceTimersByTimeAsync(SERVER_OFFLINE_GRACE_MS);
    expect(h.core.getServerStatus("a").status).toBe("offline");

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(h.sockets.length).toBeGreaterThan(3);
    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting", "offline"]);
    await h.core.stop();
  });

  it("is connected again on the first frame from the new socket", async () => {
    const h = await silentServer();
    // Dropped at 10 s: the device check's getInfo, sent once the first pass
    // completed, went unanswered.
    await vi.advanceTimersByTimeAsync(10_000 + 100);
    expect(h.sockets).toHaveLength(2);
    // Open, but not yet proven.
    expect(h.core.isServerConnected("a")).toBe(true);
    expect(h.core.getServerStatus("a").status).toBe("reconnecting");

    h.sockets[1]!.answer();

    expect(h.core.getServerStatus("a")).toEqual({ status: "connected" });
    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting", "connected"]);
    expect(h.logger.logged("info", "rust+ server answered after a silent drop")).toEqual([
      { serverId: "a" },
    ]);
    // The grace timer is gone: its due time (60 s after the drop at 30 s)
    // passes without an offline while the server keeps talking.
    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(15_000);
      h.sockets[1]!.answer();
    }
    expect(h.sockets).toHaveLength(2);
    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting", "connected"]);
    await h.core.stop();
  });

  // With nothing to re-request, nothing would be written to the new socket
  // until the client's own probe, 20 s after it opened: a server that is back
  // would show as reconnecting all that time, and could be reported offline
  // and online again seconds apart if its grace ran out meanwhile.
  it("with no device to re-request, asks the time on the new socket, so a server that is back is connected at once", async () => {
    const h = await silentServer({ healthyFrom: 1 });

    // Dropped at 10 s (the device check's unanswered getInfo) and redialled at
    // once; the new socket answers.
    await vi.advanceTimersByTimeAsync(30_000 + 100);

    expect(h.sockets).toHaveLength(2);
    // The time, then the device check's getInfo once the (empty) pass is done.
    expect(h.sockets[1]!.requests).toBe(2);
    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting", "connected"]);
    await h.core.stop();
  });

  it("with only a camera paired, asks the time too: a camera is not re-requested", async () => {
    const h = await silentServer({
      entities: [makeEntity("a", -5, { entityType: "camera" })],
      healthyFrom: 1,
    });

    await vi.advanceTimersByTimeAsync(30_000 + 100);

    // The time, then the device check's getInfo (a camera is not requested).
    expect(h.sockets[1]!.requests).toBe(2);
    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting", "connected"]);
    await h.core.stop();
  });

  it("with a device to re-request, that request is the server's chance to answer, and no other is sent", async () => {
    const h = await silentServer({ entities: [makeEntity("a", 7)], healthyFrom: 1 });
    // The first connect's request for the device, never answered.
    expect(h.sockets[0]!.requests).toBe(1);

    // That request arms the 10 s deadline at once: dropped at 10 s, redialled.
    await vi.advanceTimersByTimeAsync(10_000 + 100);

    expect(h.sockets).toHaveLength(2);
    expect(h.sockets[1]!.requests).toBe(1);
    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting", "connected"]);
    await h.core.stop();
  });

  it("an ordinary drop is connected again as soon as the socket opens", async () => {
    const h = await silentServer();
    h.sockets[0]!.emit("close", 1006, Buffer.from(""));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(h.sockets).toHaveLength(2);
    expect(h.statuses()).toEqual(["reconnecting", "connected", "reconnecting", "connected"]);
    await h.core.stop();
  });
});

// ── a handshake that never finishes ──────────────────────────────────────────

/**
 * A server that accepts the connection and never finishes the WebSocket
 * handshake used to leave `connectServer` pending for good. The client now
 * gives such a handshake up, and bot-core sees it as any failed connect.
 * These run the real client over fake sockets that open only when told to.
 */
describe("BotCore and a handshake that never finishes (real client, fake sockets)", () => {
  type StatusEvent = BotCoreEventMap["serverStatusChanged"][0];

  /** A socket that stays in its handshake until the test opens it. */
  class HangingSocket extends EventEmitter {
    binaryType = "nodebuffer";
    terminated = false;
    /** How many requests were written to this socket. */
    requests = 0;
    send(_bytes: Uint8Array, cb?: (err?: Error) => void): void {
      this.requests += 1;
      cb?.();
    }
    close(): void {
      this.emit("close", 1000, Buffer.from(""));
    }
    /** As `ws` aborts a handshake: an 'error', then the 'close'. */
    terminate(): void {
      this.terminated = true;
      this.emit("error", new Error("WebSocket was closed before the connection was established"));
      this.emit("close", 1006, Buffer.from(""));
    }
  }

  /**
   * Server "a" behind hanging sockets, with these entities (which no socket
   * answers for). `seed` replaces what is stored (other servers, credentials).
   */
  function hangingServer(entities: PairedEntity[] = [], seed: Seed = {}) {
    vi.useFakeTimers();
    const sockets: HangingSocket[] = [];
    const h = setup(
      { servers: [makeServer("a")], entities, ...seed },
      {
        defaultTimers: true,
        makeClient: (options) =>
          new RustPlusClient({
            ...options,
            heartbeat: false,
            // No jitter, so the backoff is exact (1 s first).
            reconnect: { jitter: 0 },
            webSocketFactory: () => {
              const socket = new HangingSocket();
              sockets.push(socket);
              return socket as never;
            },
          }),
      },
    );
    const events: StatusEvent[] = [];
    h.core.on("serverStatusChanged", (e) => events.push(e));
    return { ...h, sockets, events };
  }

  it("connectServer rejects after the client's 15 s, like any failed connect, and the server connects once a handshake finishes", async () => {
    const h = hangingServer([makeEntity("a", 7)]);
    await h.core.start();
    let failure: unknown;
    const connecting = h.core.connectServer("a").catch((err: unknown) => (failure = err));

    await vi.advanceTimersByTimeAsync(14_999);
    expect(failure).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await connecting;

    expect(failure).toMatchObject({
      name: "ConnectionError",
      message: "WebSocket handshake timed out after 15000 ms (direct route)",
    });
    expect(h.sockets[0]!.terminated).toBe(true);
    // Never connected: still in the start-up grace, as after a fresh drop.
    expect(h.events.map((e) => e.status)).toEqual(["reconnecting"]);
    expect(h.core.getServerStatus("a").status).toBe("reconnecting");
    // Logged with the route that hung.
    expect(h.logger.logged("info", "rust+ disconnected")).toEqual([
      { serverId: "a", route: "direct", code: 1006, reason: "handshake timeout" },
    ]);
    expect(h.logger.logged("info", "rust+ reconnect scheduled")).toEqual([
      { serverId: "a", attempt: 1, delayMs: 1000 },
    ]);

    // The client keeps trying by itself; this time the server answers.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(h.sockets).toHaveLength(2);
    h.sockets[1]!.emit("open");
    await vi.advanceTimersByTimeAsync(0);

    expect(h.events.at(-1)).toEqual({
      serverId: "a",
      status: "connected",
      previous: "reconnecting",
    });
    // The entity the failed connectServer never asked for is requested now.
    expect(h.sockets[1]!.requests).toBe(1);
    await h.core.stop();
  });

  it("a wake during the hung handshake restarts it, and the same connectServer call settles", async () => {
    const h = hangingServer();
    await h.core.start();
    let outcome: "connected" | "failed" | undefined;
    const connecting = h.core.connectServer("a").then(
      () => (outcome = "connected"),
      () => (outcome = "failed"),
    );
    await vi.advanceTimersByTimeAsync(10_000);

    h.core.resumeFromSleep({});

    expect(h.sockets).toHaveLength(2);
    expect(h.sockets[0]!.terminated).toBe(true);
    expect(outcome).toBeUndefined();
    h.sockets[1]!.emit("open");
    await vi.advanceTimersByTimeAsync(0);
    await connecting;
    expect(outcome).toBe("connected");
    expect(h.core.getServerStatus("a")).toEqual({ status: "connected" });
    await h.core.stop();
  });

  it("stop() during a reconnect with a new Steam token, waiting on a hung handshake, leaves nothing connected or dialling", async () => {
    const h = hangingServer([], {
      servers: [makeServer("a"), makeServer("b")],
      credentials: makeStoredCreds(),
    });
    await h.core.start();
    for (const id of ["a", "b"]) {
      const connecting = h.core.connectServer(id);
      await vi.advanceTimersByTimeAsync(0);
      h.sockets.at(-1)!.emit("open");
      await connecting;
    }
    expect(h.sockets).toHaveLength(2);

    // The refresh replaces "a" first; its new socket hangs in the handshake.
    const refreshing = h.core.refreshCredentials();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.sockets).toHaveLength(3);

    await h.core.stop();
    await refreshing;
    const eventsAtStop = h.events.length;
    // It ended at the stop: it did not go on to "b", whose client is gone.
    expect(h.logger.warned("reconnect: disconnect failed")).toBe(false);

    // Neither "a" again nor "b" (whose turn had not come) is dialled, by the
    // reconnect, by a backoff or by a wake.
    h.core.resumeFromSleep({});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.sockets).toHaveLength(3);
    expect(h.events).toHaveLength(eventsAtStop);
    expect(h.core.isServerConnected("a")).toBe(false);
    expect(h.core.isServerConnected("b")).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a wake after stop() does not revive a client that was mid-handshake", async () => {
    const h = hangingServer();
    await h.core.start();
    void h.core.connectServer("a").catch(() => {});
    await vi.advanceTimersByTimeAsync(5_000);
    const stopping = h.core.stop();
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;

    h.core.resumeFromSleep({});
    await vi.advanceTimersByTimeAsync(60_000);

    expect(h.sockets).toHaveLength(1);
    // Only the start-up's own "reconnecting", from before the stop.
    expect(h.events.map((e) => e.status)).toEqual(["reconnecting"]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("BotCore switch groups", () => {
  /** Server "a" with switches 1–4, an alarm 9, and the given server overrides. */
  function groupSetup(server: Partial<PairedServer> = {}) {
    return setup({
      servers: [makeServer("a", server)],
      entities: [
        makeEntity("a", 1),
        makeEntity("a", 2),
        makeEntity("a", 3),
        makeEntity("a", 4),
        makeEntity("a", 9, { entityType: "alarm" }),
      ],
    });
  }

  it("creates a group, persists it JSON-serializably, and lists it", async () => {
    const { core, store } = groupSetup();
    await core.start();

    const group = await core.createSwitchGroup("a", "  Turrets ", [2, 1, 2]);

    expect(group).toEqual({ id: expect.stringMatching(/^g/), name: "Turrets", entityIds: [2, 1] });
    expect(core.listSwitchGroups("a")).toEqual([group]);
    const persisted = store.getServer("a")!;
    expect(JSON.parse(JSON.stringify(persisted))).toEqual(persisted);
    expect(persisted.switchGroups).toEqual([group]);
  });

  it("round-trips through JSON into a fresh core, ids and order intact", async () => {
    const first = groupSetup();
    await first.core.start();
    const turrets = await first.core.createSwitchGroup("a", "Turrets", [3, 1]);
    const lights = await first.core.createSwitchGroup("a", "Lights", [2]);
    expect(turrets.id).not.toBe(lights.id);

    const reloaded = setup(
      JSON.parse(
        JSON.stringify({
          servers: first.store.listServers(),
          entities: first.store.listEntities("a"),
        }),
      ),
    );
    await reloaded.core.start();

    expect(reloaded.core.listSwitchGroups("a")).toEqual([turrets, lights]);
    await reloaded.core.renameSwitchGroup("a", turrets.id, "Gate turrets");
    expect(reloaded.core.listSwitchGroups("a")[0]!.name).toBe("Gate turrets");
  });

  it("loads state that predates groups: none listed, and groups can be added", async () => {
    // A server written before switch groups existed: no switchGroups key at all.
    const old = JSON.parse(JSON.stringify(makeServer("a"))) as PairedServer;
    expect("switchGroups" in old).toBe(false);
    const { core } = setup({ servers: [old], entities: [makeEntity("a", 1)] });
    await core.start();

    expect(core.listSwitchGroups("a")).toEqual([]);
    expect(core.listSwitchGroups("unknown")).toEqual([]);
    await core.createSwitchGroup("a", "Turrets", [1]);
    expect(core.listSwitchGroups("a").map((g) => g.entityIds)).toEqual([[1]]);
  });

  it("rejects bad input with typed errors and persists nothing", async () => {
    const { core, store } = groupSetup();
    await core.start();
    const lights = await core.createSwitchGroup("a", "Lights", [4]);

    await expect(core.createSwitchGroup("nope", "X", [1])).rejects.toBeInstanceOf(StateError);
    await expect(core.createSwitchGroup("a", "X", [1, 9])).rejects.toBeInstanceOf(StateError);
    await expect(core.createSwitchGroup("a", "X", [1, 77])).rejects.toBeInstanceOf(StateError);
    await expect(core.createSwitchGroup("a", "   ", [1])).rejects.toBeInstanceOf(ValidationError);
    await expect(core.createSwitchGroup("a", "x".repeat(65), [1])).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(core.createSwitchGroup("a", "X", [])).rejects.toBeInstanceOf(ValidationError);
    await expect(core.createSwitchGroup("a", "X", [1, 4])).rejects.toBeInstanceOf(ValidationError);
    await expect(core.renameSwitchGroup("a", "g-gone", "X")).rejects.toBeInstanceOf(StateError);
    await expect(core.setSwitchGroupMembers("a", lights.id, [])).rejects.toBeInstanceOf(
      ValidationError,
    );
    await expect(core.deleteSwitchGroup("a", "g-gone")).rejects.toBeInstanceOf(StateError);

    expect(store.getServer("a")!.switchGroups).toEqual([lights]);
  });

  it("holds at most SWITCH_GROUP_MAX_MEMBERS switches", async () => {
    const ids = Array.from({ length: SWITCH_GROUP_MAX_MEMBERS + 1 }, (_, i) => i + 1);
    const { core } = setup({
      servers: [makeServer("a")],
      entities: ids.map((id) => makeEntity("a", id)),
    });
    await core.start();

    await expect(core.createSwitchGroup("a", "All", ids)).rejects.toBeInstanceOf(ValidationError);
    const group = await core.createSwitchGroup("a", "All", ids.slice(1));
    expect(group.entityIds).toHaveLength(SWITCH_GROUP_MAX_MEMBERS);
  });

  it("renames, sets members (keeping its own) and deletes", async () => {
    const { core, store } = groupSetup();
    await core.start();
    const group = await core.createSwitchGroup("a", "Turrets", [1, 2]);

    await core.renameSwitchGroup("a", group.id, "Gate");
    await core.setSwitchGroupMembers("a", group.id, [2, 3]);
    expect(core.listSwitchGroups("a")).toEqual([{ id: group.id, name: "Gate", entityIds: [2, 3] }]);

    await core.deleteSwitchGroup("a", group.id);
    expect(core.listSwitchGroups("a")).toEqual([]);
    expect(store.getServer("a")!.switchGroups).toBeUndefined();
  });

  it("removing a member device takes it out of its group, before entityRemoved fires", async () => {
    const { core } = groupSetup();
    await core.start();
    const turrets = await core.createSwitchGroup("a", "Turrets", [1, 2]);
    const seen: unknown[] = [];
    core.on("entityRemoved", ({ serverId }) => seen.push(core.listSwitchGroups(serverId)));

    await core.removeEntity("a", 1);

    expect(core.listSwitchGroups("a")).toEqual([{ ...turrets, entityIds: [2] }]);
    expect(seen).toEqual([[{ ...turrets, entityIds: [2] }]]);
  });

  it("removing a group's last member deletes the group", async () => {
    const { core, store, logger } = groupSetup();
    await core.start();
    const solo = await core.createSwitchGroup("a", "Solo", [3]);
    const kept = await core.createSwitchGroup("a", "Kept", [4]);

    await core.removeEntity("a", 3);

    expect(store.getServer("a")!.switchGroups).toEqual([kept]);
    expect(logger.logged("info", "switch group deleted: no members left")).toEqual([
      { serverId: "a", groupId: solo.id },
    ]);
  });

  it("a re-pair of the server keeps its groups", async () => {
    const { core, fcm } = groupSetup();
    await core.start();
    const group = await core.createSwitchGroup("a", "Turrets", [1]);

    fcm.emit("serverPairing", makePairing({ id: "a" }));
    await flushMicrotasks();

    expect(core.listSwitchGroups("a")).toEqual([group]);
  });

  it("lists only members that are still paired switches, each in one group", async () => {
    const { core } = groupSetup({
      switchGroups: [
        { id: "g1", name: "A", entityIds: [1, 9, 77] },
        { id: "g2", name: "B", entityIds: [1, 2] },
        { id: "g3", name: "Ghost", entityIds: [88] },
      ],
    });
    await core.start();

    expect(core.listSwitchGroups("a")).toEqual([
      { id: "g1", name: "A", entityIds: [1] },
      { id: "g2", name: "B", entityIds: [2] },
    ]);
  });
});

// ── push health ──────────────────────────────────────────────────────────────

type PushHealthEvent = BotCoreEventMap["pushHealthChanged"][0];

/** Stored credentials whose Steam token is still good at {@link CLOCK_NOW}. */
function makeFreshCreds(overrides: Partial<FcmCredentials> = {}): StoredCredentials {
  const fcm = makeFcmCreds({ steamTokenExpiresAt: "2099-01-01T00:00:00.000Z", ...overrides });
  return { fcm, discordBotToken: "bot", steamTokenExpiresAt: fcm.steamTokenExpiresAt };
}

function makePushStatus(overrides: Partial<PushStatus> = {}): PushStatus {
  return {
    generation: 1,
    state: "connecting",
    consecutiveFailures: 0,
    consecutiveRejections: 0,
    ...overrides,
  };
}

/** An app config with `overrides` over the defaults a fresh install has. */
function makeConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return { startOnLogin: false, roleCapabilities: { admin: [], user: [] }, ...overrides };
}

/** Let every queued promise and store write settle (no fake timers in these suites). */
async function settle(): Promise<void> {
  for (let i = 0; i < 3; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * A started core over fakes with a movable clock, recording the push events.
 * The listener is armed by the runtime unless `arm` is false.
 */
async function pushCore(
  seed: Seed = {},
  opts: { arm?: boolean; makeStore?: (seed: Seed) => InMemoryStateStore } = {},
) {
  let clock = CLOCK_NOW;
  const h = setup(
    { credentials: makeFreshCreds(), ...seed },
    { now: () => clock, makeStore: opts.makeStore },
  );
  const health: PushHealthEvent[] = [];
  const notices: PushNotice[] = [];
  const recovered: { rejectedSince: number }[] = [];
  h.core.on("pushHealthChanged", (e) => health.push(e));
  h.core.on("pushNoticeDue", (n) => notices.push(n));
  h.core.on("pushRecovered", (r) => recovered.push(r));
  await h.core.start();
  if (opts.arm !== false) await h.core.startPushListener();
  const emit = (overrides: Partial<PushStatus>) =>
    h.fcm.emit("pushStatusChanged", makePushStatus(overrides));
  return {
    ...h,
    health,
    notices,
    recovered,
    levels: () => health.map((e) => e.level),
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    emit,
    /** A login on `generation`, connected now. */
    login: (generation = 1) => emit({ generation, state: "connected", connectedAt: clock }),
    /** Let the current login hold for the 10 s that make it `listening`. */
    hold: () => {
      clock += PUSH_HELD_MS;
      h.timers.fire(PUSH_HELD_MS);
    },
    /** The 60 s grace runs out. */
    graceOver: () => {
      clock += PUSH_OFFLINE_GRACE_MS;
      h.timers.fire(PUSH_OFFLINE_GRACE_MS);
    },
    /** Google rejects the device's credentials three times in a row. */
    reject: (generation = 1) => {
      for (let n = 1; n <= PUSH_REJECTIONS_FOR_RECOVERY; n++) {
        emit({
          generation,
          consecutiveFailures: n,
          consecutiveRejections: n,
          lastFailure: "credentials",
        });
      }
    },
    /** The 10-minute dwell runs out, and whatever it starts settles. */
    dwellOver: async () => {
      clock += PUSH_RECOVERY_DWELL_MS;
      h.timers.fire(PUSH_RECOVERY_DWELL_MS);
      await settle();
    },
  };
}

describe("BotCore push health", () => {
  it("is stopped until the listener is armed, then connecting since the arm", async () => {
    const h = await pushCore({}, { arm: false });
    expect(h.core.getPushHealth()).toEqual({ level: "stopped" });

    await h.core.startPushListener();

    expect(h.core.getPushHealth()).toEqual({ level: "connecting", since: CLOCK_NOW });
    expect(h.health).toEqual([{ level: "connecting", since: CLOCK_NOW, previous: "stopped" }]);
  });

  it("a login is listening only once it has held 10 s", async () => {
    const h = await pushCore();
    h.login();
    expect(h.core.getPushHealth().level).toBe("connecting");

    h.advance(PUSH_HELD_MS - 1);
    expect(h.core.getPushHealth().level).toBe("connecting");
    h.hold();

    expect(h.core.getPushHealth()).toEqual({ level: "listening" });
    expect(h.health.at(-1)).toEqual({ level: "listening", previous: "connecting" });
    // The grace is gone with the drop: it reports nothing later.
    h.graceOver();
    expect(h.core.getPushHealth()).toEqual({ level: "listening" });
  });

  it("logs a health change without a level field, which would overwrite the log line's own level", async () => {
    const h = await pushCore();
    h.login();
    h.advance(PUSH_HELD_MS - 1);
    h.hold();

    const lines = h.logger.logged("info", "push health changed");
    expect(lines.at(-1)).toMatchObject({ health: "listening", previous: "connecting" });
    for (const obj of lines) expect(obj).not.toHaveProperty("level");
  });

  it("after the 60 s grace, a network failure is unreachable, since the drop", async () => {
    const h = await pushCore();
    h.emit({ consecutiveFailures: 1, lastFailure: "network" });
    h.advance(PUSH_OFFLINE_GRACE_MS - 1);
    expect(h.core.getPushHealth().level).toBe("connecting");

    h.timers.fire(PUSH_OFFLINE_GRACE_MS);

    expect(h.core.getPushHealth()).toEqual({ level: "unreachable", since: CLOCK_NOW });
    expect(h.health.at(-1)).toEqual({
      level: "unreachable",
      since: CLOCK_NOW,
      previous: "connecting",
    });
  });

  it("after the grace, a refusal is googleErrors", async () => {
    const h = await pushCore();
    h.emit({ consecutiveFailures: 2, lastFailure: "refused" });
    h.graceOver();
    expect(h.core.getPushHealth()).toEqual({ level: "googleErrors", since: CLOCK_NOW });
  });

  it("after the grace, fewer than three rejections in a row are googleErrors", async () => {
    const h = await pushCore();
    h.emit({ consecutiveFailures: 2, consecutiveRejections: 2, lastFailure: "credentials" });
    h.graceOver();
    expect(h.core.getPushHealth()).toEqual({ level: "googleErrors", since: CLOCK_NOW });
  });

  it("after the grace with no failure recorded yet (the first attempt still running), it is unreachable", async () => {
    const h = await pushCore();
    h.graceOver();
    expect(h.core.getPushHealth()).toEqual({ level: "unreachable", since: CLOCK_NOW });
  });

  it("a held login that drops is a fresh drop: connecting since it was detected, with a new grace", async () => {
    const h = await pushCore();
    h.login();
    h.hold();
    h.advance(5 * 60_000);
    const dropAt = h.now();

    h.emit({ consecutiveFailures: 1, lastFailure: "network" });

    expect(h.core.getPushHealth()).toEqual({ level: "connecting", since: dropAt });
    h.graceOver();
    expect(h.core.getPushHealth()).toEqual({ level: "unreachable", since: dropAt });
  });

  it("a login that drops before it held changes nothing: the level, its since and the grace stand", async () => {
    const h = await pushCore();
    h.emit({ consecutiveFailures: 1, lastFailure: "network" });
    h.graceOver();
    const before = h.health.length;
    const gracesBefore = h.timers.armedDelays.filter((ms) => ms === PUSH_OFFLINE_GRACE_MS);

    h.login();
    h.advance(3_000);
    h.emit({ consecutiveFailures: 1, lastFailure: "network" });
    h.timers.fire(PUSH_HELD_MS);

    expect(h.core.getPushHealth()).toEqual({ level: "unreachable", since: CLOCK_NOW });
    expect(h.health).toHaveLength(before);
    expect(h.timers.armedDelays.filter((ms) => ms === PUSH_OFFLINE_GRACE_MS)).toEqual(gracesBefore);
  });

  it("a grace slept through starts again rather than reading red at the wake", async () => {
    const h = await pushCore();
    h.advance(8 * 60 * 60_000);
    h.timers.fire(PUSH_OFFLINE_GRACE_MS);

    expect(h.core.getPushHealth().level).toBe("connecting");
    h.graceOver();
    expect(h.core.getPushHealth().level).toBe("unreachable");
  });

  it("resumeFromSleep restarts a pending push grace from the wake", async () => {
    const h = await pushCore();
    const before = h.timers.armedDelays.filter((ms) => ms === PUSH_OFFLINE_GRACE_MS).length;

    h.core.resumeFromSleep({});

    expect(h.timers.armedDelays.filter((ms) => ms === PUSH_OFFLINE_GRACE_MS)).toHaveLength(
      before + 1,
    );
    expect(h.core.getPushHealth().level).toBe("connecting");
  });

  it("ignores statuses from a connection a new device replaced", async () => {
    const h = await pushCore();
    h.login(1);
    h.hold();
    expect(h.core.getPushHealth().level).toBe("listening");

    await h.core.registerCredentials({ onSteamLogin: async () => {} });
    expect(h.core.getPushHealth().level).toBe("connecting");
    // The old connection's last word: ignored.
    h.login(1);
    h.hold();
    expect(h.core.getPushHealth().level).toBe("connecting");
    expect(h.logger.logged("debug", "push status from a replaced connection ignored")).toEqual([
      { generation: 1, state: "connected" },
    ]);

    h.login(2);
    h.hold();
    expect(h.core.getPushHealth().level).toBe("listening");
  });

  it("a write that keeps the device keeps the connection and its health", async () => {
    const h = await pushCore();
    h.login(1);
    h.hold();

    await h.core.refreshCredentials();
    h.login(1);

    expect(h.core.getPushHealth().level).toBe("listening");
  });

  it("is stopped after a failed re-open on a new device, whatever the old connection reports", async () => {
    const h = await pushCore();
    h.login(1);
    h.hold();
    h.fcm.startListening.mockRejectedValueOnce(new Error("bad device ids"));

    await h.core.registerCredentials({ onSteamLogin: async () => {} });

    expect(h.core.getPushHealth()).toEqual({ level: "stopped" });
    h.login(1);
    h.hold();
    expect(h.core.getPushHealth()).toEqual({ level: "stopped" });

    // The next arm opens it again, and the health starts over.
    await h.core.startPushListener();
    expect(h.core.getPushHealth()).toEqual({ level: "connecting", since: h.now() });
  });

  it("is stopped after stop(), and a status after it is ignored", async () => {
    const h = await pushCore();
    h.login(1);
    h.hold();

    await h.core.stop();
    h.login(1);
    h.hold();

    expect(h.core.getPushHealth()).toEqual({ level: "stopped" });
    expect(h.health.at(-1)).toEqual({ level: "stopped", previous: "listening" });
  });

  it("a failed first arm leaves it stopped", async () => {
    const h = await pushCore({}, { arm: false });
    h.fcm.startListening.mockRejectedValueOnce(new Error("bad device ids"));

    await expect(h.core.startPushListener()).rejects.toThrow("bad device ids");

    expect(h.core.getPushHealth()).toEqual({ level: "stopped" });
  });

  it("returns a copy: changing it changes nothing in bot-core", async () => {
    const h = await pushCore();
    const health = h.core.getPushHealth();
    health.level = "listening";
    expect(h.core.getPushHealth().level).toBe("connecting");
  });
});

// ── start-up counts as a fresh drop ─────────────────────────────────────────

describe("BotCore start-up server status", () => {
  type StatusEvent = BotCoreEventMap["serverStatusChanged"][0];

  it("a server that connects within the grace is reconnecting, then connected: never offline", async () => {
    const h = setup({ servers: [makeServer("a")] });
    const events: StatusEvent[] = [];
    h.core.on("serverStatusChanged", (e) => events.push(e));
    await h.core.start();

    await h.core.connectServer("a");
    h.timers.fire(SERVER_OFFLINE_GRACE_MS);

    expect(events).toEqual([
      { serverId: "a", status: "reconnecting", previous: "offline", connectingSince: CLOCK_NOW },
      // From reconnecting, not offline: no start-up "online" line.
      { serverId: "a", status: "connected", previous: "reconnecting" },
    ]);
    expect(h.core.getServerStatus("a")).toEqual({ status: "connected" });
  });

  it("a server still down after the grace is offline, carrying when Conduit started connecting", async () => {
    const h = setup({ servers: [makeServer("a")] });
    h.clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      client.connect.mockRejectedValue(new ConnectionError("unreachable"));
      return client as never;
    });
    const events: StatusEvent[] = [];
    h.core.on("serverStatusChanged", (e) => events.push(e));
    await h.core.start();

    await expect(h.core.connectServer("a")).rejects.toThrow("unreachable");
    expect(h.core.getServerStatus("a")).toEqual({
      status: "reconnecting",
      connectingSince: CLOCK_NOW,
    });
    h.timers.fire(SERVER_OFFLINE_GRACE_MS);

    expect(events.at(-1)).toEqual({
      serverId: "a",
      status: "offline",
      previous: "reconnecting",
      connectingSince: CLOCK_NOW,
    });
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline", connectingSince: CLOCK_NOW });
  });

  it("a server paired during the session says its first connect came from the pairing, not the start-up", async () => {
    const h = setup({ servers: [makeServer("a")] });
    h.clientFactory.mockImplementation((options: ClientOptions) => {
      const client = new FakeClient(options);
      client.connect.mockRejectedValue(new ConnectionError("unreachable"));
      return client as never;
    });
    const events: StatusEvent[] = [];
    h.core.on("serverStatusChanged", (e) => events.push(e));
    await h.core.start();
    await expect(h.core.connectServer("a")).rejects.toThrow("unreachable");

    h.fcm.emit("serverPairing", makePairing({ id: "b", name: "Server b", playerToken: "tok-b" }));
    await settle();
    await expect(h.core.connectServer("b")).rejects.toThrow("unreachable");
    h.timers.fire(SERVER_OFFLINE_GRACE_MS);

    const offline = events.filter((e) => e.status === "offline");
    expect(offline).toEqual([
      { serverId: "a", status: "offline", previous: "reconnecting", connectingSince: CLOCK_NOW },
      {
        serverId: "b",
        status: "offline",
        previous: "reconnecting",
        connectingSince: CLOCK_NOW,
        connectingAfterPairing: true,
      },
    ]);
  });
});

// ── automatic push recovery ──────────────────────────────────────────────────

describe("BotCore push recovery", () => {
  const PAIRED_STEAM_ID = "76561198000000000";

  it("three rejections are recovering, since the drop; the dwell then re-registers", async () => {
    const h = await pushCore({ persistentIds: ["old-1"] });
    h.reject();

    expect(h.core.getPushHealth()).toEqual({ level: "recovering", since: CLOCK_NOW });
    expect(h.fcm.prepareDevice).not.toHaveBeenCalled();
    expect(h.store.getConfig().pushRecovery).toEqual({ rejectedSince: CLOCK_NOW });

    await h.dwellOver();

    const candidate = await h.fcm.prepareDevice.mock.results[0]!.value;
    expect(h.fcm.testDevice).toHaveBeenCalledWith(candidate);
    expect(h.fcm.completeRegistration).toHaveBeenCalledWith(candidate, "steam");
    const saved = await h.store.getCredentials();
    expect(saved?.fcm.gcm).toEqual(candidate.gcm);
    expect(saved?.steamTokenExpiresAt).toBe("2099-04-01T00:00:00.000Z");
    // The new device starts with no handled ids, and the listener moved to it.
    expect(await h.store.getPersistentIds()).toEqual([]);
    expect(h.fcm.startListening).toHaveBeenLastCalledWith(saved?.fcm, []);
    expect(h.recovered).toEqual([{ rejectedSince: CLOCK_NOW }]);
    // The re-registered line is saved with the recovery, until it is posted.
    expect(h.store.getConfig().pushRecovery).toEqual({
      lastAutoAttemptAt: CLOCK_NOW + PUSH_RECOVERY_DWELL_MS,
      recoveredPending: { rejectedSince: CLOCK_NOW },
    });
    expect(h.levels()).toEqual(["connecting", "recovering", "connecting"]);

    // The old device's rejections are over; the new one's login turns it green.
    h.reject(1);
    expect(h.core.getPushHealth().level).toBe("connecting");
    h.login(2);
    h.hold();
    expect(h.core.getPushHealth()).toEqual({ level: "listening" });
  });

  it("persists the attempt time before any network call", async () => {
    const h = await pushCore();
    let attemptAtPrepare: number | undefined;
    h.fcm.prepareDevice.mockImplementationOnce(async () => {
      attemptAtPrepare = h.store.getConfig().pushRecovery?.lastAutoAttemptAt;
      return makeCandidate();
    });
    h.reject();
    await h.dwellOver();
    expect(attemptAtPrepare).toBe(h.now());
  });

  it("a login during the dwell ends it: nothing is re-registered", async () => {
    const h = await pushCore();
    h.reject();
    h.login();

    await h.dwellOver();

    expect(h.fcm.prepareDevice).not.toHaveBeenCalled();
    h.hold();
    expect(h.core.getPushHealth()).toEqual({ level: "listening" });
    // A login that held clears the persisted rejection.
    await settle();
    expect(h.store.getConfig().pushRecovery).toBeUndefined();
  });

  it("waits while the wizard owns the listener, and runs once the runtime takes it over", async () => {
    const h = await pushCore({}, { arm: false });
    const pairing = h.core.beginPairing();
    await settle();
    h.reject();
    await h.dwellOver();
    expect(h.fcm.prepareDevice).not.toHaveBeenCalled();
    expect(h.logger.logged("info", "push recovery: waiting")).toEqual([
      { why: "the setup wizard owns the push listener", trigger: "the dwell ended" },
    ]);

    await h.core.startPushListener();
    await settle();

    expect(h.fcm.prepareDevice).toHaveBeenCalledTimes(1);
    expect(h.recovered).toHaveLength(1);
    await pairing;
  });

  it("waits for another credential job to finish, then runs", async () => {
    const h = await pushCore();
    const gate = deferred();
    h.fcm.refresh.mockImplementationOnce(async (c: FcmCredentials) => {
      await gate.promise;
      return { ...c };
    });
    const refreshing = h.core.refreshCredentials();
    h.reject();
    await h.dwellOver();
    expect(h.fcm.prepareDevice).not.toHaveBeenCalled();
    expect(h.core.getPushHealth().level).toBe("recovering");

    gate.resolve();
    await refreshing;
    await settle();

    expect(h.fcm.prepareDevice).toHaveBeenCalledTimes(1);
    expect(h.recovered).toHaveLength(1);
  });

  it("a Steam token known to be bad needs a Steam sign-in, with no device made", async () => {
    // makeStoredCreds' token expired before CLOCK_NOW.
    const h = await pushCore({ credentials: makeStoredCreds() });
    h.reject();
    await h.dwellOver();

    expect(h.fcm.prepareDevice).not.toHaveBeenCalled();
    expect(h.core.getPushHealth()).toEqual({
      level: "rejected",
      since: CLOCK_NOW,
      needsAction: { cause: "steam" },
    });
    expect(h.store.getConfig().pushRecovery?.lastAutoAttemptAt).toBeUndefined();
  });

  it("a new Steam token clears the way: the automatic recovery runs once it is saved", async () => {
    const h = await pushCore({ credentials: makeStoredCreds() });
    h.reject();
    await h.dwellOver();
    expect(h.core.getPushHealth().needsAction).toEqual({ cause: "steam" });

    await h.core.renewCredentials({ onSteamLogin: async () => {} });
    await settle();

    expect(h.fcm.completeRegistration).toHaveBeenCalledWith(expect.anything(), "renewed");
    expect(h.recovered).toHaveLength(1);
  });

  it("the 24 h guard: an attempt in the last day (a crash between steps 4 and 5, say) needs action, and the daily retry runs it", async () => {
    const h = await pushCore({
      config: makeConfig({ pushRecovery: { lastAutoAttemptAt: CLOCK_NOW - 60 * 60_000 } }),
    });
    h.reject();
    await h.dwellOver();

    expect(h.fcm.prepareDevice).not.toHaveBeenCalled();
    expect(h.core.getPushHealth()).toEqual({
      level: "rejected",
      since: CLOCK_NOW,
      needsAction: { cause: "google" },
    });

    // The guard ends a day after the last attempt.
    const waitMs = CLOCK_NOW - 60 * 60_000 + PUSH_AUTO_RECOVERY_INTERVAL_MS - h.now();
    h.advance(waitMs);
    h.timers.fire(waitMs);
    await settle();

    expect(h.fcm.prepareDevice).toHaveBeenCalledTimes(1);
    expect(h.recovered).toHaveLength(1);
  });

  it("step 2 refused: needs action (google), the stored credentials unchanged", async () => {
    const h = await pushCore();
    h.fcm.prepareDevice.mockRejectedValueOnce(new FcmConnectionError("register3 refused"));
    const before = await h.store.getCredentials();
    h.reject();
    await h.dwellOver();

    expect(h.core.getPushHealth().needsAction).toEqual({ cause: "google" });
    expect(await h.store.getCredentials()).toEqual(before);
    expect(h.fcm.completeRegistration).not.toHaveBeenCalled();
    expect(h.timers.armedDelays).toContain(PUSH_AUTO_RECOVERY_INTERVAL_MS);
  });

  it("step 3, the new device rejected too: needs action (ourBug), nothing sent to Facepunch", async () => {
    const h = await pushCore();
    h.fcm.testDevice.mockRejectedValueOnce(
      new FcmConnectionError("rejected", { failure: "credentials" }),
    );
    const before = await h.store.getCredentials();
    h.reject();
    await h.dwellOver();

    expect(h.core.getPushHealth().needsAction).toEqual({ cause: "ourBug" });
    expect(h.fcm.completeRegistration).not.toHaveBeenCalled();
    expect(await h.store.getCredentials()).toEqual(before);

    // Nothing was kept: a manual run prepares a new device.
    await h.core.recoverPush();
    expect(h.fcm.prepareDevice).toHaveBeenCalledTimes(2);
  });

  it("step 4, Facepunch refuses the Steam token: needs action (steam); the manual run signs in and reuses the device", async () => {
    const h = await pushCore({ servers: [makeServer("a")] });
    h.fcm.completeRegistration.mockRejectedValueOnce(new FcmAuthError("401"));
    h.reject();
    await h.dwellOver();
    expect(h.core.getPushHealth().needsAction).toEqual({ cause: "steam" });
    const before = await h.store.getCredentials();
    expect(before?.fcm.gcm).toEqual({});

    h.fcm.completeRegistration.mockRejectedValueOnce(new FcmAuthError("401"));
    const onSteamLogin = vi.fn(async () => ({ token: "fresh", steamId: PAIRED_STEAM_ID }));
    await h.core.recoverPush({ onSteamLogin });

    // One device, tested once; the stored token first, then the signed-in one.
    expect(h.fcm.prepareDevice).toHaveBeenCalledTimes(1);
    expect(h.fcm.testDevice).toHaveBeenCalledTimes(1);
    expect(onSteamLogin).toHaveBeenCalledTimes(1);
    expect(h.fcm.completeRegistration.mock.calls.map(([, token]) => token)).toEqual([
      "steam",
      "steam",
      "fresh",
    ]);
    expect((await h.store.getCredentials())?.fcm.steamAuthToken).toBe("fresh");
    expect(h.recovered).toHaveLength(1);
    expect(h.logger.logged("info", "push recovery: account matches the paired servers")).toEqual([
      { servers: 1 },
    ]);
  });

  it("step 4, no answer from Facepunch: retried on the same device for about 15 minutes, then needs action", async () => {
    const h = await pushCore();
    h.fcm.completeRegistration.mockRejectedValue(new FcmConnectionError("timed out"));
    h.reject();
    await h.dwellOver();

    for (const delayMs of PUSH_RECOVERY_REGISTER_RETRY_MS) {
      expect(h.core.getPushHealth().level).toBe("recovering");
      h.advance(delayMs);
      h.timers.fire(delayMs);
      await settle();
    }

    expect(h.fcm.completeRegistration).toHaveBeenCalledTimes(
      PUSH_RECOVERY_REGISTER_RETRY_MS.length + 1,
    );
    expect(h.fcm.prepareDevice).toHaveBeenCalledTimes(1);
    expect(h.core.getPushHealth().needsAction).toEqual({ cause: "google" });
  });

  it("step 5, the write fails: the bundle is kept in memory and the write retried", async () => {
    const h = await pushCore();
    const save = vi.spyOn(h.store, "setCredentials");
    save.mockRejectedValueOnce(new Error("disk full"));
    h.reject();
    await h.dwellOver();
    expect(h.recovered).toEqual([]);
    expect(h.logger.warned("saving the new device failed")).toBe(true);

    h.advance(PUSH_RECOVERY_WRITE_RETRY_INITIAL_MS);
    h.timers.fire(PUSH_RECOVERY_WRITE_RETRY_INITIAL_MS);
    await settle();

    expect(h.fcm.completeRegistration).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(2);
    expect(h.recovered).toHaveLength(1);
  });

  it("the manual path refuses a Steam sign-in with another account, sending nothing to Facepunch", async () => {
    const h = await pushCore({ credentials: makeStoredCreds(), servers: [makeServer("a")] });
    h.reject();
    await h.dwellOver();

    const err = await h.core
      .recoverPush({ onSteamLogin: async () => ({ token: "other", steamId: "76561198999999999" }) })
      .catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PushRecoveryError);
    expect((err as PushRecoveryError).failure).toBe("wrongAccount");
    expect(h.fcm.completeRegistration).not.toHaveBeenCalled();
    expect(h.core.getPushHealth().needsAction).toEqual({ cause: "steam" });
  });

  it("the manual path passes on whatever the Steam sign-in threw", async () => {
    const h = await pushCore({ credentials: makeStoredCreds() });
    h.reject();
    await h.dwellOver();
    const cancelled = new Error("cancelled");

    await expect(
      h.core.recoverPush({
        onSteamLogin: async () => {
          throw cancelled;
        },
      }),
    ).rejects.toBe(cancelled);
    expect(h.core.getPushHealth().needsAction).toEqual({ cause: "steam" });
  });

  it("the manual path with no Steam sign-in offered reports a bad token as a steam failure", async () => {
    const h = await pushCore({ credentials: makeStoredCreds() });
    h.reject();
    await h.dwellOver();

    const err = await h.core.recoverPush().catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PushRecoveryError);
    expect((err as PushRecoveryError).failure).toBe("steam");
  });

  it("recoverPush refuses while push is not rejected, or not armed", async () => {
    const idle = await pushCore({}, { arm: false });
    await expect(idle.core.recoverPush()).rejects.toBeInstanceOf(StateError);

    const h = await pushCore();
    await expect(h.core.recoverPush()).rejects.toBeInstanceOf(StateError);
    expect(h.fcm.prepareDevice).not.toHaveBeenCalled();
  });

  it("a stop during a run abandons it: nothing is saved", async () => {
    const h = await pushCore();
    const gate = deferred<DeviceCandidate>();
    h.fcm.prepareDevice.mockImplementationOnce(() => gate.promise);
    const before = await h.store.getCredentials();
    h.reject();
    await h.dwellOver();

    await h.core.stop();
    gate.resolve(makeCandidate());
    await settle();

    expect(h.fcm.testDevice).not.toHaveBeenCalled();
    expect(await h.store.getCredentials()).toEqual(before);
    expect(h.core.getPushHealth()).toEqual({ level: "stopped" });
  });

  it("step 5, a failed write the store kept in memory: the retry still moves the listener to the new device", async () => {
    const h = await pushCore({ persistentIds: ["old-1"] });
    const write = h.store.setCredentials.bind(h.store);
    // As PersistentStateStore can when another write overtakes the failing save:
    // the bundle stays in memory, and the save fails.
    vi.spyOn(h.store, "setCredentials").mockImplementationOnce(async (credentials) => {
      await write(credentials);
      throw new Error("EPERM: rename");
    });
    h.reject();
    await h.dwellOver();
    expect(h.recovered).toEqual([]);

    h.advance(PUSH_RECOVERY_WRITE_RETRY_INITIAL_MS);
    h.timers.fire(PUSH_RECOVERY_WRITE_RETRY_INITIAL_MS);
    await settle();

    const saved = await h.store.getCredentials();
    expect(h.fcm.startListening).toHaveBeenLastCalledWith(saved?.fcm, []);
    expect(await h.store.getPersistentIds()).toEqual([]);
    expect(h.recovered).toHaveLength(1);
  });

  it("a dwell slept through starts again at the wake: rejections from before the sleep re-register nothing", async () => {
    const h = await pushCore();
    h.reject();
    h.advance(8 * 60 * 60_000);
    h.timers.fire(PUSH_RECOVERY_DWELL_MS);
    await settle();

    expect(h.fcm.prepareDevice).not.toHaveBeenCalled();
    expect(h.core.getPushHealth().level).toBe("recovering");
    expect(
      h.logger.logged("info", "push recovery dwell slept through: restarting it from now"),
    ).toHaveLength(1);

    // Still rejected a full dwell after the wake: now it re-registers.
    await h.dwellOver();
    expect(h.fcm.prepareDevice).toHaveBeenCalledTimes(1);
  });

  it("resumeFromSleep restarts a pending dwell from the wake", async () => {
    const h = await pushCore();
    h.reject();
    const dwells = () => h.timers.armedDelays.filter((ms) => ms === PUSH_RECOVERY_DWELL_MS).length;
    const before = dwells();

    h.core.resumeFromSleep({});

    expect(dwells()).toBe(before + 1);
    expect(
      [...h.timers.pending.values()].filter((t) => t.ms === PUSH_RECOVERY_DWELL_MS),
    ).toHaveLength(1);
  });

  it("a device a failed run left is dropped when the rejection ends: a later rejection prepares and tests a new one", async () => {
    const h = await pushCore();
    h.fcm.completeRegistration.mockRejectedValueOnce(new FcmAuthError("401"));
    h.reject();
    await h.dwellOver();
    expect(h.core.getPushHealth().needsAction).toEqual({ cause: "steam" });

    // Google takes the old device back; weeks later it rejects it again.
    h.login();
    h.hold();
    h.advance(14 * PUSH_AUTO_RECOVERY_INTERVAL_MS);
    h.reject();
    await h.dwellOver();

    expect(h.fcm.prepareDevice).toHaveBeenCalledTimes(2);
    expect(h.fcm.testDevice).toHaveBeenCalledTimes(2);
    expect(h.recovered).toHaveLength(1);
  });

  it("a stop after the new device is saved rejects the manual run as stopped, not as fixed", async () => {
    const h = await pushCore({
      config: makeConfig({ pushRecovery: { lastAutoAttemptAt: CLOCK_NOW - 60_000 } }),
    });
    h.reject();
    await h.dwellOver();
    expect(h.core.getPushHealth().needsAction).toEqual({ cause: "google" });
    const gate = deferred();
    const setConfig = h.store.setConfig.bind(h.store);
    vi.spyOn(h.store, "setConfig").mockImplementation(async (config) => {
      if (config.pushRecovery?.recoveredPending) await gate.promise;
      return setConfig(config);
    });

    const run = h.core.recoverPush().catch((e: unknown) => e);
    await settle();
    await h.core.stop();
    gate.resolve();

    const err = await run;
    expect(err).toBeInstanceOf(PushRecoveryStoppedError);
    expect(err).toBeInstanceOf(StateError);
    expect((err as Error).name).toBe("PushRecoveryStoppedError");
    expect(h.recovered).toEqual([]);
  });

  it("clears the handled push ids only when the device identity changes", async () => {
    const h = await pushCore({
      credentials: makeFreshCreds({ gcm: { androidId: "1", securityToken: "2" } }),
      persistentIds: ["old-1"],
    });
    // Same androidId and securityToken, a different fcm blob: the same device.
    h.fcm.register.mockImplementationOnce(async (opts) => {
      await opts.onSteamLogin("https://login.example/");
      return makeFcmCreds({
        fcm: { token: "other" },
        gcm: { androidId: "1", securityToken: "2" },
        steamTokenExpiresAt: "2099-03-01T00:00:00.000Z",
      });
    });

    await h.core.registerCredentials({ onSteamLogin: async () => {} });

    expect(await h.store.getPersistentIds()).toEqual(["old-1"]);
  });
});

// ── #conduit-log push notices ───────────────────────────────────────────────

describe("BotCore push notices", () => {
  it("offline after the grace, closed by back once listening, each to be recorded after posting", async () => {
    const h = await pushCore();
    h.emit({ consecutiveFailures: 1, lastFailure: "network" });
    expect(h.core.getDuePushNotice()).toBeUndefined();

    h.graceOver();
    const offline = { kind: "offline", since: CLOCK_NOW, cause: "unreachable" } as const;
    expect(h.notices).toEqual([offline]);
    // Not recorded: still due, for the next ready hook to post.
    expect(h.core.getDuePushNotice()).toEqual(offline);

    await h.core.recordPushNoticePosted(offline, { channelId: "log" });
    expect(h.core.getDuePushNotice()).toBeUndefined();
    expect(h.store.getConfig().pushRecovery?.noticePosted).toEqual({
      kind: "offline",
      since: CLOCK_NOW,
      cause: "unreachable",
      channelId: "log",
    });

    h.login();
    h.hold();
    const back = { kind: "back", since: CLOCK_NOW, backAt: h.now(), channelId: "log" } as const;
    expect(h.notices.at(-1)).toEqual(back);

    await h.core.recordPushNoticePosted(back, { channelId: "log" });
    expect(h.core.getDuePushNotice()).toBeUndefined();
    expect(h.store.getConfig().pushRecovery).toBeUndefined();
  });

  it("names Google not responding for a refusal", async () => {
    const h = await pushCore();
    h.emit({ consecutiveFailures: 1, lastFailure: "refused" });
    h.graceOver();
    expect(h.core.getDuePushNotice()).toEqual({
      kind: "offline",
      since: CLOCK_NOW,
      cause: "googleErrors",
    });
  });

  it("at most one offline/back pair per 15 minutes: a new outage sooner waits, then is posted with its own since", async () => {
    const h = await pushCore();
    h.graceOver();
    const first = h.core.getDuePushNotice()!;
    await h.core.recordPushNoticePosted(first, { channelId: "log" });
    h.login();
    h.hold();
    await h.core.recordPushNoticePosted(h.core.getDuePushNotice()!, { channelId: "log" });

    h.advance(60_000);
    const dropAt = h.now();
    h.emit({ consecutiveFailures: 1, lastFailure: "network" });
    h.graceOver();
    expect(h.core.getPushHealth().level).toBe("unreachable");
    expect(h.core.getDuePushNotice()).toBeUndefined();

    const waitMs = CLOCK_NOW + PUSH_OFFLINE_GRACE_MS + PUSH_NOTICE_MIN_INTERVAL_MS - h.now();
    h.advance(waitMs);
    h.timers.fire(waitMs);

    expect(h.notices.at(-1)).toEqual({ kind: "offline", since: dropAt, cause: "unreachable" });
  });

  it("a restart closes an offline left open: back once listening, to the same channel", async () => {
    const h = await pushCore({
      config: makeConfig({
        pushRecovery: {
          noticePosted: { kind: "offline", since: 1_000, cause: "unreachable", channelId: "ctl" },
        },
      }),
    });
    h.login();
    h.hold();

    expect(h.core.getDuePushNotice()).toEqual({
      kind: "back",
      since: 1_000,
      backAt: h.now(),
      channelId: "ctl",
    });
  });

  it("rejected needing action is due at once, once per episode, and supersedes an open offline", async () => {
    const h = await pushCore({
      config: makeConfig({ pushRecovery: { lastAutoAttemptAt: CLOCK_NOW - 60_000 } }),
    });
    h.graceOver();
    await h.core.recordPushNoticePosted(h.core.getDuePushNotice()!, { channelId: "log" });

    h.reject();
    // In its dwell (recovering): nothing yet.
    expect(h.core.getDuePushNotice()).toBeUndefined();
    await h.dwellOver();

    const rejected = {
      kind: "rejected",
      since: CLOCK_NOW,
      cause: "google",
      steamNoticeSent: false,
    } as const;
    expect(h.core.getDuePushNotice()).toEqual(rejected);
    await h.core.recordPushNoticePosted(rejected, { channelId: "log" });
    expect(h.core.getDuePushNotice()).toBeUndefined();
    expect(h.store.getConfig().pushRecovery?.noticePosted?.kind).toBe("rejected");

    // Google takes the old device back: recovered, not re-registered.
    h.login();
    h.hold();
    expect(h.core.getDuePushNotice()).toEqual({
      kind: "recovered",
      rejectedSince: CLOCK_NOW,
      reregistered: false,
      channelId: "log",
    });
  });

  it("a rejected notice needing a Steam sign-in folds into the Steam notice already sent", async () => {
    const stored = makeStoredCreds();
    const h = await pushCore({
      credentials: stored,
      config: makeConfig({
        steamRenewalReminder: { reason: "expired", expiresAt: stored.steamTokenExpiresAt },
      }),
    });
    h.reject();
    await h.dwellOver();

    expect(h.core.getDuePushNotice()).toEqual({
      kind: "rejected",
      since: CLOCK_NOW,
      cause: "steam",
      steamNoticeSent: true,
    });
  });

  it("a re-registration makes its recovered line due, to be recorded once posted", async () => {
    const h = await pushCore();
    h.reject();
    await h.dwellOver();

    const recovered = {
      kind: "recovered",
      rejectedSince: CLOCK_NOW,
      reregistered: true,
    } as const;
    expect(h.notices.at(-1)).toEqual(recovered);
    await h.core.recordPushNoticePosted(recovered, { channelId: "log" });
    expect(h.core.getDuePushNotice()).toBeUndefined();
  });

  it("a restart before the re-registered line is posted still posts it, saying to pair again", async () => {
    const h = await pushCore({
      config: makeConfig({
        pushRecovery: {
          noticePosted: { kind: "rejected", since: 1_000, cause: "google", channelId: "log" },
          recoveredPending: { rejectedSince: 1_000 },
        },
      }),
    });
    h.login();
    h.hold();

    const due = h.core.getDuePushNotice();
    expect(due).toEqual({
      kind: "recovered",
      rejectedSince: 1_000,
      reregistered: true,
      channelId: "log",
    });
    await h.core.recordPushNoticePosted(due!, { channelId: "log" });
    expect(h.core.getDuePushNotice()).toBeUndefined();
    expect(h.store.getConfig().pushRecovery).toBeUndefined();
  });

  it("a rejected notice is posted once per episode: a new cause pings again only when its fix differs", async () => {
    const h = await pushCore();
    h.fcm.testDevice.mockRejectedValueOnce(
      new FcmConnectionError("rejected", { failure: "credentials" }),
    );
    h.reject();
    await h.dwellOver();
    const ourBug = h.core.getDuePushNotice()!;
    expect(ourBug).toMatchObject({ kind: "rejected", cause: "ourBug" });
    await h.core.recordPushNoticePosted(ourBug, { channelId: "log" });

    // The daily retry: Google refuses a new registration. Same remedy, no new notice.
    h.fcm.prepareDevice.mockRejectedValueOnce(new FcmConnectionError("register3 refused"));
    h.advance(PUSH_AUTO_RECOVERY_INTERVAL_MS);
    h.timers.fire(PUSH_AUTO_RECOVERY_INTERVAL_MS);
    await settle();
    expect(h.core.getPushHealth().needsAction).toEqual({ cause: "google" });
    expect(h.core.getDuePushNotice()).toBeUndefined();

    // The next day Facepunch refuses the Steam token: a different fix, a new notice.
    h.fcm.completeRegistration.mockRejectedValueOnce(new FcmAuthError("401"));
    h.advance(PUSH_AUTO_RECOVERY_INTERVAL_MS);
    h.timers.fire(PUSH_AUTO_RECOVERY_INTERVAL_MS);
    await settle();
    expect(h.core.getDuePushNotice()).toMatchObject({
      kind: "rejected",
      since: CLOCK_NOW,
      cause: "steam",
    });
  });

  it("a failure to save a posted notice is logged, never thrown, and the notice is not due again this session", async () => {
    const h = await pushCore();
    h.graceOver();
    const due = h.core.getDuePushNotice()!;
    // The disk keeps refusing writes; the store leaves its record as it was.
    const setConfig = vi.spyOn(h.store, "setConfig").mockRejectedValue(new Error("disk full"));

    await expect(h.core.recordPushNoticePosted(due, { channelId: "log" })).resolves.toBeUndefined();

    expect(h.logger.warned("saving a posted push notice failed")).toBe(true);
    expect(h.store.getConfig().pushRecovery).toBeUndefined();
    // Not posted (and pinged) again on every status tick.
    expect(h.core.getDuePushNotice()).toBeUndefined();
    h.advance(PUSH_NOTICE_MIN_INTERVAL_MS);
    expect(h.core.getDuePushNotice()).toBeUndefined();

    // Its closing line still comes, to the channel it went to.
    setConfig.mockRestore();
    h.login();
    h.hold();
    const back = h.core.getDuePushNotice();
    expect(back).toMatchObject({ kind: "back", since: CLOCK_NOW, channelId: "log" });
    await h.core.recordPushNoticePosted(back!, { channelId: "log" });
    expect(h.core.getDuePushNotice()).toBeUndefined();
    expect(h.store.getConfig().pushRecovery).toBeUndefined();
  });

  it("a rejected notice whose save failed is carried by the next push-recovery save", async () => {
    const h = await pushCore({
      config: makeConfig({ pushRecovery: { lastAutoAttemptAt: CLOCK_NOW - 60_000 } }),
    });
    h.reject();
    await h.dwellOver();
    const rejected = h.core.getDuePushNotice()!;
    expect(rejected).toMatchObject({ kind: "rejected" });
    vi.spyOn(h.store, "setConfig").mockRejectedValueOnce(new Error("disk full"));

    await h.core.recordPushNoticePosted(rejected, { channelId: "log" });
    expect(h.store.getConfig().pushRecovery?.noticePosted).toBeUndefined();
    expect(h.core.getDuePushNotice()).toBeUndefined();

    // Google takes the old device back: clearing the rejection time saves the
    // notice record with it, so a restart would still close it.
    h.login();
    h.hold();
    await settle();
    expect(h.store.getConfig().pushRecovery?.noticePosted).toMatchObject({
      kind: "rejected",
      channelId: "log",
    });
    const recovered = h.core.getDuePushNotice()!;
    expect(recovered).toMatchObject({ kind: "recovered", reregistered: false, channelId: "log" });
  });

  it("a back whose save failed is not due again, and the next outage's offline is", async () => {
    const h = await pickyPushCore();
    h.graceOver();
    await h.core.recordPushNoticePosted(h.core.getDuePushNotice()!, { channelId: "log" });
    expect(h.store.getConfig().pushRecovery?.noticePosted?.kind).toBe("offline");
    h.login();
    h.hold();
    const back = h.core.getDuePushNotice()!;
    expect(back).toMatchObject({ kind: "back", channelId: "log" });
    h.store.refuses = () => true;

    await h.core.recordPushNoticePosted(back, { channelId: "log" });

    expect(h.logger.warned("saving a posted push notice failed")).toBe(true);
    // The disk still holds the open offline notice; this session closed it.
    expect(h.store.getConfig().pushRecovery?.noticePosted?.kind).toBe("offline");
    expect(h.core.getDuePushNotice()).toBeUndefined();

    h.advance(PUSH_NOTICE_MIN_INTERVAL_MS);
    const dropAt = h.now();
    h.emit({ consecutiveFailures: 1, lastFailure: "network" });
    h.graceOver();
    expect(h.core.getDuePushNotice()).toEqual({
      kind: "offline",
      since: dropAt,
      cause: "unreachable",
    });
  });

  it("a recovered line whose save failed is not due again", async () => {
    const h = await pickyPushCore({
      config: makeConfig({
        pushRecovery: {
          noticePosted: { kind: "rejected", since: 1_000, cause: "google", channelId: "log" },
          recoveredPending: { rejectedSince: 1_000 },
        },
      }),
    });
    h.login();
    h.hold();
    const recovered = h.core.getDuePushNotice()!;
    expect(recovered).toMatchObject({ kind: "recovered", reregistered: true });
    h.store.refuses = () => true;

    await h.core.recordPushNoticePosted(recovered, { channelId: "log" });

    expect(h.logger.warned("saving a posted push notice failed")).toBe(true);
    expect(h.store.getConfig().pushRecovery?.recoveredPending).toEqual({ rejectedSince: 1_000 });
    expect(h.core.getDuePushNotice()).toBeUndefined();
  });

  it("a re-registration whose save failed keeps its line due, and the next push-recovery save writes it", async () => {
    const h = await pickyPushCore();
    h.store.refuses = (config) => config.pushRecovery?.recoveredPending !== undefined;
    h.reject();
    await h.dwellOver();

    expect(h.recovered).toEqual([{ rejectedSince: CLOCK_NOW }]);
    expect(h.logger.warned("push recovery: saving the re-registration failed")).toBe(true);
    expect(h.store.getConfig().pushRecovery?.recoveredPending).toBeUndefined();
    const due = { kind: "recovered", rejectedSince: CLOCK_NOW, reregistered: true } as const;
    expect(h.core.getDuePushNotice()).toEqual(due);

    // The new device's login holds: clearing the rejection time saves the line with it.
    h.store.refuses = () => false;
    h.login(2);
    h.hold();
    await settle();
    expect(h.store.getConfig().pushRecovery).toEqual({
      lastAutoAttemptAt: CLOCK_NOW + PUSH_RECOVERY_DWELL_MS,
      recoveredPending: { rejectedSince: CLOCK_NOW },
    });
    expect(h.core.getDuePushNotice()).toEqual(due);
  });

  it("a reset after a failed save leaves nothing due", async () => {
    const h = await pickyPushCore();
    h.store.refuses = (config) => config.pushRecovery?.recoveredPending !== undefined;
    h.reject();
    await h.dwellOver();
    expect(h.core.getDuePushNotice()).toMatchObject({ kind: "recovered" });

    await h.core.reset();

    expect(h.core.getDuePushNotice()).toBeUndefined();
  });

  it("a posted notice's save that fails after a reset leaves the new setup's first offline due at once", async () => {
    const h = await heldPushCore();
    h.graceOver();
    const offline = h.core.getDuePushNotice()!;
    expect(offline).toMatchObject({ kind: "offline" });
    const save = h.store.holdNext();
    const posting = h.core.recordPushNoticePosted(offline, { channelId: "log" });

    await h.core.reset();
    save.reject(new Error("disk full"));
    await posting;

    expect(h.core.getDuePushNotice()).toBeUndefined();
    // Set up again: the 15-minute limit belongs to the wiped session, so the
    // first outage on the new setup is told at once.
    await h.core.registerCredentials({ onSteamLogin: async () => {} }, { discordBotToken: "bot" });
    await h.core.startPushListener();
    const dropAt = h.now();
    h.emit({ consecutiveFailures: 1, lastFailure: "network" });
    h.graceOver();
    expect(h.core.getDuePushNotice()).toEqual({
      kind: "offline",
      since: dropAt,
      cause: "unreachable",
    });
  });

  it("an earlier save that succeeds after a later one failed does not bring a posted rejected notice back", async () => {
    const h = await heldPushCore({
      config: makeConfig({ pushRecovery: { lastAutoAttemptAt: CLOCK_NOW - 60_000 } }),
    });
    h.graceOver();
    const offline = h.core.getDuePushNotice()!;
    expect(offline).toMatchObject({ kind: "offline" });
    const saveA = h.store.holdNext();
    const postingOffline = h.core.recordPushNoticePosted(offline, { channelId: "log" });

    h.reject();
    await h.dwellOver();
    const rejected = h.core.getDuePushNotice()!;
    expect(rejected).toMatchObject({ kind: "rejected" });
    h.store.refuses = () => true;
    await h.core.recordPushNoticePosted(rejected, { channelId: "log" });
    expect(h.logger.warned("saving a posted push notice failed")).toBe(true);

    saveA.resolve();
    await postingOffline;

    // The disk holds the offline record; this session posted the rejected one,
    // so it does not ping the admins again on the next tick.
    expect(h.store.getConfig().pushRecovery?.noticePosted?.kind).toBe("offline");
    expect(h.core.getDuePushNotice()).toBeUndefined();
  });
});

/**
 * A store that refuses the config writes {@link refuses} picks, applying
 * nothing, as the `StateStore` contract has a failed write leave later reads.
 */
class PickyConfigStore extends InMemoryStateStore {
  refuses: (config: AppConfig) => boolean = () => false;

  override async setConfig(config: AppConfig): Promise<void> {
    if (this.refuses(config)) throw new Error("disk full");
    await super.setConfig(config);
  }
}

/** {@link pushCore} over a {@link PickyConfigStore}. */
async function pickyPushCore(seed: Seed = {}) {
  const h = await pushCore(seed, { makeStore: (s) => new PickyConfigStore(s) });
  return { ...h, store: h.store as PickyConfigStore };
}

/**
 * A {@link PickyConfigStore} that can hold its next config save open: the
 * write is read back at once, and the save settles when the test says. A held
 * save that fails undoes nothing, as the `StateStore` contract allows once a
 * later write has overtaken it (every test here overtakes it before it fails).
 */
class HeldConfigStore extends PickyConfigStore {
  private held: ReturnType<typeof deferred<void>> | undefined;

  /** Hold the next config save open until the returned handle settles it. */
  holdNext(): ReturnType<typeof deferred<void>> {
    this.held = deferred();
    return this.held;
  }

  override async setConfig(config: AppConfig): Promise<void> {
    const held = this.held;
    this.held = undefined;
    await super.setConfig(config);
    if (held) await held.promise;
  }
}

/** {@link pushCore} over a {@link HeldConfigStore}. */
async function heldPushCore(seed: Seed = {}) {
  const h = await pushCore(seed, { makeStore: (s) => new HeldConfigStore(s) });
  return { ...h, store: h.store as HeldConfigStore };
}

describe("BotCore pairing result", () => {
  it("the wizard's default pairing wait is five minutes", () => {
    expect(DEFAULT_PAIRING_TIMEOUT_MS).toBe(5 * 60_000);
  });

  it("reports whether a pairing arrived", async () => {
    const h = setup({ credentials: makeStoredCreds() });
    await h.core.start();

    const timedOut = h.core.beginPairing();
    await expect(timedOut).resolves.toEqual({ paired: false });

    const paired = h.core.beginPairing();
    await settle();
    h.fcm.emit("serverPairing", makePairing());
    await expect(paired).resolves.toEqual({ paired: true });
  });

  it("attaches its pairing listeners before it arms the listener", async () => {
    const h = setup({ credentials: makeStoredCreds() });
    await h.core.start();
    const baseline = h.fcm.listenerCount("serverPairing");
    let atArm: number | undefined;
    h.fcm.startListening.mockImplementationOnce(async () => {
      atArm = h.fcm.listenerCount("serverPairing");
    });

    const wait = h.core.beginPairing();
    await settle();

    expect(atArm).toBe(baseline + 1);
    h.fcm.emit("serverPairing", makePairing());
    await wait;
  });

  it("a stop ends a pairing wait at once, rather than let it time out later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const h = setup({ credentials: makeStoredCreds() });
    await h.core.start();
    const baseline = h.fcm.listenerCount("serverPairing");
    let outcome: { paired: boolean } | undefined;
    void h.core.beginPairing().then((r) => (outcome = r));
    await settle();
    expect(outcome).toBeUndefined();

    await h.core.stop();
    await settle();

    expect(outcome).toEqual({ paired: false });
    expect(h.fcm.listenerCount("serverPairing")).toBe(baseline);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a failed arm detaches its listeners and rejects", async () => {
    const h = setup({ credentials: makeStoredCreds() });
    await h.core.start();
    const baseline = h.fcm.listenerCount("serverPairing");
    h.fcm.startListening.mockRejectedValueOnce(new Error("bad device ids"));

    await expect(h.core.beginPairing()).rejects.toThrow("bad device ids");
    expect(h.fcm.listenerCount("serverPairing")).toBe(baseline);
  });
});

// ── alarm pushes ─────────────────────────────────────────────────────────────

/** A paired smart alarm on a server. */
function alarmEntity(
  serverId: string,
  entityId: number,
  overrides: Partial<PairedEntity> = {},
): PairedEntity {
  return makeEntity(serverId, entityId, { entityType: "alarm", ...overrides });
}

/** An alarm push as fcm emits it for server "a". */
function alarmPush(overrides: Partial<AlarmNotification> = {}): AlarmNotification {
  return {
    title: "Alarm",
    message: "Your base is under attack!",
    serverId: "a",
    receivedAt: CLOCK_NOW,
    ...overrides,
  };
}

/** Fire the first pending timer armed with `ms` (the oldest), leaving the rest. */
function fireOne(timers: RecordingTimers, ms: number): void {
  const entry = [...timers.pending].find(([, timer]) => timer.ms === ms);
  if (!entry) throw new Error(`no pending ${ms} ms timer`);
  timers.pending.delete(entry[0]);
  entry[1].cb();
}

/**
 * A started core with server "a" and one paired alarm, a movable clock, and
 * the alarm events recorded. `push` emits an alarm push received now.
 */
async function alarmCore(
  seed: Seed = {},
  opts: { pushover?: PushoverNotifier; config?: AppConfig } = {},
) {
  let clock = CLOCK_NOW;
  const h = setup(
    {
      servers: [makeServer("a")],
      entities: [alarmEntity("a", 7)],
      ...(opts.config ? { config: opts.config } : {}),
      ...seed,
    },
    { now: () => clock, pushover: opts.pushover },
  );
  const shown: AlarmPushShown[] = [];
  h.core.on("alarmPushShown", (e) => shown.push(e));
  await h.core.start();
  return {
    ...h,
    shown,
    now: () => clock,
    advance: (ms: number) => {
      clock += ms;
    },
    push: (overrides: Partial<AlarmNotification> = {}) =>
      h.fcm.emit("alarm", alarmPush({ receivedAt: clock, ...overrides })),
    /** A frame on server "a"'s current line. */
    frame: () => h.clientFor("a").emit("frameReceived", { at: clock }),
    /** Server "a"'s line drops. */
    drop: () => h.clientFor("a").emit("disconnected", { code: 1006, reason: "gone" }),
  };
}

const PUSHOVER_CONFIG = makeConfig({ pushover: { appToken: "app", userKey: "user" } });

/**
 * How long the hold-rule tests let a server stay watched before a push: well
 * past the 30 s margin, so a push sent then may be held (the line was watched
 * when it was sent).
 */
const WATCHED_LONG_MS = 2 * ALARM_FRAME_WINDOW_MS;
const WATCHED_AT = CLOCK_NOW + WATCHED_LONG_MS;

describe("BotCore alarm pushes: fresh, on a server watched since before it was sent (the hold rule)", () => {
  it("is held, and hidden by the next frame on the line", async () => {
    const pushover = vi.fn(async () => {});
    const h = await alarmCore({}, { pushover, config: PUSHOVER_CONFIG });
    await h.core.connectServer("a");
    expect(h.core.isAlarmWatched("a")).toBe(true);
    h.advance(WATCHED_LONG_MS);

    h.push({ sentAt: WATCHED_AT });
    expect(h.shown).toEqual([]);
    h.advance(150);
    h.frame();
    h.timers.fire(ALARM_PUSH_HOLD_MS);
    await flushMicrotasks();

    expect(h.shown).toEqual([]);
    expect(pushover).not.toHaveBeenCalled();
    expect(
      h.logger.logged("info", "alarm push hidden: a frame followed it on the watched line"),
    ).toEqual([
      {
        decision: "hiddenAfterFrame",
        serverId: "a",
        sentAt: WATCHED_AT,
        receivedAt: WATCHED_AT,
        lateMs: 0,
        heldMs: 150,
      },
    ]);
  });

  it("is shown, fresh and at its level, when the line drops before a frame", async () => {
    const pushover = vi.fn(async () => {});
    const h = await alarmCore(
      {
        entities: [alarmEntity("a", 7, { notificationLevel: "active", pushoverSeverity: "high" })],
      },
      { pushover, config: PUSHOVER_CONFIG },
    );
    await h.core.connectServer("a");
    h.advance(WATCHED_LONG_MS);
    h.push({ sentAt: WATCHED_AT - 500 });
    expect(h.shown).toEqual([]);

    h.drop();
    await flushMicrotasks();

    expect(h.shown).toEqual([
      {
        serverId: "a",
        serverName: "Server a",
        title: "Alarm",
        message: "Your base is under attack!",
        sentAt: WATCHED_AT - 500,
        receivedAt: WATCHED_AT,
        late: false,
        level: "active",
        pushoverSeverity: "high",
      },
    ]);
    expect(pushover).toHaveBeenCalledWith(
      expect.objectContaining({ appToken: "app", userKey: "user", priority: 1 }),
    );
    // Its backstop went with it: nothing is shown twice.
    h.timers.fire(ALARM_PUSH_HOLD_MS);
    expect(h.shown).toHaveLength(1);
  });

  it("is shown after 60 s when neither a frame nor a drop came", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.advance(WATCHED_LONG_MS);
    h.push();
    expect(h.timers.armedDelays).toContain(ALARM_PUSH_HOLD_MS);

    h.advance(ALARM_PUSH_HOLD_MS);
    h.timers.fire(ALARM_PUSH_HOLD_MS);

    expect(h.shown).toMatchObject([{ serverId: "a", late: false, level: undefined }]);
    expect(h.logger.logged("info", "alarm push shown: no frame came while it was held")).toEqual([
      expect.objectContaining({ decision: "shownAfterBackstop", heldMs: ALARM_PUSH_HOLD_MS }),
    ]);
    // A frame later hides nothing more.
    h.frame();
    expect(h.shown).toHaveLength(1);
  });

  it("a push with no send time is fresh: held, and hidden by a frame", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.advance(WATCHED_LONG_MS);
    h.push({ sentAt: undefined });
    expect(h.timers.armedDelays).toContain(ALARM_PUSH_HOLD_MS);
    h.frame();
    expect(h.shown).toEqual([]);
  });

  it("a push that reads as sent in the future is fresh (the PC clock runs behind Google's)", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.advance(WATCHED_LONG_MS);
    h.push({ sentAt: WATCHED_AT + 1_658 });
    expect(h.shown).toEqual([]);
    h.drop();
    expect(h.shown).toMatchObject([{ late: false, sentAt: WATCHED_AT + 1_658 }]);
  });

  it("a frame hides every push held for its server, and only for its server", async () => {
    const h = await alarmCore({
      servers: [makeServer("a"), makeServer("b")],
      entities: [alarmEntity("a", 7), alarmEntity("b", 8)],
    });
    await h.core.connectServer("a");
    await h.core.connectServer("b");
    h.advance(WATCHED_LONG_MS);
    h.push();
    h.push();
    h.push({ serverId: "b" });

    h.frame();
    h.clientFor("b").emit("disconnected", { code: 1006, reason: "gone" });

    expect(h.shown).toMatchObject([{ serverId: "b" }]);
  });

  it("a re-pair that replaces the client shows a push held for the old line; the new line's first frame hides nothing", async () => {
    const h = await alarmCore({ credentials: makeStoredCreds() });
    await h.core.connectServer("a");
    h.advance(WATCHED_LONG_MS);
    const old = h.clientFor("a");
    // As the real client: a deliberate disconnect emits no `disconnected`.
    old.disconnect.mockImplementation(async () => {});
    h.push();
    expect(h.shown).toEqual([]);

    h.fcm.emit("serverPairing", makePairing({ id: "a", playerToken: "tok-new" }));
    await flushMicrotasks();
    expect(h.shown).toMatchObject([{ serverId: "a", late: false }]);

    await h.core.connectServer("a");
    h.clients.at(-1)!.emit("frameReceived", { at: h.now() });
    expect(h.shown).toHaveLength(1);
    expect(
      h.logger.logged("info", "alarm push hidden: a frame followed it on the watched line"),
    ).toEqual([]);
  });

  it("a reconnect for new credentials shows a push held for the old line", async () => {
    const h = await alarmCore({ credentials: makeStoredCreds() });
    await h.core.connectServer("a");
    h.advance(WATCHED_LONG_MS);
    h.clientFor("a").disconnect.mockImplementation(async () => {});
    h.push();
    expect(h.shown).toEqual([]);

    await h.core.refreshCredentials();
    expect(h.shown).toMatchObject([{ serverId: "a", late: false }]);
    h.frame();
    expect(h.shown).toHaveLength(1);
  });

  for (const [action, why] of [
    ["stop", "Conduit is stopping"],
    ["reset", "Conduit is being reset"],
  ] as const) {
    it(`a ${action}() drops a push still held, unresolved: no line, no Pushover, no backstop`, async () => {
      const pushover = vi.fn(async () => {});
      const h = await alarmCore(
        { entities: [alarmEntity("a", 7, { pushoverSeverity: "high" })] },
        { pushover, config: PUSHOVER_CONFIG },
      );
      await h.core.connectServer("a");
      h.advance(WATCHED_LONG_MS);
      h.push({ sentAt: WATCHED_AT });
      expect(h.shown).toEqual([]);
      h.advance(250);

      await h.core[action]();
      await flushMicrotasks();

      expect(h.shown).toEqual([]);
      expect(pushover).not.toHaveBeenCalled();
      expect(
        h.logger.logged(
          "info",
          "alarm push dropped unresolved: Conduit stopped or was reset, or its server was removed, while it was held",
        ),
      ).toEqual([
        {
          decision: "droppedUnresolved",
          serverId: "a",
          sentAt: WATCHED_AT,
          receivedAt: WATCHED_AT,
          lateMs: 0,
          heldMs: 250,
          why,
        },
      ]);
      // Its backstop went with it.
      expect([...h.timers.pending.values()].some((t) => t.ms === ALARM_PUSH_HOLD_MS)).toBe(false);
      h.timers.fire(ALARM_PUSH_HOLD_MS);
      await flushMicrotasks();
      expect(h.shown).toEqual([]);
      expect(pushover).not.toHaveBeenCalled();
    });
  }
});

describe("BotCore alarm pushes: a server that is not watched", () => {
  it("not connected: shown at once", async () => {
    const h = await alarmCore();
    h.push();
    expect(h.shown).toMatchObject([{ serverId: "a", serverName: "Server a", late: false }]);
    expect(
      h.logger.logged("info", "alarm push shown: the server's alarms are not watched"),
    ).toEqual([
      expect.objectContaining({ decision: "shownNotWatched", serverId: "a", connected: false }),
    ]);
  });

  it("dropped and reconnecting (the 60 s status still reads reconnecting): shown at once", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.drop();
    expect(h.core.getServerStatus("a").status).toBe("reconnecting");
    h.push();
    expect(h.shown).toHaveLength(1);
  });

  it("connected while its re-subscription pass is still running: shown at once", async () => {
    const h = await alarmCore();
    const pending = deferred<EntityInfo>();
    h.clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      h.clients.push(client);
      client.getEntityInfo.mockImplementationOnce(() => pending.promise);
      return client as never;
    });
    const connecting = h.core.connectServer("a");
    await flushMicrotasks();
    expect(h.core.isServerConnected("a")).toBe(true);
    expect(h.core.isAlarmWatched("a")).toBe(false);

    h.push();
    expect(h.shown).toHaveLength(1);

    pending.resolve({ entityId: 7, type: "alarm", value: false, items: [] });
    await connecting;
    expect(h.core.isAlarmWatched("a")).toBe(true);
  });

  it("connected with no alarm on the line (switches only): shown at once", async () => {
    const h = await alarmCore({ entities: [makeEntity("a", 3)] });
    await h.core.connectServer("a");
    h.push();
    expect(h.shown).toMatchObject([{ serverId: "a", level: undefined }]);
  });

  it("connected, but the server says its alarm cannot be reached: shown at once", async () => {
    const h = await alarmCore();
    h.clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      h.clients.push(client);
      client.getEntityInfo.mockRejectedValueOnce(new EntityNotFoundError("entity 7 not_found"));
      return client as never;
    });
    await h.core.connectServer("a");
    h.push();
    expect(h.shown).toHaveLength(1);
  });

  it("watched again only once a new socket's re-subscription pass is done", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    const client = h.clientFor("a");
    const pending = deferred<EntityInfo>();
    client.getEntityInfo.mockImplementationOnce(() => pending.promise);

    client.emit("disconnected", { code: 1006, reason: "" });
    client.connected = true;
    client.emit("connected");
    expect(h.core.isAlarmWatched("a")).toBe(false);

    pending.resolve({ entityId: 7, type: "alarm", value: false, items: [] });
    await flushMicrotasks();
    expect(h.core.isAlarmWatched("a")).toBe(true);
  });
});

describe("BotCore alarm pushes: late (held by Google), judged by the frame record", () => {
  const LATE = 10 * 60_000;

  it("hidden when the line was watched from 30 s before it was sent and a watched frame came within 30 s after", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.advance(20_000);
    h.frame();
    h.advance(10_000);
    const sentAt = h.now();
    h.advance(20_000);
    h.frame();
    h.drop();

    h.advance(LATE);
    h.push({ sentAt });

    expect(h.shown).toEqual([]);
    expect(
      h.logger.logged(
        "info",
        "alarm push hidden: the frame record shows the line watched when it was sent",
      ),
    ).toEqual([
      expect.objectContaining({ decision: "hiddenByRecord", sentAt, lateMs: LATE + 20_000 }),
    ]);
  });

  it("shown late, silent and without Pushover, when no frame came within 30 s after it was sent", async () => {
    const pushover = vi.fn(async () => {});
    const h = await alarmCore(
      {
        entities: [
          alarmEntity("a", 7, { notificationLevel: "everyone", pushoverSeverity: "high" }),
        ],
      },
      { pushover, config: PUSHOVER_CONFIG },
    );
    await h.core.connectServer("a");
    h.frame();
    h.drop();
    h.advance(ALARM_FRAME_WINDOW_MS + 1);
    const sentAt = h.now();

    h.advance(LATE);
    h.push({ sentAt });
    await flushMicrotasks();

    expect(h.shown).toEqual([
      {
        serverId: "a",
        serverName: "Server a",
        title: "Alarm",
        message: "Your base is under attack!",
        sentAt,
        receivedAt: sentAt + LATE,
        late: true,
        level: "silent",
      },
    ]);
    expect(pushover).not.toHaveBeenCalled();
  });

  it("shown late when there is no record (Conduit was closed or restarted)", async () => {
    const h = await alarmCore();
    h.push({ sentAt: h.now() - LATE });
    expect(h.shown).toMatchObject([{ late: true, level: "silent" }]);
    expect(
      h.logger.logged(
        "info",
        "alarm push shown late: the frame record does not show the line watched when it was sent",
      ),
    ).toEqual([expect.objectContaining({ decision: "shownLate", recorded: false })]);
  });

  it("shown late when the record begins after it was sent (Conduit restarted, then connected)", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.push({ sentAt: h.now() - LATE });
    expect(h.shown).toMatchObject([{ late: true, level: "silent" }]);
    expect(
      h.logger.logged(
        "info",
        "alarm push shown late: the frame record does not show the line watched when it was sent",
      ),
    ).toEqual([expect.objectContaining({ decision: "shownLate", recorded: true })]);
  });

  it("the record starts only once the server is watched: frames during the re-subscription pass do not count", async () => {
    const h = await alarmCore();
    const pending = deferred<EntityInfo>();
    h.clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      h.clients.push(client);
      client.getEntityInfo.mockImplementationOnce(() => pending.promise);
      return client as never;
    });
    const connecting = h.core.connectServer("a");
    await flushMicrotasks();
    const sentAt = h.now();
    h.frame();

    h.advance(ALARM_FRAME_WINDOW_MS + 1);
    pending.resolve({ entityId: 7, type: "alarm", value: false, items: [] });
    await connecting;
    h.frame();

    h.advance(LATE);
    h.push({ sentAt });
    expect(h.shown).toMatchObject([{ late: true }]);
  });

  it("the record does not span a drop: a frame after the reconnect does not hide a push sent while it was down", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.frame();
    h.drop();
    h.advance(10_000);
    const sentAt = h.now();
    const client = h.clientFor("a");
    client.connected = true;
    client.emit("connected");
    await flushMicrotasks();
    h.advance(ALARM_FRAME_WINDOW_MS + 1);
    h.frame();

    h.advance(LATE);
    h.push({ sentAt });
    expect(h.shown).toMatchObject([{ late: true }]);
  });
});

describe("BotCore alarm pushes: hidden only if the server was already watched when it was sent", () => {
  const LATE = 10 * 60_000;
  const FRESH_SHOWN = "alarm push shown: the server's alarms were not yet watched when it was sent";

  /** Server "a"'s dropped line opens again, and its re-subscription pass completes. */
  async function reconnect(h: Awaited<ReturnType<typeof alarmCore>>): Promise<void> {
    const client = h.clientFor("a");
    client.connected = true;
    client.emit("connected");
    await flushMicrotasks();
    expect(h.core.isAlarmWatched("a")).toBe(true);
  }

  it("fresh: an alarm that fired while the line was down, its push arriving once the line is back and re-subscribed, is shown at once", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.advance(WATCHED_LONG_MS);
    h.frame();
    h.drop();
    // It fires now: its broadcast is lost with the line.
    const sentAt = h.now();
    h.advance(50);
    await reconnect(h);

    h.push({ sentAt });
    h.frame();

    expect(h.shown).toMatchObject([{ serverId: "a", late: false, sentAt }]);
    expect(h.logger.logged("info", FRESH_SHOWN)).toEqual([
      expect.objectContaining({
        decision: "shownWatchedAfterSent",
        sentAt,
        watchedSince: sentAt + 50,
      }),
    ]);
  });

  it("late: an alarm that fired while the line was down is shown, though the line was watched again within 30 s after it was sent", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.advance(WATCHED_LONG_MS);
    h.frame();
    h.drop();
    const sentAt = h.now();
    h.advance(100);
    await reconnect(h);
    h.frame();
    h.advance(20_000);
    h.frame();

    h.advance(LATE);
    h.push({ sentAt });
    expect(h.shown).toMatchObject([{ serverId: "a", late: true, level: "silent", sentAt }]);
  });

  it("fresh: held when the watched stretch began exactly 30 s before it was sent, shown at once 1 ms short of that", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.advance(ALARM_FRAME_WINDOW_MS);

    h.push({ sentAt: h.now() - 1 });
    expect(h.shown).toMatchObject([{ sentAt: h.now() - 1 }]);

    h.push({ sentAt: h.now() });
    expect(h.timers.armedDelays).toContain(ALARM_PUSH_HOLD_MS);
    h.frame();
    expect(h.shown).toHaveLength(1);
  });

  it("late: hidden when the watched interval began exactly 30 s before it was sent, shown 1 ms short of that", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    for (let n = 0; n < 3; n++) {
      h.advance(20_000);
      h.frame();
    }
    h.drop();
    h.advance(LATE);

    h.push({ sentAt: CLOCK_NOW + ALARM_FRAME_WINDOW_MS });
    expect(h.shown).toEqual([]);
    h.push({ sentAt: CLOCK_NOW + ALARM_FRAME_WINDOW_MS - 1 });
    expect(h.shown).toMatchObject([{ late: true, sentAt: CLOCK_NOW + ALARM_FRAME_WINDOW_MS - 1 }]);
  });

  it("a send time in the PC's future (its clock behind Google's) is clamped to the arrival", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.advance(ALARM_FRAME_WINDOW_MS - 1_000);
    // Unclamped, the push would read as sent 31.658 s after the watch began.
    const sentAt = h.now() + 1_658;

    h.push({ sentAt });

    expect(h.shown).toMatchObject([{ late: false, sentAt, receivedAt: h.now() }]);
    expect(h.logger.logged("info", FRESH_SHOWN)).toEqual([
      expect.objectContaining({ decision: "shownWatchedAfterSent", watchedSince: CLOCK_NOW }),
    ]);
  });

  it("a push with no send time is judged by its arrival", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.advance(ALARM_FRAME_WINDOW_MS - 1);
    h.push({ sentAt: undefined });
    expect(h.shown).toHaveLength(1);

    h.advance(1);
    h.push({ sentAt: undefined });
    h.frame();
    expect(h.shown).toHaveLength(1);
  });

  it("the watched stretch starts when the re-subscription pass completes, not at the connect or at the next frame", async () => {
    const h = await alarmCore();
    const pending = deferred<EntityInfo>();
    h.clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      h.clients.push(client);
      client.getEntityInfo.mockImplementationOnce(() => pending.promise);
      return client as never;
    });
    const connecting = h.core.connectServer("a");
    await flushMicrotasks();
    h.advance(10_000);
    h.frame();
    pending.resolve({ entityId: 7, type: "alarm", value: false, items: [] });
    await connecting;
    const watchedFrom = h.now();
    expect(h.logger.logged("info", "alarms watched")).toEqual([{ serverId: "a" }]);

    // No frame since the pass completed.
    h.advance(ALARM_FRAME_WINDOW_MS);
    // Sent 1 ms under 30 s after it: shown, though over 30 s after the connect.
    h.push({ sentAt: h.now() - 1 });
    expect(h.shown).toHaveLength(1);
    expect(h.logger.logged("info", FRESH_SHOWN)).toEqual([
      expect.objectContaining({ watchedSince: watchedFrom }),
    ]);
    // Sent 30 s after it: held, with no frame having come since.
    h.push({ sentAt: h.now() });
    h.frame();
    expect(h.shown).toHaveLength(1);

    // The late rule measures from the same moment.
    h.drop();
    h.advance(LATE);
    h.push({ sentAt: watchedFrom + ALARM_FRAME_WINDOW_MS });
    h.push({ sentAt: watchedFrom + ALARM_FRAME_WINDOW_MS - 1 });
    expect(h.shown).toMatchObject([
      { late: false },
      { late: true, sentAt: watchedFrom + ALARM_FRAME_WINDOW_MS - 1 },
    ]);
  });

  it("a server that becomes watched when an alarm is first requested on its line starts its stretch then", async () => {
    const h = await alarmCore({ entities: [makeEntity("a", 3)] });
    await h.core.connectServer("a");
    expect(h.core.isAlarmWatched("a")).toBe(false);
    h.advance(WATCHED_LONG_MS);
    await h.store.upsertEntity(alarmEntity("a", 7));
    await h.core.getEntity("a", 7);
    expect(h.core.isAlarmWatched("a")).toBe(true);
    const watchedFrom = h.now();

    h.advance(ALARM_FRAME_WINDOW_MS);
    h.push({ sentAt: h.now() - 1 });
    expect(h.shown).toHaveLength(1);
    h.push({ sentAt: h.now() });
    h.frame();
    expect(h.shown).toHaveLength(1);
    expect(h.logger.logged("info", FRESH_SHOWN)).toEqual([
      expect.objectContaining({ watchedSince: watchedFrom }),
    ]);
  });
});

describe("BotCore alarm pushes: a push for no paired server", () => {
  it.each([
    ["names a server Conduit has not paired", { serverId: "elsewhere" }],
    ["names no server", { serverId: undefined }],
  ])("%s: shown at once, Normal, no Pushover", async (_label, overrides) => {
    const pushover = vi.fn(async () => {});
    const h = await alarmCore(
      {
        entities: [
          alarmEntity("a", 7, { notificationLevel: "everyone", pushoverSeverity: "high" }),
        ],
      },
      { pushover, config: PUSHOVER_CONFIG },
    );
    await h.core.connectServer("a");
    // Treated as fresh, even when sent long ago.
    h.push({ ...overrides, sentAt: CLOCK_NOW - 60 * 60_000 });
    await flushMicrotasks();

    expect(h.shown).toEqual([
      {
        ...(overrides.serverId !== undefined ? { serverId: overrides.serverId } : {}),
        title: "Alarm",
        message: "Your base is under attack!",
        sentAt: CLOCK_NOW - 60 * 60_000,
        receivedAt: CLOCK_NOW,
        late: false,
        level: undefined,
      },
    ]);
    expect(pushover).not.toHaveBeenCalled();
    expect(h.logger.logged("info", "alarm push shown: it names no paired server")).toHaveLength(1);
  });
});

describe("BotCore alarm pushes: level and Pushover of a fresh push", () => {
  it("takes the loudest level and the strongest severity among the server's alarms", async () => {
    const pushover = vi.fn(async () => {});
    const h = await alarmCore(
      {
        entities: [
          alarmEntity("a", 7, { notificationLevel: "silent", pushoverSeverity: "low" }),
          alarmEntity("a", 8, { pushoverSeverity: "medium" }),
          makeEntity("a", 9, { notificationLevel: "everyone" } as Partial<PairedEntity>),
        ],
      },
      { pushover, config: PUSHOVER_CONFIG },
    );
    h.push();
    await flushMicrotasks();
    // The switch's stray level does not count; Normal beats silent.
    expect(h.shown).toMatchObject([{ level: undefined, pushoverSeverity: "medium" }]);
    expect(pushover).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "🚨 Server a",
        message:
          'Rust+ alarm notification: "Alarm — Your base is under attack!" (Rust+ doesn\'t say which alarm).',
        priority: 0,
      }),
    );
  });

  it("no severity set: no Pushover; one set without credentials: skipped with a warning", async () => {
    const pushover = vi.fn(async () => {});
    const h = await alarmCore({}, { pushover, config: PUSHOVER_CONFIG });
    h.push();
    await flushMicrotasks();
    expect(h.shown[0]).not.toHaveProperty("pushoverSeverity");
    expect(pushover).not.toHaveBeenCalled();

    const g = await alarmCore(
      { entities: [alarmEntity("a", 7, { pushoverSeverity: "high" })] },
      { pushover },
    );
    g.push();
    await flushMicrotasks();
    expect(pushover).not.toHaveBeenCalled();
    expect(g.logger.warned("no Pushover credentials")).toBe(true);
  });
});

// ── alarms not being watched ─────────────────────────────────────────────────

/**
 * {@link pushCore} with server "a" holding one alarm (plus any seed), recording
 * the alarm watch notices and the server status changes.
 */
async function alarmWatchCore(seed: Seed = {}) {
  const h = await pushCore({
    servers: [makeServer("a")],
    entities: [alarmEntity("a", 7)],
    ...seed,
  });
  const watch: AlarmWatchNotice[] = [];
  const statuses: BotCoreEventMap["serverStatusChanged"][0][] = [];
  h.core.on("alarmWatch", (e) => watch.push(e));
  h.core.on("serverStatusChanged", (e) => statuses.push(e));
  return {
    ...h,
    watch,
    statuses,
    /** Push connects and holds: listening. */
    pushUp: () => {
      h.login();
      h.hold();
    },
    /** Push's connection drops (a fresh drop, detected now). */
    pushDrop: () => h.emit({ state: "connecting", consecutiveFailures: 1, lastFailure: "network" }),
    /** Server `id`'s line drops; its grace period starts now. */
    serverDrop: (id = "a") => h.clientFor(id).emit("disconnected", { code: 1006, reason: "gone" }),
    /** The oldest pending server grace runs out. */
    serverGraceOver: () => {
      h.advance(SERVER_OFFLINE_GRACE_MS);
      fireOne(h.timers, SERVER_OFFLINE_GRACE_MS);
    },
    /** Server `id` connects again. */
    serverBack: (id = "a") => {
      const client = h.clientFor(id);
      client.connected = true;
      client.emit("connected");
    },
  };
}

describe("BotCore alarm watch notices", () => {
  it("an alarm server offline while push is healthy: its alarms are not watched, pushes will be posted (admins pinged)", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    const dropAt = h.now();
    h.serverDrop();
    h.serverGraceOver();

    expect(h.watch).toEqual([
      {
        kind: "serverOffline",
        serverId: "a",
        serverName: "Server a",
        since: dropAt,
        pushDown: false,
        ping: true,
      },
    ]);
    // Its line is the notice: the adapter writes no plain offline line.
    expect(h.statuses.at(-1)).toEqual({
      serverId: "a",
      status: "offline",
      previous: "reconnecting",
      lastSeenAt: dropAt,
      alarmServer: true,
    });
    // Nothing more said: a healthy-push line sets no flag.
    h.core.recordAlarmWatchPosted(h.watch[0]!);
    h.pushDrop();
    h.graceOver();
    expect(h.core.getDuePushNotice()).toMatchObject({ alarmServers: [{ serverId: "a" }] });
  });

  it("an alarm server offline while push is down (mid-reconnect counts): no alarm alert can arrive", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    h.serverDrop();
    h.advance(5_000);
    const pushDownAt = h.now();
    h.pushDrop();
    h.serverGraceOver();

    expect(h.watch).toEqual([
      {
        kind: "serverOffline",
        serverId: "a",
        serverName: "Server a",
        since: CLOCK_NOW + PUSH_HELD_MS,
        pushDown: true,
        pushDownSince: pushDownAt,
        ping: true,
      },
    ]);
  });

  it("a server without alarms keeps today's plain lines: no notice, no alarmServer mark", async () => {
    const h = await alarmWatchCore({ entities: [makeEntity("a", 3)] });
    h.pushUp();
    await h.core.connectServer("a");
    h.serverDrop();
    h.serverGraceOver();
    h.serverBack();

    expect(h.watch).toEqual([]);
    expect(h.statuses.map((s) => s.status)).toEqual([
      "reconnecting",
      "connected",
      "reconnecting",
      "offline",
      "connected",
    ]);
    expect(h.statuses.some((s) => "alarmServer" in s)).toBe(false);
  });

  it("an alarm server back: its alarms were not watched from the drop until now (silent)", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    const dropAt = h.now();
    h.serverDrop();
    h.serverGraceOver();
    h.advance(5 * 60_000);
    h.serverBack();

    expect(h.watch.at(-1)).toEqual({
      kind: "serverBack",
      serverId: "a",
      serverName: "Server a",
      since: dropAt,
      backAt: h.now(),
      ping: false,
    });
    expect(h.statuses.at(-1)).toEqual({
      serverId: "a",
      status: "connected",
      previous: "offline",
      alarmServer: true,
    });
  });

  it("a blip within the grace period says nothing", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    h.serverDrop();
    h.serverBack();
    expect(h.watch).toEqual([]);
  });

  it("an alarm server still down 60 s after start-up: already down at start-up", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    const startedAt = h.now();
    h.clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      h.clients.push(client);
      client.connect.mockRejectedValue(new ConnectionError("unreachable"));
      return client as never;
    });
    await expect(h.core.connectServer("a")).rejects.toThrow("unreachable");
    h.serverGraceOver();

    expect(h.watch).toEqual([
      {
        kind: "serverOffline",
        serverId: "a",
        serverName: "Server a",
        since: startedAt,
        firstConnect: "startUp",
        pushDown: false,
        ping: true,
      },
    ]);

    h.serverBack();
    expect(h.watch.at(-1)).toMatchObject({
      kind: "serverBack",
      since: startedAt,
      firstConnect: "startUp",
    });
  });

  it("💤 after a sleep, only when an alarm server exists", async () => {
    const h = await alarmWatchCore();
    h.core.resumeFromSleep({ suspendedAt: CLOCK_NOW - 6 * 60 * 60_000 });
    h.core.resumeFromSleep({});
    expect(h.watch).toEqual([
      {
        kind: "asleep",
        suspendedAt: CLOCK_NOW - 6 * 60 * 60_000,
        resumedAt: CLOCK_NOW,
        ping: false,
      },
      { kind: "asleep", resumedAt: CLOCK_NOW, ping: false },
    ]);

    const none = await alarmWatchCore({ entities: [makeEntity("a", 3)] });
    none.core.resumeFromSleep({ suspendedAt: CLOCK_NOW - 60_000 });
    expect(none.watch).toEqual([]);
  });
});

describe("BotCore alarm watch notices with the push notices", () => {
  it("push drops while an alarm server is offline: the offline notice names it, pings, and skips the 15-minute limit", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    // An earlier push outage's pair was posted: a plain offline would now wait.
    h.pushDrop();
    h.graceOver();
    await h.core.recordPushNoticePosted(h.core.getDuePushNotice()!, { channelId: "log" });
    h.pushUp();
    await h.core.recordPushNoticePosted(h.core.getDuePushNotice()!, { channelId: "log" });

    await h.core.connectServer("a");
    h.serverDrop();
    h.serverGraceOver();
    const dropAt = h.now();
    h.pushDrop();
    h.graceOver();

    const offline: PushNotice = {
      kind: "offline",
      since: dropAt,
      cause: "unreachable",
      alarmServers: [{ serverId: "a", serverName: "Server a" }],
      ping: true,
    };
    expect(h.core.getDuePushNotice()).toEqual(offline);
    expect(h.notices.at(-1)).toEqual(offline);

    // Posted: the server's flag is set, and the push coming back says so.
    await h.core.recordPushNoticePosted(offline, { channelId: "log" });
    expect(h.core.getDuePushNotice()).toBeUndefined();
    h.pushUp();
    const back: PushNotice = {
      kind: "back",
      since: dropAt,
      backAt: h.now(),
      channelId: "log",
      alarmServers: [{ serverId: "a", serverName: "Server a" }],
    };
    expect(h.core.getDuePushNotice()).toEqual(back);

    // Posted: flags cleared, so the next push outage names the server again.
    await h.core.recordPushNoticePosted(back, { channelId: "log" });
    expect(h.core.getDuePushNotice()).toBeUndefined();
    h.advance(PUSH_NOTICE_MIN_INTERVAL_MS);
    h.pushDrop();
    h.graceOver();
    expect(h.core.getDuePushNotice()).toMatchObject({ alarmServers: [{ serverId: "a" }] });
  });

  it("a push connection flapping while an alarm server stays offline pings the admins at most once in 15 minutes", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    h.serverDrop();
    h.serverGraceOver();
    // Push was healthy for the server's line: no flag, so each drop names it.
    h.core.recordAlarmWatchPosted(h.watch.at(-1)!);
    const named = { alarmServers: [{ serverId: "a", serverName: "Server a" }] };

    /** Push drops for its grace; the due line is posted and returned. */
    const dropAndPost = async (): Promise<PushNotice> => {
      h.pushDrop();
      h.graceOver();
      const due = h.core.getDuePushNotice()!;
      expect(due).toMatchObject({ kind: "offline", ...named });
      await h.core.recordPushNoticePosted(due, { channelId: "log" });
      // Its flag is set: nothing more is due while push is down.
      expect(h.core.getDuePushNotice()).toBeUndefined();
      return due;
    };
    /** Push comes back; the "back" naming the server is posted, clearing the flag. */
    const backAndPost = async (): Promise<void> => {
      h.pushUp();
      const back = h.core.getDuePushNotice()!;
      expect(back).toMatchObject({ kind: "back", ...named });
      await h.core.recordPushNoticePosted(back, { channelId: "log" });
      expect(h.core.getDuePushNotice()).toBeUndefined();
    };

    // The first drop pings.
    const firstPingAt = h.now() + PUSH_OFFLINE_GRACE_MS;
    expect(await dropAndPost()).toMatchObject({ ping: true });
    await backAndPost();

    // A second drop within 15 minutes: the same line, still past the limit, silent.
    expect(await dropAndPost()).toMatchObject({ ping: false });
    await backAndPost();

    // A silent line does not restart the window: one due a moment before the
    // first ping's 15 minutes end is silent, and pings once they have.
    h.advance(firstPingAt + PUSH_NOTICE_MIN_INTERVAL_MS - PUSH_OFFLINE_GRACE_MS - 1 - h.now());
    h.pushDrop();
    h.graceOver();
    expect(h.core.getDuePushNotice()).toMatchObject({ kind: "offline", ...named, ping: false });
    h.advance(1);
    const third = h.core.getDuePushNotice()!;
    expect(third).toMatchObject({ kind: "offline", ...named, ping: true });
    await h.core.recordPushNoticePosted(third, { channelId: "log" });
    await backAndPost();

    // And that ping starts a new window.
    expect(await dropAndPost()).toMatchObject({ ping: false });
  });

  it("push drops when every offline alarm server is already flagged: the plain silent line", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    h.serverDrop();
    h.pushDrop();
    h.serverGraceOver();
    const serverOffline = h.watch[0]!;
    expect(serverOffline).toMatchObject({ kind: "serverOffline", pushDown: true });
    h.core.recordAlarmWatchPosted(serverOffline);

    // The push's grace, armed at its drop, runs out as the server's did.
    fireOne(h.timers, PUSH_OFFLINE_GRACE_MS);
    expect(h.core.getDuePushNotice()).toEqual({
      kind: "offline",
      since: CLOCK_NOW + PUSH_HELD_MS,
      cause: "unreachable",
    });
  });

  it("push back after a blip too short for its offline line, when a flag was set: says alarm pushes will be posted again", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    h.serverDrop();
    h.advance(1_000);
    const pushDownAt = h.now();
    h.pushDrop();
    h.serverGraceOver();
    h.core.recordAlarmWatchPosted(h.watch[0]!);
    // Push is back well within its own grace: no offline notice was due.
    h.pushUp();

    const back: PushNotice = {
      kind: "back",
      since: pushDownAt,
      backAt: h.now(),
      alarmServers: [{ serverId: "a", serverName: "Server a" }],
    };
    expect(h.notices.at(-1)).toEqual(back);
    await h.core.recordPushNoticePosted(back, { channelId: "log" });
    expect(h.core.getDuePushNotice()).toBeUndefined();
    // Never persisted: the flags are in memory only.
    expect(h.store.getConfig().pushRecovery).toBeUndefined();
  });

  it("a blip with no flag set posts nothing", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    h.serverDrop();
    h.serverGraceOver();
    h.pushDrop();
    h.pushUp();
    expect(h.core.getDuePushNotice()).toBeUndefined();
  });

  it("a flag is set only for a line that said push was down, and only while the server is offline", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    h.serverDrop();
    h.pushDrop();
    h.serverGraceOver();
    const notice = h.watch[0]!;
    // Back before the adapter's post was recorded: no flag.
    h.serverBack();
    h.core.recordAlarmWatchPosted(notice);
    h.pushUp();
    expect(h.core.getDuePushNotice()).toBeUndefined();
  });

  it("the server coming back clears its flag", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    h.serverDrop();
    h.pushDrop();
    h.serverGraceOver();
    h.core.recordAlarmWatchPosted(h.watch[0]!);
    h.serverBack();
    h.pushUp();
    expect(h.core.getDuePushNotice()).toBeUndefined();
  });

  it("a login still proving itself after a posted push outage counts as down: the line flags the server, and a drop in the same outage leaves it named", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    await h.core.connectServer("a");
    const pushDownAt = h.now();
    h.pushDrop();
    h.graceOver();
    await h.core.recordPushNoticePosted(h.core.getDuePushNotice()!, { channelId: "log" });

    // The server drops; push logs in again, but the login has not held when
    // the server's grace runs out.
    h.serverDrop();
    h.advance(SERVER_OFFLINE_GRACE_MS - 5_000);
    h.login();
    h.advance(5_000);
    fireOne(h.timers, SERVER_OFFLINE_GRACE_MS);
    expect(h.watch.at(-1)).toMatchObject({
      kind: "serverOffline",
      serverId: "a",
      pushDown: true,
      pushDownSince: pushDownAt,
    });
    h.core.recordAlarmWatchPosted(h.watch.at(-1)!);

    // Push drops again within the same outage: the server's line already said
    // no alarm alert can reach Discord, and push coming back says it can again.
    h.pushDrop();
    expect(h.core.getDuePushNotice()).toBeUndefined();
    h.pushUp();
    expect(h.core.getDuePushNotice()).toMatchObject({
      kind: "back",
      channelId: "log",
      alarmServers: [{ serverId: "a", serverName: "Server a" }],
    });
  });

  it("a second alarm server going offline during a flagged outage gets its own push-down line", async () => {
    const h = await alarmWatchCore({
      servers: [makeServer("a"), makeServer("b")],
      entities: [alarmEntity("a", 7), alarmEntity("b", 8)],
    });
    h.pushUp();
    await h.core.connectServer("a");
    await h.core.connectServer("b");
    h.serverDrop("a");
    h.serverGraceOver();
    h.pushDrop();
    h.graceOver();
    await h.core.recordPushNoticePosted(h.core.getDuePushNotice()!, { channelId: "log" });

    h.serverDrop("b");
    h.serverGraceOver();
    expect(h.watch.at(-1)).toMatchObject({ kind: "serverOffline", serverId: "b", pushDown: true });
    h.core.recordAlarmWatchPosted(h.watch.at(-1)!);

    h.pushUp();
    expect(h.core.getDuePushNotice()).toMatchObject({
      kind: "back",
      alarmServers: [
        { serverId: "a", serverName: "Server a" },
        { serverId: "b", serverName: "Server b" },
      ],
    });
  });
});

describe("BotCore owed alarm server offline lines", () => {
  /** Server `id` drops and its grace runs out: offline, with its ⚠️ line owed. */
  async function offlineAlarmServer(seed: Seed = {}) {
    const h = await alarmWatchCore(seed);
    h.pushUp();
    await h.core.connectServer("a");
    const dropAt = h.now();
    h.serverDrop();
    h.serverGraceOver();
    return { ...h, dropAt };
  }

  it("is owed from the moment an alarm server goes offline, as the event said it", async () => {
    const h = await offlineAlarmServer();
    expect(h.watch).toHaveLength(1);
    expect(h.core.getDueAlarmWatchNotices()).toEqual([h.watch[0]]);
    // Asked again without a post: still owed.
    expect(h.core.getDueAlarmWatchNotices()).toEqual([h.watch[0]]);
  });

  it("is never owed for a server without alarms", async () => {
    const h = await offlineAlarmServer({ entities: [makeEntity("a", 3)] });
    expect(h.core.getServerStatus("a").status).toBe("offline");
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);
  });

  it("pairing a first alarm on a server already offline owes no line: one offline line per outage", async () => {
    const h = await offlineAlarmServer({ entities: [makeEntity("a", 3)] });
    h.fcm.emit("entityPairing", makePairing({ type: "entity", entityId: 8, entityType: 2 }));
    await settle();
    expect(h.core.isAlarmServer("a")).toBe(true);
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);
    // Pairing kept, as always.
    expect(h.core.listEntities("a").map((e) => e.entityId)).toEqual([3, 8]);
  });

  it("is worded from the push connection when it is read: push drops and comes back while it waits", async () => {
    const h = await offlineAlarmServer();
    expect(h.watch[0]).toMatchObject({ pushDown: false });

    h.advance(10_000);
    const pushDownAt = h.now();
    h.pushDrop();
    expect(h.core.getDueAlarmWatchNotices()).toEqual([
      {
        kind: "serverOffline",
        serverId: "a",
        serverName: "Server a",
        since: h.dropAt,
        pushDown: true,
        pushDownSince: pushDownAt,
        ping: true,
      },
    ]);

    h.pushUp();
    expect(h.core.getDueAlarmWatchNotices()).toEqual([
      {
        kind: "serverOffline",
        serverId: "a",
        serverName: "Server a",
        since: h.dropAt,
        pushDown: false,
        ping: true,
      },
    ]);
  });

  it("keeps the start-up wording of a server never connected this session", async () => {
    const h = await alarmWatchCore();
    h.pushUp();
    const startedAt = h.now();
    h.clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      h.clients.push(client);
      client.connect.mockRejectedValue(new ConnectionError("unreachable"));
      return client as never;
    });
    await expect(h.core.connectServer("a")).rejects.toThrow("unreachable");
    h.serverGraceOver();
    h.advance(5 * 60_000);
    expect(h.core.getDueAlarmWatchNotices()).toEqual([
      expect.objectContaining({ since: startedAt, firstConnect: "startUp", pushDown: false }),
    ]);
  });

  it("a recorded post settles it, whether it said push was up or down", async () => {
    const up = await offlineAlarmServer();
    up.core.recordAlarmWatchPosted(up.core.getDueAlarmWatchNotices()[0]!);
    expect(up.core.getDueAlarmWatchNotices()).toEqual([]);

    const down = await offlineAlarmServer();
    down.pushDrop();
    const late = down.core.getDueAlarmWatchNotices()[0]!;
    expect(late).toMatchObject({ pushDown: true });
    down.core.recordAlarmWatchPosted(late);
    expect(down.core.getDueAlarmWatchNotices()).toEqual([]);
    // The line said push is down too: the server is flagged, so push coming
    // back names it.
    down.pushUp();
    expect(down.core.getDuePushNotice()).toMatchObject({
      kind: "back",
      alarmServers: [{ serverId: "a", serverName: "Server a" }],
    });
  });

  it("push coming back after a posted line does not make it owed again", async () => {
    const h = await offlineAlarmServer();
    h.pushDrop();
    h.core.recordAlarmWatchPosted(h.core.getDueAlarmWatchNotices()[0]!);
    h.pushUp();
    const back = h.core.getDuePushNotice()!;
    expect(back).toMatchObject({ kind: "back" });
    await h.core.recordPushNoticePosted(back, { channelId: "log" });
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);
  });

  /**
   * Whether a ⚠️ line settled earlier left a mark behind: server "a" (no
   * alarm now, offline after a drop or a failed connect that owed it no
   * line) gets its first alarm paired mid-outage. One offline line per
   * outage: that owes none, unless an old outage's mark outlived it.
   */
  async function pairFirstAlarmMidOutage(h: Awaited<ReturnType<typeof offlineAlarmServer>>) {
    expect(h.core.getServerStatus("a").status).toBe("offline");
    expect(h.core.isAlarmServer("a")).toBe(false);
    h.fcm.emit("entityPairing", makePairing({ type: "entity", entityId: 8, entityType: 2 }));
    await settle();
    expect(h.core.isAlarmServer("a")).toBe(true);
  }

  /** Server "a"'s next connect fails, and its grace runs out: offline. */
  async function failedConnect(h: Awaited<ReturnType<typeof offlineAlarmServer>>) {
    h.clientFactory.mockImplementationOnce((options: ClientOptions) => {
      const client = new FakeClient(options);
      h.clients.push(client);
      client.connect.mockRejectedValue(new ConnectionError("unreachable"));
      return client as never;
    });
    await expect(h.core.connectServer("a")).rejects.toThrow("unreachable");
    h.serverGraceOver();
  }

  it("the server coming back settles it: a late line is not posted", async () => {
    const h = await offlineAlarmServer();
    // Its alarm goes while the line is still owed; the server comes back.
    await h.core.removeEntity("a", 7);
    h.serverBack();
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);

    // The next outage owes no line (no alarm when it began), and a first
    // alarm paired during it does not bring back the old outage's.
    h.serverDrop();
    h.serverGraceOver();
    await pairFirstAlarmMidOutage(h);
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);
  });

  it("the next outage does not inherit it before its own grace runs out", async () => {
    const h = await offlineAlarmServer();
    h.serverBack();
    h.serverDrop();
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);
    h.serverGraceOver();
    expect(h.core.getDueAlarmWatchNotices()).toHaveLength(1);
  });

  it("removing the server settles it, and it is not due while the removal runs", async () => {
    const h = await offlineAlarmServer();
    const removing = deferred();
    const realRemove = h.store.removeServer.bind(h.store);
    vi.spyOn(h.store, "removeServer").mockImplementationOnce(async (id) => {
      await removing.promise;
      await realRemove(id);
    });

    const removal = h.core.removeServer("a");
    await settle();
    expect(h.store.getServer("a")).toBeDefined();
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);
    removing.resolve();
    await removal;
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);

    // Paired again (as a new server, without its devices), it cannot connect,
    // and a first alarm is paired during that outage: nothing from before.
    h.fcm.emit("serverPairing", makePairing());
    await settle();
    await failedConnect(h);
    await pairFirstAlarmMidOutage(h);
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);
  });

  it("a stop settles it", async () => {
    const h = await offlineAlarmServer();
    await h.core.removeEntity("a", 7);
    await h.core.stop();
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);

    // Started again, the server cannot connect, and a first alarm is paired
    // during that outage: the line owed before the stop is not.
    await h.core.start();
    await failedConnect(h);
    await pairFirstAlarmMidOutage(h);
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);
  });

  it("a reset settles it", async () => {
    const h = await offlineAlarmServer();
    await h.core.reset();
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);

    // The same server paired again after the wipe, still offline, and a first
    // alarm paired: the line owed before the reset is not.
    h.fcm.emit("serverPairing", makePairing());
    await settle();
    await pairFirstAlarmMidOutage(h);
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);
  });

  it("a pinging push offline notice that named the server settles it; a silent one does not", async () => {
    const h = await alarmWatchCore({
      servers: [makeServer("a"), makeServer("b")],
      entities: [alarmEntity("a", 7), alarmEntity("b", 8)],
    });
    h.pushUp();
    await h.core.connectServer("a");
    await h.core.connectServer("b");

    // "a" goes offline and its line does not go out; push drops and its
    // pinging notice names it.
    h.serverDrop("a");
    h.serverGraceOver();
    h.pushDrop();
    h.graceOver();
    const pinging = h.core.getDuePushNotice()!;
    expect(pinging).toMatchObject({
      kind: "offline",
      alarmServers: [{ serverId: "a", serverName: "Server a" }],
      ping: true,
    });
    await h.core.recordPushNoticePosted(pinging, { channelId: "log" });
    expect(h.core.getDueAlarmWatchNotices()).toEqual([]);
    h.pushUp();
    await h.core.recordPushNoticePosted(h.core.getDuePushNotice()!, { channelId: "log" });

    // Within 15 minutes "b" goes offline, its line unposted; the next push
    // notice names it without a ping, so its own pinging line stays owed.
    h.serverDrop("b");
    h.serverGraceOver();
    h.pushDrop();
    h.graceOver();
    const silent = h.core.getDuePushNotice()!;
    expect(silent).toMatchObject({
      kind: "offline",
      alarmServers: expect.arrayContaining([{ serverId: "b", serverName: "Server b" }]),
      ping: false,
    });
    await h.core.recordPushNoticePosted(silent, { channelId: "log" });
    expect(h.core.getDueAlarmWatchNotices()).toEqual([
      expect.objectContaining({ kind: "serverOffline", serverId: "b", pushDown: true, ping: true }),
    ]);
  });

  it("stays owed across a wake from sleep while the server is still offline", async () => {
    const h = await offlineAlarmServer();
    const before = h.core.getDueAlarmWatchNotices();
    h.advance(60 * 60_000);
    h.core.resumeFromSleep({ suspendedAt: h.dropAt + 2 * 60_000 });
    expect(h.watch.at(-1)).toMatchObject({ kind: "asleep" });
    expect(h.core.getServerStatus("a").status).toBe("offline");
    expect(h.core.getDueAlarmWatchNotices()).toEqual(before);
  });
});

// ── removing a server ────────────────────────────────────────────────────────

/** A store whose server removals reject without applying anything, as a failed save leaves it. */
class RefusingRemoveStore extends InMemoryStateStore {
  override async removeServer(_serverId: string): Promise<void> {
    throw new Error("disk full");
  }
}

describe("BotCore removeServer", () => {
  type StatusEvent = BotCoreEventMap["serverStatusChanged"][0];

  it("a removal the store refuses is rethrown and announces nothing; the server stays held, offline", async () => {
    const h = setup(
      { servers: [makeServer("a"), makeServer("b")], credentials: makeStoredCreds() },
      { makeStore: (seed) => new RefusingRemoveStore(seed) },
    );
    const removed: BotCoreEventMap["serverRemoved"][0][] = [];
    h.core.on("serverRemoved", (e) => removed.push(e));
    await h.core.start();
    await h.core.connectServer("a");

    await expect(h.core.removeServer("a")).rejects.toThrow("disk full");

    expect(removed).toEqual([]);
    expect(h.store.getServer("a")).toBeDefined();
    // Only the store went back: the client is gone, so the server reads offline.
    expect(h.clientFor("a").disconnect).toHaveBeenCalledOnce();
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline" });
  });

  async function twoServers(seed: Seed = {}) {
    const h = setup({
      servers: [makeServer("a"), makeServer("b")],
      credentials: makeStoredCreds(),
      ...seed,
    });
    const statuses: StatusEvent[] = [];
    h.core.on("serverStatusChanged", (e) => statuses.push(e));
    const removed: BotCoreEventMap["serverRemoved"][0][] = [];
    h.core.on("serverRemoved", (e) => removed.push(e));
    await h.core.start();
    return { ...h, statuses, removed };
  }

  it("clears every timer it held, reports no status afterwards, and leaves the other server alone", async () => {
    const h = await twoServers({
      entities: [makeEntity("a", 1, { autoAction: "off" }), makeEntity("b", 2)],
    });
    await h.core.connectServer("a");
    await h.core.connectServer("b");
    // A drop arms the grace timer (and clears any auto-revert); a broadcast
    // that lands as it drops arms an auto-revert again.
    h.clientFor("a").emit("disconnected", { code: 1006, reason: "gone" });
    h.clientFor("a").emit("entityChanged", change(1, true));
    expect(h.timers.autoReverts).toBe(1);
    expect(h.timers.armed).toBe(2); // the grace timer and the auto-revert
    const statusesBefore = h.statuses.length;

    await h.core.removeServer("a");

    expect(h.timers.armed).toBe(0);
    expect(h.clientFor("a").disconnect).toHaveBeenCalledOnce();
    expect(h.core.isServerConnected("a")).toBe(false);
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline" });
    expect(h.statuses).toHaveLength(statusesBefore);
    expect(h.removed).toHaveLength(1);
    expect(h.removed[0]!.server.id).toBe("a");
    expect(h.removed[0]!.entities).toEqual([makeEntity("a", 1, { autoAction: "off" })]);
    // The other server is untouched.
    expect(h.core.isServerConnected("b")).toBe(true);
    expect(h.clientFor("b").disconnect).not.toHaveBeenCalled();
    expect(h.core.listEntities("b")).toEqual([makeEntity("b", 2)]);
    expect(h.logger.logged("info", "server removed")).toEqual([
      { serverId: "a", devices: 1, panels: false },
    ]);
  });

  it("drops a held alarm push unresolved, and forgets the server's alarm watching", async () => {
    const h = await alarmCore();
    await h.core.connectServer("a");
    h.advance(WATCHED_LONG_MS);
    h.push({ sentAt: WATCHED_AT });
    expect(h.timers.armedDelays).toContain(ALARM_PUSH_HOLD_MS);

    await h.core.removeServer("a");

    h.timers.fire(ALARM_PUSH_HOLD_MS);
    await settle();
    expect(h.shown).toEqual([]);
    expect(h.core.isAlarmWatched("a")).toBe(false);
    expect(h.core.isAlarmServer("a")).toBe(false);
    expect(
      h.logger.logged(
        "info",
        "alarm push dropped unresolved: Conduit stopped or was reset, or its server was removed, while it was held",
      ),
    ).toEqual([expect.objectContaining({ serverId: "a", why: "server removed" })]);
  });

  it("overlapping calls share one run: one disconnect, one event", async () => {
    const h = await twoServers();
    await h.core.connectServer("a");
    const removing = deferred();
    const realRemove = h.store.removeServer.bind(h.store);
    vi.spyOn(h.store, "removeServer").mockImplementationOnce(async (id) => {
      await removing.promise;
      await realRemove(id);
    });

    const first = h.core.removeServer("a");
    const second = h.core.removeServer("a");
    removing.resolve();
    await Promise.all([first, second]);

    expect(h.clientFor("a").disconnect).toHaveBeenCalledOnce();
    expect(h.removed).toHaveLength(1);
    expect(h.store.removeServer).toHaveBeenCalledOnce();
  });

  it("a connect still reading the stored credentials is abandoned and builds no client", async () => {
    const h = await twoServers();
    const reading = deferred<StoredCredentials | undefined>();
    vi.spyOn(h.store, "getCredentials").mockImplementationOnce(() => reading.promise);

    const connecting = h.core.connectServer("a").catch((err: unknown) => err);
    await settle();
    await h.core.removeServer("a");
    const statusesAfter = h.statuses.length;
    reading.resolve(makeStoredCreds());

    expect(await connecting).toMatchObject({
      name: "StateError",
      message: "Server a was removed while connecting",
    });
    expect(h.clientFactory).not.toHaveBeenCalled();
    expect(h.statuses).toHaveLength(statusesAfter);
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline" });
    // Its grace timer went with it.
    expect(h.timers.armed).toBe(0);
  });

  it("a connect waiting on its socket is abandoned, and its client is disconnected and forgotten", async () => {
    const h = setup(
      { servers: [makeServer("a")], credentials: makeStoredCreds() },
      {
        // As the real client: a connect still waiting rejects when disconnected.
        configureClient: (client) => {
          let fail: ((err: unknown) => void) | undefined;
          client.connect.mockImplementation(
            () =>
              new Promise<void>((_resolve, reject) => {
                fail = reject;
              }),
          );
          client.disconnect.mockImplementation(async () => {
            fail?.(new ConnectionError("client disconnected before the connection opened"));
          });
        },
      },
    );
    const statuses: StatusEvent[] = [];
    h.core.on("serverStatusChanged", (e) => statuses.push(e));
    await h.core.start();

    const connecting = h.core.connectServer("a").catch((err: unknown) => err);
    await settle();
    expect(h.clientFactory).toHaveBeenCalledOnce();
    const before = statuses.length;
    await h.core.removeServer("a");

    const err = await connecting;
    expect(err).toBeInstanceOf(StateError);
    expect((err as { cause?: unknown }).cause).toBeInstanceOf(ConnectionError);
    expect(h.clientFor("a").disconnect).toHaveBeenCalledOnce();
    expect(h.core.isServerConnected("a")).toBe(false);
    expect(statuses).toHaveLength(before);
    expect(h.timers.armed).toBe(0);
  });

  it("a stale connected event from the removed server's client reports nothing", async () => {
    const h = await twoServers();
    await h.core.connectServer("a");
    const old = h.clientFor("a");
    await h.core.removeServer("a");
    const before = h.statuses.length;

    old.connected = true;
    old.emit("connected");

    expect(h.statuses).toHaveLength(before);
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline" });
    expect(h.timers.armed).toBe(0);
  });

  it("a connect asked for while the removal runs is refused", async () => {
    const h = await twoServers();
    const removing = deferred();
    vi.spyOn(h.store, "removeServer").mockImplementationOnce(() => removing.promise);

    const removal = h.core.removeServer("a");
    await expect(h.core.connectServer("a")).rejects.toMatchObject({
      name: "StateError",
      message: "Server a is being removed",
    });
    removing.resolve();
    await removal;
    expect(h.clientFactory).not.toHaveBeenCalled();
    expect(h.core.getServerStatus("a")).toEqual({ status: "offline" });
  });

  it("a re-subscription pass in flight stops, and refreshes nothing for the removed server", async () => {
    const answer = deferred<EntityInfo>();
    const h = setup(
      {
        servers: [makeServer("a")],
        entities: [makeEntity("a", 1), makeEntity("a", 2)],
        credentials: makeStoredCreds(),
      },
      {
        // The pass's first request waits until after the removal.
        configureClient: (client) => {
          client.getEntityInfo.mockImplementationOnce(() => answer.promise);
        },
      },
    );
    const refreshed: unknown[] = [];
    h.core.on("entityRefreshed", (e) => refreshed.push(e));
    await h.core.start();
    const connecting = h.core.connectServer("a").catch((err: unknown) => err);
    await flushMicrotasks();
    expect(h.clientFor("a").getEntityInfo).toHaveBeenCalledOnce();

    await h.core.removeServer("a");
    answer.resolve({ entityId: 1, type: "switch", value: false, items: [] });

    expect(await connecting).toMatchObject({
      name: "StateError",
      message: "Server a was removed while connecting",
    });
    await settle();
    expect(refreshed).toEqual([]);
    // The second device was never asked for, and no device check ran.
    expect(h.clientFor("a").getEntityInfo).toHaveBeenCalledOnce();
    expect(h.clientFor("a").getInfo).not.toHaveBeenCalled();
    expect(h.logger.logged("info", "rust+ re-subscription stopped: server removed")).toEqual([
      { serverId: "a", requested: 2, done: 1 },
    ]);
  });

  it("a pairing that lands during the removal pairs the server afresh, as a new one", async () => {
    const h = await twoServers({ entities: [makeEntity("a", 1)] });
    const removing = deferred();
    const realRemove = h.store.removeServer.bind(h.store);
    vi.spyOn(h.store, "removeServer").mockImplementationOnce(async (id) => {
      await removing.promise;
      await realRemove(id);
    });
    const paired: { repaired: boolean }[] = [];
    h.core.on("serverPaired", (_s, info) => paired.push(info));

    const removal = h.core.removeServer("a");
    h.fcm.emit("serverPairing", makePairing({ id: "a" }));
    await settle();
    expect(paired).toEqual([]);
    removing.resolve();
    await removal;
    await settle();

    expect(paired).toEqual([{ repaired: false }]);
    expect(h.core.listServers().map((s) => s.id)).toEqual(["b", "a"]);
    expect(h.core.listEntities("a")).toEqual([]);
    expect(h.store.getServer("a")?.deviceCheckPending).toBeUndefined();
  });
});

// ── the device check ─────────────────────────────────────────────────────────

describe("BotCore device check (devices cleared after a re-pair or a wipe)", () => {
  const notFound = (entityId: number) => new EntityNotFoundError(`entity ${entityId} not_found`);

  /**
   * Server "a" whose clients report `wipeTime` from `getInfo` and answer
   * `getEntityInfo` through `answer` (default: the entity exists).
   */
  async function checkCore(
    seed: { server?: Partial<PairedServer>; entities?: PairedEntity[] } = {},
    behaviour: {
      wipeTime?: () => number;
      answer?: (entityId: number) => Promise<EntityInfo>;
    } = {},
  ) {
    const h = setup(
      {
        servers: [makeServer("a", seed.server)],
        entities: seed.entities ?? [],
        credentials: makeStoredCreds(),
      },
      {
        configureClient: (client) => {
          client.getInfo.mockImplementation(
            async () => ({ wipeTime: behaviour.wipeTime?.() ?? 0 }) as never,
          );
          if (behaviour.answer) {
            const answer = behaviour.answer;
            client.getEntityInfo.mockImplementation(async (entityId: number) => {
              client.tracked.add(entityId);
              return answer(entityId);
            });
          }
        },
      },
    );
    const removed: BotCoreEventMap["entityRemoved"][0][] = [];
    h.core.on("entityRemoved", (e) => removed.push(e));
    const cleared: BotCoreEventMap["devicesCleared"][0][] = [];
    h.core.on("devicesCleared", (e) => cleared.push(e));
    await h.core.start();
    return {
      ...h,
      removed,
      cleared,
      repair: async () => {
        h.fcm.emit("serverPairing", makePairing({ id: "a" }));
        await settle();
      },
    };
  }

  const exists = (entityId: number): Promise<EntityInfo> =>
    Promise.resolve({ entityId, type: "switch", value: false, items: [] });

  it("a re-pair while connected runs the check at once and removes only the devices not found", async () => {
    const gone = new Set<number>();
    const h = await checkCore(
      {
        entities: [
          makeEntity("a", 1, { label: "Front door" }),
          makeEntity("a", 2, { entityType: "alarm" }),
        ],
      },
      {
        answer: async (id) => {
          if (gone.has(id)) throw notFound(id);
          return exists(id);
        },
      },
    );
    await h.core.connectServer("a");
    gone.add(1);
    const getInfoCalls = h.clientFor("a").getInfo.mock.calls.length;

    await h.repair();

    expect(h.clientFor("a").getInfo.mock.calls.length).toBe(getInfoCalls + 1);
    expect(h.core.listEntities("a").map((e) => e.entityId)).toEqual([2]);
    expect(h.removed).toEqual([{ serverId: "a", entityId: 1, cause: "repaired" }]);
    expect(h.cleared).toEqual([
      {
        serverId: "a",
        serverName: "Server a",
        cause: "repaired",
        devices: [{ entityId: 1, entityType: "switch", label: "Front door" }],
      },
    ]);
    expect(h.store.getServer("a")?.deviceCheckPending).toBeUndefined();
    expect(h.logger.logged("info", "device check done")).toEqual([
      { serverId: "a", cause: "repaired", checked: 2, removed: 1, failed: 0 },
    ]);
    // The removed device's client tracking went with it.
    expect(h.clientFor("a").untrackEntity).toHaveBeenCalledWith(1);
  });

  it("a re-pair while disconnected stays owed, and the check runs after the reconnect's pass", async () => {
    const gone = new Set<number>();
    const h = await checkCore(
      { entities: [makeEntity("a", 1), makeEntity("a", 2)] },
      {
        answer: async (id) => {
          if (gone.has(id)) throw notFound(id);
          return exists(id);
        },
      },
    );
    await h.core.connectServer("a");
    const client = h.clientFor("a");
    client.emit("disconnected", { code: 1006, reason: "gone" });
    gone.add(2);

    await h.repair();
    expect(h.store.getServer("a")?.deviceCheckPending).toBe(true);
    expect(h.removed).toEqual([]);

    client.connected = true;
    client.emit("connected");
    await settle();

    expect(h.core.listEntities("a").map((e) => e.entityId)).toEqual([1]);
    expect(h.cleared.map((c) => c.cause)).toEqual(["repaired"]);
    expect(h.store.getServer("a")?.deviceCheckPending).toBeUndefined();
  });

  it("a re-pair with new credentials checks on the new client, after its pass", async () => {
    const h = await checkCore(
      { entities: [makeEntity("a", 1)] },
      {
        answer: async (id) =>
          id === 1 && h.clients.length > 1 ? Promise.reject(notFound(id)) : exists(id),
      },
    );
    await h.core.connectServer("a");

    h.fcm.emit("serverPairing", makePairing({ id: "a", playerToken: "tok-new" }));
    await settle();
    expect(h.store.getServer("a")?.deviceCheckPending).toBe(true);
    await h.core.connectServer("a"); // what the coordinator does on serverPaired
    await settle();

    expect(h.clients).toHaveLength(2);
    expect(h.core.listEntities("a")).toEqual([]);
    expect(h.cleared).toHaveLength(1);
    expect(h.store.getServer("a")?.deviceCheckPending).toBeUndefined();
  });

  it("a re-pair while a pass is running waits for the pass, then checks once", async () => {
    const hold = deferred<EntityInfo>();
    let holding = false;
    const h = await checkCore(
      { entities: [makeEntity("a", 1)] },
      { answer: async (id) => (holding ? hold.promise : exists(id)) },
    );
    await h.core.connectServer("a");
    const client = h.clientFor("a");
    holding = true;
    void h.core.connectServer("a"); // a second pass on the same socket, held open
    await settle();
    const getInfoCalls = client.getInfo.mock.calls.length;

    await h.repair();
    expect(client.getInfo.mock.calls.length).toBe(getInfoCalls);

    holding = false;
    hold.resolve({ entityId: 1, type: "switch", value: false, items: [] });
    await settle();
    expect(client.getInfo.mock.calls.length).toBe(getInfoCalls + 1);
    expect(h.store.getServer("a")?.deviceCheckPending).toBeUndefined();
    expect(h.logger.logged("info", "device check done")).toHaveLength(1);
  });

  it("the first wipe date seen is only stored: nothing is removed", async () => {
    const h = await checkCore(
      { entities: [makeEntity("a", 1)] },
      { wipeTime: () => 1_000, answer: async (id) => Promise.reject(notFound(id)) },
    );
    await h.core.connectServer("a");
    await settle();

    expect(h.store.getServer("a")?.wipeTime).toBe(1_000);
    expect(h.core.listEntities("a")).toHaveLength(1);
    expect(h.removed).toEqual([]);
    expect(h.cleared).toEqual([]);
    expect(h.logger.logged("info", "server wipe date recorded")).toEqual([
      { serverId: "a", wipeTime: 1_000 },
    ]);
    // Only the pass asked for the device.
    expect(h.clientFor("a").getEntityInfo).toHaveBeenCalledOnce();
  });

  it("a changed wipe date removes only the devices not found, keeps the others, and never asks for a camera", async () => {
    const h = await checkCore(
      {
        server: { wipeTime: 1_000 },
        entities: [
          makeEntity("a", 1, { label: "Front door" }),
          makeEntity("a", 2, { entityType: "storageMonitor" }),
          makeEntity("a", -5, { entityType: "camera", identifier: "CAM1" }),
        ],
      },
      {
        wipeTime: () => 2_000,
        answer: async (id) => (id === 1 ? Promise.reject(notFound(id)) : exists(id)),
      },
    );
    await h.core.connectServer("a");
    await settle();

    expect(h.core.listEntities("a").map((e) => e.entityId)).toEqual([2, -5]);
    expect(h.cleared).toEqual([
      {
        serverId: "a",
        serverName: "Server a",
        cause: "wiped",
        devices: [{ entityId: 1, entityType: "switch", label: "Front door" }],
      },
    ]);
    expect(h.removed).toEqual([{ serverId: "a", entityId: 1, cause: "wiped" }]);
    expect(h.store.getServer("a")?.wipeTime).toBe(2_000);
    const asked = h.clientFor("a").getEntityInfo.mock.calls.map(([id]) => id);
    expect(asked).not.toContain(-5);
    expect(h.logger.logged("info", "device check done")).toEqual([
      { serverId: "a", cause: "wiped", checked: 2, removed: 1, failed: 0 },
    ]);
  });

  it("another error keeps the device, the old wipe date and the check owed; the next connect completes it", async () => {
    let flaky = true;
    const h = await checkCore(
      { server: { wipeTime: 1_000 }, entities: [makeEntity("a", 1), makeEntity("a", 2)] },
      {
        wipeTime: () => 2_000,
        answer: async (id) => {
          if (id === 1) throw notFound(id);
          if (flaky) throw new ConnectionError("timed out");
          return exists(id);
        },
      },
    );
    await h.core.connectServer("a");
    await settle();

    expect(h.core.listEntities("a").map((e) => e.entityId)).toEqual([2]);
    expect(h.store.getServer("a")?.wipeTime).toBe(1_000);
    expect(h.cleared.map((c) => c.devices.map((d) => d.entityId))).toEqual([[1]]);
    expect(h.logger.logged("info", "device check incomplete: owed at the next connect")).toEqual([
      { serverId: "a", cause: "wiped", checked: 2, removed: 1, failed: 1 },
    ]);

    flaky = false;
    await h.clientFor("a").simulateAutoReconnect();
    await settle();

    expect(h.core.listEntities("a").map((e) => e.entityId)).toEqual([2]);
    expect(h.store.getServer("a")?.wipeTime).toBe(2_000);
    // Nothing more was removed, so nothing more is named.
    expect(h.cleared).toHaveLength(1);
  });

  it("a re-pair's check cut short by another error stays owed", async () => {
    const h = await checkCore(
      { entities: [makeEntity("a", 1)] },
      { answer: async () => Promise.reject(new ConnectionError("timed out")) },
    );
    await h.core.connectServer("a");
    await h.repair();

    expect(h.core.listEntities("a")).toHaveLength(1);
    expect(h.store.getServer("a")?.deviceCheckPending).toBe(true);
    expect(h.cleared).toEqual([]);
  });

  it("a check overtaken by a new socket is abandoned, owed, and runs again after that socket's pass", async () => {
    let hold: ReturnType<typeof deferred<EntityInfo>> | undefined;
    const h = await checkCore(
      { entities: [makeEntity("a", 1), makeEntity("a", 2)] },
      {
        answer: async (id) => {
          if (hold && id === 1) return hold.promise;
          if (id === 2) throw notFound(id);
          return exists(id);
        },
      },
    );
    await h.core.connectServer("a");
    const client = h.clientFor("a");
    const held = deferred<EntityInfo>();
    hold = held;
    await h.repair();
    // The check is waiting on device 1; a new socket opens meanwhile.
    expect(h.logger.logged("info", "device check started")).toHaveLength(1);
    hold = undefined;
    client.emit("disconnected", { code: 1006, reason: "" });
    client.connected = true;
    client.emit("connected");
    held.resolve({ entityId: 1, type: "switch", value: false, items: [] });
    await settle();

    expect(h.logger.logged("info", "device check abandoned")).toEqual([
      expect.objectContaining({ serverId: "a", why: "new connection" }),
    ]);
    expect(h.logger.logged("info", "device check started")).toHaveLength(2);
    expect(h.core.listEntities("a").map((e) => e.entityId)).toEqual([1]);
    expect(h.cleared.map((c) => c.cause)).toEqual(["repaired"]);
    expect(h.store.getServer("a")?.deviceCheckPending).toBeUndefined();
  });

  it("a device not found on a plain reconnect (a raid) is never removed", async () => {
    const h = await checkCore(
      { server: { wipeTime: 1_000 }, entities: [makeEntity("a", 1)] },
      { wipeTime: () => 1_000, answer: async (id) => Promise.reject(notFound(id)) },
    );
    await h.core.connectServer("a");
    await h.clientFor("a").simulateAutoReconnect();
    await settle();

    expect(h.core.listEntities("a")).toHaveLength(1);
    expect(h.removed).toEqual([]);
    expect(h.cleared).toEqual([]);
    expect(h.logger.logged("info", "device check started")).toEqual([]);
  });

  it("a server that sends no wipe date (0) compares nothing and keeps the stored one", async () => {
    const h = await checkCore(
      { server: { wipeTime: 1_000 }, entities: [makeEntity("a", 1)] },
      { wipeTime: () => 0, answer: async (id) => Promise.reject(notFound(id)) },
    );
    await h.core.connectServer("a");
    await settle();

    expect(h.core.listEntities("a")).toHaveLength(1);
    expect(h.store.getServer("a")?.wipeTime).toBe(1_000);
  });

  it("a re-pair's check stores the wipe date once it completes", async () => {
    const h = await checkCore({ entities: [makeEntity("a", 1)] }, { wipeTime: () => 3_000 });
    await h.core.connectServer("a");
    // The first date seen was stored at the connect; then a wipe and a re-pair.
    expect(h.store.getServer("a")?.wipeTime).toBe(3_000);
    await h.repair();
    expect(h.store.getServer("a")).toMatchObject({ wipeTime: 3_000 });
    expect(h.store.getServer("a")?.deviceCheckPending).toBeUndefined();
  });

  it("a getInfo that fails leaves the check owed", async () => {
    const h = await checkCore({ entities: [makeEntity("a", 1)] });
    await h.core.connectServer("a");
    h.clientFor("a").getInfo.mockRejectedValueOnce(new ConnectionError("timed out"));
    await h.repair();

    expect(h.store.getServer("a")?.deviceCheckPending).toBe(true);
    expect(h.logger.warned("device check: getInfo failed")).toBe(true);
  });

  it("a check running when the server is removed is abandoned and names nothing", async () => {
    const held = deferred<EntityInfo>();
    let holding = false;
    const h = await checkCore(
      { entities: [makeEntity("a", 1), makeEntity("a", 2)] },
      {
        answer: async (id) => {
          if (holding && id === 1) return held.promise;
          throw notFound(id);
        },
      },
    );
    await h.core.connectServer("a").catch(() => {});
    holding = true;
    await h.repair();
    const removed: unknown[] = [];
    h.core.on("serverRemoved", (e) => removed.push(e));

    await h.core.removeServer("a");
    held.resolve({ entityId: 1, type: "switch", value: false, items: [] });
    await settle();

    expect(removed).toHaveLength(1);
    expect(h.removed).toEqual([]);
    expect(h.cleared).toEqual([]);
    expect(h.logger.logged("info", "device check abandoned")).toEqual([
      expect.objectContaining({ serverId: "a", why: "server removed" }),
    ]);
  });

  it("a check running at a stop is abandoned, and stays owed", async () => {
    const held = deferred<EntityInfo>();
    let holding = false;
    const h = await checkCore(
      { entities: [makeEntity("a", 1)] },
      { answer: async (id) => (holding ? held.promise : exists(id)) },
    );
    await h.core.connectServer("a");
    holding = true;
    await h.repair();

    await h.core.stop();
    held.reject(notFound(1));
    await settle();

    expect(h.core.listEntities("a")).toHaveLength(1);
    expect(h.store.getServer("a")?.deviceCheckPending).toBe(true);
    expect(h.logger.logged("info", "device check abandoned")).toEqual([
      expect.objectContaining({ serverId: "a", why: "Conduit stopped" }),
    ]);
  });
});
