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
 *    and whenever bot-core reports it changed (the tray menu's "Start on login"
 *    checkbox, through `setStartOnLogin`);
 *  - it follows the PC's sleep (`onSuspend`/`onResume`) and on wake has
 *    bot-core reconnect every server and the push listener, at once and not
 *    behind a `bringOnline`, `stop()` or `resetAll()` in flight;
 *  - it retries a Discord start that failed (offline at launch), with backoff;
 *  - it tracks per-source health so the tray can render a {@link StatusSnapshot}:
 *    game servers and push notifications as bot-core reports them
 *    (`serverStatusChanged`, `pushHealthChanged`), Discord as the running
 *    adapter reports it (`onHealthChanged`), adding only what the adapter
 *    cannot know (its start failed and is retrying, the token was refused, it
 *    is not running), and the Steam sign-in from its own wiring;
 *  - it survives a start whose saved data could not be loaded (`start()` does
 *    not throw): it starts nothing and saves nothing, shows one red "Saved
 *    data" row in place of all the others, and refuses everything that would
 *    write until `resetAll()` has deleted the files that could not be read
 *    (`start-failure.ts`).
 *
 * This module imports NO `electron`/`discord.js`/`fcm` IO directly beyond the
 * already-electron-free workspace packages, so it unit-tests with fakes. The
 * Electron glue (windows, tray, IPC) sits above it in `main.ts`.
 */

import {
  BotCore,
  errorForLog,
  type AuthRenewalNotice,
  type PushHealth,
  type PushRecoveryOptions,
  type ServerStatus,
  type StateStore,
} from "@conduit/bot-core";
import type { FcmRegisterOptions } from "@conduit/fcm";
import { DiscordAdapter, type DiscordHealth, type PanelStore } from "@conduit/discord";

import type { StatusRow, StatusSnapshot } from "./ipc-contract.js";
import { msUntilExpiry } from "./refresh-scheduler.js";
import { RefreshScheduler, type RefreshSchedulerDeps } from "./refresh-scheduler.js";
import {
  StartFailedError,
  startFailureCause,
  startFailureRow,
  type StartFailureCause,
} from "./start-failure.js";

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
 * Where the discord adapter's start stands, the part of the Discord row only
 * the coordinator knows: `starting` and `running` show the adapter's own
 * health, `retrying` a start that failed for a reason waiting can fix (armed
 * retry), `tokenRefused` a start Discord refused the token for (only the
 * wizard fixes it), `notRunning` before setup is complete and after a stop or
 * reset.
 */
export type DiscordStart = "notRunning" | "starting" | "running" | "retrying" | "tokenRefused";

/** The timer seam (the workspace packages' `TimerProvider` shape). */
export interface CoordinatorTimers {
  setTimer(cb: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const realTimers: CoordinatorTimers = {
  setTimer: (cb, ms) => setTimeout(cb, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Waits before retrying a Discord start that failed: 5 s, doubling, capped at
 * 5 minutes, each spread by ±30% so many Conduits that lost the same network
 * do not all come back at Discord in the same instant.
 */
export const DISCORD_RETRY_INITIAL_MS = 5_000;
export const DISCORD_RETRY_MAX_MS = 5 * 60_000;
export const DISCORD_RETRY_JITTER = 0.3;

/**
 * The wait before Discord start retry number `attempt` (0 for the first),
 * with `random` in [0, 1) choosing where in the ±30% band it falls.
 */
export function discordRetryDelayMs(attempt: number, random: number): number {
  const base = Math.min(DISCORD_RETRY_MAX_MS, DISCORD_RETRY_INITIAL_MS * 2 ** attempt);
  return Math.round(base * (1 + (random * 2 - 1) * DISCORD_RETRY_JITTER));
}

/**
 * Whether a failed Discord start is worth retrying by itself. discord.js's
 * `login` rejects when Discord cannot be reached (its gateway lookup is an
 * HTTP request that fails offline) and when the token is refused
 * (`TokenInvalid`): only the first comes right by waiting. A refused token
 * waits for the wizard, which brings the runtime online again with a new one.
 */
export function isRetryableDiscordStartError(err: unknown): boolean {
  return (err as { code?: unknown } | undefined)?.code !== "TokenInvalid";
}

/**
 * The tray row's label for push notifications: new pairings and death notices
 * ride on them, and they back up alarms (a server's Rust+ alarm notification is
 * posted when Conduit's own connection to it could not alert the alarm).
 */
export const PUSH_ROW_LABEL = "Push notifications (pairings, death notices & alarm backup)";

/**
 * The tray row for bot-core's push health: its colour and caption. Amber
 * while it is connecting within its grace period or recovering by itself; red
 * once it has been down for the grace period, is rejected and needs someone,
 * or is not running at all.
 */
export function pushStatusRow(health: PushHealth): StatusRow {
  const row = (level: Level, caption: string): StatusRow => ({
    id: "fcm",
    level,
    label: PUSH_ROW_LABEL,
    shortLabel: "Push notifications",
    caption,
  });
  switch (health.level) {
    case "listening":
      return row("online", "listening");
    case "connecting":
      return row("idle", "connecting…");
    case "unreachable":
      return row("down", "can't reach Google · retrying");
    case "googleErrors":
      return row("down", "Google not responding · retrying");
    case "recovering":
      return row("idle", "rejected by Google · re-registering");
    case "rejected":
      return row(
        "down",
        health.needsAction?.cause === "steam"
          ? "rejected by Google · sign in with Steam again"
          : "rejected by Google · retrying daily, or retry now",
      );
    case "stopped":
      return row("down", "stopped");
  }
}

/**
 * The overall caption (the status window's header and the tray tooltip): the
 * worst row, by name, with the first part of its caption, e.g. "Push
 * notifications: can't reach Google", and how many more rows are as bad.
 */
export function overallCaption(rows: readonly StatusRow[]): string {
  const level = worst(rows.map((r) => r.level));
  if (level === "online") return "all systems go";
  const bad = rows.filter((r) => r.level === level);
  const [first] = bad;
  if (!first) return "all systems go";
  const what = `${first.shortLabel ?? first.label}: ${first.caption.split(" · ")[0]}`;
  return bad.length > 1 ? `${what} (+${bad.length - 1} more)` : what;
}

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
   * It must hand `onHealthChanged` to the adapter as its own option of that
   * name (required there, so a factory that drops it does not build): the
   * Discord row is what the adapter reports through it.
   */
  createDiscordAdapter: (
    token: string,
    onHealthChanged: (health: DiscordHealth) => void,
  ) => DiscordAdapter;
  /**
   * Applies the start-on-login preference to the OS login item. Injected so this
   * module stays electron-free; production passes `applyStartOnLogin` from
   * `start-on-login.ts`. Defaults to a no-op.
   *
   * `approve` says whether to turn the entry on in Windows' own startup list
   * (Task Manager, Settings > Startup apps) as well. It is true only for a change
   * the user just made in Conduit; the re-apply at start-up and on reset passes
   * false, so a "Disabled" set in Task Manager stays as the user left it.
   */
  applyStartOnLogin?: (enabled: boolean, opts: { approve: boolean }) => void;
  logger?: Logger;
  /** Current time source (for the token caption + scheduler). */
  now?: () => number;
  /** Timer seam for the Discord start retry; defaults to `setTimeout`. */
  timers?: CoordinatorTimers;
  /** Random source in [0, 1) for the retry's jitter; defaults to `Math.random`. */
  random?: () => number;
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
  private readonly createDiscordAdapter: CoordinatorDeps["createDiscordAdapter"];
  private readonly applyStartOnLogin: NonNullable<CoordinatorDeps["applyStartOnLogin"]>;
  private readonly log: Logger;
  private readonly now: () => number;
  private readonly timers: CoordinatorTimers;
  private readonly random: () => number;

  private discord?: DiscordAdapter;
  private scheduler?: RefreshScheduler;

  private discordStart: DiscordStart = "notRunning";
  /**
   * The pending Discord start retry, if any. Armed when a start fails for a
   * reason waiting can fix; cleared by a stop or reset, which also move the
   * epoch it was armed in, so a retry that fires late does nothing.
   */
  private discordRetry?: { handle: unknown; attempt: number };
  /**
   * The Discord health the current adapter last reported (gateway, channels
   * refusing posts, a failed send, paused panel edits). The adapter works it
   * out and the Discord row renders it while the adapter is starting or
   * running; the coordinator keeps no rule or copy of its own. Cleared before
   * each adapter is created, so what an adapter reports during its own start
   * (its first reconcile) survives it, and when an adapter is let go of.
   */
  private discordAdapterHealth?: DiscordHealth;
  /**
   * Moved each time an adapter is created or let go of: a health report from
   * an adapter that is no longer the current one is dropped.
   */
  private discordGeneration = 0;
  /**
   * Set while the operator must sign in with Steam again (bot-core's
   * `authRenewalNeeded`); cleared when a refresh or renewal lands new
   * credentials. Shown as a tray row and a "Sign in with Steam again" button.
   */
  private steamRenewal?: AuthRenewalNotice;

  /**
   * Set while bot-core's start has failed: the saved data could not be loaded
   * (see `start-failure.ts`). Nothing is started and nothing may be saved
   * while it is set, since a save would write an empty document over the files
   * that could not be read. The snapshot is then one row, built from this.
   * Cleared only by a `resetAll()` that deleted those files and started
   * bot-core on the empty store.
   */
  private startFailure?: StartFailureCause;
  /** bot-core's events are wired once, at the first start that loads. */
  private wired = false;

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
    this.timers = deps.timers ?? realTimers;
    this.random = deps.random ?? Math.random;
  }

  /**
   * Whether bootstrap has completed: Steam (fcm) credentials + a Discord bot
   * token, plus the Discord application + server ids the adapter needs to
   * register slash commands. All four are gathered in the wizard; a missing one
   * means setup is incomplete and the wizard should reopen. Never while the
   * saved data could not be loaded ({@link startFailed}): the store was not
   * read, so what it holds says nothing, and the wizard must not open on it.
   */
  async isBootstrapped(): Promise<boolean> {
    if (this.startFailure !== undefined) return false;
    const creds = await this.store.getCredentials();
    const config = this.store.getConfig();
    return Boolean(
      creds?.fcm && creds.discordBotToken && config.discordAppId && config.discordGuildId,
    );
  }

  /**
   * Whether the saved data could not be loaded at start. While true, the
   * snapshot is the one "Saved data" row, nothing runs, and everything that
   * would save is refused; the host shows the status window, never the wizard.
   */
  get startFailed(): boolean {
    return this.startFailure !== undefined;
  }

  /**
   * Start the runtime. Loads state, wires health tracking, and — only if
   * bootstrapped ({@link isBootstrapped}) — brings the full coordinator online
   * (push listener, server connections, discord adapter). Idempotent.
   *
   * Saved data that cannot be loaded does not throw: the failure is logged and
   * shown ({@link startFailed}), and nothing else is started. Not the refresh
   * scheduler, and not the start-on-login preference, which was not read (the
   * OS login item stays as it was, so a Conduit that starts with Windows still
   * does, and shows its red tray icon).
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    if (!(await this.startCore())) return;
    // Reflect the persisted preference into the OS (state is loaded by now),
    // keeping whatever Task Manager says about the entry.
    this.reflectStartOnLogin(this.store.getConfig().startOnLogin, { approve: false });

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
   * Start bot-core, which loads the saved data, and wire its events (once).
   * Returns whether it started. A failure is recorded as the start failure,
   * logged and shown, never thrown: a start that threw here left Conduit
   * running with no tray icon. The error is logged whole; the store's errors
   * carry no file content.
   */
  private async startCore(): Promise<boolean> {
    try {
      await this.core.start();
    } catch (err) {
      this.startFailure = startFailureCause(err);
      this.log.error(
        { err, cause: this.startFailure },
        "coordinator: the saved data could not be loaded; nothing is started, and nothing is saved until a reset",
      );
      this.emitStatus();
      return false;
    }
    this.startFailure = undefined;
    if (!this.wired) {
      this.wired = true;
      this.wireCoreHealth();
      this.wireCredentialChanges();
      this.wireStartOnLogin();
    }
    return true;
  }

  /**
   * Throw for a call that would save while the saved data could not be loaded
   * (`what` names it for the log).
   */
  private refuseWhileStartFailed(what: string): void {
    if (this.startFailure === undefined) return;
    this.log.warn(
      { what, cause: this.startFailure },
      "coordinator: refused; the saved data could not be loaded",
    );
    throw new StartFailedError();
  }

  /**
   * Bring the runtime online. Called by `start()` when already bootstrapped, and
   * by the wizard's `finish` once bootstrap completes.
   *
   * It runs once at a time: a call while one is in progress joins it and gets
   * the same outcome (the wizard's Done button clicked twice must not arm the
   * listener twice or start a second adapter). Once a run has started the
   * adapter, a later call does nothing. A run whose adapter failed to start
   * leaves the runtime not online, so a later call tries again. While the saved
   * data could not be loaded it does nothing: there is nothing read to run on.
   */
  bringOnline(discordToken: string): Promise<void> {
    if (this.startFailure !== undefined) {
      this.log.warn(
        { cause: this.startFailure },
        "coordinator: not coming online; the saved data could not be loaded",
      );
      return Promise.resolve();
    }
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
    // Arming does not wait for Google: how the connection is doing reaches the
    // tray through bot-core's push health, never through this call.
    try {
      await this.core.startPushListener();
    } catch (err) {
      this.log.error({ err }, "coordinator: starting the push listener failed");
    }
    if (overtaken("after arming the push listener")) return;

    // 2. Start the discord adapter BEFORE connecting servers, so it subscribes to
    // serverStatusChanged first and never misses the connect event fired in step 3.
    // (The onReady reconcile reads live state too, so this is belt-and-suspenders.)
    // An adapter is still held only when an earlier run's start failed; it is
    // stopped first, so two adapters are never alive at once.
    this.cancelDiscordRetry("coming online again");
    await this.startDiscord(discordToken, epoch, 0);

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

  /**
   * Start the discord adapter (stopping one an earlier failed start left
   * behind first). A start that fails for a reason waiting can fix (Discord
   * unreachable) arms a retry ({@link discordRetryDelayMs}); the retry runs on
   * the lifecycle queue, so never beside a stop or reset, and gives up when one
   * has been asked for since. Never throws.
   */
  private async startDiscord(discordToken: string, epoch: number, attempt: number): Promise<void> {
    await this.stopDiscord("left by a failed start");
    if (epoch !== this.teardownEpoch) return;
    try {
      this.discordStart = "starting";
      this.discordAdapterHealth = undefined;
      const generation = ++this.discordGeneration;
      this.discord = this.createDiscordAdapter(discordToken, (health) =>
        this.onDiscordHealth(generation, health),
      );
      await this.discord.start();
      this.discordStart = "running";
      this.online = true;
      if (attempt > 0)
        this.log.info({ attempt }, "coordinator: discord adapter started on a retry");
    } catch (err) {
      // The failed adapter's health is no longer the row: the start's outcome is.
      this.discordGeneration += 1;
      this.discordAdapterHealth = undefined;
      if (!isRetryableDiscordStartError(err)) {
        this.discordStart = "tokenRefused";
        this.log.error({ err }, "coordinator: discord adapter start failed; the token was refused");
        return;
      }
      this.discordStart = "retrying";
      const delayMs = discordRetryDelayMs(attempt, this.random());
      this.log.error(
        { err, attempt: attempt + 1, retryInMs: delayMs },
        "coordinator: discord adapter start failed; retrying",
      );
      this.cancelDiscordRetry("rescheduled");
      const handle = this.timers.setTimer(() => {
        if (this.discordRetry?.handle !== handle) return;
        this.discordRetry = undefined;
        void this.inLifecycle(() => this.retryDiscordStart(epoch, attempt + 1));
      }, delayMs);
      this.discordRetry = { handle, attempt: attempt + 1 };
    }
  }

  /** One Discord start retry, alone on the lifecycle queue. Never throws. */
  private async retryDiscordStart(epoch: number, attempt: number): Promise<void> {
    if (epoch !== this.teardownEpoch || this.online) return;
    let token: string | undefined;
    try {
      token = (await this.store.getCredentials())?.discordBotToken || undefined;
    } catch (err) {
      this.log.warn({ err }, "coordinator: reading the bot token for a discord retry failed");
    }
    if (!token || epoch !== this.teardownEpoch) return;
    this.log.info({ attempt }, "coordinator: retrying the discord adapter start");
    await this.startDiscord(token, epoch, attempt);
    this.emitStatus();
  }

  /** Disarm a pending Discord start retry, if any. */
  private cancelDiscordRetry(why: string): void {
    const retry = this.discordRetry;
    if (!retry) return;
    this.discordRetry = undefined;
    this.timers.clearTimer(retry.handle);
    this.log.info({ why, attempt: retry.attempt }, "coordinator: discord start retry cancelled");
  }

  /** The body of `stop()`, for the lifecycle queue. */
  private async teardown(): Promise<void> {
    this.cancelDiscordRetry("coordinator stopping");
    this.scheduler?.stop();
    await this.stopDiscord("coordinator stopping");
    // Cleared with the adapter it stands for, whatever bot-core's stop does.
    this.online = false;
    this.discordStart = "notRunning";
    await this.core.stop();
    this.started = false;
  }

  /** Stop the discord adapter held, if any, and let go of it. Never throws. */
  private async stopDiscord(why: string): Promise<void> {
    // What the adapter let go of reports is no longer the row, even a report
    // made while it stops.
    this.discordGeneration += 1;
    this.discordAdapterHealth = undefined;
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
   * While the saved data could not be loaded, bot-core never started and is
   * not called.
   */
  onResume(): void {
    const suspendedAt = this.suspendedAt;
    this.suspendedAt = undefined;
    this.log.info({ suspendedAt }, "coordinator: system resumed");
    if (this.startFailure !== undefined) return;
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
   *
   * It is also the way out of a start whose saved data could not be loaded
   * ({@link startFailed}): the wipe deletes the files that could not be read,
   * which is the operator's confirmed act, and bot-core is then started on the
   * empty store, as `start()` would have, so the wizard has a runtime to set
   * up. No adapter runs in that state, so no panel is deleted: the panels stay
   * in Discord until the next setup's adapter sweeps them from its channel.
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
    // Mirrors start(): from here the runtime is alive, idle until the wizard.
    this.started = true;
    // After a start that could not load the saved data: the files it could not
    // read are gone now, so load the empty store and wire bot-core's events,
    // the part of start() that never ran. Should that fail too, the new
    // failure is shown and nothing more is started.
    if (this.startFailure !== undefined) {
      this.log.info(
        { cause: this.startFailure },
        "coordinator: the unreadable saved data was deleted by the reset; starting on the empty store",
      );
      if (!(await this.startCore())) return;
    }
    // The wiped config no longer asks to start on login; take the OS login item
    // back with it, or a reset app would keep launching itself at sign-in.
    this.reflectStartOnLogin(this.store.getConfig().startOnLogin, { approve: false });

    // 4. Re-arm the refresh scheduler so the app matches its fresh-launch idle
    // state (the scheduler reads creds lazily from the store, so it no-ops until
    // the wizard stores new ones). The domain-event wiring set up in `start()`
    // survives `stop()` singly-attached, so we deliberately do NOT re-run it here.
    this.scheduler = new RefreshScheduler(this.refreshDeps());
    this.scheduler.start();

    // 5. Reset in-memory health and notify the tray immediately. Servers and
    // push follow bot-core, which the reset has stopped.
    this.steamRenewal = undefined;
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
   * The adapter of `generation` reported its Discord health (its
   * `onHealthChanged`): keep it for the Discord row and refresh the tray,
   * unless that adapter has been let go of since.
   */
  private onDiscordHealth(generation: number, health: DiscordHealth): void {
    if (generation !== this.discordGeneration) return;
    this.discordAdapterHealth = health;
    this.emitStatus();
  }

  /**
   * Build the current health snapshot (wireframe rows). While the saved data
   * could not be loaded it is one red row saying so and nothing else: server,
   * push and Discord rows from a store that was never read would only mislead,
   * and bot-core, which did not start, is not asked.
   */
  snapshot(): StatusSnapshot {
    if (this.startFailure !== undefined) {
      const failed = [startFailureRow(this.startFailure)];
      return {
        overall: worst(failed.map((r) => r.level)),
        overallCaption: overallCaption(failed),
        rows: failed,
        tokenCaption: "",
        steamSignInNeeded: false,
      };
    }
    const rows: StatusRow[] = [];

    // Game servers as bot-core reports them, and nothing else: a start-up
    // counts as a fresh drop there (reconnecting, within the grace period).
    for (const server of this.core.listServers()) {
      rows.push(serverStatusRow(server, this.core.getServerStatus(server.id)));
    }

    const push = this.core.getPushHealth();
    rows.push(pushStatusRow(push));

    rows.push(discordStatusRow(this.discordStart, this.discordAdapterHealth));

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

    const snapshot: StatusSnapshot = {
      overall: worst(rows.map((r) => r.level)),
      overallCaption: overallCaption(rows),
      rows,
      tokenCaption: this.tokenCaption(),
      steamSignInNeeded: this.steamRenewal !== undefined,
      startOnLogin: this.core.getConfig().startOnLogin,
    };
    // Google rejects the push registration and someone must act: the status
    // window offers the fix, as it does the Steam sign-in.
    if (push.level === "rejected" && push.needsAction) {
      snapshot.pushAction = push.needsAction.cause === "steam" ? "steam" : "retry";
    }
    return snapshot;
  }

  /**
   * Sign in with Steam again, outside the wizard: `opts.onSteamLogin` opens the
   * Steam window (main.ts), checks the account, and hands the token to
   * `fcm.submitSteamToken`. bot-core saves the new token and reconnects every
   * server with it. Throws whatever the sign-in or registration threw, or a
   * `StartFailedError`, before anything is opened, while the saved data could
   * not be loaded.
   */
  async renewSteamSignIn(opts: FcmRegisterOptions): Promise<void> {
    this.refuseWhileStartFailed("steam sign-in");
    await this.core.renewCredentials(opts);
    this.steamRenewal = undefined;
    this.emitStatus();
    this.log.info({}, "coordinator: steam sign-in renewed");
  }

  /**
   * Save the start-on-login preference as `enabled` (the tray menu's "Start on
   * login" checkbox, which passes the value it now shows, never a toggle of the
   * stored one). bot-core persists it and emits `startOnLoginChanged`, on which
   * the OS login item and the tray follow ({@link wireStartOnLogin}). Throws
   * whatever bot-core threw, or a `StartFailedError`, before bot-core is asked,
   * while the saved data could not be loaded. A failed save emits a status
   * first, read afresh from bot-core, so the tray shows what is stored and not
   * a status sent while the save was pending: the store has put the previous
   * value back, unless another write overtook the save and kept the change, and
   * bot-core then announced it, so the login item follows it too.
   */
  async setStartOnLogin(enabled: boolean): Promise<void> {
    this.refuseWhileStartFailed("start on login");
    try {
      await this.core.setStartOnLogin(enabled);
    } catch (err) {
      this.emitStatus();
      throw err;
    }
  }

  /**
   * Re-register rejected push credentials now (the tray's "Retry push notifications now", or
   * "Sign in with Steam again" while push is rejected): bot-core's
   * `recoverPush`, with `opts.onSteamLogin` opening the Steam window when
   * Facepunch refuses the stored token. Throws whatever bot-core threw, or a
   * `StartFailedError`, before bot-core is asked, while the saved data could
   * not be loaded.
   */
  async recoverPush(opts: PushRecoveryOptions): Promise<void> {
    this.refuseWhileStartFailed("push recovery");
    try {
      await this.core.recoverPush(opts);
      this.log.info({}, "coordinator: push notifications recovered");
    } finally {
      this.emitStatus();
    }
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
    // outlasts bot-core's grace period turns the row red, so a short disconnect
    // does not flap it. The snapshot reads the status from bot-core.
    this.core.on("serverStatusChanged", () => {
      this.emitStatus();
    });
    // Push health lives in bot-core (its 60 s grace included); the row reads it.
    this.core.on("pushHealthChanged", ({ level, previous }) => {
      // Logged as "health", not "level": pino would overwrite the line's own log level.
      this.log.info({ health: level, previous }, "coordinator: push health changed");
      this.emitStatus();
    });
    this.core.on("serverPaired", (server, { repaired }) => {
      this.log.info({ serverId: server.id, repaired }, "coordinator: server paired");
      // Connect a server paired while we run (the wizard's pair step, a new
      // server paired in game beside the others, or an in-game re-pair);
      // otherwise it would sit idle until the next start. connectServer is
      // idempotent for one already connected.
      void this.connectPairedServer(server.id).then(() => this.emitStatus());
    });
    // A removed server is gone from listServers: re-emit so its tray row goes.
    // bot-core sends no status change for it once it is removed.
    this.core.on("serverRemoved", ({ server }) => {
      this.log.info({ serverId: server.id }, "coordinator: server removed");
      this.emitStatus();
    });
  }

  /**
   * Connect one paired server. Never throws. Its row follows bot-core alone:
   * a first connect that fails is still `reconnecting` there (the client keeps
   * trying) until the grace period says otherwise.
   */
  private async connectPairedServer(serverId: string): Promise<void> {
    try {
      await this.core.connectServer(serverId);
    } catch (err) {
      this.log.warn(
        { err: errorForLog(err), serverId },
        "coordinator: connectServer failed; the client keeps trying",
      );
    }
  }

  /**
   * Apply the start-on-login preference whenever it is changed at runtime.
   * bot-core persists the flag (set from the tray menu, {@link setStartOnLogin})
   * and emits `startOnLoginChanged`; registering the OS login item happens here,
   * and the tray is told so its checkbox shows the stored value.
   */
  private wireStartOnLogin(): void {
    this.core.on("authRenewalNeeded", (notice) => {
      this.steamRenewal = notice;
      this.emitStatus();
    });
    // The preference changes only from the tray's checkbox, the user's own act
    // in Conduit, so it also turns the entry back on in Task Manager.
    this.core.on("startOnLoginChanged", ({ enabled }) => {
      this.reflectStartOnLogin(enabled, { approve: true });
      this.emitStatus();
    });
  }

  /**
   * Hand the preference to the OS seam; a failure there must never propagate.
   * The line says only that it was handed on: what the seam did with it is the
   * seam's to say (a test instance's leaves the Windows entry alone and logs that).
   */
  private reflectStartOnLogin(enabled: boolean, opts: { approve: boolean }): void {
    try {
      this.applyStartOnLogin(enabled, opts);
      this.log.info(
        { enabled, approve: opts.approve },
        "coordinator: passed on the start-on-login preference",
      );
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

/**
 * A game server's tray row, from bot-core's status: amber while reconnecting
 * ("connecting…" for one that has not connected since Conduit began
 * connecting it), red once offline.
 */
function serverStatusRow(server: { id: string; name: string }, status: ServerStatus): StatusRow {
  const level = healthFor(status.status);
  const idle = status.connectingSince !== undefined ? "connecting…" : "reconnecting…";
  return {
    id: `server:${server.id}`,
    level,
    label: server.name || "Rust server",
    caption: captionFor(level, "connected", idle, "disconnected"),
  };
}

/**
 * The tray's Discord row. While the adapter is starting or running it is the
 * adapter's own health, level and caption as the adapter worked them out (a
 * channel refusing posts is amber even with the gateway connected: the bot is
 * online but cannot do its job). Otherwise it is what only the coordinator
 * knows: the start failed and is retrying, the token was refused, or nothing
 * is running.
 */
export function discordStatusRow(start: DiscordStart, health?: DiscordHealth): StatusRow {
  const row = (level: Level, caption: string): StatusRow => ({
    id: "discord",
    level,
    label: "Discord",
    caption,
  });
  switch (start) {
    case "starting":
    case "running":
      if (health) return row(discordLevel(health), health.caption);
      return start === "starting" ? row("idle", "connecting…") : row("online", "connected");
    case "retrying":
      return row("down", "can't reach Discord · retrying");
    case "tokenRefused":
      return row("down", "Discord refused the bot token · set up the bot again");
    case "notRunning":
      return row("down", "not running");
  }
}

/** The tray level for the adapter's Discord health. */
function discordLevel(health: DiscordHealth): Level {
  switch (health.level) {
    case "ok":
      return "online";
    case "degraded":
      return "idle";
    case "down":
      return "down";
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
function healthFor(status: ServerStatus["status"]): Level {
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
