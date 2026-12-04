/**
 * {@link Coordinator} — the headless runtime that wires the four workspace
 * packages together.
 *
 * It composes the persistent {@link StateStore}, {@link BotCore} (which owns
 * the fcm push listener and is the only writer of the stored credentials), and
 * {@link DiscordAdapter}, and owns the runtime lifecycle:
 *  - on `start()`, if credentials exist, it starts bot-core, has it arm the push
 *    listener (`startPushListener`), connects every paired server, and starts
 *    the discord adapter with the stored bot token (`bringOnline`, which runs
 *    once at a time and never alongside a `stop()` or `resetAll()`);
 *  - it schedules the credential-refresh check (bot-core saves the result);
 *  - it mirrors the start-on-login preference into the OS login item, at startup
 *    and whenever bot-core reports it changed (the Setup hub toggle);
 *  - it follows the PC's sleep (`onSuspend`/`onResume`) and on wake has
 *    bot-core reconnect every server and the push listener, at once and not
 *    behind a `bringOnline`, `stop()` or `resetAll()` in flight;
 *  - it tracks per-source health so the tray can render a {@link StatusSnapshot}.
 *
 * This module imports NO `electron`/`discord.js`/`fcm` IO directly beyond the
 * already-electron-free workspace packages, so it unit-tests with fakes. The
 * Electron glue (windows, tray, IPC) sits above it in `main.ts`.
 */

import {
  BotCore,
  type AuthRenewalNotice,
  type ServerConnectionStatus,
  type StateStore,
} from "@conduit/bot-core";
import type { FcmRegisterOptions } from "@conduit/fcm";
import { DiscordAdapter, type PanelStore, type PostErrorInfo } from "@conduit/discord";

import type { StatusRow, StatusSnapshot } from "./ipc-contract.js";
import { msUntilExpiry } from "./refresh-scheduler.js";
import { RefreshScheduler, type RefreshSchedulerDeps } from "./refresh-scheduler.js";

/** Minimal structural logger (matches the workspace packages'). */
export interface Logger {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/** Health level shared with the tray (status tokens). */
type Level = "online" | "idle" | "down";

/**
 * How long a quit waits for the graceful stop ({@link Coordinator.stopForQuit}).
 * A stop with nothing ahead of it is local work (destroy the Discord client,
 * close the sockets). One queued behind a `bringOnline` run waits for the step
 * that run is on: Discord's ready can take 30 s, and each game server that
 * never answers its handshake takes the client's 15 s. The process is exiting,
 * which ends whatever that run made, so Quit does not sit out that wait.
 */
export const QUIT_GRACE_MS = 3_000;

/** Dependencies injected into {@link Coordinator} (all swappable in tests). */
export interface CoordinatorDeps {
  /** Read-only here: bot-core is the only writer of the stored credentials. */
  store: StateStore;
  core: BotCore;
  /** Panel-id persistence bridge (BotCorePanelStore in production). */
  panelStore: PanelStore;
  /**
   * Factory for the discord adapter. Injectable so tests don't construct a real
   * discord.js client; production passes a thunk over `new DiscordAdapter(...)`.
   */
  createDiscordAdapter: (token: string) => DiscordAdapter;
  /**
   * Applies the start-on-login preference to the OS login item. Injected so this
   * module stays electron-free; production passes `applyStartOnLogin` from
   * `start-on-login.ts`. Defaults to a no-op.
   */
  applyStartOnLogin?: (enabled: boolean) => void;
  logger?: Logger;
  /** Current time source (for the token caption + scheduler). */
  now?: () => number;
}

/** A consumer of status updates (the tray window). */
export type StatusListener = (snapshot: StatusSnapshot) => void;

/**
 * The runtime coordinator. Construct with {@link CoordinatorDeps}, then `start()`.
 */
export class Coordinator {
  private readonly store: StateStore;
  private readonly core: BotCore;
  private readonly panelStore: PanelStore;
  private readonly createDiscordAdapter: (token: string) => DiscordAdapter;
  private readonly applyStartOnLogin: (enabled: boolean) => void;
  private readonly log: Logger;
  private readonly now: () => number;

  private discord?: DiscordAdapter;
  private scheduler?: RefreshScheduler;

  /** Per-server connection health, keyed by server id. */
  private readonly serverHealth = new Map<string, Level>();
  private fcmHealth: Level = "down";
  private discordHealth: Level = "down";
  /**
   * Set when the adapter reports a failed channel send (e.g. the bot lacks
   * permission to post in the control channel). The gateway can be connected
   * while posting fails, so this degrades the Discord row independently of
   * {@link discordHealth}. Cleared when the adapter (re)starts cleanly.
   */
  private discordPostError?: string;
  /** Whether {@link discordPostError} degrades the row, or is only a note. */
  private discordPostErrorDegrades = true;
  /**
   * Set while the operator must sign in with Steam again (bot-core's
   * `authRenewalNeeded`); cleared when a refresh or renewal lands new
   * credentials. Shown as a tray row and a "Sign in with Steam again" button.
   */
  private steamRenewal?: AuthRenewalNotice;

  private readonly statusListeners = new Set<StatusListener>();
  private started = false;
  /** When the PC last went to sleep (this clock), until it wakes. */
  private suspendedAt?: number;

  /**
   * Tail of the lifecycle queue. A `bringOnline` run, a `stop()` and a
   * `resetAll()` each run alone on it, in the order they were asked for. So a
   * stop or reset never tears down around a run in flight: it waits for the
   * step that run is on, and then finds everything the run made (the adapter,
   * the armed listener, the server connections) in place to take down. Chosen
   * over letting them overlap and having the run undo its own work: that needs
   * an undo for every step, and an adapter stopped in the middle of its start.
   */
  private lifecycle: Promise<void> = Promise.resolve();
  /**
   * Bumped when a `stop()` or `resetAll()` is asked for, and again when a reset
   * has finished. A `bringOnline` run records it when it is asked for: once it
   * has moved, the run makes nothing more (the stop or reset queued behind it
   * takes down what it made), and a run asked for while a reset was in flight
   * never starts, since its bot token is from before the wipe.
   */
  private teardownEpoch = 0;
  /** The `bringOnline` asked for and not yet settled, shared by overlapping calls. */
  private bringingOnline: { epoch: number; run: Promise<void> } | undefined;
  /**
   * Set once a `bringOnline` run has started the discord adapter, and cleared by
   * `stop()` and `resetAll()`. While set, `bringOnline` is a no-op: a second
   * adapter would post every panel and log line twice.
   */
  private online = false;

  constructor(deps: CoordinatorDeps) {
    this.store = deps.store;
    this.core = deps.core;
    this.panelStore = deps.panelStore;
    this.createDiscordAdapter = deps.createDiscordAdapter;
    this.applyStartOnLogin = deps.applyStartOnLogin ?? (() => {});
    this.log = deps.logger ?? noopLogger;
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Whether bootstrap has completed: Steam (fcm) credentials + a Discord bot
   * token, plus the Discord application + server ids the adapter needs to
   * register slash commands. All four are gathered in the wizard; a missing one
   * means setup is incomplete and the wizard should reopen.
   */
  async isBootstrapped(): Promise<boolean> {
    const creds = await this.store.getCredentials();
    const config = this.store.getConfig();
    return Boolean(
      creds?.fcm && creds.discordBotToken && config.discordAppId && config.discordGuildId,
    );
  }

  /**
   * Start the runtime. Loads state, wires health tracking, and — only if
   * bootstrapped ({@link isBootstrapped}) — brings the full coordinator online
   * (push listener, server connections, discord adapter). Idempotent.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    await this.core.start();
    this.wireCoreHealth();
    this.wireCredentialChanges();
    this.wireStartOnLogin();
    // Reflect the persisted preference into the OS (state is loaded by now).
    this.reflectStartOnLogin(this.store.getConfig().startOnLogin);

    this.scheduler = new RefreshScheduler(this.refreshDeps());
    this.scheduler.start();

    // Setup must be complete, not just signed in. Credentials without the
    // Discord application and server ids (a lost state file, or a crash between
    // two of the wizard's saves) reopen the wizard; an adapter started now would
    // run without its slash commands, and the wizard's finish, which does
    // nothing once the runtime is online, could not put that right.
    const stored = await this.store.getCredentials();
    if (!stored?.discordBotToken || !(await this.isBootstrapped())) {
      this.log.info(
        { signedIn: Boolean(stored?.fcm && stored.discordBotToken) },
        "coordinator: setup is not complete; staying idle until the wizard finishes",
      );
      this.emitStatus();
      return;
    }

    await this.bringOnline(stored.discordBotToken);
  }

  /**
   * Bring the runtime online. Called by `start()` when already bootstrapped, and
   * by the wizard's `finish` once bootstrap completes.
   *
   * It runs once at a time: a call while one is in progress joins it and gets
   * the same outcome (the wizard's Done button clicked twice must not arm the
   * listener twice or start a second adapter). Once a run has started the
   * adapter, a later call does nothing. A run whose adapter failed to start
   * leaves the runtime not online, so a later call tries again.
   */
  bringOnline(discordToken: string): Promise<void> {
    const asked = this.bringingOnline;
    // Only a run no stop or reset has overtaken: that one is being abandoned.
    if (asked && asked.epoch === this.teardownEpoch) {
      this.log.info({}, "coordinator: already coming online; joining the run in progress");
      return asked.run;
    }
    const epoch = this.teardownEpoch;
    const run = this.inLifecycle(() => this.runBringOnline(discordToken, epoch)).finally(() => {
      if (this.bringingOnline?.run === run) this.bringingOnline = undefined;
    });
    this.bringingOnline = { epoch, run };
    return run;
  }

  /** One `bringOnline` run, alone on the lifecycle queue. Never throws. */
  private async runBringOnline(discordToken: string, epoch: number): Promise<void> {
    // Checked when the run's turn comes and after every step. No undo is needed
    // on the way out: the stop or reset that moved the epoch is queued behind
    // this run and takes down whatever it made.
    const overtaken = (at: string): boolean => {
      if (epoch === this.teardownEpoch) return false;
      this.log.info({ at }, "coordinator: coming online abandoned; a stop or reset was asked for");
      return true;
    };
    if (overtaken("before starting")) return;
    if (this.online) {
      this.log.info({}, "coordinator: already online; nothing to bring up");
      return;
    }

    // 1. Have bot-core arm the push listener (with the stored credentials and
    // persistent ids). Already armed by the wizard's pairing step, it is kept.
    try {
      await this.core.startPushListener();
      this.fcmHealth = "online";
    } catch (err) {
      this.fcmHealth = "down";
      this.log.error({ err }, "coordinator: starting the push listener failed");
    }
    if (overtaken("after arming the push listener")) return;

    // 2. Start the discord adapter BEFORE connecting servers, so it subscribes to
    // serverStatusChanged first and never misses the connect event fired in step 3.
    // (The onReady reconcile reads live state too, so this is belt-and-suspenders.)
    // An adapter is still held only when an earlier run's start failed; it is
    // stopped first, so two adapters are never alive at once.
    await this.stopDiscord("left by a failed start");
    if (overtaken("before starting the discord adapter")) return;
    try {
      this.discord = this.createDiscordAdapter(discordToken);
      await this.discord.start();
      this.discordHealth = "online";
      this.discordPostError = undefined;
      this.online = true;
    } catch (err) {
      this.discordHealth = "down";
      this.log.error({ err }, "coordinator: discord adapter start failed");
    }

    // 3. Connect every paired server.
    for (const server of this.core.listServers()) {
      if (overtaken("before connecting a server")) return;
      await this.connectPairedServer(server.id);
    }
    if (overtaken("after connecting the servers")) return;

    this.log.info({ servers: this.core.listServers().length }, "coordinator: online");
    this.emitStatus();
  }

  /**
   * Graceful shutdown: stop discord, the scheduler, and bot-core (+fcm). It waits
   * for a `bringOnline` run in flight (which stops at its next step), so nothing
   * that run makes outlives the stop. A quit calls {@link stopForQuit} instead,
   * which does not hold the process exit behind that wait.
   */
  async stop(): Promise<void> {
    this.teardownEpoch += 1;
    await this.inLifecycle(() => this.teardown());
  }

  /**
   * `stop()` for a quit: it resolves when the stop has finished or after
   * `graceMs`, whichever comes first, so the caller can exit the process. The
   * stop stays queued behind a `bringOnline` run in flight and is never run
   * around it; when the grace runs out, the process exit is what ends the run.
   * Only for a caller that exits next: after a timeout the runtime is still up.
   */
  async stopForQuit(graceMs: number = QUIT_GRACE_MS): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const outOfTime = new Promise<"out of time">((resolve) => {
      timer = setTimeout(() => resolve("out of time"), graceMs);
    });
    try {
      const outcome = await Promise.race([this.stop().then(() => "stopped" as const), outOfTime]);
      if (outcome === "out of time") {
        this.log.warn({ graceMs }, "coordinator: quitting before the stop has finished");
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** The body of `stop()`, for the lifecycle queue. */
  private async teardown(): Promise<void> {
    this.scheduler?.stop();
    await this.stopDiscord("coordinator stopping");
    // Cleared with the adapter it stands for, whatever bot-core's stop does.
    this.online = false;
    await this.core.stop();
    this.started = false;
  }

  /** Stop the discord adapter held, if any, and let go of it. Never throws. */
  private async stopDiscord(why: string): Promise<void> {
    const held = this.discord;
    if (!held) return;
    this.discord = undefined;
    try {
      await held.stop();
      this.log.info({ why }, "coordinator: discord adapter stopped");
    } catch (err) {
      this.log.warn({ err, why }, "coordinator: discord stop failed");
    }
  }

  /** Run `op` alone on the lifecycle queue, after everything queued before it. */
  private inLifecycle<T>(op: () => Promise<T>): Promise<T> {
    const run = this.lifecycle.then(op);
    this.lifecycle = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * The PC is going to sleep (`main.ts` relays Electron's `powerMonitor`
   * `suspend`): note when, for the wake.
   */
  onSuspend(): void {
    this.suspendedAt = this.now();
    this.log.info({ suspendedAt: this.suspendedAt }, "coordinator: system suspending");
  }

  /**
   * The PC woke from sleep (`main.ts` relays `powerMonitor` `resume`). Every
   * connection is suspect after a sleep, so reconnect them all now rather than
   * wait for each to notice its line is dead: bot-core reconnects every game
   * server and the push listener and restarts the servers' grace periods from
   * the wake, told when the sleep began if {@link onSuspend} saw it. Discord
   * needs nothing: discord.js reconnects its own gateway.
   *
   * It acts at once, and is deliberately NOT a turn on the lifecycle queue. A
   * `bringOnline` run in flight may be waiting on a step that began before the
   * sleep (a game server's handshake, on a socket the sleep killed): a wake
   * queued behind that run would wait for the very connection it is there to
   * restart. Run now, it restarts that handshake, and the run carries on.
   *
   * That is safe beside the queue because the wake creates nothing. bot-core
   * reconnects only what is live when it is called: a client that exists and
   * was not disconnected on purpose, and the push listener only while armed.
   * So during a `bringOnline` it touches what the run has made so far and
   * nothing else; a `stop()` or `resetAll()` still to run takes those down
   * exactly as it would have; and after one, nothing is left for a wake to
   * touch. It never arms the listener, connects a server or starts the adapter.
   */
  onResume(): void {
    const suspendedAt = this.suspendedAt;
    this.suspendedAt = undefined;
    this.log.info({ suspendedAt }, "coordinator: system resumed");
    try {
      this.core.resumeFromSleep(suspendedAt === undefined ? {} : { suspendedAt });
    } catch (err) {
      this.log.warn({ err }, "coordinator: reconnect on resume failed");
    }
  }

  /**
   * Reset the app to a vanilla, just-installed state. Deletes every tracked
   * Discord panel (while the adapter is still logged in), tears the runtime down,
   * wipes all persisted state + credentials, and drops the tray to its empty
   * "down" snapshot. After this the app is no longer bootstrapped, so the caller
   * (`main.ts`) reopens the wizard — same path as a fresh install.
   *
   * Like `stop()`, it waits for a `bringOnline` run in flight, then takes down
   * what that run made. A `bringOnline` asked for while the reset runs is dropped.
   */
  async resetAll(): Promise<void> {
    this.teardownEpoch += 1;
    await this.inLifecycle(async () => {
      try {
        await this.runReset();
      } finally {
        // A bringOnline asked for during the reset holds a bot token from before
        // the wipe. It is queued behind the reset; this keeps it from starting.
        this.teardownEpoch += 1;
      }
    });
  }

  /** The body of `resetAll()`, for the lifecycle queue. */
  private async runReset(): Promise<void> {
    // 1. Delete panels first — needs the live, logged-in adapter. Best-effort:
    // a Discord outage must not block the local wipe.
    if (this.discord) {
      try {
        const deleted = await this.discord.deleteAllPanels();
        this.log.info({ deleted }, "coordinator: deleted panels on reset");
      } catch (err) {
        this.log.warn({ err }, "coordinator: deleteAllPanels failed on reset");
      }
    }

    // 2. Tear down the live runtime: discord adapter (old bot token), the
    // scheduler, and bot-core's clients + fcm listener (old credentials).
    await this.teardown();

    // 3. Wipe persisted state + credentials back to vanilla, through bot-core
    // (the credentials' only writer, so no credential job writes after it).
    await this.core.reset();
    // The wiped config no longer asks to start on login; take the OS login item
    // back with it, or a reset app would keep launching itself at sign-in.
    this.reflectStartOnLogin(this.store.getConfig().startOnLogin);

    // 4. Re-arm the refresh scheduler so the app matches its fresh-launch idle
    // state (the scheduler reads creds lazily from the store, so it no-ops until
    // the wizard stores new ones). The domain-event wiring set up in `start()`
    // survives `stop()` singly-attached, so we deliberately do NOT re-run it here.
    this.scheduler = new RefreshScheduler(this.refreshDeps());
    this.scheduler.start();
    // Keep the coordinator logically "started": the runtime is still alive (core
    // wired, scheduler running), it's just idle until the wizard re-bootstraps it.
    this.started = true;

    // 5. Reset in-memory health and notify the tray immediately.
    this.serverHealth.clear();
    this.steamRenewal = undefined;
    this.fcmHealth = "down";
    this.discordHealth = "down";
    this.emitStatus();
    this.log.info({}, "coordinator: reset to vanilla state");
  }

  /** The {@link PanelStore} the discord adapter should use (wired by `main.ts`). */
  getPanelStore(): PanelStore {
    return this.panelStore;
  }

  // ── status (tray) ───────────────────────────────────────────────────────────

  /** Subscribe to status changes; returns an unsubscribe fn. */
  onStatus(listener: StatusListener): () => void {
    this.statusListeners.add(listener);
    listener(this.snapshot());
    return () => this.statusListeners.delete(listener);
  }

  /**
   * Record a failed Discord send reported by the adapter and refresh the tray.
   * A permission/access error gets an actionable caption pointing at the likely
   * fix (the bot's channel permissions); anything else is reported generically.
   * Discord's 30046 edit cap reads as a note, without degrading the row, when
   * the adapter rebuilt the panels (nothing is left stale).
   */
  reportDiscordPostError(info: PostErrorInfo): void {
    this.discordPostErrorDegrades = !(info.editCap && info.panelsRebuilt);
    this.discordPostError = info.permission
      ? "connected, but can't post — check the bot's channel permissions"
      : info.editCap
        ? info.panelsRebuilt
          ? "connected · Discord limited panel edits; panels were rebuilt"
          : "connected, but Discord is limiting panel edits — panels update less often for now"
        : "connected, but a message failed to send";
    this.log.warn({ ...info }, "discord post failed");
    this.emitStatus();
  }

  /** Build the current health snapshot (wireframe rows). */
  snapshot(): StatusSnapshot {
    const rows: StatusRow[] = [];

    for (const server of this.core.listServers()) {
      const level = this.serverHealth.get(server.id) ?? "down";
      rows.push({
        id: `server:${server.id}`,
        level,
        label: server.name || "Rust server",
        caption: captionFor(level, "connected", "reconnecting…", "disconnected"),
      });
    }

    rows.push({
      id: "fcm",
      level: this.fcmHealth,
      label: "Push listener (FCM)",
      caption: captionFor(this.fcmHealth, "listening", "reconnecting…", "stopped"),
    });

    // A post failure (e.g. missing channel permission) degrades the row even when
    // the gateway is connected: the bot is online but can't do its job. A note
    // (panels rebuilt after Discord's edit cap) only replaces the caption, and
    // only while the gateway is connected.
    const failure = this.discordPostErrorDegrades ? this.discordPostError : undefined;
    const note =
      !this.discordPostErrorDegrades && this.discordHealth === "online"
        ? this.discordPostError
        : undefined;
    rows.push({
      id: "discord",
      level: failure ? "idle" : this.discordHealth,
      label: "Discord gateway",
      caption:
        failure ??
        note ??
        captionFor(this.discordHealth, "connected", "reconnecting…", "disconnected"),
    });

    // Only while a renewal is needed: an expiring sign-in still works (idle),
    // an expired or refused one has cut Conduit off from its servers (down).
    if (this.steamRenewal) {
      const { reason } = this.steamRenewal;
      rows.push({
        id: "steam",
        level: reason === "expiring" ? "idle" : "down",
        label: "Steam sign-in",
        caption:
          reason === "expiring"
            ? "expires soon · sign in again"
            : reason === "expired"
              ? "expired · sign in again"
              : "rejected by Facepunch · sign in again",
      });
    }

    return {
      overall: worst(rows.map((r) => r.level)),
      rows,
      tokenCaption: this.tokenCaption(),
      steamSignInNeeded: this.steamRenewal !== undefined,
    };
  }

  /**
   * Sign in with Steam again, outside the wizard: `opts.onSteamLogin` opens the
   * Steam window (main.ts), checks the account, and hands the token to
   * `fcm.submitSteamToken`. bot-core saves the new token and reconnects every
   * server with it. Throws whatever the sign-in or registration threw.
   */
  async renewSteamSignIn(opts: FcmRegisterOptions): Promise<void> {
    await this.core.renewCredentials(opts);
    this.steamRenewal = undefined;
    this.emitStatus();
    this.log.info({}, "coordinator: steam sign-in renewed");
  }

  private tokenCaption(): string {
    // Synchronous best-effort; the precise expiry is read async on demand by the
    // status IPC handler. Here we return a neutral caption when unknown.
    return "Steam token status in diagnostics";
  }

  /** Compute the token caption from a known expiry (used by the IPC handler). */
  tokenCaptionFor(steamTokenExpiresAt: string | undefined): string {
    if (!steamTokenExpiresAt) return "Not connected yet";
    const ms = msUntilExpiry(steamTokenExpiresAt, this.now());
    const days = Math.floor(ms / (24 * 60 * 60 * 1000));
    if (ms <= 0) return "Steam token expired — refreshing…";
    if (days === 0) return "Steam token renews today";
    if (days === 1) return "Steam token renews in 1 day";
    return `Steam token renews in ${days} days`;
  }

  private emitStatus(): void {
    const snap = this.snapshot();
    for (const l of this.statusListeners) {
      try {
        l(snap);
      } catch (err) {
        this.log.warn({ err }, "status listener threw");
      }
    }
  }

  // ── wiring ──────────────────────────────────────────────────────────────────

  private wireCoreHealth(): void {
    // A short drop is `reconnecting` (amber, "reconnecting…"); only one that
    // outlasts bot-core's grace period turns the row red, so a short disconnect does not flap it.
    this.core.on("serverStatusChanged", ({ serverId, status }) => {
      this.serverHealth.set(serverId, healthFor(status));
      this.emitStatus();
    });
    this.core.on("serverPaired", (server) => {
      // Connect a server paired while we run (the wizard's pair step, or an
      // in-game re-pair); otherwise it would sit idle until the next start.
      // connectServer is idempotent for one already connected.
      void this.connectPairedServer(server.id).then(() => this.emitStatus());
    });
  }

  /** Connect one paired server, tracking its health. Never throws. */
  private async connectPairedServer(serverId: string): Promise<void> {
    this.serverHealth.set(serverId, "idle");
    try {
      await this.core.connectServer(serverId);
      // Already connected (a re-pair) changes nothing, so no event says so.
      this.serverHealth.set(serverId, healthFor(this.core.getServerStatus(serverId).status));
    } catch (err) {
      this.serverHealth.set(serverId, "down");
      this.log.warn({ err, serverId }, "coordinator: connectServer failed");
    }
  }

  /**
   * Apply the start-on-login preference whenever it is changed at runtime.
   * bot-core persists the flag (toggled from the Discord Setup hub) and emits
   * `startOnLoginChanged`; registering the OS login item happens here.
   */
  private wireStartOnLogin(): void {
    this.core.on("authRenewalNeeded", (notice) => {
      this.steamRenewal = notice;
      this.emitStatus();
    });
    this.core.on("startOnLoginChanged", ({ enabled }) => {
      this.reflectStartOnLogin(enabled);
    });
  }

  /** Hand the preference to the OS seam; a failure there must never propagate. */
  private reflectStartOnLogin(enabled: boolean): void {
    try {
      this.applyStartOnLogin(enabled);
      this.log.info({ enabled }, "coordinator: applied start-on-login preference");
    } catch (err) {
      this.log.warn({ err, enabled }, "coordinator: applying start-on-login failed");
    }
  }

  /**
   * Follow bot-core's credential writes (it saves them; the coordinator never
   * does): a new Steam token answers any pending "sign in again".
   */
  private wireCredentialChanges(): void {
    this.core.on("credentialsChanged", ({ steamTokenChanged }) => {
      if (steamTokenChanged) this.clearSteamRenewal("new Steam token saved");
    });
  }

  /** Drop the "Steam sign-in" row, if shown, and refresh the tray. */
  private clearSteamRenewal(why: string): void {
    if (!this.steamRenewal) return;
    this.steamRenewal = undefined;
    this.log.info({ why }, "coordinator: steam sign-in prompt cleared");
    this.emitStatus();
  }

  private refreshDeps(): RefreshSchedulerDeps {
    return {
      getExpiry: async () => (await this.store.getCredentials())?.steamTokenExpiresAt,
      refresh: async () => {
        await this.core.refreshCredentials();
        // A refresh that went through answers "sign in again", even when
        // Facepunch kept the same token and only moved its expiry.
        this.clearSteamRenewal("credential refresh succeeded");
      },
      // After the automatic refresh (which Facepunch refuses once the token has
      // expired): tell the operator if they must sign in again.
      afterCheck: async () => {
        await this.core.checkAuthToken(this.now());
      },
      now: this.now,
      log: this.log,
    };
  }
}

/** Pick a caption for a level. */
function captionFor(level: Level, online: string, idle: string, down: string): string {
  switch (level) {
    case "online":
      return online;
    case "idle":
      return idle;
    case "down":
      return down;
  }
}

/** The tray level for a server's connection: amber while reconnecting. */
function healthFor(status: ServerConnectionStatus): Level {
  switch (status) {
    case "connected":
      return "online";
    case "reconnecting":
      return "idle";
    case "offline":
      return "down";
  }
}

/** Worst-of: any `down` ⇒ down; else any `idle` ⇒ idle; else online (tray). */
function worst(levels: Level[]): Level {
  if (levels.includes("down")) return "down";
  if (levels.includes("idle")) return "idle";
  return "online";
}
