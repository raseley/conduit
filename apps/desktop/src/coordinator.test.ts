import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  BotCore,
  InMemoryStateStore,
  defaultAppConfig,
  type PairedServer,
  type PushHealth,
  type ServerStatus,
  type StoredCredentials,
} from "@conduit/bot-core";
import { ConnectionError, RustPlusClient } from "@conduit/rustplus-client";
import {
  describeDiscordHealth,
  type DiscordHealth,
  type DiscordHealthParts,
} from "@conduit/discord";

import {
  Coordinator,
  DISCORD_RETRY_INITIAL_MS,
  DISCORD_RETRY_MAX_MS,
  discordRetryDelayMs,
  overallCaption,
  pushStatusRow,
  type CoordinatorTimers,
  type Logger,
} from "./coordinator.js";
import type { StatusSnapshot } from "./ipc-contract.js";
import { FakeSecretBox, type DecryptedSecret } from "./secret-box.js";
import { START_FAILED_MESSAGE, type StartFailureCause } from "./start-failure.js";
import {
  CredentialsUnreadableError,
  PersistentStateStore,
  SecureStorageUnavailableError,
  StateFileUnreadableError,
} from "./state-store.js";

/** Minimal fake bot-core: an EventEmitter with the surface the coordinator uses. */
class FakeCore extends EventEmitter {
  servers: { id: string; name: string }[] = [];
  start = vi.fn().mockResolvedValue(undefined);
  /** Whether the push listener is armed: by `startPushListener`, until `stop`. */
  armed = false;
  /** The servers with a connection: made by `connectServer`, dropped by `stop`. */
  readonly connected = new Set<string>();
  stop = vi.fn(async (): Promise<void> => {
    this.armed = false;
    this.connected.clear();
  });
  /** Wired to the test's store in `makeCoordinator`, as bot-core wipes it. */
  reset = vi.fn().mockResolvedValue(undefined);
  startPushListener = vi.fn(async (): Promise<void> => {
    this.armed = true;
  });
  connectServer = vi.fn(async (serverId: string): Promise<void> => {
    this.connected.add(serverId);
  });
  refreshCredentials = vi.fn().mockResolvedValue(undefined);
  renewCredentials = vi.fn().mockResolvedValue(undefined);
  checkAuthToken = vi.fn().mockResolvedValue("ok");
  resumeFromSleep = vi.fn((_info: { suspendedAt?: number }): void => {});
  listServers = vi.fn(() => this.servers);
  listEntities = vi.fn(() => []);
  /** What `getServerStatus` reports per server (default: offline). */
  readonly statuses = new Map<string, ServerStatus>();
  getServerStatus = vi.fn(
    (serverId: string): ServerStatus => this.statuses.get(serverId) ?? { status: "offline" },
  );
  /** Move a server to `next` and emit `serverStatusChanged`, as bot-core does. */
  setServerStatus(serverId: string, next: ServerStatus): void {
    const previous = this.getServerStatus(serverId).status;
    this.statuses.set(serverId, next);
    this.emit("serverStatusChanged", { serverId, previous, ...next });
  }
  /** The push health bot-core holds (default: stopped, as before the listener is armed). */
  pushHealth: PushHealth = { level: "stopped" };
  getPushHealth = vi.fn((): PushHealth => ({ ...this.pushHealth }));
  /** Move push to `next` and emit `pushHealthChanged`, as bot-core does. */
  setPushHealth(next: PushHealth): void {
    const previous = this.pushHealth.level;
    this.pushHealth = next;
    this.emit("pushHealthChanged", { ...next, previous });
  }
  recoverPush = vi.fn().mockResolvedValue(undefined);
  /** The stored start-on-login preference (bot-core's config). */
  startOnLogin = false;
  getConfig = vi.fn(() => ({ ...defaultAppConfig(), startOnLogin: this.startOnLogin }));
  /** Save the preference and emit `startOnLoginChanged`, as bot-core does. */
  setStartOnLogin = vi.fn(async (enabled: boolean): Promise<void> => {
    this.startOnLogin = enabled;
    this.emit("startOnLoginChanged", { enabled });
  });
}

/** A manual timer seam: timers fire only when a test fires them. */
function manualTimers() {
  const pending = new Map<number, { cb: () => void; ms: number }>();
  let next = 1;
  const timers: CoordinatorTimers = {
    setTimer: (cb, ms) => {
      const id = next++;
      pending.set(id, { cb, ms });
      return id;
    },
    clearTimer: (handle) => {
      pending.delete(handle as number);
    },
  };
  return {
    timers,
    /** Delays of the timers still armed. */
    pendingMs: (): number[] => [...pending.values()].map((t) => t.ms),
    /** Fire (and consume) every armed timer. */
    fireAll: (): void => {
      for (const [id, timer] of [...pending]) {
        pending.delete(id);
        timer.cb();
      }
    },
  };
}

function creds(steamExpiry: string): StoredCredentials {
  return {
    fcm: {
      fcm: {},
      gcm: {},
      expoPushToken: "x",
      steamAuthToken: "s",
      steamTokenExpiresAt: steamExpiry,
    },
    discordBotToken: "tok",
    steamTokenExpiresAt: steamExpiry,
  };
}

/**
 * A store as a finished wizard leaves it: the credentials, plus the Discord
 * application and server ids, without which the runtime stays idle at start.
 */
function bootstrappedStore(steamExpiry: string): InMemoryStateStore {
  return new InMemoryStateStore({
    credentials: creds(steamExpiry),
    config: { ...defaultAppConfig(), discordAppId: "app-1", discordGuildId: "guild-1" },
  });
}

/** A promise the test settles by hand. */
/** The adapter's health from `parts`, on a connected gateway with nothing wrong by default. */
function discordHealth(parts: Partial<DiscordHealthParts> = {}): DiscordHealth {
  return describeDiscordHealth({
    gateway: "ready",
    refusedChannels: [],
    lastSendFailed: false,
    editsPaused: false,
    ...parts,
  });
}

/** The hook the coordinator hands each adapter it creates. */
type HealthHook = (health: DiscordHealth) => void;

function deferred(): { promise: Promise<void>; resolve: () => void; reject: (e: Error) => void } {
  let resolve!: () => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/**
 * A fake discord adapter that is faithful where the lifecycle tests look: it
 * subscribes to bot-core as its start begins (the real one wires its domain
 * events before logging in), runs once its start has resolved, and detaches on
 * `stop()` or when the start fails.
 */
class FakeAdapter {
  /** Started and not stopped since. */
  running = false;
  /** Whether it was running each time `deleteAllPanels` was called. */
  readonly runningAtDelete: boolean[] = [];
  private readonly onEntityChanged = (): void => {};

  constructor(
    private readonly core: FakeCore,
    /** Called as the start begins; what it returns settles the start. */
    private readonly onStart: () => Promise<void> | void = () => {},
    /** The coordinator's `onHealthChanged` for this adapter. */
    private readonly onHealthChanged: HealthHook = () => {},
  ) {}

  /** Report a health, as the real adapter does each time it changes. */
  reportHealth(parts: Partial<DiscordHealthParts> = {}): void {
    this.onHealthChanged(discordHealth(parts));
  }

  start = vi.fn(async (): Promise<void> => {
    this.core.on("entityChanged", this.onEntityChanged);
    try {
      await this.onStart();
    } catch (err) {
      this.core.off("entityChanged", this.onEntityChanged);
      throw err;
    }
    this.running = true;
  });
  stop = vi.fn(async (): Promise<void> => {
    this.core.off("entityChanged", this.onEntityChanged);
    this.running = false;
  });
  deleteAllPanels = vi.fn(async (): Promise<number> => {
    this.runningAtDelete.push(this.running);
    return 0;
  });
}

function makeCoordinator(
  opts: {
    store?: InMemoryStateStore;
    core?: FakeCore;
    now?: number;
    /** Builds the adapter for each `createDiscordAdapter` call (default: one shared stub). */
    createAdapter?: (token: string, onHealthChanged: HealthHook) => unknown;
    /** Overrides the recording start-on-login seam (e.g. one that throws). */
    applyStartOnLogin?: (enabled: boolean, opts: { approve: boolean }) => void;
    /**
     * Wire the fake core's `reset` to wipe the store, as bot-core does (default).
     * Off, the fake core never touches the store.
     */
    resetWipesStore?: boolean;
    logger?: Logger;
    /** The Discord retry's random source (default: the middle of the jitter band). */
    random?: () => number;
  } = {},
) {
  const store = opts.store ?? new InMemoryStateStore();
  const core = opts.core ?? new FakeCore();
  if (opts.resetWipesStore !== false) core.reset.mockImplementation(() => store.clear());
  const adapter = {
    start: vi.fn().mockResolvedValue(undefined),
    stop: vi.fn().mockResolvedValue(undefined),
    deleteAllPanels: vi.fn().mockResolvedValue(0),
  };
  /** The hook handed to the adapter created last. */
  let lastHealthHook: HealthHook = () => {};
  const createDiscordAdapter = vi.fn((token: string, onHealthChanged: HealthHook) => {
    lastHealthHook = onHealthChanged;
    return (opts.createAdapter ?? (() => adapter))(token, onHealthChanged);
  });
  /** Report a health through the hook of the adapter created last, as that adapter would. */
  const reportHealth = (parts: Partial<DiscordHealthParts> = {}): void =>
    lastHealthHook(discordHealth(parts));
  /** Every value handed to the OS login-item seam, in order. */
  const loginItem: boolean[] = [];
  /** The `approve` handed with each of those values (Task Manager's switch). */
  const loginApproval: boolean[] = [];
  const clock = manualTimers();
  const coordinator = new Coordinator({
    applyStartOnLogin:
      opts.applyStartOnLogin ??
      ((enabled, { approve }) => {
        loginItem.push(enabled);
        loginApproval.push(approve);
      }),
    store,
    core: core as never,
    panelStore: {
      setServerPanelIds: vi.fn(),
      clearLegacyPanelIds: vi.fn(),
      setEntityWatch: vi.fn(),
    } as never,
    createDiscordAdapter: createDiscordAdapter as never,
    now: () => opts.now ?? Date.now(),
    timers: clock.timers,
    random: opts.random ?? (() => 0.5),
    ...(opts.logger ? { logger: opts.logger } : {}),
  });
  return {
    coordinator,
    store,
    core,
    adapter,
    createDiscordAdapter,
    reportHealth,
    loginItem,
    loginApproval,
    clock,
  };
}

// The Steam sign-in (companion auth token) must be renewed every 14 days:
// Facepunch refuses to refresh an expired one.
describe("Coordinator Steam sign-in renewal", () => {
  it("asks bot-core whether a renewal is needed on each refresh check", async () => {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const { coordinator, core } = makeCoordinator({ store });
    await coordinator.start();
    await vi.waitFor(() => expect(core.checkAuthToken).toHaveBeenCalled());
    await coordinator.stop();
  });

  it.each([
    ["expiring", "idle", "expires soon · sign in again"],
    ["expired", "down", "expired · sign in again"],
    ["rejected", "down", "rejected by Facepunch · sign in again"],
  ] as const)(
    "a %s notice adds a Steam sign-in row and the sign-in button",
    async (reason, level, caption) => {
      const { coordinator, core } = makeCoordinator();
      await coordinator.start();
      const snaps: StatusSnapshot[] = [];
      coordinator.onStatus((s) => snaps.push(s));
      expect(coordinator.snapshot().steamSignInNeeded).toBe(false);

      core.emit("authRenewalNeeded", { reason });

      const snap = snaps.at(-1)!;
      expect(snap.steamSignInNeeded).toBe(true);
      expect(snap.rows.find((r) => r.id === "steam")).toEqual({
        id: "steam",
        level,
        label: "Steam sign-in",
        caption,
      });
    },
  );

  it("renewSteamSignIn hands the Steam window to bot-core and clears the prompt", async () => {
    const { coordinator, core } = makeCoordinator();
    await coordinator.start();
    core.emit("authRenewalNeeded", { reason: "expired" });
    const opts = { onSteamLogin: vi.fn(async () => {}) };

    await coordinator.renewSteamSignIn(opts);

    expect(core.renewCredentials).toHaveBeenCalledWith(opts);
    expect(coordinator.snapshot().steamSignInNeeded).toBe(false);
    expect(coordinator.snapshot().rows.some((r) => r.id === "steam")).toBe(false);
  });

  it("a failed renewal keeps the prompt and rethrows", async () => {
    const { coordinator, core } = makeCoordinator();
    await coordinator.start();
    core.emit("authRenewalNeeded", { reason: "expired" });
    core.renewCredentials.mockRejectedValueOnce(new Error("cancelled"));

    await expect(coordinator.renewSteamSignIn({ onSteamLogin: async () => {} })).rejects.toThrow(
      "cancelled",
    );
    expect(coordinator.snapshot().steamSignInNeeded).toBe(true);
  });

  it("bot-core saving a new Steam token clears the prompt", async () => {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const { coordinator, core } = makeCoordinator({ store });
    await coordinator.start();
    core.emit("authRenewalNeeded", { reason: "expiring" });
    const snaps: StatusSnapshot[] = [];
    coordinator.onStatus((s) => snaps.push(s));

    core.emit("credentialsChanged", { steamTokenChanged: true, deviceChanged: false });

    expect(coordinator.snapshot().steamSignInNeeded).toBe(false);
    expect(snaps.at(-1)?.steamSignInNeeded).toBe(false);
    await coordinator.stop();
  });

  // Facepunch can answer a refresh with the same token and a later expiry.
  it("a successful refresh that keeps the same token still clears the prompt", async () => {
    const now = Date.parse("2026-06-13T00:00:00.000Z");
    const store = bootstrappedStore("2026-06-13T01:00:00.000Z");
    const core = new FakeCore();
    let answer!: () => void;
    core.refreshCredentials.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => (answer = resolve));
      core.emit("credentialsChanged", { steamTokenChanged: false, deviceChanged: false });
    });
    const { coordinator } = makeCoordinator({ store, core, now });
    await coordinator.start();
    await vi.waitFor(() => expect(core.refreshCredentials).toHaveBeenCalled());
    core.emit("authRenewalNeeded", { reason: "expiring" });
    expect(coordinator.snapshot().steamSignInNeeded).toBe(true);

    answer();

    await vi.waitFor(() => expect(coordinator.snapshot().steamSignInNeeded).toBe(false));
    await coordinator.stop();
  });

  it("a failed refresh keeps the prompt", async () => {
    const now = Date.parse("2026-06-13T00:00:00.000Z");
    const store = bootstrappedStore("2026-06-13T01:00:00.000Z");
    const core = new FakeCore();
    let fail!: () => void;
    core.refreshCredentials.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (fail = () => reject(new Error("refused")))),
    );
    const { coordinator } = makeCoordinator({ store, core, now });
    await coordinator.start();
    await vi.waitFor(() => expect(core.refreshCredentials).toHaveBeenCalled());
    core.emit("authRenewalNeeded", { reason: "expiring" });

    fail();

    await vi.waitFor(() => expect(core.checkAuthToken).toHaveBeenCalled());
    expect(coordinator.snapshot().steamSignInNeeded).toBe(true);
    await coordinator.stop();
  });

  it("a credential write that keeps the Steam token keeps the prompt", async () => {
    const { coordinator, core } = makeCoordinator();
    await coordinator.start();
    core.emit("authRenewalNeeded", { reason: "rejected" });

    // e.g. the Discord bot token was saved.
    core.emit("credentialsChanged", { steamTokenChanged: false, deviceChanged: false });

    expect(coordinator.snapshot().steamSignInNeeded).toBe(true);
  });
});

// The wizard's Done button, clicked again while it worked, ran bringOnline again:
// a second armed listener and a second adapter, so every panel and log line went
// out once per click, and a reset could leave one of those adapters behind.
describe("Coordinator bringOnline runs once", () => {
  const SERVERS = [
    { id: "srv-1", name: "Server One" },
    { id: "srv-2", name: "Server Two" },
  ];

  /**
   * A coordinator with two paired servers whose adapters are {@link FakeAdapter}s,
   * one per `createDiscordAdapter` call; `onStart[n]` settles the nth one's start.
   * `bootstrapped` stores a finished setup, so `start()` itself brings the runtime online.
   */
  function setup(opts: { bootstrapped?: boolean; onStart?: (() => Promise<void> | void)[] } = {}) {
    const store = opts.bootstrapped
      ? bootstrappedStore("2099-01-01T00:00:00.000Z")
      : new InMemoryStateStore();
    const core = new FakeCore();
    core.servers = [...SERVERS];
    const adapters: FakeAdapter[] = [];
    const made = makeCoordinator({
      store,
      core,
      createAdapter: (_token, onHealthChanged) => {
        const adapter = new FakeAdapter(core, opts.onStart?.[adapters.length], onHealthChanged);
        adapters.push(adapter);
        return adapter;
      },
    });
    return { ...made, adapters };
  }

  /** Nothing the runtime makes is left: no adapter, no listener, no connection. */
  function expectNothingRunning(core: FakeCore, adapters: FakeAdapter[]): void {
    expect(adapters.map((a) => a.running)).toEqual(adapters.map(() => false));
    expect(core.listenerCount("entityChanged")).toBe(0);
    expect(core.armed).toBe(false);
    expect([...core.connected]).toEqual([]);
  }

  it("two overlapping calls create one adapter, arm the listener once and connect each server once", async () => {
    const began = deferred();
    const ready = deferred();
    const { coordinator, core, adapters, createDiscordAdapter } = setup({
      onStart: [
        () => {
          began.resolve();
          return ready.promise;
        },
      ],
    });
    await coordinator.start(); // not bootstrapped: idle, as when the wizard runs

    const first = coordinator.bringOnline("tok");
    await began.promise; // the first run is waiting for Discord's ready
    const second = coordinator.bringOnline("tok");
    const third = coordinator.bringOnline("tok");
    ready.resolve();
    await Promise.all([first, second, third]);

    expect(createDiscordAdapter).toHaveBeenCalledTimes(1);
    expect(adapters[0]!.start).toHaveBeenCalledTimes(1);
    expect(core.startPushListener).toHaveBeenCalledTimes(1);
    expect(core.connectServer.mock.calls).toEqual([["srv-1"], ["srv-2"]]);
    expect(core.listenerCount("entityChanged")).toBe(1);
    expect(coordinator.snapshot().rows.find((r) => r.id === "discord")?.level).toBe("online");
    await coordinator.stop();
  });

  it("a call made in the same turn as the first joins it too", async () => {
    const { coordinator, core, createDiscordAdapter } = setup();
    await coordinator.start();

    await Promise.all([coordinator.bringOnline("tok"), coordinator.bringOnline("tok")]);

    expect(createDiscordAdapter).toHaveBeenCalledTimes(1);
    expect(core.startPushListener).toHaveBeenCalledTimes(1);
    expect(core.connectServer).toHaveBeenCalledTimes(SERVERS.length);
    await coordinator.stop();
  });

  it("a call once the runtime is online creates nothing", async () => {
    // Bootstrapped, so start() brings the runtime online by the same path.
    const { coordinator, core, adapters, createDiscordAdapter } = setup({ bootstrapped: true });
    await coordinator.start();
    expect(adapters[0]!.running).toBe(true);

    await coordinator.bringOnline("tok");

    expect(createDiscordAdapter).toHaveBeenCalledTimes(1);
    expect(adapters[0]!.stop).not.toHaveBeenCalled();
    expect(core.startPushListener).toHaveBeenCalledTimes(1);
    expect(core.connectServer).toHaveBeenCalledTimes(SERVERS.length);
    await coordinator.stop();
  });

  it("a call while start() is bringing the runtime online joins that run", async () => {
    const began = deferred();
    const ready = deferred();
    const { coordinator, core, createDiscordAdapter } = setup({
      bootstrapped: true,
      onStart: [
        () => {
          began.resolve();
          return ready.promise;
        },
      ],
    });

    const starting = coordinator.start();
    await began.promise;
    const finish = coordinator.bringOnline("tok");
    ready.resolve();
    await Promise.all([starting, finish]);

    expect(createDiscordAdapter).toHaveBeenCalledTimes(1);
    expect(core.startPushListener).toHaveBeenCalledTimes(1);
    expect(core.connectServer).toHaveBeenCalledTimes(SERVERS.length);
    await coordinator.stop();
  });

  it("stops an adapter held from a failed start before it creates the next", async () => {
    const { coordinator, core, adapters, createDiscordAdapter } = setup({
      onStart: [() => Promise.reject(new Error("login refused"))],
    });
    await coordinator.start();

    await coordinator.bringOnline("tok");
    // The failed start left the runtime not online, so the next call tries again.
    expect(coordinator.snapshot().rows.find((r) => r.id === "discord")?.level).toBe("down");
    expect(core.listenerCount("entityChanged")).toBe(0);
    await coordinator.bringOnline("tok");

    expect(createDiscordAdapter).toHaveBeenCalledTimes(2);
    expect(adapters[0]!.stop).toHaveBeenCalledTimes(1);
    expect(adapters[0]!.stop.mock.invocationCallOrder[0]!).toBeLessThan(
      createDiscordAdapter.mock.invocationCallOrder[1]!,
    );
    expect(adapters.map((a) => a.running)).toEqual([false, true]);
    expect(core.listenerCount("entityChanged")).toBe(1);
    expect(coordinator.snapshot().rows.find((r) => r.id === "discord")?.level).toBe("online");
    // The listener, already armed, is asked for again (bot-core keeps it), and
    // the servers, already connected, likewise (connectServer is idempotent).
    expect(core.armed).toBe(true);
    await coordinator.stop();
  });

  it("a failed stop of the adapter held does not keep the next from starting", async () => {
    const { coordinator, adapters } = setup({
      onStart: [() => Promise.reject(new Error("login refused"))],
    });
    await coordinator.start();
    await coordinator.bringOnline("tok");
    adapters[0]!.stop.mockRejectedValueOnce(new Error("destroy failed"));

    await coordinator.bringOnline("tok");

    expect(adapters[0]!.stop).toHaveBeenCalledTimes(1);
    expect(adapters).toHaveLength(2);
    expect(adapters[1]!.running).toBe(true);
    await coordinator.stop();
  });

  // Where the run is when the stop or reset arrives: each step it waits on.
  const STEPS = [
    "arming the push listener",
    "starting the adapter",
    "connecting a server",
  ] as const;

  /** A not-yet-online coordinator whose bringOnline run is held at `step`. */
  async function heldAt(step: (typeof STEPS)[number]) {
    const began = deferred();
    const release = deferred();
    const hold = async (): Promise<void> => {
      began.resolve();
      await release.promise;
    };
    const made = setup({ onStart: step === "starting the adapter" ? [hold] : [] });
    const { core } = made;
    if (step === "arming the push listener") {
      core.startPushListener.mockImplementationOnce(async () => {
        await hold();
        core.armed = true;
      });
    }
    if (step === "connecting a server") {
      core.connectServer.mockImplementationOnce(async (serverId: string) => {
        await hold();
        core.connected.add(serverId);
      });
    }
    await made.coordinator.start();
    const run = made.coordinator.bringOnline("tok");
    await began.promise;
    return { ...made, run, release };
  }

  it.each(STEPS)("a stop() while the run is %s leaves nothing running", async (step) => {
    const { coordinator, core, adapters, createDiscordAdapter, run, release } = await heldAt(step);

    const stopped = coordinator.stop();
    release.resolve();
    await Promise.all([run, stopped]);

    expectNothingRunning(core, adapters);
    // The run made nothing more once the stop was asked for.
    const stopOrder = core.stop.mock.invocationCallOrder[0]!;
    for (const order of [
      ...createDiscordAdapter.mock.invocationCallOrder,
      ...adapters.flatMap((a) => a.start.mock.invocationCallOrder),
      ...core.connectServer.mock.invocationCallOrder,
    ]) {
      expect(order).toBeLessThan(stopOrder);
    }
    if (step === "arming the push listener") expect(createDiscordAdapter).not.toHaveBeenCalled();
    if (step === "starting the adapter") expect(core.connectServer).not.toHaveBeenCalled();
    if (step === "connecting a server") {
      expect(core.connectServer.mock.calls).toEqual([["srv-1"]]);
    }
  });

  // The tray's Quit exits the process once the stop resolves. A stop queued
  // behind a run waiting on Discord's ready (up to 30 s) or on a game server
  // that never answers kept Quit from quitting until that step ended.
  it.each(STEPS)("a quit while the run is %s waits only for the grace period", async (step) => {
    vi.useFakeTimers();
    try {
      const { coordinator, core, adapters, run, release } = await heldAt(step);
      let resolved = false;
      const quitting = coordinator.stopForQuit(3_000).then(() => {
        resolved = true;
      });

      await vi.advanceTimersByTimeAsync(2_999);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await quitting;

      // The run is still on its step, and nothing was torn down around it.
      expect(core.stop).not.toHaveBeenCalled();
      expect(adapters.flatMap((a) => a.stop.mock.calls)).toEqual([]);

      // Had the process lived on: the stop is still queued behind the run, and
      // takes down what the run made once its step ends.
      release.resolve();
      await run;
      await vi.waitFor(() => expect(core.stop).toHaveBeenCalledTimes(1));
      expectNothingRunning(core, adapters);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a quit with nothing in its way stops the runtime without waiting out the grace", async () => {
    vi.useFakeTimers();
    try {
      const { coordinator, core, adapters } = setup({ bootstrapped: true });
      await coordinator.start();
      expect(adapters[0]!.running).toBe(true);

      // No timer is advanced: the stop itself settles the quit.
      await coordinator.stopForQuit(3_000);

      expect(core.stop).toHaveBeenCalledTimes(1);
      expectNothingRunning(core, adapters);
      // The grace timer is not left running.
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a quit whose stop fails rejects at once, as stop() does", async () => {
    vi.useFakeTimers();
    try {
      const { coordinator, core } = setup({ bootstrapped: true });
      await coordinator.start();
      core.stop.mockRejectedValueOnce(new Error("disconnect failed"));

      await expect(coordinator.stopForQuit(3_000)).rejects.toThrow("disconnect failed");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(STEPS)("a resetAll() while the run is %s leaves nothing running", async (step) => {
    const { coordinator, core, adapters, store, run, release } = await heldAt(step);
    await store.setCredentials(creds("2099-01-01T00:00:00.000Z"));

    const reset = coordinator.resetAll();
    release.resolve();
    await Promise.all([run, reset]);

    expectNothingRunning(core, adapters);
    expect(core.reset).toHaveBeenCalledTimes(1);
    expect(await store.getCredentials()).toBeUndefined();
    // The panels were deleted through an adapter whose start had finished,
    // never one still logging in.
    expect(adapters.flatMap((a) => a.runningAtDelete)).toEqual(adapters.map(() => true));
    expect(coordinator.snapshot().rows.find((r) => r.id === "discord")?.level).toBe("down");
  });

  it("a reset that fails after stopping the adapter still lets the next call bring it up", async () => {
    const { coordinator, core, adapters, createDiscordAdapter } = setup({ bootstrapped: true });
    await coordinator.start();
    await coordinator.bringOnline("tok"); // online already: creates nothing
    expect(createDiscordAdapter).toHaveBeenCalledTimes(1);
    core.stop.mockRejectedValueOnce(new Error("disconnect failed"));

    await expect(coordinator.resetAll()).rejects.toThrow("disconnect failed");
    await coordinator.bringOnline("tok");

    expect(createDiscordAdapter).toHaveBeenCalledTimes(2);
    expect(adapters.map((a) => a.running)).toEqual([false, true]);
    await coordinator.stop();
  });

  it("a bringOnline asked for while a reset is in flight is dropped", async () => {
    const { coordinator, core, adapters, store, createDiscordAdapter } = setup({
      bootstrapped: true,
    });
    await coordinator.start();
    const wiping = deferred();
    const wipe = deferred();
    core.reset.mockImplementationOnce(async () => {
      wiping.resolve();
      await wipe.promise;
      await store.clear();
    });

    const reset = coordinator.resetAll();
    await wiping.promise;
    // Its bot token was read before the wipe.
    const late = coordinator.bringOnline("tok");
    wipe.resolve();
    await Promise.all([reset, late]);

    expect(createDiscordAdapter).toHaveBeenCalledTimes(1);
    expect(core.startPushListener).toHaveBeenCalledTimes(1);
    expectNothingRunning(core, adapters);
  });

  it.each(["stop", "resetAll"] as const)(
    "after a %s() the next call brings the runtime online again",
    async (teardown) => {
      const { coordinator, core, adapters, createDiscordAdapter } = setup({ bootstrapped: true });
      await coordinator.start();
      await coordinator.bringOnline("tok"); // online already: creates nothing
      expect(createDiscordAdapter).toHaveBeenCalledTimes(1);

      await coordinator[teardown]();
      expectNothingRunning(core, adapters);
      await coordinator.bringOnline("tok-2");

      expect(createDiscordAdapter).toHaveBeenCalledTimes(2);
      expect(createDiscordAdapter).toHaveBeenLastCalledWith("tok-2", expect.any(Function));
      expect(adapters.map((a) => a.running)).toEqual([false, true]);
      expect(core.listenerCount("entityChanged")).toBe(1);
      expect(core.armed).toBe(true);
      expect([...core.connected]).toEqual(["srv-1", "srv-2"]);
      expect(coordinator.snapshot().rows.find((r) => r.id === "discord")?.level).toBe("online");
      await coordinator.stop();
    },
  );
});

// After a sleep every connection is suspect; the coordinator has them all
// reconnected at once instead of waiting for each to notice.
describe("Coordinator wake from sleep", () => {
  it("hands the wake, with when the sleep began on its clock, to bot-core", async () => {
    const { coordinator, core } = makeCoordinator({ now: 1_700_000_000_000 });
    await coordinator.start();

    coordinator.onSuspend();
    coordinator.onResume();

    expect(core.resumeFromSleep).toHaveBeenCalledTimes(1);
    expect(core.resumeFromSleep).toHaveBeenCalledWith({ suspendedAt: 1_700_000_000_000 });
  });

  it("passes on a wake whose sleep it never saw start", async () => {
    const { coordinator, core } = makeCoordinator();
    await coordinator.start();

    coordinator.onResume();

    expect(core.resumeFromSleep).toHaveBeenCalledWith({});
  });

  it("uses each suspend time once: a second wake without a new suspend has none", async () => {
    const { coordinator, core } = makeCoordinator({ now: 1_700_000_000_000 });
    await coordinator.start();

    coordinator.onSuspend();
    coordinator.onResume();
    coordinator.onResume();

    expect(core.resumeFromSleep.mock.calls).toEqual([[{ suspendedAt: 1_700_000_000_000 }], [{}]]);
  });

  it("logs a failed reconnect instead of throwing into the power event", async () => {
    const warnings: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: (_obj, msg) => warnings.push(msg ?? ""),
      error: () => {},
    };
    const { coordinator, core } = makeCoordinator({ logger });
    await coordinator.start();
    core.resumeFromSleep.mockImplementationOnce(() => {
      throw new Error("boom");
    });

    expect(() => coordinator.onResume()).not.toThrow();
    expect(warnings).toContain("coordinator: reconnect on resume failed");
  });
});

// A wake is acted on at once, never as a turn on the lifecycle queue: a run that
// is coming online may be waiting on a socket the sleep killed, and a wake queued
// behind it would wait for the connection it is there to restart. What makes
// that safe is in bot-core and the client (a wake reconnects only what is live),
// so these run the real ones, over sockets the test opens by hand.
describe("Coordinator wake from sleep beside the lifecycle queue (real bot-core and client)", () => {
  /** A game server socket: handshaking until the test opens it. */
  class TestSocket extends EventEmitter {
    binaryType = "nodebuffer";
    isOpen = false;
    /** Closed or aborted by the client. */
    ended = false;
    /** When false, `close()` emits nothing, as on a line that has gone dead. */
    answersClose = true;
    send(_bytes: Uint8Array, cb?: (err?: Error) => void): void {
      cb?.();
    }
    open(): void {
      this.isOpen = true;
      this.emit("open");
    }
    close(): void {
      this.ended = true;
      if (this.answersClose) this.emit("close", 1000, Buffer.from(""));
    }
    /** As `ws`: aborting a handshake raises an 'error' first; then the 'close'. */
    terminate(): void {
      this.ended = true;
      if (!this.isOpen) this.emit("error", new Error("closed before the connection opened"));
      this.emit("close", 1006, Buffer.from(""));
    }
  }

  /** The fcm service as bot-core uses it here: a listener that is on or off. */
  class WakeFcm extends EventEmitter {
    listening = false;
    startListening = vi.fn(async (): Promise<void> => {
      this.listening = true;
    });
    stopListening = vi.fn(async (): Promise<void> => {
      this.listening = false;
    });
    reconnectNow = vi.fn((): void => {});
  }

  function pairedServer(id: string): PairedServer {
    return {
      id,
      name: `Server ${id}`,
      desc: "",
      playerId: "76561198000000000",
      playerToken: "12345",
      addedAt: "2026-06-01T00:00:00.000Z",
    };
  }

  /**
   * A bootstrapped coordinator over a real BotCore with two paired servers.
   * Every socket a client dials is recorded in `sockets`, handshaking until the
   * test opens it.
   */
  function setup() {
    vi.useFakeTimers();
    const store = new InMemoryStateStore({
      credentials: creds("2099-01-01T00:00:00.000Z"),
      config: { ...defaultAppConfig(), discordAppId: "app-1", discordGuildId: "guild-1" },
      servers: [pairedServer("srv-1"), pairedServer("srv-2")],
    });
    const fcm = new WakeFcm();
    const sockets: TestSocket[] = [];
    const core = new BotCore(store, fcm as never, {
      clientFactory: (options) =>
        new RustPlusClient({
          ...options,
          heartbeat: false,
          reconnect: { jitter: 0 },
          webSocketFactory: () => {
            const socket = new TestSocket();
            sockets.push(socket);
            return socket as never;
          },
        }),
    });
    const adapters: FakeAdapter[] = [];
    /** Set to hold the next adapter's start open. */
    const hold: { adapterStart?: Promise<void> } = {};
    const createDiscordAdapter = vi.fn(() => {
      const held = hold.adapterStart;
      const adapter = new FakeAdapter(core as never, () => held);
      adapters.push(adapter);
      return adapter;
    });
    const coordinator = new Coordinator({
      store,
      core,
      panelStore: {
        setServerPanelIds: vi.fn(),
        clearLegacyPanelIds: vi.fn(),
        setEntityWatch: vi.fn(),
      } as never,
      createDiscordAdapter: createDiscordAdapter as never,
    });
    const live = (): TestSocket[] => sockets.filter((s) => !s.ended);
    /** Everything a wake could wrongly have started, as counts. */
    const made = () => ({
      dialled: sockets.length,
      live: live().length,
      listenerStarts: fcm.startListening.mock.calls.length,
      listening: fcm.listening,
      adapters: createDiscordAdapter.mock.calls.length,
      adaptersRunning: adapters.filter((a) => a.running).length,
    });
    return { coordinator, core, store, fcm, sockets, adapters, hold, live, made };
  }

  /** Let queued promise work and due timers run. */
  function settle(): Promise<unknown> {
    return vi.advanceTimersByTimeAsync(5);
  }

  /** Start the coordinator and answer both servers' handshakes: fully online. */
  async function online() {
    const h = setup();
    const starting = h.coordinator.start();
    await settle();
    h.sockets[0]!.open();
    await settle();
    h.sockets[1]!.open();
    await starting;
    expect(h.made()).toEqual({
      dialled: 2,
      live: 2,
      listenerStarts: 1,
      listening: true,
      adapters: 1,
      adaptersRunning: 1,
    });
    return h;
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("before start(): does nothing and does not throw", async () => {
    const h = setup();

    expect(() => h.coordinator.onResume()).not.toThrow();
    await settle();

    expect(h.made()).toEqual({
      dialled: 0,
      live: 0,
      listenerStarts: 0,
      listening: false,
      adapters: 0,
      adaptersRunning: 0,
    });
  });

  it("online: reconnects every server and the push listener, at once", async () => {
    const h = await online();

    h.coordinator.onResume();

    // Synchronously: both lines dropped, the push listener told to reconnect.
    expect(h.sockets.slice(0, 2).map((s) => s.ended)).toEqual([true, true]);
    expect(h.fcm.reconnectNow).toHaveBeenCalledTimes(1);
    await settle();
    expect(h.sockets).toHaveLength(4);
    h.sockets[2]!.open();
    h.sockets[3]!.open();
    await settle();
    expect(h.core.getServerStatus("srv-1").status).toBe("connected");
    expect(h.core.getServerStatus("srv-2").status).toBe("connected");
    // Nothing else was made: the same listener, the same adapter.
    expect(h.made()).toMatchObject({ listenerStarts: 1, adapters: 1, adaptersRunning: 1 });
    await h.coordinator.stop();
  });

  it("while bringOnline is arming the push listener: touches nothing, and the run carries on", async () => {
    const h = setup();
    const arming = deferred();
    h.fcm.startListening.mockImplementationOnce(async () => {
      await arming.promise;
      h.fcm.listening = true;
    });
    const starting = h.coordinator.start();
    await settle();
    expect(h.fcm.startListening).toHaveBeenCalledTimes(1);

    expect(() => h.coordinator.onResume()).not.toThrow();

    // Not armed yet, so not reconnected; no client exists yet either.
    expect(h.fcm.reconnectNow).not.toHaveBeenCalled();
    expect(h.sockets).toHaveLength(0);
    arming.resolve();
    await settle();
    h.sockets[0]!.open();
    await settle();
    h.sockets[1]!.open();
    await starting;
    expect(h.made()).toEqual({
      dialled: 2,
      live: 2,
      listenerStarts: 1,
      listening: true,
      adapters: 1,
      adaptersRunning: 1,
    });
    await h.coordinator.stop();
  });

  it("while bringOnline is starting the adapter: reconnects the armed listener only", async () => {
    const h = setup();
    const ready = deferred();
    h.hold.adapterStart = ready.promise;
    const starting = h.coordinator.start();
    await settle();
    expect(h.adapters).toHaveLength(1);

    h.coordinator.onResume();

    expect(h.fcm.reconnectNow).toHaveBeenCalledTimes(1);
    expect(h.sockets).toHaveLength(0);
    expect(h.adapters).toHaveLength(1);
    ready.resolve();
    await settle();
    h.sockets[0]!.open();
    await settle();
    h.sockets[1]!.open();
    await starting;
    expect(h.made()).toMatchObject({ dialled: 2, live: 2, listenerStarts: 1, adapters: 1 });
    await h.coordinator.stop();
  });

  // The case the wake is not queued for: the run waits on a handshake that
  // began before the sleep, and the wake is what restarts it.
  it("while bringOnline waits on a server's handshake: restarts that handshake, and the run finishes", async () => {
    const h = setup();
    let started = false;
    const starting = h.coordinator.start().then(() => (started = true));
    await settle();
    expect(h.sockets).toHaveLength(1); // srv-1, handshaking; the run waits on it

    h.coordinator.onResume();

    // Acted on at once, with the run still in flight.
    expect(h.sockets[0]!.ended).toBe(true);
    expect(h.sockets).toHaveLength(2);
    expect(h.fcm.reconnectNow).toHaveBeenCalledTimes(1);
    expect(started).toBe(false);

    // The same run settles with the new socket and goes on to the next server.
    h.sockets[1]!.open();
    await settle();
    expect(h.sockets).toHaveLength(3);
    h.sockets[2]!.open();
    await starting;
    expect(h.core.getServerStatus("srv-1").status).toBe("connected");
    expect(h.core.getServerStatus("srv-2").status).toBe("connected");
    expect(h.made()).toEqual({
      dialled: 3,
      live: 2,
      listenerStarts: 1,
      listening: true,
      adapters: 1,
      adaptersRunning: 1,
    });
    await h.coordinator.stop();
  });

  it("a stop() asked for after a wake during bringOnline still leaves nothing running", async () => {
    const h = setup();
    const starting = h.coordinator.start();
    await settle();
    h.coordinator.onResume();
    expect(h.sockets).toHaveLength(2);

    const stopping = h.coordinator.stop();
    // The run is still waiting on the restarted handshake; let it fail.
    await vi.advanceTimersByTimeAsync(15_000);
    await Promise.all([starting, stopping]);
    await vi.advanceTimersByTimeAsync(120_000);

    expect(h.made()).toMatchObject({ live: 0, listening: false, adaptersRunning: 0 });
    expect(h.sockets).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("after stop(): does nothing and brings nothing back", async () => {
    const h = await online();
    await h.coordinator.stop();
    await vi.advanceTimersByTimeAsync(2_000);
    const before = h.made();
    expect(before).toMatchObject({ live: 0, listening: false, adaptersRunning: 0 });

    expect(() => h.coordinator.onResume()).not.toThrow();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(h.made()).toEqual(before);
    expect(h.fcm.reconnectNow).not.toHaveBeenCalled();
    expect(h.core.isServerConnected("srv-1")).toBe(false);
    expect(h.core.getServerStatus("srv-1")).toEqual({ status: "offline" });
    // Nothing is scheduled either: no reconnect, no handshake limit, no grace.
    expect(vi.getTimerCount()).toBe(0);
  });

  it("during a stop(), before bot-core is stopped: what it reconnects is taken down by that stop", async () => {
    const h = await online();
    const adapterStopped = deferred();
    h.adapters[0]!.stop.mockImplementationOnce(() => adapterStopped.promise);
    const stopping = h.coordinator.stop();
    await settle();

    expect(() => h.coordinator.onResume()).not.toThrow();
    await settle();
    // The clients were still live, so they redialled.
    expect(h.sockets).toHaveLength(4);

    adapterStopped.resolve();
    await stopping;
    await vi.advanceTimersByTimeAsync(120_000);

    expect(h.made()).toMatchObject({ dialled: 4, live: 0, listening: false });
    expect(h.core.getServerStatus("srv-1")).toEqual({ status: "offline" });
    expect(h.core.getServerStatus("srv-2")).toEqual({ status: "offline" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("during a stop(), while bot-core waits for a socket to close: reconnects no server", async () => {
    const h = await online();
    // srv-1's line is dead: its close is never answered, so the stop waits.
    h.sockets[0]!.answersClose = false;
    let stopped = false;
    const stopping = h.coordinator.stop().then(() => (stopped = true));
    await settle();
    expect(stopped).toBe(false);
    const before = h.made();

    expect(() => h.coordinator.onResume()).not.toThrow();
    await settle();

    // bot-core forgot its clients before it waited: none is redialled. (The
    // push listener, stopped after the sockets, may still be told to reconnect
    // here; that stop then closes it.)
    expect(h.made()).toEqual(before);
    await vi.advanceTimersByTimeAsync(1_000);
    await stopping;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(h.made()).toMatchObject({
      dialled: 2,
      live: 0,
      listenerStarts: 1,
      listening: false,
      adaptersRunning: 0,
    });
    expect(h.core.getServerStatus("srv-1")).toEqual({ status: "offline" });
    expect(h.core.getServerStatus("srv-2")).toEqual({ status: "offline" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("during a resetAll(): what it reconnects is taken down and the state is wiped", async () => {
    const h = await online();
    const panelsDeleted = deferred();
    h.adapters[0]!.deleteAllPanels.mockImplementationOnce(async () => {
      await panelsDeleted.promise;
      return 0;
    });
    const resetting = h.coordinator.resetAll();
    await settle();

    expect(() => h.coordinator.onResume()).not.toThrow();
    await settle();
    expect(h.sockets).toHaveLength(4);

    panelsDeleted.resolve();
    await resetting;
    await vi.advanceTimersByTimeAsync(120_000);

    expect(h.made()).toEqual({
      dialled: 4,
      live: 0,
      listenerStarts: 1,
      listening: false,
      adapters: 1,
      adaptersRunning: 0,
    });
    expect(await h.store.getCredentials()).toBeUndefined();
    expect(h.core.listServers()).toEqual([]);
  });

  it("after resetAll(): does nothing and brings nothing back", async () => {
    const h = await online();
    await h.coordinator.resetAll();
    await vi.advanceTimersByTimeAsync(2_000);
    const before = h.made();
    expect(before).toMatchObject({ live: 0, listening: false, adaptersRunning: 0 });

    expect(() => h.coordinator.onResume()).not.toThrow();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(h.made()).toEqual(before);
    expect(h.fcm.reconnectNow).not.toHaveBeenCalled();
    expect(await h.store.getCredentials()).toBeUndefined();
    expect(await h.coordinator.isBootstrapped()).toBe(false);
    await h.coordinator.stop();
  });
});

describe("Coordinator", () => {
  it("stays idle when not bootstrapped (no credentials)", async () => {
    const { coordinator, createDiscordAdapter, core } = makeCoordinator();
    await coordinator.start();
    expect(core.start).toHaveBeenCalled();
    expect(core.startPushListener).not.toHaveBeenCalled();
    expect(createDiscordAdapter).not.toHaveBeenCalled();
  });

  // Credentials alone are not a finished setup: without the Discord application
  // and server ids the wizard reopens, and its finish must be what brings the
  // runtime online. An adapter started at launch would make that finish a no-op.
  it.each([
    ["no Discord application id", { discordGuildId: "guild-1" }],
    ["no Discord server id", { discordAppId: "app-1" }],
  ])("stays idle at start with credentials but %s", async (_missing, ids) => {
    const store = new InMemoryStateStore({
      credentials: creds("2099-01-01T00:00:00.000Z"),
      config: { ...defaultAppConfig(), ...ids },
    });
    const core = new FakeCore();
    core.servers = [{ id: "srv-1", name: "Server One" }];
    const { coordinator, createDiscordAdapter } = makeCoordinator({ store, core });

    await coordinator.start();

    expect(await coordinator.isBootstrapped()).toBe(false);
    expect(core.startPushListener).not.toHaveBeenCalled();
    expect(core.connectServer).not.toHaveBeenCalled();
    expect(createDiscordAdapter).not.toHaveBeenCalled();
    expect(coordinator.snapshot().rows.find((r) => r.id === "discord")?.level).toBe("down");
  });

  it("the wizard's finish brings a runtime left idle by an incomplete setup online", async () => {
    const store = new InMemoryStateStore({ credentials: creds("2099-01-01T00:00:00.000Z") });
    const core = new FakeCore();
    core.servers = [{ id: "srv-1", name: "Server One" }];
    const { coordinator, createDiscordAdapter, adapter } = makeCoordinator({ store, core });
    await coordinator.start();
    expect(createDiscordAdapter).not.toHaveBeenCalled();

    // The wizard saves the ids, then its finish asks for the runtime.
    await store.setConfig({
      ...store.getConfig(),
      discordAppId: "app-1",
      discordGuildId: "guild-1",
    });
    await coordinator.bringOnline("tok");

    expect(createDiscordAdapter).toHaveBeenCalledTimes(1);
    expect(adapter.start).toHaveBeenCalledTimes(1);
    expect(core.startPushListener).toHaveBeenCalledTimes(1);
    expect(core.connectServer).toHaveBeenCalledWith("srv-1");
    expect(coordinator.snapshot().rows.find((r) => r.id === "discord")?.level).toBe("online");
  });

  it("brings the runtime online when bootstrapped on start()", async () => {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const core = new FakeCore();
    core.servers = [{ id: "srv-1", name: "Server One" }];
    const { coordinator, createDiscordAdapter, adapter } = makeCoordinator({
      store,
      core,
    });

    await coordinator.start();

    // bot-core arms the push listener: the coordinator never drives fcm itself.
    expect(core.startPushListener).toHaveBeenCalledTimes(1);
    expect(core.connectServer).toHaveBeenCalledWith("srv-1");
    expect(createDiscordAdapter).toHaveBeenCalledWith("tok", expect.any(Function));
    expect(adapter.start).toHaveBeenCalled();

    // The adapter must start (and subscribe) before servers connect, so it never
    // misses the connect event that flips the status panel to online.
    expect(adapter.start.mock.invocationCallOrder[0]).toBeLessThan(
      core.connectServer.mock.invocationCallOrder[0]!,
    );
  });

  // Regression (live test 2026-11-16): a server paired while the coordinator ran
  // stayed idle until the next app start, because only start() connected servers.
  it("connects a server paired while it runs", async () => {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const { coordinator, core } = makeCoordinator({ store });
    await coordinator.start();
    expect(core.connectServer).not.toHaveBeenCalled();

    core.emit("serverPaired", { id: "srv-new", name: "New Server" }, { repaired: false });
    await vi.waitFor(() => expect(core.connectServer).toHaveBeenCalledWith("srv-new"));
  });

  it("a removed server's tray row goes when bot-core reports it removed", async () => {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const core = new FakeCore();
    const old = { id: "srv-old", name: "Old Server" };
    core.servers = [old, { id: "srv-new", name: "New Server" }];
    const { coordinator } = makeCoordinator({ store, core });
    await coordinator.start();
    const snaps: StatusSnapshot[] = [];
    coordinator.onStatus((s) => snaps.push(s));
    expect(snaps.at(-1)!.rows.map((r) => r.id)).toContain("server:srv-old");

    // What bot-core's removeServer does: forget it, then report it, with no
    // status change for it.
    core.servers = [{ id: "srv-new", name: "New Server" }];
    core.emit("serverRemoved", { server: old, entities: [] });

    expect(snaps).toHaveLength(2);
    const ids = snaps.at(-1)!.rows.map((r) => r.id);
    expect(ids).not.toContain("server:srv-old");
    expect(ids).toContain("server:srv-new");
  });

  it("survives a failed connect for a newly paired server", async () => {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const core = new FakeCore();
    core.connectServer.mockRejectedValueOnce(new Error("handshake refused"));
    const { coordinator } = makeCoordinator({ store, core });
    await coordinator.start();

    core.emit("serverPaired", { id: "srv-new", name: "New Server" }, { repaired: false });
    await vi.waitFor(() => expect(core.connectServer).toHaveBeenCalledTimes(1));
    // The rejection is caught and logged; nothing escapes as an unhandled rejection.
    await new Promise((r) => setTimeout(r, 0));
  });

  it("logs a server unreachable at start-up without a stack, and an unexpected failure as it is", async () => {
    const core = new FakeCore();
    core.servers = [
      { id: "srv-1", name: "Server One" },
      { id: "srv-2", name: "Server Two" },
    ];
    const refused = Object.assign(new Error("connect ECONNREFUSED 10.0.0.1:28082"), {
      code: "ECONNREFUSED",
    });
    const unexpected = new Error("boom");
    core.connectServer
      .mockRejectedValueOnce(new ConnectionError(refused.message, { cause: refused }))
      .mockRejectedValueOnce(unexpected);
    const warnings: { obj: unknown; msg?: string }[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: (obj, msg) => warnings.push({ obj, msg }),
      error: () => {},
    };
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const { coordinator } = makeCoordinator({ store, core, logger });
    await coordinator.start();

    const logged = warnings
      .filter((w) => w.msg === "coordinator: connectServer failed; the client keeps trying")
      .map((w) => w.obj as { err: object; serverId: string });
    expect(logged.map((l) => l.serverId)).toEqual(["srv-1", "srv-2"]);
    expect({ ...logged[0]!.err }).toEqual({
      type: "ConnectionError",
      message: "connect ECONNREFUSED 10.0.0.1:28082",
      code: "ECONNREFUSED",
    });
    expect(logged[0]!.err).not.toHaveProperty("stack");
    expect(logged[1]!.err).toBe(unexpected);
  });

  it("a failed push-listener start still brings the rest online; the push row is bot-core's", async () => {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const core = new FakeCore();
    core.servers = [{ id: "srv-1", name: "Server One" }];
    core.startPushListener.mockRejectedValueOnce(new Error("unusable device ids"));
    const { coordinator, adapter } = makeCoordinator({ store, core });

    await coordinator.start();

    expect(coordinator.snapshot().rows.find((r) => r.id === "fcm")).toMatchObject({
      level: "down",
      caption: "stopped",
    });
    expect(adapter.start).toHaveBeenCalled();
    expect(core.connectServer).toHaveBeenCalledWith("srv-1");
  });

  it("arming the push listener does not turn the row green: bot-core's health does", async () => {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const core = new FakeCore();
    const { coordinator } = makeCoordinator({ store, core });
    await coordinator.start();
    const row = () => coordinator.snapshot().rows.find((r) => r.id === "fcm");

    expect(core.startPushListener).toHaveBeenCalled();
    expect(row()?.level).toBe("down"); // still stopped in bot-core
    const snaps: StatusSnapshot[] = [];
    coordinator.onStatus((snap) => snaps.push(snap));

    core.setPushHealth({ level: "connecting", since: 1 });
    expect(snaps.at(-1)?.rows.find((r) => r.id === "fcm")).toMatchObject({
      level: "idle",
      caption: "connecting…",
    });
    core.setPushHealth({ level: "listening" });
    expect(snaps.at(-1)?.rows.find((r) => r.id === "fcm")).toMatchObject({
      level: "online",
      caption: "listening",
    });
  });

  // bot-core is the only writer of the stored credentials.
  it("never writes the stored credentials itself", async () => {
    const now = Date.parse("2026-06-13T00:00:00.000Z");
    // Due for a refresh, so the scheduler's first check runs one.
    const store = bootstrappedStore("2026-06-13T01:00:00.000Z");
    // The fake core never touches the store, so every write recorded here would
    // be the coordinator's own.
    const set = vi.spyOn(store, "setCredentials");
    const clear = vi.spyOn(store, "clear");
    const { coordinator, core } = makeCoordinator({ store, now, resetWipesStore: false });

    await coordinator.start();
    await vi.waitFor(() => expect(core.refreshCredentials).toHaveBeenCalled());
    core.emit("credentialsChanged", { steamTokenChanged: true, deviceChanged: true });
    await coordinator.renewSteamSignIn({ onSteamLogin: async () => {} });
    await coordinator.resetAll();

    expect(set).not.toHaveBeenCalled();
    expect(clear).not.toHaveBeenCalled();
    expect(core.reset).toHaveBeenCalledTimes(1);
  });

  it("computes overall health as worst-of the rows", async () => {
    const core = new FakeCore();
    core.servers = [{ id: "a", name: "A" }];
    const { coordinator } = makeCoordinator({ core });
    await coordinator.start(); // not bootstrapped → fcm/discord down

    const snap = coordinator.snapshot();
    // push + discord are "down" since we never brought the runtime online.
    expect(snap.overall).toBe("down");
    expect(
      snap.rows.some(
        (r) => r.label === "Push notifications (pairings, death notices & alarm backup)",
      ),
    ).toBe(true);
    expect(snap.rows.some((r) => r.label === "Discord")).toBe(true);
  });

  it("shows a reconnecting server amber and only an offline one red", async () => {
    const core = new FakeCore();
    core.servers = [{ id: "srv-1", name: "Server One" }];
    const { coordinator } = makeCoordinator({ core });
    await coordinator.start();
    const row = () => coordinator.snapshot().rows.find((r) => r.id === "server:srv-1");

    core.setServerStatus("srv-1", { status: "connected" });
    expect(row()).toMatchObject({ level: "online", caption: "connected" });

    core.setServerStatus("srv-1", { status: "reconnecting", lastSeenAt: 1 });
    expect(row()).toMatchObject({ level: "idle", caption: "reconnecting…" });

    core.setServerStatus("srv-1", { status: "offline", lastSeenAt: 1 });
    expect(row()).toMatchObject({ level: "down", caption: "disconnected" });
  });

  it("game server rows follow bot-core only: a start-up connect is amber, a failed one stays so", async () => {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const core = new FakeCore();
    core.servers = [{ id: "srv-1", name: "Server One" }];
    // bot-core counts the start-up as a fresh drop, and keeps it there when the
    // first connect fails (the client keeps trying).
    core.connectServer.mockImplementationOnce(async (serverId: string) => {
      core.setServerStatus(serverId, { status: "reconnecting", connectingSince: 1 });
      throw new Error("connect ECONNREFUSED");
    });
    const { coordinator } = makeCoordinator({ store, core });
    await coordinator.start();

    expect(coordinator.snapshot().rows.find((r) => r.id === "server:srv-1")).toMatchObject({
      level: "idle",
      caption: "connecting…",
    });

    core.setServerStatus("srv-1", { status: "offline", connectingSince: 1 });
    expect(coordinator.snapshot().rows.find((r) => r.id === "server:srv-1")?.level).toBe("down");
    await coordinator.stop();
  });

  it("names the worst row in the overall caption", async () => {
    const core = new FakeCore();
    core.servers = [{ id: "srv-1", name: "Server One" }];
    core.statuses.set("srv-1", { status: "connected" });
    const { coordinator } = makeCoordinator({ core });
    await coordinator.start();

    core.setPushHealth({ level: "unreachable", since: 1 });
    // Discord is down too (never brought online): both are named by count.
    expect(coordinator.snapshot().overallCaption).toBe(
      "Push notifications: can't reach Google (+1 more)",
    );
  });

  it("offers the push fix while Google rejects the registration", async () => {
    const core = new FakeCore();
    const { coordinator } = makeCoordinator({ core });
    await coordinator.start();
    expect(coordinator.snapshot().pushAction).toBeUndefined();

    core.setPushHealth({ level: "rejected", since: 1, needsAction: { cause: "steam" } });
    expect(coordinator.snapshot().pushAction).toBe("steam");
    core.setPushHealth({ level: "rejected", since: 1, needsAction: { cause: "ourBug" } });
    expect(coordinator.snapshot().pushAction).toBe("retry");
    core.setPushHealth({ level: "recovering", since: 1 });
    expect(coordinator.snapshot().pushAction).toBeUndefined();
  });

  it("recoverPush hands the Steam sign-in to bot-core and refreshes the tray either way", async () => {
    const core = new FakeCore();
    const { coordinator } = makeCoordinator({ core });
    await coordinator.start();
    const snaps: StatusSnapshot[] = [];
    coordinator.onStatus((snap) => snaps.push(snap));
    const onSteamLogin = async () => ({ token: "t" });

    await coordinator.recoverPush({ onSteamLogin });
    expect(core.recoverPush).toHaveBeenCalledWith({ onSteamLogin });

    core.recoverPush.mockRejectedValueOnce(new Error("google refused"));
    const before = snaps.length;
    await expect(coordinator.recoverPush({})).rejects.toThrow("google refused");
    expect(snaps.length).toBeGreaterThan(before);
  });

  describe("the Discord row", () => {
    /** A runtime brought online at start(), with one connected server and push listening. */
    async function online() {
      const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
      const core = new FakeCore();
      core.servers = [{ id: "srv-1", name: "Server One" }];
      core.statuses.set("srv-1", { status: "connected" });
      core.pushHealth = { level: "listening" };
      const made = makeCoordinator({ store, core });
      await made.coordinator.start();
      const row = () => made.coordinator.snapshot().rows.find((r) => r.id === "discord");
      return { ...made, row };
    }

    it("reads connected again after a failed send is followed by a successful one", async () => {
      const { coordinator, reportHealth, row } = await online();
      reportHealth();
      expect(row()).toMatchObject({ level: "online", label: "Discord", caption: "connected" });

      // The adapter clears "last send failed" at the next successful write.
      reportHealth({ lastSendFailed: true });
      expect(row()).toMatchObject({
        level: "idle",
        caption: "connected, but the last message didn't send",
      });
      reportHealth({ lastSendFailed: false });
      expect(row()).toMatchObject({ level: "online", caption: "connected" });
      expect(coordinator.snapshot().overallCaption).toBe("all systems go");
      await coordinator.stop();
    });

    it("a channel refusing posts degrades it until the adapter reports it cleared", async () => {
      const { coordinator, reportHealth, row } = await online();
      const refused = [
        { channelId: "log", role: "logging" as const, name: "conduit-log", code: 50013 },
      ];

      reportHealth({ refusedChannels: refused });
      expect(row()).toMatchObject({
        level: "idle",
        caption: "can't post in #conduit-log · check the bot's permissions there",
      });
      expect(coordinator.snapshot().overallCaption).toBe("Discord: can't post in #conduit-log");

      // Another report that still names the channel keeps it amber: the
      // coordinator has no rule of its own that a success elsewhere clears it.
      reportHealth({ refusedChannels: refused, lastSendFailed: false });
      expect(row()?.level).toBe("idle");

      reportHealth({ refusedChannels: [] });
      expect(row()).toMatchObject({ level: "online", caption: "connected" });
      await coordinator.stop();
    });

    it("a reconnecting gateway is amber, and red once the adapter says it is unreachable", async () => {
      const { coordinator, reportHealth, row } = await online();

      reportHealth({ gateway: "reconnecting", gatewaySince: 1 });
      expect(row()).toMatchObject({ level: "idle", caption: "reconnecting…" });
      expect(coordinator.snapshot().overall).toBe("idle");

      reportHealth({ gateway: "unreachable", gatewaySince: 1 });
      expect(row()).toMatchObject({ level: "down", caption: "can't reach Discord · retrying" });
      expect(coordinator.snapshot().overall).toBe("down");
      expect(coordinator.snapshot().overallCaption).toBe("Discord: can't reach Discord");

      reportHealth({ gateway: "ready" });
      expect(row()).toMatchObject({ level: "online", caption: "connected" });
      await coordinator.stop();
    });

    it("what the adapter reports during its own start survives the start", async () => {
      const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
      const core = new FakeCore();
      const began = deferred();
      const ready = deferred();
      let adapter!: FakeAdapter;
      const { coordinator } = makeCoordinator({
        store,
        core,
        createAdapter: (_token, onHealthChanged) => {
          adapter = new FakeAdapter(
            core,
            () => {
              adapter.reportHealth({ gateway: "connecting" });
              began.resolve();
              return ready.promise;
            },
            onHealthChanged,
          );
          return adapter;
        },
      });
      const row = () => coordinator.snapshot().rows.find((r) => r.id === "discord");

      const starting = coordinator.start();
      await began.promise;
      expect(row()).toMatchObject({ level: "idle", caption: "connecting…" });
      // The first reconcile, inside the start, finds the log channel refusing posts.
      adapter.reportHealth({ refusedChannels: [{ channelId: "log", role: "logging" }] });
      ready.resolve();
      await starting;

      expect(row()).toMatchObject({
        level: "idle",
        caption: "can't post in the log channel · check the bot's permissions there",
      });
      await coordinator.stop();
    });

    it.each(["stop", "resetAll"] as const)(
      "a %s() clears it, and a late report from the old adapter is dropped",
      async (teardown) => {
        const { coordinator, reportHealth, row } = await online();
        reportHealth({ lastSendFailed: true });
        expect(row()?.level).toBe("idle");

        await coordinator[teardown]();
        expect(row()).toMatchObject({ level: "down", caption: "not running" });
        reportHealth({ refusedChannels: [{ channelId: "c", role: "control" }] });
        expect(row()).toMatchObject({ level: "down", caption: "not running" });
      },
    );

    it("a new adapter starts from a clean row: the old one's report does not carry over", async () => {
      const { coordinator, reportHealth, row, createDiscordAdapter } = await online();
      reportHealth({ refusedChannels: [{ channelId: "c", role: "control" }] });
      await coordinator.stop();

      await coordinator.start();
      expect(createDiscordAdapter).toHaveBeenCalledTimes(2);
      expect(row()).toMatchObject({ level: "online", caption: "connected" });
      await coordinator.stop();
    });

    it("reads not running before setup is complete", async () => {
      const { coordinator } = makeCoordinator();
      await coordinator.start();
      expect(coordinator.snapshot().rows.find((r) => r.id === "discord")).toMatchObject({
        level: "down",
        caption: "not running",
      });
    });
  });

  it("resetAll deletes panels, tears down, wipes state, and goes idle", async () => {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    await store.upsertServer({
      id: "srv-1",
      name: "Server One",
      desc: "",
      ip: "1.1.1.1",
      port: 1,
      playerId: "0",
      playerToken: "0",
      addedAt: "",
    });
    const core = new FakeCore();
    // Make the fake faithful: real bot-core reads servers from the store, so the
    // list reflects store.clear() — mirror that here instead of a static array.
    core.listServers = vi.fn(() => store.listServers().map((s) => ({ id: s.id, name: s.name })));
    const { coordinator, adapter } = makeCoordinator({ store, core });

    await coordinator.start(); // bootstrapped → online, this.discord set
    await coordinator.resetAll();

    // Panels deleted while the adapter was still up, then the adapter stopped.
    expect(adapter.deleteAllPanels).toHaveBeenCalledTimes(1);
    expect(adapter.stop).toHaveBeenCalledTimes(1);
    expect(adapter.deleteAllPanels.mock.invocationCallOrder[0]!).toBeLessThan(
      adapter.stop.mock.invocationCallOrder[0]!,
    );
    // The runtime is torn down via bot-core (which stops fcm + disconnects
    // clients), and bot-core wipes the state, as the credentials' only writer.
    expect(core.stop).toHaveBeenCalled();
    expect(core.reset).toHaveBeenCalledTimes(1);
    expect(core.stop.mock.invocationCallOrder[0]!).toBeLessThan(
      core.reset.mock.invocationCallOrder[0]!,
    );

    // State wiped back to vanilla.
    expect(store.listServers()).toEqual([]);
    expect(await store.getCredentials()).toBeUndefined();

    // Tray drops to the empty "down" snapshot.
    const snap = coordinator.snapshot();
    expect(snap.rows.some((r) => r.id === "server:srv-1")).toBe(false);
    expect(snap.overall).toBe("down");
  });

  it.each([true, false])(
    "reflects the persisted start-on-login preference (%s) into the OS on start()",
    async (startOnLogin) => {
      const store = new InMemoryStateStore({
        config: { startOnLogin, roleCapabilities: { admin: [], user: [] } },
      });
      const { coordinator, loginItem } = makeCoordinator({ store });

      await coordinator.start();

      expect(loginItem).toEqual([startOnLogin]);
    },
  );

  it("applies a start-on-login change announced by bot-core at runtime", async () => {
    const { coordinator, core, loginItem } = makeCoordinator();
    await coordinator.start();
    loginItem.length = 0;

    core.emit("startOnLoginChanged", { enabled: true });
    core.emit("startOnLoginChanged", { enabled: false });

    expect(loginItem).toEqual([true, false]);
  });

  it("does not apply a start-on-login change twice when start() is called again", async () => {
    const { coordinator, core, loginItem } = makeCoordinator();
    await coordinator.start();
    await coordinator.start(); // idempotent: must not stack a second listener
    loginItem.length = 0;

    core.emit("startOnLoginChanged", { enabled: true });

    expect(loginItem).toEqual([true]);
  });

  // Task Manager's Startup apps switch is the user's too: the re-apply at
  // start-up and on reset must not turn a Disabled entry back on, and only a
  // change made in Conduit (announced by bot-core) does.
  it("keeps Task Manager's switch on start and reset, and turns it on only for a change", async () => {
    const store = new InMemoryStateStore({
      config: { startOnLogin: true, roleCapabilities: { admin: [], user: [] } },
    });
    const { coordinator, core, loginItem, loginApproval } = makeCoordinator({ store });

    await coordinator.start();
    core.emit("startOnLoginChanged", { enabled: true });
    await coordinator.resetAll();

    expect(loginItem).toEqual([true, true, false]);
    expect(loginApproval).toEqual([false, true, false]);
  });

  it("survives the OS login-item seam throwing", async () => {
    const { coordinator, core } = makeCoordinator({
      applyStartOnLogin: () => {
        throw new Error("login items unavailable");
      },
    });

    await expect(coordinator.start()).resolves.toBeUndefined();
    expect(() => core.emit("startOnLoginChanged", { enabled: true })).not.toThrow();
  });

  it("resetAll takes the OS login item back along with the wiped config", async () => {
    const store = new InMemoryStateStore({
      config: { startOnLogin: true, roleCapabilities: { admin: [], user: [] } },
    });
    const { coordinator, core, loginItem } = makeCoordinator({ store });
    await coordinator.start();
    expect(loginItem).toEqual([true]);

    await coordinator.resetAll();

    expect(store.getConfig().startOnLogin).toBe(false);
    expect(loginItem).toEqual([true, false]);

    // Still listening after the reset (the wiring is not torn down by it), and
    // still exactly once.
    core.emit("startOnLoginChanged", { enabled: true });
    expect(loginItem).toEqual([true, false, true]);
  });

  it("saves the start-on-login value it is given through bot-core, not a toggle", async () => {
    const { coordinator, core, loginItem } = makeCoordinator();
    await coordinator.start();
    loginItem.length = 0;

    await coordinator.setStartOnLogin(true);
    await coordinator.setStartOnLogin(true);
    await coordinator.setStartOnLogin(false);

    expect(core.setStartOnLogin.mock.calls).toEqual([[true], [true], [false]]);
    expect(loginItem).toEqual([true, true, false]);
  });

  it("throws what bot-core threw when the preference cannot be saved", async () => {
    const { coordinator, core } = makeCoordinator();
    await coordinator.start();
    const failure = new Error("disk full");
    core.setStartOnLogin.mockRejectedValueOnce(failure);

    await expect(coordinator.setStartOnLogin(true)).rejects.toBe(failure);
  });

  it("tells the tray the stored value again when the preference cannot be saved", async () => {
    const { coordinator, core, loginItem } = makeCoordinator();
    await coordinator.start();
    loginItem.length = 0;
    const snaps: StatusSnapshot[] = [];
    coordinator.onStatus((snap) => snaps.push(snap));
    snaps.length = 0;
    // As the StateStore contract has it: reads show the write while it is
    // pending (a status sent then carries it), and a rejected write puts the
    // previous value back.
    core.setStartOnLogin.mockImplementationOnce(async (enabled: boolean) => {
      const previous = core.startOnLogin;
      core.startOnLogin = enabled;
      core.setPushHealth({ level: "connecting", since: 1 });
      core.startOnLogin = previous;
      throw new Error("disk full");
    });

    await expect(coordinator.setStartOnLogin(true)).rejects.toThrow("disk full");

    // The store put the old value back, so the tray is told it again, and
    // Windows is not touched.
    expect(snaps.map((snap) => snap.startOnLogin)).toEqual([true, false]);
    expect(coordinator.snapshot().startOnLogin).toBe(false);
    expect(loginItem).toEqual([]);
  });

  it("follows a failed save whose change stayed stored, as bot-core announces it", async () => {
    const { coordinator, core, loginItem } = makeCoordinator();
    await coordinator.start();
    loginItem.length = 0;
    // As bot-core does when another write overtook the failing save and kept
    // the change: it announces the value, then rethrows.
    core.setStartOnLogin.mockImplementationOnce(async (enabled: boolean) => {
      core.startOnLogin = enabled;
      core.emit("startOnLoginChanged", { enabled });
      throw new Error("EPERM: rename");
    });

    await expect(coordinator.setStartOnLogin(true)).rejects.toThrow("EPERM");

    expect(loginItem).toEqual([true]);
    expect(coordinator.snapshot().startOnLogin).toBe(true);
  });

  it("carries the stored start-on-login preference in the snapshot", async () => {
    const { coordinator, core } = makeCoordinator();
    await coordinator.start();
    expect(coordinator.snapshot().startOnLogin).toBe(false);

    core.startOnLogin = true;

    expect(coordinator.snapshot().startOnLogin).toBe(true);
  });

  it("tells the tray when bot-core reports a start-on-login change", async () => {
    const { coordinator, core } = makeCoordinator();
    await coordinator.start();
    const snaps: StatusSnapshot[] = [];
    coordinator.onStatus((snap) => snaps.push(snap));
    snaps.length = 0;

    core.startOnLogin = true;
    core.emit("startOnLoginChanged", { enabled: true });

    expect(snaps.map((snap) => snap.startOnLogin)).toEqual([true]);
  });

  it("formats the Steam token caption from a known expiry", () => {
    const now = Date.parse("2026-06-13T00:00:00.000Z");
    const { coordinator } = makeCoordinator({ now });
    const in9 = new Date(now + 9 * 24 * 60 * 60 * 1000).toISOString();
    expect(coordinator.tokenCaptionFor(in9)).toBe("Steam token renews in 9 days");
    expect(coordinator.tokenCaptionFor(undefined)).toBe("Not connected yet");
  });
});

describe("tray rows and captions", () => {
  it.each<[PushHealth, "online" | "idle" | "down", string]>([
    [{ level: "listening" }, "online", "listening"],
    [{ level: "connecting", since: 1 }, "idle", "connecting…"],
    [{ level: "unreachable", since: 1 }, "down", "can't reach Google · retrying"],
    [{ level: "googleErrors", since: 1 }, "down", "Google not responding · retrying"],
    [{ level: "recovering", since: 1 }, "idle", "rejected by Google · re-registering"],
    [
      { level: "rejected", since: 1, needsAction: { cause: "steam" } },
      "down",
      "rejected by Google · sign in with Steam again",
    ],
    [
      { level: "rejected", since: 1, needsAction: { cause: "google" } },
      "down",
      "rejected by Google · retrying daily, or retry now",
    ],
    [{ level: "stopped" }, "down", "stopped"],
  ])("push %j is %s, %s", (health, level, caption) => {
    expect(pushStatusRow(health)).toEqual({
      id: "fcm",
      level,
      label: "Push notifications (pairings, death notices & alarm backup)",
      shortLabel: "Push notifications",
      caption,
    });
  });

  it("the overall caption names the worst row, or says all is well", () => {
    const push = pushStatusRow({ level: "unreachable", since: 1 });
    const server = { id: "server:a", level: "idle" as const, label: "A", caption: "reconnecting…" };
    const discord = {
      id: "discord",
      level: "online" as const,
      label: "Discord",
      caption: "connected",
    };
    expect(overallCaption([server, push, discord])).toBe("Push notifications: can't reach Google");
    expect(overallCaption([server, discord])).toBe("A: reconnecting…");
    expect(overallCaption([discord])).toBe("all systems go");
  });
});

describe("Discord start retries", () => {
  it("waits 5 s, doubling, capped at 5 minutes, spread by ±30%", () => {
    expect(discordRetryDelayMs(0, 0.5)).toBe(DISCORD_RETRY_INITIAL_MS);
    expect(discordRetryDelayMs(1, 0.5)).toBe(10_000);
    expect(discordRetryDelayMs(3, 0.5)).toBe(40_000);
    expect(discordRetryDelayMs(20, 0.5)).toBe(DISCORD_RETRY_MAX_MS);
    expect(discordRetryDelayMs(0, 0)).toBe(3_500);
    expect(discordRetryDelayMs(0, 0.999_999)).toBe(6_500);
    expect(discordRetryDelayMs(20, 0)).toBe(210_000);
  });

  /** A runtime whose Discord starts fail as `outcomes` say (true: it starts). */
  async function failingStart(outcomes: (Error | true)[]) {
    const store = bootstrappedStore("2099-01-01T00:00:00.000Z");
    const core = new FakeCore();
    const adapters: FakeAdapter[] = [];
    const made = makeCoordinator({
      store,
      core,
      createAdapter: (_token, onHealthChanged) => {
        const outcome = outcomes[adapters.length] ?? true;
        const adapter = new FakeAdapter(
          core,
          () => (outcome === true ? undefined : Promise.reject(outcome)),
          onHealthChanged,
        );
        adapters.push(adapter);
        return adapter;
      },
    });
    await made.coordinator.start();
    /** Fire the armed retry and let its turn on the lifecycle queue run. */
    const retry = async (): Promise<void> => {
      made.clock.fireAll();
      await new Promise((r) => setTimeout(r, 0));
      await new Promise((r) => setTimeout(r, 0));
    };
    return { ...made, adapters, retry };
  }

  const offline = (): Error =>
    Object.assign(new Error("getaddrinfo ENOTFOUND discord.com"), { code: "ENOTFOUND" });

  it("a start that fails offline is retried with backoff until it starts", async () => {
    const h = await failingStart([offline(), offline(), true]);
    const discordRow = () => h.coordinator.snapshot().rows.find((r) => r.id === "discord");
    expect(discordRow()?.level).toBe("down");
    expect(h.clock.pendingMs()).toEqual([5_000]);

    await h.retry();
    expect(h.adapters).toHaveLength(2);
    expect(h.clock.pendingMs()).toEqual([10_000]);

    await h.retry();
    expect(h.adapters).toHaveLength(3);
    expect(h.adapters.map((a) => a.running)).toEqual([false, false, true]);
    expect(discordRow()?.level).toBe("online");
    expect(h.clock.pendingMs()).toEqual([]);
    // Each failed adapter was stopped before the next was made.
    expect(h.adapters[0]!.stop).toHaveBeenCalled();
    expect(h.adapters[1]!.stop).toHaveBeenCalled();
    await h.coordinator.stop();
  });

  it("a refused token is not retried by itself", async () => {
    const h = await failingStart([
      Object.assign(new Error("An invalid token was provided."), { code: "TokenInvalid" }),
    ]);
    expect(h.clock.pendingMs()).toEqual([]);
    expect(h.adapters).toHaveLength(1);
    await h.coordinator.stop();
  });

  it("the Discord row says a failed start is retrying, and a failed adapter's report is dropped", async () => {
    const h = await failingStart([offline(), true]);
    h.core.setPushHealth({ level: "listening" });
    const discordRow = () => h.coordinator.snapshot().rows.find((r) => r.id === "discord");
    expect(discordRow()).toMatchObject({
      level: "down",
      caption: "can't reach Discord · retrying",
    });
    expect(h.coordinator.snapshot().overallCaption).toBe("Discord: can't reach Discord");

    // The adapter whose start failed is no longer the row.
    h.adapters[0]!.reportHealth({ gateway: "ready" });
    expect(discordRow()?.caption).toBe("can't reach Discord · retrying");

    await h.retry();
    h.adapters[1]!.reportHealth();
    expect(discordRow()).toMatchObject({ level: "online", caption: "connected" });
    await h.coordinator.stop();
  });

  it("the Discord row says the token was refused and what to do", async () => {
    const h = await failingStart([
      Object.assign(new Error("An invalid token was provided."), { code: "TokenInvalid" }),
    ]);
    h.core.setPushHealth({ level: "listening" });
    expect(h.coordinator.snapshot().rows.find((r) => r.id === "discord")).toMatchObject({
      level: "down",
      caption: "Discord refused the bot token · set up the bot again",
    });
    expect(h.coordinator.snapshot().overallCaption).toBe("Discord: Discord refused the bot token");
    await h.coordinator.stop();
  });

  it("a stop cancels the pending retry, and a late one does nothing", async () => {
    const h = await failingStart([offline()]);
    expect(h.clock.pendingMs()).toHaveLength(1);
    await h.coordinator.stop();
    expect(h.clock.pendingMs()).toEqual([]);
    expect(h.adapters).toHaveLength(1);
  });

  it("a reset cancels the pending retry", async () => {
    const h = await failingStart([offline()]);
    await h.coordinator.resetAll();
    expect(h.clock.pendingMs()).toEqual([]);
    expect(h.adapters).toHaveLength(1);
  });

  it("the wizard's finish while a retry waits starts Discord once, and the retry stands down", async () => {
    const h = await failingStart([offline(), true]);
    await h.coordinator.bringOnline("tok");
    expect(h.adapters).toHaveLength(2);
    expect(h.clock.pendingMs()).toEqual([]);
    await h.coordinator.stop();
  });
});

// Saved data that cannot be loaded (credentials.bin that will not decrypt, a
// state.json that is not JSON) used to reject start(), which left Conduit
// running with no tray icon and no window. The coordinator now survives it:
// it shows the one thing that is wrong, starts nothing, and saves nothing over
// the files until the operator resets.
describe("Coordinator start with saved data that cannot be loaded", () => {
  /** A logger that keeps what was logged at `error` and `warn`. */
  function recordingLogger() {
    const errors: { obj: unknown; msg: string }[] = [];
    const warnings: string[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: (_obj, msg) => warnings.push(msg ?? ""),
      error: (obj, msg) => errors.push({ obj, msg: msg ?? "" }),
    };
    return { logger, errors, warnings };
  }

  /**
   * A coordinator whose bot-core start fails with `failure`, once: the next
   * start (after a reset) loads. The store in memory is a finished setup, to
   * show that nothing is run on what an unread store happens to hold.
   */
  function failedStart(failure: unknown = new CredentialsUnreadableError("decrypt")) {
    const core = new FakeCore();
    core.servers = [{ id: "srv-1", name: "Server One" }];
    core.start.mockRejectedValueOnce(failure);
    const log = recordingLogger();
    const made = makeCoordinator({
      core,
      store: bootstrappedStore("2026-06-13T01:00:00.000Z"),
      now: Date.parse("2026-06-13T00:00:00.000Z"),
      logger: log.logger,
    });
    return { ...made, ...log };
  }

  /** Let the work a scheduler's first check would do run, had one been started. */
  async function settle(): Promise<void> {
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
  }

  it("does not throw, and says so in the log with the error", async () => {
    const failure = new CredentialsUnreadableError("decrypt", { cause: new Error("no key") });
    const { coordinator, errors } = failedStart(failure);

    await expect(coordinator.start()).resolves.toBeUndefined();

    expect(coordinator.startFailed).toBe(true);
    expect(errors).toEqual([
      {
        obj: { err: failure, cause: "cannotDecrypt" },
        msg: "coordinator: the saved data could not be loaded; nothing is started, and nothing is saved until a reset",
      },
    ]);
  });

  it("shows exactly one red Saved data row, and asks bot-core nothing for it", async () => {
    const { coordinator, core } = failedStart();
    const snaps: StatusSnapshot[] = [];
    coordinator.onStatus((snap) => snaps.push(snap));
    // Subscribing reads a snapshot from before the start: not what is tested.
    snaps.length = 0;
    for (const read of [
      core.listServers,
      core.getServerStatus,
      core.getPushHealth,
      core.getConfig,
    ]) {
      read.mockClear();
    }

    await coordinator.start();

    const expected: StatusSnapshot = {
      overall: "down",
      overallCaption: "Saved data: can't decrypt the saved sign-ins",
      rows: [
        {
          id: "savedData",
          level: "down",
          label: "Saved data",
          caption: "can't decrypt the saved sign-ins · Reset configuration to set up again",
        },
      ],
      tokenCaption: "",
      steamSignInNeeded: false,
    };
    // Emitted as the start fails, and what a later read gets.
    expect(snaps).toEqual([expected]);
    expect(coordinator.snapshot()).toEqual(expected);
    expect(core.listServers).not.toHaveBeenCalled();
    expect(core.getServerStatus).not.toHaveBeenCalled();
    expect(core.getPushHealth).not.toHaveBeenCalled();
    // The start-on-login preference was never read: the tray hides its checkbox.
    expect(core.getConfig).not.toHaveBeenCalled();
    expect(coordinator.snapshot().startOnLogin).toBeUndefined();
  });

  it.each<[string, unknown, StartFailureCause, string]>([
    [
      "a state.json that is not valid JSON",
      new StateFileUnreadableError("format"),
      "stateDamaged",
      "can't read state.json · Reset configuration to set up again",
    ],
    [
      "saved sign-ins with no secure storage to decrypt them",
      new SecureStorageUnavailableError(),
      "secureStorage",
      "Windows secure storage is unavailable · restart Conduit",
    ],
    [
      "an error it does not know",
      new Error("EACCES: permission denied"),
      "unknown",
      "couldn't be loaded · restart Conduit, or Reset configuration",
    ],
  ])("names %s in the row and the log", async (_what, failure, cause, caption) => {
    const { coordinator, errors } = failedStart(failure);

    await coordinator.start();

    expect(coordinator.snapshot().rows).toEqual([
      { id: "savedData", level: "down", label: "Saved data", caption },
    ]);
    expect(errors.map((e) => e.obj)).toEqual([{ err: failure, cause }]);
  });

  it("starts no scheduler, push listener or adapter, and leaves the OS login item alone", async () => {
    const { coordinator, core, createDiscordAdapter, loginItem, clock } = failedStart();

    await coordinator.start();
    await settle();

    // The scheduler's first check would have refreshed (the token is due) and
    // asked bot-core about a renewal.
    expect(core.refreshCredentials).not.toHaveBeenCalled();
    expect(core.checkAuthToken).not.toHaveBeenCalled();
    expect(core.startPushListener).not.toHaveBeenCalled();
    expect(core.connectServer).not.toHaveBeenCalled();
    expect(createDiscordAdapter).not.toHaveBeenCalled();
    expect(clock.pendingMs()).toEqual([]);
    // The preference was not read, so the login item is left as it was.
    expect(loginItem).toEqual([]);
    expect(await coordinator.isBootstrapped()).toBe(false);
  });

  it("reacts to nothing bot-core might still emit", async () => {
    const { coordinator, core, loginItem } = failedStart();
    await coordinator.start();
    const snaps: StatusSnapshot[] = [];
    coordinator.onStatus((snap) => snaps.push(snap));
    snaps.length = 0;

    core.emit("startOnLoginChanged", { enabled: true });
    core.emit("authRenewalNeeded", { reason: "expired" });
    core.emit("serverPaired", { id: "srv-1", name: "Server One" }, { repaired: false });
    await settle();

    expect(loginItem).toEqual([]);
    expect(core.connectServer).not.toHaveBeenCalled();
    expect(snaps).toEqual([]);
    expect(coordinator.snapshot().rows.map((r) => r.id)).toEqual(["savedData"]);
  });

  it("refuses a Steam sign-in before the Steam window opens or bot-core is asked", async () => {
    const { coordinator, core, warnings } = failedStart();
    await coordinator.start();
    const onSteamLogin = vi.fn(async () => {});

    const refusal = await coordinator.renewSteamSignIn({ onSteamLogin }).catch((err) => err);

    expect(refusal).toMatchObject({ name: "StartFailedError", message: START_FAILED_MESSAGE });
    expect(onSteamLogin).not.toHaveBeenCalled();
    expect(core.renewCredentials).not.toHaveBeenCalled();
    expect(warnings).toContain("coordinator: refused; the saved data could not be loaded");
  });

  it("refuses to save start on login before bot-core is asked", async () => {
    const { coordinator, core, loginItem, warnings } = failedStart();
    await coordinator.start();

    await expect(coordinator.setStartOnLogin(true)).rejects.toMatchObject({
      name: "StartFailedError",
      message: START_FAILED_MESSAGE,
    });

    expect(core.setStartOnLogin).not.toHaveBeenCalled();
    expect(loginItem).toEqual([]);
    expect(warnings).toContain("coordinator: refused; the saved data could not be loaded");
  });

  it("refuses a push re-registration before bot-core is asked", async () => {
    const { coordinator, core } = failedStart();
    await coordinator.start();
    const onSteamLogin = vi.fn(async () => ({ token: "t" }));

    await expect(coordinator.recoverPush({ onSteamLogin })).rejects.toMatchObject({
      name: "StartFailedError",
    });

    expect(onSteamLogin).not.toHaveBeenCalled();
    expect(core.recoverPush).not.toHaveBeenCalled();
  });

  it("the wizard's finish and a wake from sleep start nothing", async () => {
    const { coordinator, core, createDiscordAdapter } = failedStart();
    await coordinator.start();

    await coordinator.bringOnline("tok");
    coordinator.onSuspend();
    coordinator.onResume();

    expect(core.startPushListener).not.toHaveBeenCalled();
    expect(createDiscordAdapter).not.toHaveBeenCalled();
    expect(core.connectServer).not.toHaveBeenCalled();
    expect(core.resumeFromSleep).not.toHaveBeenCalled();
  });

  it("stops cleanly, for a quit", async () => {
    const { coordinator, core } = failedStart();
    await coordinator.start();

    await expect(coordinator.stopForQuit()).resolves.toBeUndefined();

    expect(core.reset).not.toHaveBeenCalled();
    expect(coordinator.startFailed).toBe(true);
  });

  it("resetAll clears the failure, starts bot-core on the wiped store, and the rows are back", async () => {
    const { coordinator, core, store, loginItem, createDiscordAdapter } = failedStart();
    await coordinator.start();
    const snaps: StatusSnapshot[] = [];
    coordinator.onStatus((snap) => snaps.push(snap));
    core.servers = [];

    await coordinator.resetAll();

    expect(coordinator.startFailed).toBe(false);
    // Wiped through bot-core, then started again: the second start loads.
    expect(core.reset).toHaveBeenCalledTimes(1);
    expect(core.start).toHaveBeenCalledTimes(2);
    expect(core.reset.mock.invocationCallOrder[0]!).toBeLessThan(
      core.start.mock.invocationCallOrder[1]!,
    );
    expect(await store.getCredentials()).toBeUndefined();
    // The usual rows of a Conduit that is not set up yet, to the tray too.
    expect(coordinator.snapshot().rows.map((r) => r.id)).toEqual(["fcm", "discord"]);
    expect(snaps.at(-1)!.rows.map((r) => r.id)).toEqual(["fcm", "discord"]);
    // Nothing was online, so no adapter was there to delete panels with.
    expect(createDiscordAdapter).not.toHaveBeenCalled();
    // Now the wiped preference is known, and handed to the OS.
    expect(loginItem).toEqual([false]);
    // The scheduler runs again, as after any reset.
    await vi.waitFor(() => expect(core.checkAuthToken).toHaveBeenCalled());
    expect(await coordinator.isBootstrapped()).toBe(false);

    // bot-core's events are wired now, once.
    core.emit("startOnLoginChanged", { enabled: true });
    expect(loginItem).toEqual([false, true]);
    core.emit("authRenewalNeeded", { reason: "expired" });
    expect(coordinator.snapshot().steamSignInNeeded).toBe(true);

    // And the sign-in the failure refused goes through to bot-core.
    await coordinator.renewSteamSignIn({ onSteamLogin: async () => {} });
    expect(core.renewCredentials).toHaveBeenCalledTimes(1);
    await coordinator.stop();
  });

  it("after the reset, the wizard's finish brings the runtime online", async () => {
    const { coordinator, core, store, adapter } = failedStart();
    await coordinator.start();
    await coordinator.resetAll();

    // The wizard saves a new setup, then its finish asks for the runtime.
    await store.setCredentials(creds("2099-01-01T00:00:00.000Z"));
    await store.setConfig({ ...store.getConfig(), discordAppId: "app-1", discordGuildId: "g-1" });
    await coordinator.bringOnline("tok");

    expect(core.startPushListener).toHaveBeenCalledTimes(1);
    expect(adapter.start).toHaveBeenCalledTimes(1);
    expect(coordinator.snapshot().rows.find((r) => r.id === "discord")?.level).toBe("online");
    await coordinator.stop();
  });

  it("a reset that cannot delete the files keeps the failure", async () => {
    const { coordinator, core } = failedStart();
    await coordinator.start();
    core.reset.mockRejectedValueOnce(new Error("EBUSY: resource busy or locked"));

    await expect(coordinator.resetAll()).rejects.toThrow("EBUSY");

    expect(coordinator.startFailed).toBe(true);
    expect(core.start).toHaveBeenCalledTimes(1);
    expect(coordinator.snapshot().rows.map((r) => r.id)).toEqual(["savedData"]);
  });

  it("a reset after which the empty store still does not load shows the new failure", async () => {
    const { coordinator, core, loginItem, errors } = failedStart();
    await coordinator.start();
    core.start.mockRejectedValueOnce(new Error("EACCES: permission denied, mkdir"));

    await expect(coordinator.resetAll()).resolves.toBeUndefined();
    await settle();

    expect(coordinator.startFailed).toBe(true);
    expect(coordinator.snapshot().rows).toEqual([
      {
        id: "savedData",
        level: "down",
        label: "Saved data",
        caption: "couldn't be loaded · restart Conduit, or Reset configuration",
      },
    ]);
    expect(errors).toHaveLength(2);
    expect(core.checkAuthToken).not.toHaveBeenCalled();
    expect(loginItem).toEqual([]);
  });

  it("a start that loads is unchanged: its rows, and no Saved data row", async () => {
    const { coordinator } = makeCoordinator();

    await coordinator.start();

    expect(coordinator.startFailed).toBe(false);
    expect(coordinator.snapshot().rows.map((r) => r.id)).toEqual(["fcm", "discord"]);
    await coordinator.stop();
  });
});

// The same, over the real store and the real bot-core: what must hold is that
// no path writes to the two files, whatever is called, until the reset.
describe("Coordinator start with saved data that cannot be loaded (real store and bot-core)", () => {
  /** A box that cannot decrypt while its key is lost, as `safeStorage` without its key. */
  class LosableKeyBox extends FakeSecretBox {
    keyLost = false;
    override async decrypt(ciphertext: Buffer): Promise<DecryptedSecret> {
      if (this.keyLost) {
        throw new Error(
          "Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.",
        );
      }
      return super.decrypt(ciphertext);
    }
  }

  /** The fcm service as an idle bot-core uses it: a listener that is on or off. */
  class IdleFcm extends EventEmitter {
    startListening = vi.fn(async (): Promise<void> => {});
    stopListening = vi.fn(async (): Promise<void> => {});
    reconnectNow = vi.fn((): void => {});
    register = vi.fn(async (): Promise<never> => {
      throw new Error("the test's fcm registers nothing");
    });
  }

  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "conduit-coordinator-"));
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** Both saved files' bytes, by name. */
  async function savedFiles(): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for (const name of (await fs.readdir(dir)).sort()) {
      files[name] = (await fs.readFile(path.join(dir, name))).toString("base64");
    }
    return files;
  }

  /** A finished setup with a paired server on disk, then a coordinator over it. */
  async function setup(spoil: (box: LosableKeyBox) => Promise<void>) {
    const secretBox = new LosableKeyBox();
    const seeded = new PersistentStateStore({ dataDir: dir, secretBox });
    await seeded.load();
    await seeded.setCredentials(creds("2099-01-01T00:00:00.000Z"));
    await seeded.setConfig({
      ...seeded.getConfig(),
      discordAppId: "app-1",
      discordGuildId: "guild-1",
      startOnLogin: true,
    });
    await seeded.upsertServer({
      id: "srv-1",
      name: "Server One",
      desc: "",
      playerId: "76561198000000000",
      playerToken: "12345",
      addedAt: "2026-06-01T00:00:00.000Z",
    });
    await spoil(secretBox);
    const before = await savedFiles();

    const store = new PersistentStateStore({ dataDir: dir, secretBox });
    const fcm = new IdleFcm();
    const core = new BotCore(store, fcm as never);
    const createDiscordAdapter = vi.fn();
    const loginItem: boolean[] = [];
    const coordinator = new Coordinator({
      store,
      core,
      panelStore: {
        setServerPanelIds: vi.fn(),
        clearLegacyPanelIds: vi.fn(),
        setEntityWatch: vi.fn(),
      } as never,
      createDiscordAdapter: createDiscordAdapter as never,
      applyStartOnLogin: (enabled) => loginItem.push(enabled),
    });
    return { coordinator, core, store, fcm, createDiscordAdapter, loginItem, before, secretBox };
  }

  it.each<[string, (box: LosableKeyBox) => Promise<void>, string, string]>([
    [
      "credentials.bin cannot be decrypted",
      async (box) => {
        box.keyLost = true;
      },
      "can't decrypt the saved sign-ins · Reset configuration to set up again",
      "CredentialsUnreadableError",
    ],
    [
      "state.json is not valid JSON",
      async () => {
        await fs.writeFile(path.join(dir, "state.json"), "{ not json");
      },
      "can't read state.json · Reset configuration to set up again",
      "StateFileUnreadableError",
    ],
  ])(
    "when %s: one red row, nothing started, and no call writes to either file",
    async (_why, spoil, caption, storeError) => {
      const h = await setup(spoil);

      await expect(h.coordinator.start()).resolves.toBeUndefined();

      expect(h.coordinator.snapshot().rows).toEqual([
        { id: "savedData", level: "down", label: "Saved data", caption },
      ]);
      expect(h.fcm.startListening).not.toHaveBeenCalled();
      expect(h.createDiscordAdapter).not.toHaveBeenCalled();
      expect(h.loginItem).toEqual([]);

      // Everything the tray, the status window and the PC can ask of it.
      const onSteamLogin = vi.fn(async () => {});
      await expect(h.coordinator.renewSteamSignIn({ onSteamLogin })).rejects.toMatchObject({
        name: "StartFailedError",
      });
      await expect(h.coordinator.recoverPush({})).rejects.toMatchObject({
        name: "StartFailedError",
      });
      expect(onSteamLogin).not.toHaveBeenCalled();
      await h.coordinator.bringOnline("tok");
      h.coordinator.onSuspend();
      h.coordinator.onResume();
      // And what a wizard step would ask of bot-core and the store, were one
      // to get past the coordinator: bot-core finds no credentials to add the
      // bot token to, and the store itself refuses every write.
      await expect(h.core.saveDiscordBotToken("new-token")).resolves.toBe(false);
      await expect(h.core.setControlChannel("chan-2")).rejects.toMatchObject({
        name: storeError,
      });
      await expect(
        h.store.setConfig({ ...h.store.getConfig(), discordGuildId: "guild-2" }),
      ).rejects.toMatchObject({ name: storeError });
      await expect(h.store.setCredentials(creds("2099-01-01T00:00:00.000Z"))).rejects.toMatchObject(
        { name: storeError },
      );
      await h.coordinator.stop();

      expect(await savedFiles()).toEqual(h.before);
    },
  );

  it("resetAll deletes the files that could not be read, and Conduit is ready for the wizard", async () => {
    const h = await setup(async (box) => {
      box.keyLost = true;
    });
    await h.coordinator.start();
    expect(h.coordinator.startFailed).toBe(true);

    await h.coordinator.resetAll();

    expect(h.coordinator.startFailed).toBe(false);
    expect(h.coordinator.snapshot().rows.map((r) => r.id)).toEqual(["fcm", "discord"]);
    expect(await h.coordinator.isBootstrapped()).toBe(false);
    // The old files are gone; the store bot-core loaded is an empty one.
    expect(Object.keys(await savedFiles())).toEqual(["state.json"]);
    expect(h.store.listServers()).toEqual([]);
    expect(await h.store.getCredentials()).toBeUndefined();
    // The wiped preference, not the unread file's: the login item is taken back.
    expect(h.loginItem).toEqual([false]);

    // What the wizard saves now lands.
    await h.core.setControlChannel("chan-2");
    await h.store.setCredentials(creds("2099-01-01T00:00:00.000Z"));
    expect(Object.keys(await savedFiles())).toEqual(["credentials.bin", "state.json"]);
    expect(h.store.getConfig().controlChannelId).toBe("chan-2");
    await h.coordinator.stop();
  });
});
