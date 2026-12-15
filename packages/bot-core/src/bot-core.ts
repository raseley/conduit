/**
 * {@link BotCore} — the coordinator core.
 *
 * The single bridge from a Discord intent to a Rust+ request. It owns one
 * {@link RustPlusClient} per paired server, maps high-level operations and
 * configuration onto client calls + persisted state, and fans `fcm` pairings
 * and client broadcasts into a small set of domain events the discord adapter
 * subscribes to. It imports only `@conduit/rustplus-client` and `@conduit/fcm`
 * — no Discord, no Electron.
 */

import { EventEmitter } from "node:events";

import {
  AuthError,
  EntityNotFoundError,
  RustPlusClient,
  type EntityChange,
  type EntityInfo,
  type GameTime,
  type RustPlusClientOptions,
  type ServerInfo,
  type TeamChatMessage,
  type TeamInfo,
} from "@conduit/rustplus-client";
import {
  AuthError as FcmAuthError,
  ConnectionError as FcmConnectionError,
  FcmService,
  samePushDevice,
  type AlarmNotification,
  type DeathNotification,
  type DeviceCandidate,
  type FcmCredentials,
  type FcmRegisterOptions,
  type PairingNotification,
  type PushStatus,
} from "@conduit/fcm";

import {
  ALARM_FRAME_WINDOW_MS,
  ALARM_PUSH_HOLD_MS,
  alarmPushLevel,
  FrameRecord,
  isLatePush,
  strongestPushoverSeverity,
  type AlarmPushShown,
  type AlarmServerOfflineNotice,
  type AlarmServerRef,
  type AlarmWatchNotice,
} from "./alarms.js";
import {
  PushRecoveryError,
  PushRecoveryStoppedError,
  StateError,
  ValidationError,
  type PushRecoveryFailure,
} from "./errors.js";
import { errorForLog, failureKey } from "./log-error.js";
import {
  duePushNotice,
  PUSH_AUTO_RECOVERY_INTERVAL_MS,
  PUSH_HELD_MS,
  PUSH_NOTICE_MIN_INTERVAL_MS,
  PUSH_OFFLINE_GRACE_MS,
  PUSH_RECOVERY_DWELL_MS,
  PUSH_RECOVERY_REGISTER_RETRY_MS,
  PUSH_RECOVERY_WRITE_RETRY_INITIAL_MS,
  PUSH_RECOVERY_WRITE_RETRY_MAX_MS,
  PUSH_REJECTIONS_FOR_RECOVERY,
  samePushHealth,
  type AlarmNoticeInput,
  type PushActionCause,
  type PushHealth,
  type PushHealthLevel,
  type PushNotice,
} from "./push-health.js";
import type { StateStore } from "./store.js";
import type {
  AlarmNotificationLevel,
  AppConfig,
  DeviceClearCause,
  LegacyPanelIds,
  PairedEntity,
  PairedServer,
  PushoverSeverity,
  PushRecoveryRecord,
  RenewalReminderRecord,
  RoleCapabilityMap,
  ServerPanelIds,
  StoredCredentials,
  SwitchAutoAction,
  SwitchGroup,
} from "./types.js";

/**
 * Default state-lock timeout. bot-core exposes this constant; the
 * timeout UX itself lives in the discord adapter, which restores the prior
 * button state if no confirming broadcast arrives within this window.
 */
export const DEFAULT_STATE_LOCK_TIMEOUT_MS = 10_000;

/**
 * How long the wizard's {@link BotCore.beginPairing} waits for a pairing before
 * resolving `{ paired: false }`: time to start Rust, join the server and click
 * Pair Server in the Rust+ menu.
 */
export const DEFAULT_PAIRING_TIMEOUT_MS = 5 * 60_000;

/** Default switch auto-revert delay (seconds) when none is configured. */
export const SWITCH_AUTO_DELAY_DEFAULT = 300;
/** Minimum accepted switch auto-revert delay (seconds). */
export const SWITCH_AUTO_DELAY_MIN = 30;
/** Maximum accepted switch auto-revert delay (seconds). */
export const SWITCH_AUTO_DELAY_MAX = 3600;

/**
 * Most switches one group holds. Actuating a group spends two requests
 * per member (set, then read back), so ten stays inside the server's 25-token
 * rate-limit bucket, and an adapter can show every member at once.
 */
export const SWITCH_GROUP_MAX_MEMBERS = 10;
/** Longest switch group name accepted, in characters. */
export const SWITCH_GROUP_NAME_MAX = 64;

/**
 * One-shot timer abstraction so the auto-revert engine is testable without real
 * clocks. Mirrors the discord adapter's seam; the host/tests can inject fakes.
 */
export interface TimerProvider {
  setTimer(cb: () => void, ms: number): unknown;
  clearTimer(handle: unknown): void;
}

const defaultTimers: TimerProvider = {
  setTimer: (cb, ms) => setTimeout(cb, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** Minimal structural logger; defaults to a no-op so bot-core is silent. */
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

/** Factory for a {@link RustPlusClient}; injectable so tests pass a fake. */
export type ClientFactory = (opts: RustPlusClientOptions) => RustPlusClient;

/** A single Pushover notification to deliver. */
export interface PushoverMessage {
  /** Pushover application API token. */
  appToken: string;
  /** Pushover user or group key (the recipient). */
  userKey: string;
  /** Notification title. */
  title: string;
  /** Notification body. */
  message: string;
  /** Pushover priority (−2…2); bot-core only uses −1 | 0 | 1. */
  priority: number;
}

/**
 * Delivers a Pushover notification. Injectable so tests pass a fake and the
 * desktop composition root supplies the concrete `fetch`-based sender; defaults
 * to a no-op (Pushover disabled).
 */
export type PushoverNotifier = (msg: PushoverMessage) => Promise<void>;

/** No-op notifier: Pushover is disabled unless the host injects a real sender. */
const noopNotifier: PushoverNotifier = async () => {};

/** Map a per-alarm severity to a Pushover priority. */
export function severityToPriority(severity: PushoverSeverity): number {
  switch (severity) {
    case "low":
      return -1;
    case "medium":
      return 0;
    case "high":
      return 1;
  }
}

/** Construction options for {@link BotCore}. */
export interface BotCoreOptions {
  /** Override the rustplus-client constructor (test seam). */
  clientFactory?: ClientFactory;
  /** Structural logger; defaults to a no-op. */
  logger?: Logger;
  /**
   * Delivers Pushover notifications when a configured smart alarm fires, and
   * for a fresh alarm push shown for a server whose alarms have a severity.
   * Defaults to a no-op; the desktop composition root injects the concrete
   * `fetch`-based sender.
   */
  pushover?: PushoverNotifier;
  /**
   * State-lock timeout the discord adapter should honor. Stored and
   * surfaced via {@link BotCore.stateLockTimeoutMs}; bot-core does not itself
   * arm a timer — the timeout UX is the adapter's.
   */
  stateLockTimeoutMs?: number;
  /** Override the beginPairing() wait window. */
  pairingTimeoutMs?: number;
  /**
   * One-shot timer source for the switch auto-revert engine. Defaults to
   * `setTimeout`/`clearTimeout`; tests inject a controllable fake.
   */
  timers?: TimerProvider;
  /**
   * How long a server that dropped may take to reconnect before it is reported
   * `offline`. Until then it is `reconnecting`, so a short drop does not flap. Defaults to
   * {@link SERVER_OFFLINE_GRACE_MS}.
   */
  offlineGraceMs?: number;
  /** Clock (ms epoch) for a dropped server's `lastSeenAt`. Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * How long a dropped server may take to reconnect before it is reported
 * offline. Long enough to ride out a companion-socket restart (seen live: back
 * in 2 s), short enough that a real outage is reported within a minute.
 */
export const SERVER_OFFLINE_GRACE_MS = 60_000;

/**
 * How much longer than the grace period may pass on the wall clock before a
 * grace timer that fires is taken to have slept through it. An awake timer
 * fires within milliseconds of its due time, so ten extra seconds means the PC
 * was asleep, and the server's reconnect has not had its chance yet.
 */
const GRACE_SLEEP_SLACK_MS = 10_000;

/**
 * A paired server's connection, as adapters show it:
 * - `connected`: the connection is live.
 * - `reconnecting`: it dropped and the client is reconnecting, within the grace
 *   period ({@link BotCoreOptions.offlineGraceMs}), or bot-core is connecting
 *   it for the first time this session (start-up counts as a fresh drop). Show
 *   the last known data; device actions are unavailable.
 * - `offline`: it has not come back (or connected) within the grace period, or
 *   bot-core has not started connecting it.
 */
export type ServerConnectionStatus = "connected" | "reconnecting" | "offline";

/** A server's connection status; see {@link BotCore.getServerStatus}. */
export interface ServerStatus {
  status: ServerConnectionStatus;
  /**
   * When the connection was last known to be live (ms epoch): the moment it
   * dropped. Set while `reconnecting` or `offline` after a drop; absent for a
   * server that has not connected this session.
   */
  lastSeenAt?: number;
  /**
   * For a server that has not connected since bot-core began connecting it
   * (Conduit's start-up, or its pairing): when that began, ms epoch. Start-up
   * counts as a fresh drop: the server is `reconnecting` with the same grace
   * period, and `offline` after it reads "since Conduit started at …" (or,
   * with {@link connectingAfterPairing}, since it was paired).
   */
  connectingSince?: number;
  /**
   * With `connectingSince`: the first connect came from the server's pairing
   * during this session, not from Conduit's start-up, so `connectingSince` is
   * when it was paired rather than when Conduit started.
   */
  connectingAfterPairing?: boolean;
}

/**
 * Domain event payloads emitted by {@link BotCore} for the discord adapter.
 * Each carries the `serverId` so the adapter can route to the right panel.
 */
export interface BotCoreEventMap {
  /**
   * A server was paired (fcm `serverPairing`) and persisted. `repaired` is
   * whether its id was already held: a re-pair of a server Conduit keeps,
   * rather than a new server beside the others. A pairing never removes a
   * server (that is {@link BotCore.removeServer}, on the operator's word).
   */
  serverPaired: [PairedServer, { repaired: boolean }];
  /**
   * A server was removed (via {@link BotCore.removeServer}): its client is
   * gone, and it and its devices are already gone from `listServers` and
   * `listEntities`. Carries the snapshot taken before the removal (the server,
   * its panel message ids included, and its devices) so the adapter can delete
   * its panels and say what is no longer watched. Emitted once per removal;
   * no event names the server afterwards.
   */
  serverRemoved: [{ server: PairedServer; entities: PairedEntity[] }];
  /** An entity was paired (fcm `entityPairing`) and persisted. */
  entityPaired: [PairedEntity];
  /**
   * An entity was removed from state (via {@link BotCore.removeEntity}, or by
   * a device check). It is already gone from `listEntities` by the time this
   * fires. `cause` is set only when a device check removed it (the server said
   * it no longer exists after a re-pair or a wipe): `devicesCleared` then names
   * it with the others, so the adapter writes no line of its own for it.
   */
  entityRemoved: [{ serverId: string; entityId: number; cause?: DeviceClearCause }];
  /**
   * A device check removed at least one device the server says no longer
   * exists (see {@link DevicesCleared}). Emitted once per check, after each
   * device's own `entityRemoved`.
   */
  devicesCleared: [DevicesCleared];
  /**
   * A Rust+ alarm push is to be shown in `#conduit-log` (see
   * {@link AlarmPushShown}). The game server connection is the alarm alert
   * source (`entityChanged`); a push is shown only when that connection could
   * not have alerted the firing: the push names no paired server, it is late
   * and the server's frame record does not show its line already watched when
   * it was sent, or it is fresh and the server is not watched, or has been
   * watched only since {@link ALARM_FRAME_WINDOW_MS} before it was sent or
   * later (or its held push saw the line drop, or no frame within
   * {@link ALARM_PUSH_HOLD_MS}). bot-core has already sent any Pushover
   * notification for it.
   */
  alarmPushShown: [AlarmPushShown];
  /**
   * A `#conduit-log` line about an alarm server's alarms not being watched (see
   * {@link AlarmWatchNotice}): an alarm server went offline or came back, or
   * the PC woke from sleep while an alarm server exists. Posted as it comes and
   * never edited. A failed ✅ or 💤 line is dropped, not retried; the ⚠️
   * `serverOffline` line stays owed (see {@link BotCore.getDueAlarmWatchNotices}),
   * and its event is the adapter's cue to post every owed one.
   */
  alarmWatch: [AlarmWatchNotice];
  /** The operator's player died (fcm `death`). */
  playerDeath: [DeathNotification];
  /** A tier-3 entity-state broadcast (closes a switch state-lock). */
  entityChanged: [{ serverId: string; change: EntityChange }];
  /**
   * An entity's current state, read with `getEntityInfo` when its server
   * (re)connects. Not a change: the value may be the one already shown, and an
   * alarm reported `true` here is not a new firing. Lets the adapter correct a
   * panel whose device changed while the server was unreachable.
   */
  entityRefreshed: [{ serverId: string; entityId: number; info: EntityInfo }];
  /** A team-chat message relayed from a server. */
  teamChat: [{ serverId: string; message: TeamChatMessage }];
  /**
   * A server's connection status changed (see {@link ServerConnectionStatus}).
   * Emitted only on a change. A drop goes `connected` → `reconnecting`; it
   * becomes `offline` only if the server is not back within the grace period, so
   * a short blip is `reconnecting` → `connected`. `reason` is the close reason
   * of a drop. The first connect of a session goes `offline` → `reconnecting`
   * (with `connectingSince`) and on to `connected`, or to `offline` (still with
   * `connectingSince`) if the grace period passes first; so a start-up that
   * connects in time writes no "online" line.
   */
  serverStatusChanged: [
    ServerStatus & {
      serverId: string;
      previous: ServerConnectionStatus;
      reason?: string;
      /**
       * Set on a change to `offline`, and on `offline` → `connected`, for a
       * server with at least one paired alarm: the `alarmWatch` notice emitted
       * right after it is that server's `#conduit-log` line, so the adapter
       * writes no plain offline/online line for it. Servers without alarms keep
       * the plain lines.
       */
      alarmServer?: true;
    },
  ];
  /**
   * The start-on-login preference was set (via {@link BotCore.setStartOnLogin}).
   * bot-core only persists the flag; the desktop host listens for this and
   * applies it to the OS login item.
   */
  startOnLoginChanged: [{ enabled: boolean }];
  /**
   * The operator must sign in with Steam again (on the PC running Conduit) for
   * the companion socket to keep working: the auth token is inside the
   * reminder schedule ({@link AUTH_RENEWAL_MILESTONES_MS}, `expiring`), has
   * expired (`expired`), or the companion socket refused it (`rejected`).
   * Emitted once per milestone and expiry, not on every check; a restart does
   * not repeat a reminder already sent.
   */
  authRenewalNeeded: [AuthRenewalNotice];
  /**
   * bot-core wrote the stored credentials (it is their only writer): a refresh,
   * a Steam sign-in renewal, the first registration, or a Discord bot token
   * save. Carries no secrets, only what changed; see {@link CredentialsChange}.
   */
  credentialsChanged: [CredentialsChange];
  /**
   * The PC woke from sleep, and every server's client and the push listener
   * (if armed) were told to reconnect (see {@link BotCore.resumeFromSleep}).
   * `suspendedAt` is when the sleep began, if the host saw it start;
   * `resumedAt` is bot-core's clock at the wake. Both ms epoch.
   */
  systemResumed: [{ suspendedAt?: number; resumedAt: number }];
  /**
   * The push listener's health changed (see {@link BotCore.getPushHealth}):
   * the new health, and the level it had before. The one source of push status
   * for the tray, the panels and the log.
   */
  pushHealthChanged: [PushHealth & { previous: PushHealthLevel }];
  /**
   * Rejected push credentials were replaced by a new device registration, and
   * the listener restarted on it. `rejectedSince` is when the rejection began
   * (ms epoch): pairing requests sent to the old device since then were lost.
   */
  pushRecovered: [{ rejectedSince: number }];
  /**
   * A `#conduit-log` push notice is due (see {@link BotCore.getDuePushNotice}).
   * The adapter posts it and, only once the post succeeded, calls
   * {@link BotCore.recordPushNoticePosted}. Emitted when a new notice falls
   * due; one not recorded stays due, for the adapter's next ready hook.
   */
  pushNoticeDue: [PushNotice];
}

/**
 * The devices one device check removed from a server: the ones the server said
 * no longer exist, at a re-pair (`repaired`) or at the first connect after its
 * wipe date changed (`wiped`). Ids and the operator's labels, for one
 * `#conduit-log` line naming each.
 */
export interface DevicesCleared {
  serverId: string;
  serverName: string;
  cause: DeviceClearCause;
  devices: { entityId: number; entityType: PairedEntity["entityType"]; label?: string }[];
}

/** Options for {@link BotCore.recoverPush}. */
export interface PushRecoveryOptions {
  /**
   * Opens the Steam sign-in (the host's window) and returns the captured token
   * and, when the redirect carried it, which account signed in (SteamID64).
   * Used when Facepunch refuses the stored Steam token (or it is known to be
   * bad): the token goes straight to the Companion registration of the new
   * device, after the account is checked against the paired servers.
   */
  onSteamLogin?: () => Promise<{ token: string; steamId?: string }>;
}

/** What a credential write changed; see `BotCoreEventMap.credentialsChanged`. */
export interface CredentialsChange {
  /** The Steam (companion auth) token differs from the one stored before. */
  steamTokenChanged: boolean;
  /**
   * The push device registration (FCM/GCM keys, Expo token) differs from the one
   * stored before, as after a first registration.
   */
  deviceChanged: boolean;
}

/** Why the Steam sign-in needs renewing; see `BotCoreEventMap.authRenewalNeeded`. */
export interface AuthRenewalNotice {
  reason: "expiring" | "expired" | "rejected";
  /** ISO-8601 expiry of the current token, when known. */
  expiresAt?: string;
  /**
   * Which reminder this is, in ms before {@link expiresAt}: one of
   * {@link AUTH_RENEWAL_MILESTONES_MS} for `expiring`, `0` for `expired`.
   * Absent for `rejected`, which has no schedule.
   */
  milestoneMs?: number;
}

/** The Steam sign-in's state, from {@link BotCore.checkAuthToken}. */
export type AuthTokenState = "ok" | "missing" | AuthRenewalNotice["reason"];

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;

/**
 * When to remind the operator, in ms before the companion auth token (the
 * Steam login token, valid 14 days) expires: 48h, 24h, 12h, 4h, 3h, 2h, 1h,
 * 30 min, 5 min, 1 min. Expiry itself is the last reminder (`expired`). The
 * desktop host tries an automatic refresh from the first milestone on; a
 * reminder only reaches the operator if that has not renewed the token.
 */
export const AUTH_RENEWAL_MILESTONES_MS: readonly number[] = [
  48 * HOUR_MS,
  24 * HOUR_MS,
  12 * HOUR_MS,
  4 * HOUR_MS,
  3 * HOUR_MS,
  2 * HOUR_MS,
  HOUR_MS,
  30 * MINUTE_MS,
  5 * MINUTE_MS,
  MINUTE_MS,
];

/**
 * The reminder milestone in force at `now`: the smallest one at or above the
 * time left, `0` once the token has expired (or its expiry does not parse), or
 * `undefined` while the token is outside the schedule.
 */
export function authRenewalMilestone(expiresAt: string, now: number): number | undefined {
  const expiry = Date.parse(expiresAt);
  if (Number.isNaN(expiry)) return 0;
  const left = expiry - now;
  if (left <= 0) return 0;
  let current: number | undefined;
  for (const milestone of AUTH_RENEWAL_MILESTONES_MS) {
    if (milestone >= left && (current === undefined || milestone < current)) current = milestone;
  }
  return current;
}

/**
 * The next instant (ms epoch) strictly after `now` at which a reminder
 * milestone (expiry itself included) falls, or `undefined` when the token has
 * already expired or its expiry is unknown. Pure; the host wakes at it.
 */
export function nextAuthRenewalMilestoneAt(
  expiresAt: string | undefined,
  now: number,
): number | undefined {
  if (!expiresAt) return undefined;
  const expiry = Date.parse(expiresAt);
  if (Number.isNaN(expiry)) return undefined;
  let next: number | undefined;
  for (const milestone of [...AUTH_RENEWAL_MILESTONES_MS, 0]) {
    const at = expiry - milestone;
    if (at > now && (next === undefined || at < next)) next = at;
  }
  return next;
}

/** Whether two reminders are the same one (same expiry, reason and milestone). */
function sameReminder(a: RenewalReminderRecord, b: RenewalReminderRecord): boolean {
  return a.reason === b.reason && a.expiresAt === b.expiresAt && a.milestoneMs === b.milestoneMs;
}

type BotCoreEventName = keyof BotCoreEventMap;

interface ManagedClient {
  server: PairedServer;
  client: RustPlusClient;
  /**
   * Entity ids to re-request on every (re)connect (state-lock interest). Seeded
   * once from the persisted entities, grown by {@link BotCore.getEntity}, and
   * shrunk when the server says an entity cannot be reached.
   */
  interest: Set<number>;
  /** Whether {@link interest} has been seeded from the persisted entities. */
  seeded: boolean;
  /** Set by a disconnect: the next `connected` must re-request {@link interest}. */
  needsResync: boolean;
  /**
   * Set when the socket opened after the client dropped a silent line
   * (heartbeat timeout): the server is reported connected only on its first
   * frame, so one that accepts the socket and never answers goes `offline`
   * once, after the grace period, rather than flapping.
   */
  awaitingFrame: boolean;
  /** The re-subscription pass in flight, shared by overlapping triggers. */
  resync: Promise<void> | null;
  /**
   * How many times the client's socket has opened. A re-subscription pass that
   * sees it change was overtaken by a new socket and starts over.
   */
  opens: number;
  /**
   * The value of {@link opens} when a re-subscription pass last finished on
   * that socket: equal to `opens` once the pass since the latest connect is
   * done. Until then the server broadcasts only the entities already
   * re-requested, so its alarms are not watched yet.
   */
  resubscribedOpens: number;
  /**
   * Entity ids requested (`getEntityInfo` answered) on the current socket: the
   * ones the server broadcasts on it. Cleared when a socket opens or drops.
   */
  live: Set<number>;
}

/** A fresh alarm push held until its server's next frame (see `BotCore.holdAlarmPush`). */
interface HeldAlarmPush {
  alarm: AlarmNotification;
  serverId: string;
  /** The {@link ALARM_PUSH_HOLD_MS} backstop. */
  timer: unknown;
}

const defaultClientFactory: ClientFactory = (opts) => new RustPlusClient(opts);

/** Who armed the push listener; see `BotCore.pushListener`. */
type PushListenerOwner = "runtime" | "wizard";

/** The jobs that write the stored credentials, for the log. */
type CredentialJob = "refresh" | "renew" | "register" | "discordBotToken" | "recover";

/**
 * Where automatic push recovery stands:
 * - `idle`: push is not rejected (or not armed).
 * - `dwell`: rejected; waiting out {@link PUSH_RECOVERY_DWELL_MS}, or waiting
 *   for another credential job or for the runtime to own the listener.
 * - `running`: a re-registration is in flight.
 * - `needsAction`: rejected, and someone must act (`cause`).
 */
type RecoveryPhase =
  | { phase: "idle" }
  | { phase: "dwell" }
  | { phase: "running" }
  | {
      phase: "needsAction";
      cause: PushActionCause;
      /** For `steam`: the expiry of the Steam token judged bad, to match its renewal notice. */
      steamExpiresAt?: string;
    };

/** A new push device a recovery prepared, held in memory until it is saved. */
interface RecoveryCandidate {
  device: DeviceCandidate;
  /** Google accepted its login (`testDevice`): a later run goes straight to Facepunch. */
  tested: boolean;
}

/** The outcome of one credential write. */
interface CredentialWrite extends CredentialsChange {
  /**
   * The push device identity (`androidId`, `securityToken`) changed: the
   * listener restarts on a new device, and the handled push ids are cleared.
   */
  identityChanged: boolean;
  /** The game servers must reconnect to pick up the adopted Steam token. */
  reconnect: boolean;
  /** The fcm credentials as written. */
  fcm: FcmCredentials;
}

/** `stored` with a refreshed or renewed Steam token and its expiry; nothing else changes. */
function withSteamToken(stored: StoredCredentials, fresh: FcmCredentials): StoredCredentials {
  return {
    ...stored,
    fcm: {
      ...stored.fcm,
      steamAuthToken: fresh.steamAuthToken,
      steamTokenExpiresAt: fresh.steamTokenExpiresAt,
    },
    steamTokenExpiresAt: fresh.steamTokenExpiresAt,
  };
}

/** What changed between two stored bundles (no secrets in the result). */
function credentialsChange(
  before: StoredCredentials | undefined,
  after: StoredCredentials,
): CredentialsChange {
  return {
    steamTokenChanged: before?.fcm.steamAuthToken !== after.fcm.steamAuthToken,
    deviceChanged:
      before === undefined ||
      before.fcm.expoPushToken !== after.fcm.expoPushToken ||
      !sameJson(before.fcm.fcm, after.fcm.fcm) ||
      !sameJson(before.fcm.gcm, after.fcm.gcm),
  };
}

/** Whether two JSON-serializable values (the opaque FCM/GCM blobs) are the same. */
function sameJson(a: unknown, b: unknown): boolean {
  return a === b || JSON.stringify(a) === JSON.stringify(b);
}

/**
 * The coordinator core. See the class-level docs for the full
 * contract; every Discord interaction resolves to a method here.
 */
export class BotCore extends EventEmitter {
  private readonly store: StateStore;
  private readonly fcm: FcmService;
  private readonly clientFactory: ClientFactory;
  /**
   * The Rust+ companion auth token (the Steam login token) every client offers
   * when it dials the companion socket. Cached from the credential store on
   * `connectServer` and on a credential refresh; clients read it through a getter.
   */
  private companionAuthToken: string | undefined;
  /**
   * The companion socket refused {@link companionAuthToken}. Clients are then
   * offered no token, so a server with a direct address falls back to it, until
   * a new token arrives (refresh or renewal).
   */
  private authTokenRejected = false;
  /**
   * The last `authRenewalNeeded` this process sent, so each is sent once. The
   * same record is persisted on the credentials, so a restart does not repeat it.
   */
  private lastRenewalNotice: AuthRenewalNotice | undefined;
  /** In-flight {@link connectServer} attempts by server id, shared by overlapping calls. */
  private readonly connecting = new Map<string, Promise<void>>();
  /** In-flight {@link removeServer} runs by server id, shared by overlapping calls. */
  private readonly removing = new Map<string, Promise<void>>();
  /**
   * How many times each server has been removed. Work that spans a wait for one
   * server (a {@link connectServer}, a re-subscription pass, a device check)
   * records it and, once the server has been removed, builds and reports
   * nothing more for it: the removal has already cleared everything it held.
   * Kept after the removal, so a server paired again under the same id starts
   * from a count no earlier work recorded.
   */
  private readonly removals = new Map<string, number>();
  /**
   * The device check running for each server (see {@link requestDeviceCheck}),
   * and whether another trigger came while it ran: one check per server at a
   * time, and a trigger that lands mid-check runs the check again after it.
   */
  private readonly deviceChecks = new Map<string, { again: boolean }>();
  private readonly log: Logger;
  private readonly pushover: PushoverNotifier;

  /** State-lock timeout the adapter should honor. */
  readonly stateLockTimeoutMs: number;
  private readonly pairingTimeoutMs: number;
  /** Ends each {@link beginPairing} wait in flight, `{ paired: false }`, when the listener closes. */
  private readonly pairingWaits = new Set<() => void>();

  /** One managed client per connected server, keyed by server id. */
  private readonly clients = new Map<string, ManagedClient>();

  private readonly timers: TimerProvider;

  /** Armed switch auto-revert timers, keyed `${serverId}:${entityId}`. */
  private readonly autoTimers = new Map<string, unknown>();

  /**
   * Each server's connection status, and while reconnecting its grace timer
   * and when that was armed (bot-core's clock). While it is not connected,
   * `logged` holds what this outage has logged already (see
   * {@link logInOutage}); it goes when the server is connected, or with the
   * entry.
   */
  private readonly connection = new Map<
    string,
    ServerStatus & { graceTimer?: unknown; graceArmedAt?: number; logged?: Set<string> }
  >();
  private readonly offlineGraceMs: number;
  private readonly now: () => number;
  /**
   * Servers paired during this session and not yet connected: their first
   * connect reports {@link ServerStatus.connectingAfterPairing}.
   */
  private readonly pairedThisSession = new Set<string>();

  private started = false;

  /**
   * The push listener while it is armed: who armed it, the runtime
   * ({@link startPushListener}) or the wizard's pairing step ({@link beginPairing}),
   * and whether its connection is open. bot-core is the listener's only owner;
   * once armed, only {@link stop} or {@link reset} disarms it. `open` is false
   * only after a re-open on a new device failed: it is still meant to be armed,
   * and the next arm opens it again.
   */
  private pushListener: { by: PushListenerOwner; open: boolean } | undefined;
  /**
   * The open or re-open in flight (an arm, or a restart on a new device), shared
   * by overlapping calls; a stop waits for it.
   */
  private pushListenerArming: Promise<void> | undefined;
  /** The stop in flight; an arm that arrives meanwhile waits for it. */
  private pushListenerStopping: Promise<void> | undefined;

  // Push health (see getPushHealth). Every field below describes the listener
  // bot-core holds armed; closing it resets them.

  /** The push health last reported; `pushHealthChanged` fires when it changes. */
  private pushHealth: PushHealth = { level: "stopped" };
  /** The latest status of the listener's current connection, as fcm reported it. */
  private pushStatus: PushStatus | undefined;
  /**
   * Statuses of this generation or older are ignored: they belong to a
   * connection on a device the listener no longer uses (or, after a re-open on
   * a new device failed, to the old device's connection fcm keeps running).
   */
  private ignorePushGenerationsUpTo = Number.NEGATIVE_INFINITY;
  /** The newest generation any status has carried. */
  private pushGenerationSeen = Number.NEGATIVE_INFINITY;
  /** When the connection was last lost (the drop detected), or the listener (re)opened. */
  private pushDropAt: number | undefined;
  /** The grace period since {@link pushDropAt} has run out. */
  private pushGraceOver = false;
  private pushGraceTimer: unknown;
  /** The current login has held for {@link PUSH_HELD_MS}. */
  private pushHeld = false;
  private pushHeldTimer: unknown;
  /** When the current `listening` began. */
  private pushListeningAt: number | undefined;
  /** When the current rejection began (mirrors `pushRecovery.rejectedSince`). */
  private pushRejectedSince: number | undefined;

  // Automatic push recovery (D4c): re-register the device when Google rejects it.

  private recovery: RecoveryPhase = { phase: "idle" };
  /**
   * The new device a failed run left in memory, reused by the next run of the
   * same rejection; dropped when the rejection ends or the listener closes.
   * Never persisted.
   */
  private recoveryCandidate: RecoveryCandidate | undefined;
  /** The run in flight, shared by a manual call meanwhile. */
  private recoveryRun: Promise<void> | undefined;
  /** Bumped when the listener closes: a run in flight stops at its next step. */
  private recoveryEpoch = 0;
  /**
   * An automatic run was due but held back by another credential job or a
   * listener the wizard owns; it is tried again when that ends.
   */
  private recoveryWaiting = false;
  private recoveryDwellTimer: unknown;
  /** Wakes when the 24 h guard lets an automatic run try again. */
  private recoveryRecheckTimer: unknown;
  /** Waits inside a run (step 4 retries, write retries), resolved `false` when it stops. */
  private readonly recoveryWaits = new Map<unknown, (completed: boolean) => void>();

  // #conduit-log push notices (see getDuePushNotice).

  /**
   * The notice fields of `pushRecovery` (the open notice, and a recovery's
   * "re-registered" line still to post) as this session decided them. What
   * this session posted lives in memory; the disk copy is for the next start.
   * Undefined until the session first sets it, and then the stored fields are
   * read ({@link noticeState}); only {@link reset} clears it. Every
   * push-recovery save writes it over the stored record, so a save that failed
   * is made good by the next one, and a notice posted is posted for this
   * session whether or not the disk took its record (else it would be posted,
   * and ping, again on every status tick while writes fail).
   *
   * A notice whose record never reached the disk is remembered only until
   * Conduit restarts: the next start may post it once more, or leave its
   * closing line out, and a "re-registered" line lost this way is not posted.
   */
  private notices: Pick<PushRecoveryRecord, "noticePosted" | "recoveredPending"> | undefined;
  /** When the last `offline` notice was posted, for the 15-minute limit. */
  private lastOfflineNoticeAt: number | undefined;
  /**
   * When the last `offline` notice that pinged the admins about offline alarm
   * servers was posted: the next pings no sooner than 15 minutes later, so a
   * flapping push connection does not ping on every cycle. In memory, as the
   * 15-minute limit and the flags it goes with are (the persisted notice
   * record is dropped at every "back", so it cannot carry it).
   */
  private lastAlarmPingAt: number | undefined;
  /** Wakes when the 15-minute limit lets a held-back `offline` notice go out. */
  private pushNoticeTimer: unknown;
  /** The notice last announced with `pushNoticeDue`, so each is announced once. */
  private lastDueNoticeKey: string | undefined;

  // Alarm pushes and alarm watching (see alarms.ts).

  /** Each server's frame record: when its line was watched and alive. */
  private readonly frameRecords = new Map<string, FrameRecord>();
  /** Fresh alarm pushes held until their server's next frame, by server id. */
  private readonly heldAlarmPushes = new Map<string, HeldAlarmPush[]>();
  /**
   * Offline alarm servers a posted line said no alarm alert can reach Discord
   * for (push down too), with when push went down: the "already said" flag. In
   * memory only. Set when such a line is recorded posted, cleared by the push
   * "back" line and when the server is back.
   */
  private readonly alarmFlags = new Map<string, { pushDownSince: number }>();
  /**
   * Alarm servers whose ⚠️ offline line is owed: set when an alarm server goes
   * offline, and kept until a post is recorded, the server is back, removed, or
   * named by a pinging push "offline" notice, or bot-core stops or resets. One
   * line per outage: pairing a first alarm on a server already offline owes
   * none. In memory only, and apart from {@link alarmFlags}, which a push
   * "back" line clears.
   */
  private readonly alarmLinesOwed = new Set<string>();

  /**
   * Tail of the credential queue. bot-core is the only writer of the stored
   * credentials, and every write runs on this queue, one at a time, reading the
   * stored bundle afresh when its turn comes (see {@link writeCredentials}).
   */
  private credentialQueue: Promise<void> = Promise.resolve();
  /**
   * Credential jobs in flight, from their start to their end, their Steam
   * window and network steps included (see {@link runCredentialJob}).
   */
  private credentialJobs = 0;
  /**
   * Bumped by every {@link reset}. A credential job records it when it starts,
   * and its write is refused if a reset has happened since: what the job
   * produced belongs to the state the reset wiped.
   */
  private resetEpoch = 0;
  /**
   * Bumped by every {@link stop}. Work that connects servers across a wait (a
   * {@link connectServer}, the reconnect after a credential write) records it
   * and, once a stop has been asked for, builds no client and reconnects no
   * server: the stop has taken every client down, and one built after it
   * would stay connected with nothing left to stop it.
   */
  private stopEpoch = 0;

  constructor(store: StateStore, fcm: FcmService, opts: BotCoreOptions = {}) {
    super();
    this.store = store;
    this.fcm = fcm;
    this.clientFactory = opts.clientFactory ?? defaultClientFactory;
    this.log = opts.logger ?? noopLogger;
    this.pushover = opts.pushover ?? noopNotifier;
    this.stateLockTimeoutMs = opts.stateLockTimeoutMs ?? DEFAULT_STATE_LOCK_TIMEOUT_MS;
    this.pairingTimeoutMs = opts.pairingTimeoutMs ?? DEFAULT_PAIRING_TIMEOUT_MS;
    this.timers = opts.timers ?? defaultTimers;
    this.offlineGraceMs = opts.offlineGraceMs ?? SERVER_OFFLINE_GRACE_MS;
    this.now = opts.now ?? (() => Date.now());
  }

  // Typed event overloads so adapters get exact payload shapes.
  on<E extends BotCoreEventName>(event: E, listener: (...args: BotCoreEventMap[E]) => void): this;
  on(event: string, listener: (...args: never[]) => void): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  private emitEvent<E extends BotCoreEventName>(event: E, ...args: BotCoreEventMap[E]): boolean {
    return super.emit(event, ...args);
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Rehydrate state from the store and wire up fcm pairing/alarm listeners. Does
   * NOT auto-connect servers (the desktop scheduler / adapter decides when to
   * `connectServer`) and does NOT arm the push listener: the host calls
   * {@link startPushListener} once it is bootstrapped, and the listener stays
   * armed, so every in-game pairing reaches `onServerPairing`/`onEntityPairing`
   * without `beginPairing`.
   */
  async start(): Promise<void> {
    if (this.started) return;
    await this.store.load();
    this.wireFcm();
    this.started = true;
    this.log.info({ servers: this.store.listServers().length }, "bot-core started");
  }

  /** Disconnect every client and stop the fcm listener. */
  async stop(): Promise<void> {
    this.stopEpoch += 1;
    this.clearAllAutoTimers();
    for (const entry of this.connection.values()) {
      if (entry.graceTimer !== undefined) this.timers.clearTimer(entry.graceTimer);
    }
    this.connection.clear();
    this.pairedThisSession.clear();
    // A device check still running is abandoned at its next step (it records
    // the stop epoch); its pending flag stays for the next connect.
    this.deviceChecks.clear();
    // A held alarm push is dropped, unresolved (see dropAllHeldAlarmPushes);
    // the record and flags belong to this session's lines.
    this.dropAllHeldAlarmPushes("Conduit is stopping");
    this.frameRecords.clear();
    this.alarmFlags.clear();
    this.alarmLinesOwed.clear();
    // Every client is told to disconnect, and forgotten, before the first
    // close is waited for (a client stops for good the moment `disconnect()`
    // is called). Closed one after another, a client still waiting its turn
    // could reconnect meanwhile, by its own backoff or because the PC woke
    // ({@link resumeFromSleep}), and report its server connected after the
    // statuses above were cleared. Nothing puts a client back while the closes
    // are waited for: see {@link stopEpoch}.
    const closing = [...this.clients.values()].map(async (managed) => {
      try {
        await managed.client.disconnect();
      } catch (err) {
        this.log.warn({ err, serverId: managed.server.id }, "disconnect failed");
      }
    });
    this.clients.clear();
    await Promise.all(closing);
    await this.stopPushListener();
    this.started = false;
  }

  /**
   * Wipe every persisted record, credentials included, back to a fresh install,
   * after stopping the push listener (the desktop host's "Reset configuration").
   * The wipe runs on the credential queue: a credential write already queued
   * lands first, and a credential job still in flight (a refresh, a renewal, the
   * wizard's registration or a bot token save) is refused its write with a
   * `StateError`, so nothing from before the reset is written back.
   */
  async reset(): Promise<void> {
    this.resetEpoch += 1;
    await this.stopPushListener();
    await this.enqueueCredentialJob(() => this.store.clear());
    this.companionAuthToken = undefined;
    this.authTokenRejected = false;
    this.lastRenewalNotice = undefined;
    // The recovery's memory belongs to the wiped state too.
    this.recoveryCandidate = undefined;
    this.notices = undefined;
    this.pushRejectedSince = undefined;
    this.lastOfflineNoticeAt = undefined;
    this.lastAlarmPingAt = undefined;
    this.lastDueNoticeKey = undefined;
    // The host always runs stop() first, which drops them; this is for safety,
    // so no backstop fires after the wipe and shows a push for a server gone.
    this.dropAllHeldAlarmPushes("Conduit is being reset");
    this.deviceChecks.clear();
    this.frameRecords.clear();
    this.alarmFlags.clear();
    this.alarmLinesOwed.clear();
    this.log.info({}, "bot-core: state reset");
  }

  // ── push listener (bot-core is its only owner) ─────────────────────────────

  /**
   * Arm the push listener with the stored credentials and the handled push ids
   * (so nothing is replayed): the runtime's only way to start it. A no-op when
   * it is already armed; one the wizard armed is taken over as is. Pairings,
   * alarms and death notices all arrive on it, so once armed it stays armed until
   * {@link stop} or {@link reset}. Rejects with `AuthError` when nothing is
   * stored, or with whatever the push service threw.
   */
  async startPushListener(): Promise<void> {
    await this.armPushListener("runtime");
  }

  private async armPushListener(by: PushListenerOwner): Promise<void> {
    // Wait, then check and claim the slot with no await in between, so two
    // callers that waited on the same open never both open.
    for (let busy = this.pushListenerBusy(); busy; busy = this.pushListenerBusy()) {
      await busy.catch(() => {});
    }
    const owned = this.pushListener;
    if (owned) {
      if (by === "runtime" && owned.by === "wizard") {
        owned.by = "runtime";
        this.log.info({}, "push listener: the runtime takes over the one the wizard armed");
        // An automatic recovery held back while the wizard owned it may run now.
        if (this.recoveryWaiting) void this.tryAutoRecovery("the runtime took over the listener");
      }
      if (owned.open) return;
      // Its re-open on a new device failed: it is still armed, so open it again.
      return this.inPushListenerSlot(() => this.reopenPushListener(owned, true, true));
    }
    return this.inPushListenerSlot(() => this.openPushListener(by));
  }

  /** The stop, or else the open or re-open, of the push listener in flight, if any. */
  private pushListenerBusy(): Promise<void> | undefined {
    return this.pushListenerStopping ?? this.pushListenerArming;
  }

  /** Run an open or re-open as the one in flight, so overlapping calls and stops wait for it. */
  private inPushListenerSlot(open: () => Promise<void>): Promise<void> {
    const run = open().finally(() => {
      this.pushListenerArming = undefined;
    });
    this.pushListenerArming = run;
    return run;
  }

  private async openPushListener(by: PushListenerOwner): Promise<void> {
    const credentials = await this.requireFcmCredentials();
    const persistentIds = await this.store.getPersistentIds();
    this.beginPushTracking();
    try {
      await this.fcm.startListening(credentials, persistentIds);
    } catch (err) {
      // Nothing was armed: no health to track.
      this.endPushTracking();
      throw err;
    }
    this.pushListener = { by, open: true };
    this.log.info({ by, persistentIds: persistentIds.length }, "push listener armed");
    this.updatePushHealth();
  }

  /**
   * Re-open an armed push listener on the stored device registration, after a
   * write replaced it: the old connection belongs to a device Facepunch no
   * longer sends to. A no-op while the listener is not armed. `newDevice`: the
   * device identity changed, so fcm opens a new connection (a new generation)
   * and the health starts over on it.
   */
  private async restartPushListener(newDevice: boolean): Promise<void> {
    for (let busy = this.pushListenerBusy(); busy; busy = this.pushListenerBusy()) {
      await busy.catch(() => {});
    }
    const owned = this.pushListener;
    if (!owned) return;
    await this.inPushListenerSlot(() => this.reopenPushListener(owned, false, newDevice));
  }

  /**
   * Open `owned`'s connection again on the stored credentials. A failure keeps
   * the ownership (the listener is still meant to be armed) but marks it closed,
   * so the next {@link startPushListener} or {@link beginPairing} opens it; it
   * rejects only when an arm asked (`rethrow`), so that caller hears why.
   */
  private async reopenPushListener(
    owned: { by: PushListenerOwner; open: boolean },
    rethrow: boolean,
    newDevice: boolean,
  ): Promise<void> {
    try {
      const credentials = await this.requireFcmCredentials();
      const persistentIds = await this.store.getPersistentIds();
      // Before the start, which bumps fcm's generation: every status from the
      // connection being replaced is ignored from here on. A start on the same
      // device keeps its connection (and generation), so nothing starts over.
      if (newDevice) this.beginPushTracking();
      await this.fcm.startListening(credentials, persistentIds);
      owned.open = true;
      this.log.info({ by: owned.by }, "push listener re-opened on the stored device");
      this.updatePushHealth();
    } catch (err) {
      // Nothing is open on the stored device, and whatever was running still
      // is: fcm rejects only device ids it cannot use, and checks them before
      // it touches a running listener (with nothing stored, it is not asked at
      // all). So after a failed re-open on a new device the old device's
      // connection is still up, until the next arm gets through (fcm replaces
      // it then) or a stop closes it.
      // fcm's status then still describes that old connection, so the health
      // must not read it: the listener counts as stopped until a re-open gets
      // through (its statuses are ignored, see beginPushTracking).
      owned.open = false;
      this.log.error(
        { err, by: owned.by },
        "push listener re-open failed; the next arm opens it again",
      );
      this.updatePushHealth();
      if (rethrow) throw err;
    }
  }

  private stopPushListener(): Promise<void> {
    if (!this.pushListenerStopping) {
      this.pushListenerStopping = this.closePushListener().finally(() => {
        this.pushListenerStopping = undefined;
      });
    }
    return this.pushListenerStopping;
  }

  private async closePushListener(): Promise<void> {
    // An open in flight would leave its new connection behind: let it land first.
    if (this.pushListenerArming) await this.pushListenerArming.catch(() => {});
    // Disarmed before the connection closes, so nothing reads as armed meanwhile.
    const owned = this.pushListener;
    this.pushListener = undefined;
    // No pairing can arrive now: a wizard's wait ends here rather than time out
    // later, in the middle of a wait begun after a reset.
    for (const end of [...this.pairingWaits]) end();
    this.endPushTracking();
    try {
      await this.fcm.stopListening();
    } catch (err) {
      this.log.warn({ err }, "fcm.stopListening failed");
    }
    if (owned) this.log.info({ by: owned.by }, "push listener stopped");
  }

  // ── push health (bot-core holds the one copy) ───────────────────────────────
  //
  // bot-core follows fcm's `pushStatusChanged` and turns it into one
  // PushHealth that the tray, the panels and the log all read. A connection
  // lost (or a listener just opened) is `connecting` for a 60 s grace, then red
  // by its last failure; a login counts as `listening` only once it has held
  // 10 s, and until then the level before it stands, so a login that drops at
  // once never turns the row green or restarts the grace. Three credential
  // rejections in a row start the automatic recovery (see recoverPush).

  /**
   * The push listener's health (see {@link PushHealthLevel}). `stopped` until
   * the listener is armed, and after a stop or reset. Changes are announced by
   * `pushHealthChanged`.
   */
  getPushHealth(): PushHealth {
    return copyPushHealth(this.pushHealth);
  }

  /**
   * A listener is being opened, or re-opened on a new device: the health starts
   * over on its connection. Every status of an earlier generation is ignored
   * from here on, `connecting` since now, and a rejection of the old device is
   * over (a recovery in flight is not touched: it is the one re-opening).
   */
  private beginPushTracking(): void {
    this.ignorePushGenerationsUpTo = this.pushGenerationSeen;
    this.pushStatus = undefined;
    this.clearPushTimer("held");
    this.pushHeld = false;
    this.pushListeningAt = undefined;
    // A recovery re-opening on its new device keeps the rejection's start
    // until it finishes, so its row does not jump meanwhile.
    if (this.recovery.phase !== "running") this.pushRejectedSince = undefined;
    this.endRejection("a new push connection is being opened");
    this.pushDropAt = this.now();
    this.restartPushGrace();
    this.updatePushHealth();
  }

  /** The listener was closed (stop, reset) or never armed: nothing is tracked. */
  private endPushTracking(): void {
    this.ignorePushGenerationsUpTo = this.pushGenerationSeen;
    this.pushStatus = undefined;
    this.clearPushTimer("held");
    this.clearPushTimer("grace");
    this.pushHeld = false;
    this.pushGraceOver = false;
    this.pushDropAt = undefined;
    this.pushListeningAt = undefined;
    this.cancelRecovery();
    this.updatePushHealth();
  }

  private onPushStatus(status: PushStatus): void {
    this.pushGenerationSeen = Math.max(this.pushGenerationSeen, status.generation);
    if (status.generation <= this.ignorePushGenerationsUpTo) {
      this.log.debug(
        { generation: status.generation, state: status.state },
        "push status from a replaced connection ignored",
      );
      return;
    }
    const previous = this.pushStatus;
    this.pushStatus = status;
    if (status.state === "connected") {
      const sameLogin =
        previous?.state === "connected" &&
        previous.generation === status.generation &&
        previous.connectedAt === status.connectedAt;
      if (!sameLogin) this.onPushLogin(status);
    } else {
      this.clearPushTimer("held");
      if (previous?.state === "connected" && this.pushHeld) this.onPushDropped(status);
      this.pushHeld = false;
      if (
        status.state === "connecting" &&
        status.consecutiveRejections >= PUSH_REJECTIONS_FOR_RECOVERY
      ) {
        this.onPushRejected(status);
      }
    }
    this.updatePushHealth();
  }

  /**
   * A login: Google accepts the device, so a rejection is over. It counts as
   * `listening` once it has held {@link PUSH_HELD_MS} from `connectedAt` (fcm
   * reports nothing at that mark for a clean login, so bot-core times it).
   */
  private onPushLogin(status: PushStatus): void {
    this.clearPushTimer("held");
    this.pushHeld = false;
    const { generation } = status;
    const connectedAt = status.connectedAt ?? this.now();
    const waitMs = Math.max(0, connectedAt + PUSH_HELD_MS - this.now());
    this.pushHeldTimer = this.timers.setTimer(() => {
      this.pushHeldTimer = undefined;
      this.onPushLoginHeld(generation, connectedAt);
    }, waitMs);
    this.endRejection("Google accepted the push login");
  }

  private onPushLoginHeld(generation: number, connectedAt: number): void {
    const status = this.pushStatus;
    if (
      status?.state !== "connected" ||
      status.generation !== generation ||
      status.connectedAt !== connectedAt
    ) {
      return;
    }
    this.pushHeld = true;
    this.pushListeningAt = this.now();
    this.pushDropAt = undefined;
    this.clearPushTimer("grace");
    this.pushGraceOver = false;
    this.pushRejectedSince = undefined;
    if (this.store.getConfig().pushRecovery?.rejectedSince !== undefined) {
      void this.persistPushRecovery((r) => {
        delete r.rejectedSince;
      }).catch((err: unknown) => {
        this.log.warn({ err }, "push recovery: clearing the rejection time failed");
      });
    }
    this.updatePushHealth();
  }

  /** A login that had held ended: a fresh drop, detected now. */
  private onPushDropped(status: PushStatus): void {
    this.pushDropAt = this.now();
    this.pushListeningAt = undefined;
    this.log.info({ lastFailure: status.lastFailure }, "push connection lost");
    this.restartPushGrace();
  }

  /** (Re)start the push grace period from now. */
  private restartPushGrace(): void {
    this.clearPushTimer("grace");
    this.pushGraceOver = false;
    const armedAt = this.now();
    this.pushGraceTimer = this.timers.setTimer(() => {
      this.pushGraceTimer = undefined;
      this.onPushGraceElapsed(armedAt);
    }, PUSH_OFFLINE_GRACE_MS);
  }

  /** As for a server's grace (onGraceElapsed): a grace slept through starts again. */
  private onPushGraceElapsed(armedAt: number): void {
    const elapsedMs = this.now() - armedAt;
    if (elapsedMs > PUSH_OFFLINE_GRACE_MS + GRACE_SLEEP_SLACK_MS) {
      this.log.info({ elapsedMs }, "push grace period slept through: restarting it from now");
      this.restartPushGrace();
      return;
    }
    this.pushGraceOver = true;
    this.updatePushHealth();
  }

  private clearPushTimer(which: "grace" | "held"): void {
    const handle = which === "grace" ? this.pushGraceTimer : this.pushHeldTimer;
    if (handle === undefined) return;
    this.timers.clearTimer(handle);
    if (which === "grace") this.pushGraceTimer = undefined;
    else this.pushHeldTimer = undefined;
  }

  /** The health the current state calls for; see {@link PushHealthLevel}. */
  private computePushHealth(): PushHealth {
    const owned = this.pushListener;
    // Not armed, or armed but not open on the stored device (a re-open on a
    // new device failed): nothing listens for that device, whatever fcm says
    // about the old one, and nothing retries until the next arm.
    if (!owned?.open) return { level: "stopped" };
    const rejectedSince = this.pushRejectedSince ?? this.pushDropAt;
    switch (this.recovery.phase) {
      case "needsAction":
        return withSince(
          { level: "rejected", needsAction: { cause: this.recovery.cause } },
          rejectedSince,
        );
      case "dwell":
      case "running":
        return withSince({ level: "recovering" }, rejectedSince);
      case "idle":
        break;
    }
    const status = this.pushStatus;
    if (status?.state === "connected") {
      if (this.pushHeld) return { level: "listening" };
      // A login not yet held: the level before it stands, with its since.
      return this.pushHealth.level === "stopped"
        ? withSince({ level: "connecting" }, this.pushDropAt)
        : copyPushHealth(this.pushHealth);
    }
    if (!this.pushGraceOver) return withSince({ level: "connecting" }, this.pushDropAt);
    // Google answered but not usefully (`refused`), or rejected the device
    // fewer than three times in a row: "Google not responding". No failure
    // recorded yet (the first attempt still running) reads as unreachable.
    const level =
      status?.lastFailure === "refused" || status?.lastFailure === "credentials"
        ? "googleErrors"
        : "unreachable";
    return withSince({ level }, this.pushDropAt);
  }

  /** Recompute the health; announce it if it changed, then the notice it makes due. */
  private updatePushHealth(): void {
    const next = this.computePushHealth();
    const previous = this.pushHealth;
    if (!samePushHealth(previous, next)) {
      this.pushHealth = next;
      const red = next.level !== "listening" && next.level !== "connecting";
      this.log[red ? "warn" : "info"](
        {
          // Not "level": pino would overwrite the line's own log level with it.
          health: next.level,
          previous: previous.level,
          since: next.since,
          cause: next.needsAction?.cause,
          lastFailure: this.pushStatus?.lastFailure,
        },
        "push health changed",
      );
      try {
        this.emitEvent("pushHealthChanged", { ...copyPushHealth(next), previous: previous.level });
      } catch (err) {
        this.log.warn({ err }, "a pushHealthChanged listener threw");
      }
    }
    this.updateDueNotice();
  }

  // ── automatic push recovery (D4c) ──────────────────────────────────────────
  //
  // Google rejecting the device's credentials is fixed only by a new device
  // registration (a Steam renewal keeps the device). After three rejections in
  // a row and a 10-minute dwell with no successful login, bot-core registers a
  // new device: it persists the attempt time first, prepares the device with
  // Google and Expo, checks Google accepts its login, registers it with
  // Facepunch using the stored Steam token, saves the new bundle in one write
  // through the credential queue, and restarts the listener on it. Nothing is
  // persisted or sent to Facepunch before the device has passed its login test.

  /**
   * Re-register rejected push credentials now: the manual path (the tray's "Try
   * again now", or "Sign in with Steam again" while push is rejected). Runs the
   * same flow as the automatic one, without its dwell or 24 h guard, reusing a
   * new device a failed run left in memory. When Facepunch refuses the stored
   * Steam token (or it is known to be bad) and `opts.onSteamLogin` is given,
   * it signs in with Steam (checking the account against the paired servers)
   * and registers with that token. A run already in flight is joined.
   *
   * Resolves once the new device is saved and the listener restarted on it
   * (`pushRecovered`). Rejects with a {@link PushRecoveryError} whose `failure`
   * says what would fix it, with whatever `onSteamLogin` threw (unchanged),
   * with a `PushRecoveryStoppedError` when a stop or reset cut it short (even
   * after the new device was saved: nothing listens on it until Conduit runs
   * again), or with a `StateError` when the listener is not running or not
   * rejected.
   */
  recoverPush(opts: PushRecoveryOptions = {}): Promise<void> {
    if (this.recoveryRun) {
      this.log.info({}, "push recovery: joining the run in flight");
      return this.recoveryRun;
    }
    if (!this.pushListener?.open) {
      return Promise.reject(
        new StateError("The push listener is not running, so there is nothing to recover"),
      );
    }
    if (this.recovery.phase === "idle" && !this.stillRejected()) {
      return Promise.reject(
        new StateError("Google has not rejected the push credentials; nothing to recover"),
      );
    }
    this.log.info(
      { reuse: this.recoveryCandidate !== undefined, steamLogin: Boolean(opts.onSteamLogin) },
      "push recovery: re-registering now, as asked",
    );
    return this.startRecovery({ automatic: false, onSteamLogin: opts.onSteamLogin });
  }

  /** The current connection is not up and Google rejected the device three times in a row. */
  private stillRejected(): boolean {
    const status = this.pushStatus;
    return (
      status !== undefined &&
      status.state === "connecting" &&
      status.consecutiveRejections >= PUSH_REJECTIONS_FOR_RECOVERY
    );
  }

  /** Three rejections in a row: start the dwell, unless the recovery already runs its course. */
  private onPushRejected(status: PushStatus): void {
    if (!this.pushListener?.open) return;
    if (this.pushRejectedSince === undefined) {
      // A rejection that outlived a restart keeps its start, so its notice is
      // not posted again.
      const persisted = this.store.getConfig().pushRecovery?.rejectedSince;
      const since = persisted ?? this.pushDropAt ?? this.now();
      this.pushRejectedSince = since;
      if (persisted === undefined) {
        void this.persistPushRecovery((r) => {
          r.rejectedSince = since;
        }).catch((err: unknown) => {
          this.log.warn({ err }, "push recovery: saving the rejection time failed");
        });
      }
    }
    if (this.recovery.phase !== "idle") return;
    this.recovery = { phase: "dwell" };
    this.log.warn(
      { rejections: status.consecutiveRejections, dwellMs: PUSH_RECOVERY_DWELL_MS },
      "push credentials rejected by Google; re-registering if still rejected after the dwell",
    );
    this.armRecoveryDwell();
  }

  /**
   * (Re)start the dwell from now: a new device only if Google still rejects
   * this one after ten minutes with no successful login. A swap cannot be
   * undone and loses the pushes Google still holds for the old device, so a
   * short fault at Google must not cost them. A sleep is not part of the
   * dwell: one slept through starts again at the wake (as the graces do), since
   * the rejections it counted are from before the sleep and the listener has
   * not tried to log in since.
   */
  private armRecoveryDwell(): void {
    this.clearRecoveryTimer("dwell");
    const armedAt = this.now();
    this.recoveryDwellTimer = this.timers.setTimer(() => {
      this.recoveryDwellTimer = undefined;
      const elapsedMs = this.now() - armedAt;
      if (elapsedMs > PUSH_RECOVERY_DWELL_MS + GRACE_SLEEP_SLACK_MS) {
        this.log.info({ elapsedMs }, "push recovery dwell slept through: restarting it from now");
        this.armRecoveryDwell();
        return;
      }
      void this.tryAutoRecovery("the dwell ended");
    }, PUSH_RECOVERY_DWELL_MS);
  }

  /** A login, or a new connection: whatever the rejection had started is over. */
  private endRejection(why: string): void {
    const { phase } = this.recovery;
    if (phase !== "dwell" && phase !== "needsAction") return;
    this.clearRecoveryTimer("dwell");
    this.clearRecoveryTimer("recheck");
    this.recoveryWaiting = false;
    this.recovery = { phase: "idle" };
    // A device a failed run left belongs to this episode: one reused weeks
    // later would skip its login test with Google, who may have dropped it.
    this.recoveryCandidate = undefined;
    this.log.info({ was: phase, why }, "push rejection over");
  }

  /**
   * Run the automatic recovery if every guard allows it: the dwell has passed
   * and push is still rejected; the runtime owns the listener (the wizard
   * registers a device of its own); no other credential job is running (the
   * wizard's Steam step is one); the Steam token is not known to be bad (then
   * it needs a Steam sign-in); and no automatic attempt in the last 24 h.
   * Never throws: a failure lands in the health.
   */
  private async tryAutoRecovery(trigger: string): Promise<void> {
    const { phase } = this.recovery;
    if (phase !== "dwell" && phase !== "needsAction") return;
    if (this.recoveryDwellTimer !== undefined) return;
    const owned = this.pushListener;
    if (!owned?.open) return;
    if (!this.stillRejected()) {
      this.endRejection("push is no longer rejected");
      this.updatePushHealth();
      return;
    }
    if (owned.by !== "runtime") {
      this.holdRecovery("the setup wizard owns the push listener", trigger);
      return;
    }
    if (this.credentialJobs > 0) {
      this.holdRecovery("another credential job is running", trigger);
      return;
    }
    this.recoveryWaiting = false;
    const epoch = this.recoveryEpoch;
    let stored: StoredCredentials | undefined;
    try {
      stored = await this.store.getCredentials();
    } catch (err) {
      this.log.warn({ err }, "push recovery: reading the stored credentials failed");
      return;
    }
    // Checked again after the read: a stop, a login, a run or a job may have
    // come meanwhile.
    if (epoch !== this.recoveryEpoch || !stored) return;
    if (this.recovery.phase !== "dwell" && this.recovery.phase !== "needsAction") return;
    if (!this.stillRejected()) return;
    if (this.credentialJobs > 0) {
      this.holdRecovery("another credential job is running", trigger);
      return;
    }
    if (this.steamTokenKnownBad(stored)) {
      this.needsPushAction("steam", "the Steam token is refused or expired", {
        steamExpiresAt: stored.steamTokenExpiresAt,
      });
      return;
    }
    const last = this.store.getConfig().pushRecovery?.lastAutoAttemptAt;
    // The 24 h guard: at most one automatic swap a day, counted across
    // restarts. A swap cannot be undone and loses the pushes Google still holds
    // for the old device; a crash loop, or a new device rejected too, must not
    // repeat it every boot or every dwell.
    if (last !== undefined && this.now() - last < PUSH_AUTO_RECOVERY_INTERVAL_MS) {
      this.needsPushAction("google", "an automatic re-registration ran in the last 24 h");
      return;
    }
    this.log.info({ trigger }, "push recovery: starting an automatic re-registration");
    this.startRecovery({ automatic: true }).catch(() => {
      // Logged and reported through the health by the run itself.
    });
  }

  /** An automatic run is due but must wait for `why` to end; it is tried again then. */
  private holdRecovery(why: string, trigger: string): void {
    if (!this.recoveryWaiting) this.log.info({ why, trigger }, "push recovery: waiting");
    this.recoveryWaiting = true;
  }

  /** Push is rejected and someone must act (`cause`); the automatic path looks again later. */
  private needsPushAction(
    cause: PushActionCause,
    why: string,
    extra: { steamExpiresAt?: string } = {},
  ): void {
    this.recovery = { phase: "needsAction", cause, ...extra };
    this.log.warn({ cause, why }, "push recovery: needs action");
    if (cause !== "steam") this.armRecoveryRecheck();
    else this.clearRecoveryTimer("recheck");
    this.updatePushHealth();
  }

  /**
   * Wake when the 24 h guard next allows an automatic run. A Steam cause waits
   * for a new Steam token instead (see afterCredentialWrite).
   */
  private armRecoveryRecheck(): void {
    this.clearRecoveryTimer("recheck");
    const now = this.now();
    const last = this.store.getConfig().pushRecovery?.lastAutoAttemptAt;
    const at =
      last !== undefined && last + PUSH_AUTO_RECOVERY_INTERVAL_MS > now
        ? last + PUSH_AUTO_RECOVERY_INTERVAL_MS
        : now + PUSH_AUTO_RECOVERY_INTERVAL_MS;
    this.recoveryRecheckTimer = this.timers.setTimer(() => {
      this.recoveryRecheckTimer = undefined;
      void this.tryAutoRecovery("the daily retry came round");
    }, at - now);
  }

  private clearRecoveryTimer(which: "dwell" | "recheck"): void {
    const handle = which === "dwell" ? this.recoveryDwellTimer : this.recoveryRecheckTimer;
    if (handle === undefined) return;
    this.timers.clearTimer(handle);
    if (which === "dwell") this.recoveryDwellTimer = undefined;
    else this.recoveryRecheckTimer = undefined;
  }

  /** The listener closed: stop a run in flight at its next step, and every timer. */
  private cancelRecovery(): void {
    this.recoveryEpoch += 1;
    this.clearRecoveryTimer("dwell");
    this.clearRecoveryTimer("recheck");
    for (const [handle, resolve] of this.recoveryWaits) {
      this.timers.clearTimer(handle);
      resolve(false);
    }
    this.recoveryWaits.clear();
    this.recoveryWaiting = false;
    this.recovery = { phase: "idle" };
    this.recoveryCandidate = undefined;
  }

  /** The companion socket refused the Steam token, or it has expired. */
  private steamTokenKnownBad(stored: StoredCredentials): boolean {
    if (this.authTokenRejected) return true;
    const expiry = Date.parse(stored.steamTokenExpiresAt);
    return Number.isNaN(expiry) || expiry <= this.now();
  }

  private startRecovery(opts: { automatic: boolean } & PushRecoveryOptions): Promise<void> {
    this.clearRecoveryTimer("dwell");
    this.clearRecoveryTimer("recheck");
    this.recoveryWaiting = false;
    this.recovery = { phase: "running" };
    this.updatePushHealth();
    const run = this.runCredentialJob("recover", (resetEpoch) => this.recover(resetEpoch, opts));
    const tracked = run.finally(() => {
      if (this.recoveryRun === tracked) this.recoveryRun = undefined;
    });
    this.recoveryRun = tracked;
    return tracked;
  }

  /** One recovery run; any failure leaves the health at "needs action". */
  private async recover(
    resetEpoch: number,
    opts: { automatic: boolean } & PushRecoveryOptions,
  ): Promise<void> {
    const epoch = this.recoveryEpoch;
    const abandoned = (): boolean => epoch !== this.recoveryEpoch;
    try {
      await this.recoverSteps(resetEpoch, opts, abandoned);
    } catch (err) {
      if (!abandoned() && this.recovery.phase === "running") {
        // A failure with no cause of its own (a store error, say): ask for
        // the daily retry rather than leave the row amber.
        this.log.warn({ err }, "push recovery failed");
        this.needsPushAction("google", "the recovery failed unexpectedly");
      }
      throw err;
    }
  }

  private async recoverSteps(
    resetEpoch: number,
    opts: { automatic: boolean } & PushRecoveryOptions,
    abandoned: () => boolean,
  ): Promise<void> {
    // 1. The attempt time, before any network call: a crash loop under
    // start-on-login must not create a device per boot.
    if (opts.automatic) {
      try {
        await this.persistPushRecovery((r) => {
          r.lastAutoAttemptAt = this.now();
        });
      } catch (err) {
        this.failRecovery(
          "google",
          "the attempt time could not be saved, so no device was registered",
          err,
        );
      }
      if (abandoned()) throw recoveryStopped();
    }

    // 2. A new device with Google and Expo, unless a failed run left one.
    let candidate = this.recoveryCandidate;
    if (candidate) {
      this.log.info(
        { tested: candidate.tested },
        "push recovery: reusing the device prepared before",
      );
    } else {
      let device: DeviceCandidate;
      try {
        device = await this.fcm.prepareDevice();
      } catch (err) {
        if (abandoned()) throw recoveryStopped();
        this.failRecovery("google", "Google refused a new push registration", err);
      }
      if (abandoned()) throw recoveryStopped();
      candidate = { device, tested: false };
      this.recoveryCandidate = candidate;
    }

    // 3. Google must accept the new device's login before anything is sent to
    // Facepunch or saved.
    if (!candidate.tested) {
      try {
        await this.fcm.testDevice(candidate.device);
      } catch (err) {
        if (abandoned()) throw recoveryStopped();
        if (err instanceof FcmConnectionError && err.failure === "credentials") {
          // Rejected too: a protocol change or a bug of ours. Nothing is kept.
          this.recoveryCandidate = undefined;
          this.failRecovery(
            "ourBug",
            "Google rejected the new push device too; nothing was sent to Facepunch",
            err,
          );
        }
        this.failRecovery(
          "google",
          "the new push device's login could not be checked; nothing was sent to Facepunch",
          err,
        );
      }
      if (abandoned()) throw recoveryStopped();
      candidate.tested = true;
    }

    // 4. Facepunch, with the stored Steam token (or a fresh sign-in).
    const fresh = await this.registerRecoveredDevice(candidate.device, opts, abandoned);
    if (abandoned()) throw recoveryStopped();

    // 5. One write of the new bundle, then the listener on it.
    const write = await this.saveRecoveredDevice(fresh, resetEpoch, abandoned);
    this.recoveryCandidate = undefined;
    const rejectedSince =
      this.pushRejectedSince ??
      this.store.getConfig().pushRecovery?.rejectedSince ??
      this.pushDropAt ??
      this.now();
    // The "re-registered" line is due from the write on, and saved with the
    // recovery: a stop or a restart before it is posted must still post it, or
    // the new device's first login would read as Google taking the old one
    // back, and nobody would be told to pair again. If that save fails, the
    // next push-recovery save carries it; a restart before any succeeds loses
    // the line. Not after a reset, which wiped the state this belongs to.
    if (resetEpoch === this.resetEpoch) {
      this.notices = { ...this.noticeState(), recoveredPending: { rejectedSince } };
      try {
        await this.persistPushRecovery((r) => {
          delete r.rejectedSince;
        });
      } catch (err) {
        this.log.warn({ err }, "push recovery: saving the re-registration failed");
      }
    }
    // Restarts the listener on the new device (its old generation's status is
    // ignored from then on) and reconnects the servers with the new Steam token.
    await this.afterCredentialWrite(write);
    // Stopped or reset meanwhile: the new device is saved, but nothing listens
    // on it until Conduit runs again, so this is not reported as fixed.
    if (abandoned()) throw recoveryStopped();
    this.recovery = { phase: "idle" };
    this.pushRejectedSince = undefined;
    this.log.info({ rejectedSince }, "push recovery: re-registered; listening on the new device");
    try {
      this.emitEvent("pushRecovered", { rejectedSince });
    } catch (err) {
      this.log.warn({ err }, "a pushRecovered listener threw");
    }
    this.updatePushHealth();
  }

  /**
   * Step 4: register the new device with Facepunch. The stored Steam token
   * first, unless it is known to be bad; a refusal then signs in with Steam
   * when the caller can (`onSteamLogin`), once. An automatic run retries a
   * registration that got no answer on the same device for about 15 minutes.
   */
  private async registerRecoveredDevice(
    device: DeviceCandidate,
    opts: { automatic: boolean } & PushRecoveryOptions,
    abandoned: () => boolean,
  ): Promise<FcmCredentials> {
    const stored = await this.requireStoredCredentials();
    const steamExpiresAt = stored.steamTokenExpiresAt;
    let token = stored.fcm.steamAuthToken;
    let signedIn = false;
    if (this.steamTokenKnownBad(stored)) {
      if (!opts.onSteamLogin) {
        this.failRecovery("steam", "the stored Steam token is refused or expired", undefined, {
          steamExpiresAt,
        });
      }
      token = await this.recoverySteamSignIn(opts.onSteamLogin, abandoned, steamExpiresAt);
      signedIn = true;
    }
    for (;;) {
      try {
        return await this.completeRecoveredRegistration(device, token, opts.automatic, abandoned);
      } catch (err) {
        if (abandoned()) throw recoveryStopped();
        if (err instanceof FcmAuthError) {
          if (opts.onSteamLogin && !signedIn) {
            token = await this.recoverySteamSignIn(opts.onSteamLogin, abandoned, steamExpiresAt);
            signedIn = true;
            continue;
          }
          this.failRecovery("steam", "Facepunch refused the Steam token", err, {
            steamExpiresAt,
          });
        }
        this.failRecovery(
          "google",
          "Facepunch could not be reached to register the new push device",
          err,
        );
      }
    }
  }

  /** The Companion registration, retried (automatic runs only) while it gets no answer. */
  private async completeRecoveredRegistration(
    device: DeviceCandidate,
    token: string,
    automatic: boolean,
    abandoned: () => boolean,
  ): Promise<FcmCredentials> {
    const delays = automatic ? PUSH_RECOVERY_REGISTER_RETRY_MS : [];
    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.fcm.completeRegistration(device, token);
      } catch (err) {
        const delayMs = delays[attempt];
        if (err instanceof FcmAuthError || delayMs === undefined || abandoned()) throw err;
        this.log.info(
          { attempt: attempt + 1, delayMs, error: (err as Error).name },
          "push recovery: the Facepunch registration got no answer; retrying on the same device",
        );
        if (!(await this.recoveryWait(delayMs))) throw recoveryStopped();
      }
    }
  }

  /** The Steam sign-in of a manual run, with the account checked against the paired servers. */
  private async recoverySteamSignIn(
    onSteamLogin: PushRecoveryOptions["onSteamLogin"],
    abandoned: () => boolean,
    steamExpiresAt: string,
  ): Promise<string> {
    if (!onSteamLogin) throw new StateError("No Steam sign-in was offered");
    this.log.info({}, "push recovery: signing in with Steam");
    let signIn: { token: string; steamId?: string };
    try {
      signIn = await onSteamLogin();
    } catch (err) {
      // Thrown as the host threw it, so it can say why (a cancel, say).
      if (!abandoned()) {
        this.needsPushAction("steam", "the Steam sign-in did not finish", { steamExpiresAt });
      }
      throw err;
    }
    if (abandoned()) throw recoveryStopped();
    // The account check: a token for another account would quietly break
    // every pairing, so it never reaches Facepunch. No servers paired: nothing
    // to compare. No Steam id in the redirect: skipped, and logged.
    const paired = [...new Set(this.store.listServers().map((s) => s.playerId))];
    if (paired.length > 0) {
      if (!signIn.steamId) {
        this.log.warn(
          { servers: paired.length },
          "push recovery: account check skipped, the Steam sign-in carried no Steam id",
        );
      } else if (!paired.includes(signIn.steamId)) {
        this.log.warn(
          { servers: paired.length },
          "push recovery: Steam sign-in refused, a different account from the paired servers'",
        );
        this.failRecovery(
          "wrongAccount",
          "The Steam sign-in was made with a different account from the one the servers are paired with",
          undefined,
          { steamExpiresAt },
        );
      } else {
        this.log.info(
          { servers: paired.length },
          "push recovery: account matches the paired servers",
        );
      }
    }
    if (!signIn.token) {
      this.failRecovery("steam", "the Steam sign-in returned no token", undefined, {
        steamExpiresAt,
      });
    }
    return signIn.token;
  }

  /**
   * Step 5: save the new bundle in one write through the credential queue.
   * A write that fails is retried with backoff, the bundle kept in memory; a
   * reset (or cleared credentials) ends it, since there is nothing to save to.
   */
  private async saveRecoveredDevice(
    fresh: FcmCredentials,
    resetEpoch: number,
    abandoned: () => boolean,
  ): Promise<CredentialWrite> {
    // The bundle the first attempt replaced: a retry measures its change
    // against it (see writeCredentials' `baseline`).
    let first: { stored: StoredCredentials | undefined } | undefined;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const write = await this.writeCredentials(
          "recover",
          resetEpoch,
          (stored) => {
            if (!stored) {
              throw new StateError("The stored credentials were cleared during the push recovery");
            }
            first ??= { stored };
            return { ...stored, fcm: fresh, steamTokenExpiresAt: fresh.steamTokenExpiresAt };
          },
          first,
        );
        if (!write) throw new StateError("The push recovery saved nothing");
        return write;
      } catch (err) {
        if (err instanceof StateError || abandoned()) throw err;
        const delayMs = Math.min(
          PUSH_RECOVERY_WRITE_RETRY_MAX_MS,
          PUSH_RECOVERY_WRITE_RETRY_INITIAL_MS * 2 ** attempt,
        );
        this.log.warn(
          { err, attempt: attempt + 1, delayMs },
          "push recovery: saving the new device failed; keeping it in memory and retrying",
        );
        if (!(await this.recoveryWait(delayMs))) throw recoveryStopped();
      }
    }
  }

  /** Wait `ms` on the injected timers; `false` if the listener closed meanwhile. */
  private recoveryWait(ms: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      const handle = this.timers.setTimer(() => {
        this.recoveryWaits.delete(handle);
        resolve(true);
      }, ms);
      this.recoveryWaits.set(handle, resolve);
    });
  }

  /** Record that push needs action for `failure`, and throw the matching error. */
  private failRecovery(
    failure: PushRecoveryFailure,
    message: string,
    cause?: unknown,
    extra: { steamExpiresAt?: string } = {},
  ): never {
    // A wrong account still needs a Steam sign-in (with the right one).
    this.needsPushAction(failure === "wrongAccount" ? "steam" : failure, message, extra);
    throw new PushRecoveryError(failure, message, { cause });
  }

  /**
   * Read, change and save `AppConfig.pushRecovery` (absent when it holds
   * nothing), with this session's notice fields ({@link notices}) written over
   * the stored ones.
   */
  private async persistPushRecovery(change: (record: PushRecoveryRecord) => void): Promise<void> {
    const config = this.store.getConfig();
    const record: PushRecoveryRecord = { ...config.pushRecovery, ...this.notices };
    change(record);
    for (const key of Object.keys(record) as (keyof PushRecoveryRecord)[]) {
      if (record[key] === undefined) delete record[key];
    }
    config.pushRecovery = Object.keys(record).length > 0 ? record : undefined;
    await this.store.setConfig(config);
  }

  /**
   * The notice fields as this session reads them: {@link notices} once the
   * session has set them, else the stored ones (from the last start).
   */
  private noticeState(): Pick<PushRecoveryRecord, "noticePosted" | "recoveredPending"> {
    if (this.notices !== undefined) return this.notices;
    const stored = this.store.getConfig().pushRecovery;
    return { noticePosted: stored?.noticePosted, recoveredPending: stored?.recoveredPending };
  }

  // ── #conduit-log push notices ──────────────────────────────────────────────

  /**
   * The `#conduit-log` push notice due now, if any (see {@link PushNotice}):
   * an `offline` once push has been red for the grace period (at most one
   * offline/back pair per 15 minutes), a `rejected` when someone must act, and
   * the closing `back` or `recovered` line for an open notice, also after a
   * restart. The adapter calls this when Discord becomes ready, and listens to
   * `pushNoticeDue` otherwise; it records each successful post with
   * {@link recordPushNoticePosted}, and a notice not recorded stays due.
   */
  getDuePushNotice(): PushNotice | undefined {
    const notices = this.noticeState();
    return duePushNotice({
      health: this.pushHealth,
      posted: notices.noticePosted,
      recovered: notices.recoveredPending,
      listeningAt: this.pushListeningAt,
      offlineAllowedAt:
        this.lastOfflineNoticeAt === undefined
          ? undefined
          : this.lastOfflineNoticeAt + PUSH_NOTICE_MIN_INTERVAL_MS,
      alarmPingAllowedAt:
        this.lastAlarmPingAt === undefined
          ? undefined
          : this.lastAlarmPingAt + PUSH_NOTICE_MIN_INTERVAL_MS,
      now: this.now(),
      steamNoticeSent: this.steamNoticeSent(),
      alarms: this.alarmNoticeInput(),
    });
  }

  /**
   * The adapter posted `notice` (to `posted.channelId`): remember it, so it is
   * not posted again and its closing line goes to the same channel, also after
   * a restart. Call only after a successful post. Never throws: this session
   * counts the notice posted before anything is saved, so a failure to save is
   * only logged (no line, and no admin ping, again on every status tick while
   * the disk refuses writes); the next push-recovery save writes the record,
   * and a restart before one succeeds may post the line again or miss its
   * closing line.
   */
  async recordPushNoticePosted(notice: PushNotice, posted: { channelId: string }): Promise<void> {
    const notices = { ...this.noticeState() };
    switch (notice.kind) {
      case "offline":
      case "rejected":
        notices.noticePosted = {
          kind: notice.kind,
          since: notice.since,
          cause: notice.cause,
          channelId: posted.channelId,
        };
        break;
      case "back":
        if (notices.noticePosted?.kind === "offline") notices.noticePosted = undefined;
        break;
      case "recovered":
        notices.noticePosted = undefined;
        notices.recoveredPending = undefined;
        break;
    }
    this.notices = notices;
    if (notice.kind === "offline") this.lastOfflineNoticeAt = this.now();
    if (notice.kind === "offline" && notice.ping === true) this.lastAlarmPingAt = this.now();
    // The alarm servers it named are now told no alarm alert can reach
    // Discord; a "back" line tells them it can again.
    if (notice.kind === "offline") this.flagAlarmServers(notice.alarmServers, notice.since);
    if (notice.kind === "back") this.alarmFlags.clear();
    // A pinging line naming a server told the admins it is offline: its
    // owed ⚠️ line would say it again. A silent one leaves it owed.
    if (notice.kind === "offline" && notice.ping === true) {
      for (const { serverId } of notice.alarmServers ?? []) {
        this.settleAlarmLine(serverId, "named by a push notice");
      }
    }
    try {
      await this.persistPushRecovery(() => {});
    } catch (err) {
      this.log.warn({ err, kind: notice.kind }, "saving a posted push notice failed");
    }
    this.log.info(
      {
        kind: notice.kind,
        alarmServers: alarmServerIds(notice),
        ...(notice.kind === "offline" && notice.ping !== undefined ? { ping: notice.ping } : {}),
      },
      "push notice posted",
    );
    this.updateDueNotice();
  }

  /** Whether the Steam sign-in's rejected/expired notice went out for the token push needs. */
  private steamNoticeSent(): boolean {
    const recovery = this.recovery;
    if (recovery.phase !== "needsAction" || recovery.cause !== "steam") return false;
    return [this.lastRenewalNotice, this.store.getConfig().steamRenewalReminder].some(
      (notice) =>
        notice !== undefined &&
        (notice.reason === "rejected" || notice.reason === "expired") &&
        notice.expiresAt === recovery.steamExpiresAt,
    );
  }

  /** Announce a newly due notice once, and wake when the 15-minute limit ends. */
  private updateDueNotice(): void {
    const due = this.getDuePushNotice();
    this.armPushNoticeTimer(due);
    const key = due === undefined ? undefined : JSON.stringify(due);
    if (key === this.lastDueNoticeKey) return;
    this.lastDueNoticeKey = key;
    if (!due) return;
    this.log.info({ kind: due.kind }, "push notice due");
    try {
      this.emitEvent("pushNoticeDue", due);
    } catch (err) {
      this.log.warn({ err }, "a pushNoticeDue listener threw");
    }
  }

  /** An `offline` notice held back by the 15-minute limit is due when it ends. */
  private armPushNoticeTimer(due: PushNotice | undefined): void {
    if (this.pushNoticeTimer !== undefined) {
      this.timers.clearTimer(this.pushNoticeTimer);
      this.pushNoticeTimer = undefined;
    }
    const level = this.pushHealth.level;
    if (due !== undefined || (level !== "unreachable" && level !== "googleErrors")) return;
    if (this.noticeState().noticePosted !== undefined) return;
    if (this.lastOfflineNoticeAt === undefined) return;
    const waitMs = this.lastOfflineNoticeAt + PUSH_NOTICE_MIN_INTERVAL_MS - this.now();
    if (waitMs <= 0) return;
    this.pushNoticeTimer = this.timers.setTimer(() => {
      this.pushNoticeTimer = undefined;
      this.updateDueNotice();
    }, waitMs);
  }

  // ── wake from sleep ────────────────────────────────────────────────────────

  /**
   * The PC woke from sleep: every connection is suspect (a socket can look open
   * long after the network under it went away), so reconnect every server's
   * client and the push listener now rather than wait for each to notice. A
   * sleep is not an outage either: each pending grace period restarts from the
   * wake (a `reconnecting` server gets a fresh
   * {@link BotCoreOptions.offlineGraceMs}), so a timer armed before the sleep
   * cannot report a server offline the moment the PC wakes, before its
   * reconnect has had a chance. A server already `offline` stays offline; its
   * notice went out before the sleep. Emits `systemResumed` last.
   *
   * Synchronous, and safe to call at any moment, whatever else is in flight (a
   * `connectServer`, a `stop()`, a `reset()`): the host calls it straight from
   * the wake, not behind its own start-up or shutdown, since those may be
   * waiting on a socket from before the sleep. It only pokes what is live. A
   * client that was disconnected on purpose or has given up ignores
   * `reconnectNow`; `stop()` forgets every client before it waits for anything;
   * and the push listener is touched only while bot-core holds it armed (one
   * poked in the moment before a stop closes it is closed all the same). So a
   * wake creates nothing, and never brings back what a stop or reset took down.
   */
  resumeFromSleep(info: { suspendedAt?: number }): void {
    const resumedAt = this.now();
    const pushListener = this.pushListener !== undefined;
    this.log.info(
      {
        servers: this.clients.size,
        pushListener,
        ...(info.suspendedAt !== undefined ? { sleptMs: resumedAt - info.suspendedAt } : {}),
      },
      "system resumed: reconnecting every server",
    );
    for (const managed of this.clients.values()) {
      // One client failing must not cost the others their reconnect, the push
      // listener its own, nor the graces their restart.
      try {
        managed.client.reconnectNow("resume");
      } catch (err) {
        this.log.warn({ err, serverId: managed.server.id }, "reconnect on resume failed");
      }
    }
    // Only while armed: not armed means the host never started the listener, or
    // a stop or reset took it down, and a wake must not start it. fcm keeps a
    // connection or an attempt that is only moments old, so a wake reported
    // twice, or one that lands as the listener is being armed, changes nothing.
    if (pushListener) {
      try {
        this.fcm.reconnectNow();
      } catch (err) {
        this.log.warn({ err }, "push listener reconnect on resume failed");
      }
    }
    for (const [serverId, entry] of this.connection) {
      if (entry.status !== "reconnecting") continue;
      if (entry.graceTimer !== undefined) this.timers.clearTimer(entry.graceTimer);
      Object.assign(entry, this.armGrace(serverId));
    }
    // The push listener's grace too: a sleep is not an outage. Nor is it part
    // of the recovery's dwell, which waits for logins after the wake.
    if (pushListener && this.pushGraceTimer !== undefined) this.restartPushGrace();
    if (pushListener && this.recoveryDwellTimer !== undefined) this.armRecoveryDwell();
    this.emitEvent("systemResumed", {
      ...(info.suspendedAt !== undefined ? { suspendedAt: info.suspendedAt } : {}),
      resumedAt,
    });
    // No alarm was watched while the PC slept. Said only where there are
    // alarms to watch; the adapter posts it once Discord is back after the wake.
    if (this.store.listServers().some((server) => this.isAlarmServer(server.id))) {
      this.emitAlarmWatch({
        kind: "asleep",
        ...(info.suspendedAt !== undefined ? { suspendedAt: info.suspendedAt } : {}),
        resumedAt,
        ping: false,
      });
    }
  }

  // ── alarm pushes and alarm watching ─────────────────────────────────────────
  //
  // The game server connection is the alarm alert source: each broadcast of a
  // paired alarm is alerted, named and at its own level. The game server also
  // pushes every alarm firing to every device of the Steam account, Conduit
  // included; that push names the server, never the alarm. So a push is a
  // backup, shown only when the connection could not have alerted the firing,
  // and never matched to an alarm (overlapping alarms make no difference).
  //
  // The hold rule needs no matching either: the game server sends the
  // broadcast on its one ordered stream before it sends the push (seen live
  // 110 to 290 ms apart), so once a push has arrived, the next frame on a
  // watched line comes after that broadcast, which was therefore already
  // alerted. If the line drops or is declared dead before a frame comes, the
  // broadcast may have been lost with it, so the push is shown.
  //
  // That holds only for a firing the line was already watched for. An alarm
  // that fires while the line is down has its broadcast lost with the line,
  // and its push can arrive after the line is back and re-subscribed (Google
  // delivers a push late while it cannot reach Conduit). So both rules ask
  // whether the server was already watched when the push was sent, by a
  // margin of ALARM_FRAME_WINDOW_MS (30 s): a fresh push is held only if the
  // server's current watched stretch began at or before `sent - 30 s`, and a
  // late push is hidden only if a recorded watched interval began at or
  // before `sentAt - 30 s` and was still alive at `sentAt`. The send time is
  // Google's clock and the watched stretch the PC's, which is not synced
  // (seen about 2 s behind and drifting): the margin covers that. For a fresh
  // push, `sent` is `min(sentAt ?? receivedAt, receivedAt)`: a PC clock behind
  // Google's makes `sentAt` read in the PC's future, and a push was not sent
  // after it arrived, so the clamp gives a floor that needs no clock
  // agreement (a push with no send time uses its arrival). A watched stretch
  // starts the moment the server becomes watched (FrameRecord.watchStarted),
  // not at its next frame, which on an idle line can be 20 s later and would
  // widen the window in which a firing is posted twice. That is the cost: an
  // alarm that fires within 30 s after a re-watch can be posted twice (its
  // broadcast, and its push without the alarm's name), accepted because it
  // fails safe where hiding it would fail silent.
  //
  // "Down" is the live socket (`client.connected`), never the 60 s status: the
  // grace period keeps a server `reconnecting` while its socket is gone, and
  // no broadcast arrives meanwhile.
  //
  // Known limit: an alarm paired only on the phone (never in Conduit), on a
  // server that has other watched alarms, is still hidden, since a push does
  // not say which alarm fired.

  /** Whether a paired server has at least one paired alarm: an alarm server. */
  isAlarmServer(serverId: string): boolean {
    return this.store.listEntities(serverId).some((e) => e.entityType === "alarm");
  }

  /**
   * Whether a server's alarms are watched: its client is connected (the live
   * socket), the re-subscription pass since that socket opened has finished,
   * and at least one of its paired alarms was requested on that socket (the
   * server broadcasts an entity only after a `getEntityInfo`). Only then may an
   * alarm push for it be hidden, and only one sent {@link ALARM_FRAME_WINDOW_MS}
   * or more after it became so; until then the line can be busy with frames
   * while no alarm broadcast can arrive.
   */
  isAlarmWatched(serverId: string): boolean {
    const managed = this.clients.get(serverId);
    if (!managed?.client.connected || managed.resubscribedOpens !== managed.opens) return false;
    for (const entityId of managed.live) {
      if (!managed.interest.has(entityId)) continue;
      if (this.store.getEntity(serverId, entityId)?.entityType === "alarm") return true;
    }
    return false;
  }

  /**
   * The adapter posted an `alarmWatch` notice: call only after a successful
   * post. A `serverOffline` line is no longer owed (see
   * {@link getDueAlarmWatchNotices}). One that said push is down too also sets
   * the server's "already said no alarm alert can arrive" flag (while it is
   * still offline), so a push "drops" line will not name it again and the push
   * "back" line will. Any other notice changes nothing.
   */
  recordAlarmWatchPosted(notice: AlarmWatchNotice): void {
    if (notice.kind !== "serverOffline") return;
    this.settleAlarmLine(notice.serverId, "posted");
    if (!notice.pushDown) return;
    if (this.connection.get(notice.serverId)?.status !== "offline") return;
    this.flagAlarmServers(
      [{ serverId: notice.serverId, serverName: notice.serverName }],
      notice.pushDownSince ?? notice.since,
    );
    this.updateDueNotice();
  }

  /**
   * The ⚠️ offline lines owed now, one per alarm server whose line has not been
   * posted this outage, in the order the servers went offline. Each is built
   * from the state at this call: `since` is still when the outage began (the
   * drop, or when Conduit began connecting the server), but `pushDown` (and
   * `pushDownSince`) say how push is now, so a line that failed to post while
   * push was down and goes out after it came back says alarm pushes will be
   * posted. A line is owed only while its server is still offline: one whose
   * server is back, removed or being removed is not due. The adapter posts
   * each and records it with {@link recordAlarmWatchPosted}; one not recorded
   * stays due, for the adapter's next try.
   */
  getDueAlarmWatchNotices(): AlarmServerOfflineNotice[] {
    const due: AlarmServerOfflineNotice[] = [];
    for (const serverId of this.alarmLinesOwed) {
      const notice = this.alarmServerOfflineNotice(serverId);
      if (notice) due.push(notice);
    }
    return due;
  }

  /**
   * The ⚠️ line of an offline alarm server, worded from the push connection as
   * it is now: down (not connected, mid-reconnect included) means no alarm
   * alert for the server can reach Discord at all. Undefined unless the
   * server is held, offline (a removal under way has already dropped its
   * status) and has a paired alarm.
   */
  private alarmServerOfflineNotice(serverId: string): AlarmServerOfflineNotice | undefined {
    const entry = this.connection.get(serverId);
    if (entry?.status !== "offline") return undefined;
    const since = entry.lastSeenAt ?? entry.connectingSince;
    const server = this.store.getServer(serverId);
    if (since === undefined || server === undefined || !this.isAlarmServer(serverId)) {
      return undefined;
    }
    const pushDown = !this.pushConnected();
    return {
      kind: "serverOffline",
      serverId,
      serverName: server.name,
      since,
      ...firstConnectOf(entry),
      pushDown,
      ...(pushDown ? { pushDownSince: this.pushDropAt ?? this.now() } : {}),
      ping: true,
    };
  }

  /** A server's ⚠️ line is no longer owed, for `why` (logged). */
  private settleAlarmLine(serverId: string, why: string): void {
    if (!this.alarmLinesOwed.delete(serverId)) return;
    this.log.info({ serverId, why }, "alarm server offline line no longer owed");
  }

  /**
   * Whether the push connection is up right now: connected (the raw state, so
   * mid-reconnect is down), and not a login still proving itself after an
   * outage the health shows. Such a login is still the reconnect: if it drops
   * again within that outage, the outage's line is already posted and no new
   * one would name a server a line had called covered by push.
   */
  private pushConnected(): boolean {
    if (this.pushListener?.open !== true || this.pushStatus?.state !== "connected") return false;
    const { level } = this.pushHealth;
    return level === "listening" || level === "connecting";
  }

  /** Set the "already said" flag of each server, keeping an earlier push-down time. */
  private flagAlarmServers(servers: AlarmServerRef[] | undefined, pushDownSince: number): void {
    for (const { serverId } of servers ?? []) {
      if (this.alarmFlags.has(serverId)) continue;
      this.alarmFlags.set(serverId, { pushDownSince });
      this.log.info({ serverId, pushDownSince }, "alarm server flagged: no alarm alert can arrive");
    }
  }

  /** The offline alarm servers, flagged or not, for the push notices. */
  private alarmNoticeInput(): AlarmNoticeInput {
    const input: AlarmNoticeInput = { unflagged: [], flagged: [] };
    for (const server of this.store.listServers()) {
      if (this.connection.get(server.id)?.status !== "offline") continue;
      if (!this.isAlarmServer(server.id)) continue;
      const ref = { serverId: server.id, serverName: server.name };
      const flag = this.alarmFlags.get(server.id);
      if (!flag) {
        input.unflagged.push(ref);
        continue;
      }
      input.flagged.push(ref);
      input.flaggedSince = Math.min(input.flaggedSince ?? flag.pushDownSince, flag.pushDownSince);
    }
    return input;
  }

  private emitAlarmWatch(notice: AlarmWatchNotice): void {
    this.log.info(
      {
        kind: notice.kind,
        ...(notice.kind === "asleep"
          ? { suspendedAt: notice.suspendedAt, resumedAt: notice.resumedAt }
          : { serverId: notice.serverId, since: notice.since }),
        ...(notice.kind === "serverOffline" ? { pushDown: notice.pushDown } : {}),
        ...(notice.kind !== "asleep" && notice.firstConnect
          ? { firstConnect: notice.firstConnect }
          : {}),
      },
      "alarm watch notice",
    );
    try {
      this.emitEvent("alarmWatch", notice);
    } catch (err) {
      this.log.warn({ err }, "an alarmWatch listener threw");
    }
  }

  /** An alarm push arrived (fcm `alarm`): show it, hide it, or hold it. */
  private onAlarmPush(alarm: AlarmNotification): void {
    const server = alarm.serverId === undefined ? undefined : this.store.getServer(alarm.serverId);
    if (!server) {
      // Nothing to judge it by: shown as fresh, at Normal level, no Pushover.
      this.logAlarmPush("shownUnknownServer", alarm);
      this.emitAlarmPushShown({
        ...(alarm.serverId !== undefined ? { serverId: alarm.serverId } : {}),
        ...pushText(alarm),
        late: false,
        level: undefined,
      });
      return;
    }
    if (isLatePush(alarm)) {
      // Held by Google while Conduit was not listening: judged by when it was
      // sent. A line already watched then, and alive after, carried the
      // broadcast, which was alerted. (Late by over 2 min, `sentAt` cannot be
      // in the PC's future: no clamp.)
      const sentAt = alarm.sentAt!;
      const record = this.frameRecords.get(server.id);
      if (record?.watchedAt(sentAt)) {
        this.logAlarmPush("hiddenByRecord", alarm);
        return;
      }
      // Late: no ping, no Pushover; the line says when it was sent.
      this.logAlarmPush("shownLate", alarm, { recorded: record !== undefined });
      this.emitAlarmPushShown({
        serverId: server.id,
        serverName: server.name,
        ...pushText(alarm),
        late: true,
        level: "silent",
      });
      return;
    }
    if (!this.isAlarmWatched(server.id)) {
      this.logAlarmPush("shownNotWatched", alarm, {
        connected: this.isServerConnected(server.id),
      });
      this.showFreshAlarmPush(server, alarm);
      return;
    }
    // Watched now, but maybe only since the line came back after the firing,
    // its broadcast lost while it was down: held only when the server was
    // already watched, by the margin, when the push was sent (see above).
    const sent = Math.min(alarm.sentAt ?? alarm.receivedAt, alarm.receivedAt);
    const watchedSince = this.frameRecords.get(server.id)?.openSince();
    if (watchedSince === undefined || watchedSince > sent - ALARM_FRAME_WINDOW_MS) {
      this.logAlarmPush("shownWatchedAfterSent", alarm, {
        ...(watchedSince !== undefined ? { watchedSince } : {}),
      });
      this.showFreshAlarmPush(server, alarm);
      return;
    }
    this.holdAlarmPush(server.id, alarm);
  }

  /**
   * Make a change that can start a server's watched stretch (see
   * {@link isAlarmWatched}). When it goes from not watched to watched, its
   * frame record starts a new interval now: the moment the fresh-push hold and
   * the late-push record measure from.
   */
  private changeAlarmWatch(serverId: string, change: () => void): void {
    const wasWatched = this.isAlarmWatched(serverId);
    change();
    if (wasWatched || !this.isAlarmWatched(serverId)) return;
    this.frameRecordFor(serverId).watchStarted(this.now());
    this.log.info({ serverId }, "alarms watched");
  }

  private frameRecordFor(serverId: string): FrameRecord {
    let record = this.frameRecords.get(serverId);
    if (!record) {
      record = new FrameRecord();
      this.frameRecords.set(serverId, record);
    }
    return record;
  }

  /** Hold a fresh push for a watched server until its next frame, a drop, or the backstop. */
  private holdAlarmPush(serverId: string, alarm: AlarmNotification): void {
    const held: HeldAlarmPush = {
      alarm,
      serverId,
      timer: this.timers.setTimer(() => {
        if (!this.releaseHeldAlarmPush(held)) return;
        this.logAlarmPush("shownAfterBackstop", alarm);
        const server = this.store.getServer(serverId);
        if (server) this.showFreshAlarmPush(server, alarm);
        else this.showUnpairedHeldPush(alarm);
      }, ALARM_PUSH_HOLD_MS),
    };
    const list = this.heldAlarmPushes.get(serverId) ?? [];
    list.push(held);
    this.heldAlarmPushes.set(serverId, list);
    this.logAlarmPush("held", alarm, { holdMs: ALARM_PUSH_HOLD_MS });
  }

  /** Take a held push off its server's list; false when it was no longer held. */
  private releaseHeldAlarmPush(held: HeldAlarmPush): boolean {
    const list = this.heldAlarmPushes.get(held.serverId);
    const index = list?.indexOf(held) ?? -1;
    if (!list || index < 0) return false;
    list.splice(index, 1);
    if (list.length === 0) this.heldAlarmPushes.delete(held.serverId);
    return true;
  }

  /** Every push held for a server, released (their backstops cancelled). */
  private takeHeldAlarmPushes(serverId: string): HeldAlarmPush[] {
    const list = this.heldAlarmPushes.get(serverId) ?? [];
    this.heldAlarmPushes.delete(serverId);
    for (const held of list) this.timers.clearTimer(held.timer);
    return list;
  }

  /** A frame on a server's current line: hide its held pushes, and extend its frame record. */
  private onAlarmLineFrame(serverId: string): void {
    for (const held of this.takeHeldAlarmPushes(serverId)) {
      this.logAlarmPush("hiddenAfterFrame", held.alarm);
    }
    if (this.isAlarmWatched(serverId)) this.frameRecordFor(serverId).add(this.now());
    else this.frameRecords.get(serverId)?.interrupt();
  }

  /** A server's line dropped or opened afresh: its alarms are not watched until re-subscribed. */
  private onAlarmLineReset(serverId: string, dropped: boolean): void {
    this.frameRecords.get(serverId)?.interrupt();
    if (!dropped) return;
    // The broadcast a held push waited on may have been lost with the line.
    for (const held of this.takeHeldAlarmPushes(serverId)) {
      this.logAlarmPush("shownAfterDrop", held.alarm);
      const server = this.store.getServer(serverId);
      if (server) this.showFreshAlarmPush(server, held.alarm);
      else this.showUnpairedHeldPush(held.alarm);
    }
  }

  /**
   * Drop every held push, unresolved: logged, its backstop cancelled, but no
   * `alarmPushShown` and no Pushover. A push is held only while its server is
   * watched, so the alarm's broadcast has most likely already alerted; and
   * Conduit is quitting (the host detaches the Discord adapter before it stops
   * bot-core), so "showing" it would reach no Discord line and only send an
   * unnamed Pushover while quitting.
   */
  private dropAllHeldAlarmPushes(why: string): void {
    for (const serverId of [...this.heldAlarmPushes.keys()]) {
      for (const held of this.takeHeldAlarmPushes(serverId)) {
        this.logAlarmPush("droppedUnresolved", held.alarm, { why });
      }
    }
  }

  /** A held push whose server was unpaired meanwhile: shown as for no paired server. */
  private showUnpairedHeldPush(alarm: AlarmNotification): void {
    this.emitAlarmPushShown({
      ...(alarm.serverId !== undefined ? { serverId: alarm.serverId } : {}),
      ...pushText(alarm),
      late: false,
      level: undefined,
    });
  }

  /**
   * Show a fresh push for a paired server: at the loudest level among its
   * alarms, with a Pushover notification at the strongest severity among them.
   */
  private showFreshAlarmPush(server: PairedServer, alarm: AlarmNotification): void {
    const alarms = this.store
      .listEntities(server.id)
      .filter((entity) => entity.entityType === "alarm");
    const pushoverSeverity = strongestPushoverSeverity(alarms);
    this.emitAlarmPushShown({
      serverId: server.id,
      serverName: server.name,
      ...pushText(alarm),
      late: false,
      level: alarmPushLevel(alarms),
      ...(pushoverSeverity !== undefined ? { pushoverSeverity } : {}),
    });
    if (pushoverSeverity !== undefined) {
      void this.sendAlarmPushPushover(server, alarm, pushoverSeverity);
    }
  }

  private emitAlarmPushShown(shown: AlarmPushShown): void {
    try {
      this.emitEvent("alarmPushShown", shown);
    } catch (err) {
      this.log.warn({ err }, "an alarmPushShown listener threw");
    }
  }

  /** Pushover for a shown fresh push; never throws (as for a broadcast's). */
  private async sendAlarmPushPushover(
    server: PairedServer,
    alarm: AlarmNotification,
    severity: PushoverSeverity,
  ): Promise<void> {
    const creds = this.store.getConfig().pushover;
    if (!creds?.appToken || !creds?.userKey) {
      this.log.warn(
        { serverId: server.id, severity },
        "alarm push: an alarm has a Pushover severity but no Pushover credentials are configured; skipping",
      );
      return;
    }
    const text = alarm.message ? `${alarm.title} — ${alarm.message}` : alarm.title;
    try {
      await this.pushover({
        appToken: creds.appToken,
        userKey: creds.userKey,
        title: `🚨 ${server.name}`,
        message: `Rust+ alarm notification: "${text}" (Rust+ doesn't say which alarm).`,
        priority: severityToPriority(severity),
      });
    } catch (err) {
      this.log.warn({ err, serverId: server.id }, "pushover: send failed");
    }
  }

  /** Log what was decided for an alarm push, with its server and timings. */
  private logAlarmPush(
    decision: AlarmPushDecision,
    alarm: AlarmNotification,
    extra: Record<string, unknown> = {},
  ): void {
    const { sentAt, receivedAt } = alarm;
    this.log.info(
      {
        decision,
        serverId: alarm.serverId,
        sentAt,
        receivedAt,
        ...(sentAt !== undefined ? { lateMs: receivedAt - sentAt } : {}),
        ...(decision.startsWith("shownAfter") ||
        decision === "hiddenAfterFrame" ||
        decision === "droppedUnresolved"
          ? { heldMs: this.now() - receivedAt }
          : {}),
        ...extra,
      },
      `alarm push ${ALARM_PUSH_DECISION_TEXT[decision]}`,
    );
  }

  // ── server & entity management ─────────────────────────────────────────────

  listServers(): PairedServer[] {
    return this.store.listServers();
  }

  listEntities(serverId: string): PairedEntity[] {
    return this.store.listEntities(serverId);
  }

  getConfig(): AppConfig {
    return this.store.getConfig();
  }

  /**
   * Whether the {@link RustPlusClient} for a paired server currently holds a live
   * connection. Returns false for unknown/never-connected servers. Used by
   * adapters to render real connection state on reconcile rather than guessing.
   */
  isServerConnected(serverId: string): boolean {
    return this.clients.get(serverId)?.client.connected ?? false;
  }

  /**
   * A server's connection status as adapters show it: `reconnecting`
   * through a short drop, `offline` once the grace period has passed (or before
   * its first connect). The same status `serverStatusChanged` reports.
   */
  getServerStatus(serverId: string): ServerStatus {
    const entry = this.connection.get(serverId);
    if (!entry) return { status: "offline" };
    const status: ServerStatus = { status: entry.status };
    if (entry.lastSeenAt !== undefined) status.lastSeenAt = entry.lastSeenAt;
    if (entry.connectingSince !== undefined) status.connectingSince = entry.connectingSince;
    if (entry.connectingAfterPairing) status.connectingAfterPairing = true;
    return status;
  }

  /**
   * Log a line that can come back on every retry while a server is down. An
   * outage is the time its status is not `connected` (so a server that accepts
   * the socket and never answers does not start a new one at each redial):
   * during it the line is logged once for each `cause`, and repeats go to
   * debug, or one unreachable server would push everything else out of the log.
   * Outside an outage it is always logged.
   */
  private logInOutage(
    level: "info" | "warn",
    cause: string,
    fields: { serverId: string; [key: string]: unknown },
    msg: string,
  ): void {
    const entry = this.connection.get(fields.serverId);
    if (entry && entry.status !== "connected") {
      entry.logged ??= new Set();
      const key = `${msg}: ${cause}`;
      if (entry.logged.has(key)) {
        this.log.debug(fields, msg);
        return;
      }
      entry.logged.add(key);
    }
    this.log[level](fields, msg);
  }

  /**
   * bot-core begins connecting a server it has no status for yet (at start-up,
   * or a new pairing): that counts as a fresh drop. The server is reported
   * `reconnecting` with the usual grace period, so one that connects within it
   * shows no red and writes no line, and one that does not goes `offline` once,
   * "since Conduit started" ({@link ServerStatus.connectingSince}).
   */
  private markConnecting(serverId: string): void {
    if (this.connection.has(serverId)) return;
    const connectingSince = this.now();
    // Paired during this session: its first connect is the pairing's, not
    // Conduit's start-up, and its offline line must not claim otherwise.
    const afterPairing = this.pairedThisSession.delete(serverId);
    const pairing = afterPairing ? { connectingAfterPairing: true } : {};
    this.connection.set(serverId, {
      status: "reconnecting",
      connectingSince,
      ...pairing,
      ...this.armGrace(serverId),
    });
    this.log.info({ serverId, graceMs: this.offlineGraceMs, ...pairing }, "server connecting");
    this.emitEvent("serverStatusChanged", {
      serverId,
      status: "reconnecting",
      previous: "offline",
      connectingSince,
      ...pairing,
    });
  }

  /** The server's connection is live: report `connected` (if it was not). */
  private markConnected(serverId: string): void {
    const entry = this.connection.get(serverId) ?? { status: "offline" };
    if (entry.graceTimer !== undefined) this.timers.clearTimer(entry.graceTimer);
    this.connection.set(serverId, { status: "connected" });
    if (entry.status === "connected") return;
    this.log.info(
      { serverId, previous: entry.status, downMs: this.downFor(entry) },
      entry.status === "offline"
        ? "server online"
        : entry.connectingSince !== undefined
          ? "server connected"
          : "server back within the grace period",
    );
    // Back from offline, an alarm server's line says how long its alarms were
    // not watched, instead of the plain "online" line.
    const unwatchedSince = entry.lastSeenAt ?? entry.connectingSince;
    const server = this.store.getServer(serverId);
    const alarmBack =
      entry.status === "offline" &&
      unwatchedSince !== undefined &&
      server !== undefined &&
      this.isAlarmServer(serverId);
    this.alarmFlags.delete(serverId);
    this.settleAlarmLine(serverId, "server back");
    this.emitEvent("serverStatusChanged", {
      serverId,
      status: "connected",
      previous: entry.status,
      ...(alarmBack ? { alarmServer: true as const } : {}),
    });
    if (alarmBack) {
      this.emitAlarmWatch({
        kind: "serverBack",
        serverId,
        serverName: server.name,
        since: unwatchedSince,
        backAt: this.now(),
        ...firstConnectOf(entry),
        ping: false,
      });
    }
    // The offline alarm servers a push notice would name have changed.
    this.updateDueNotice();
  }

  /**
   * The server's connection dropped: report `reconnecting`, and `offline` if it
   * is not back within the grace period. Only a live connection can drop.
   */
  private markDropped(serverId: string, reason?: string): void {
    const entry = this.connection.get(serverId);
    if (entry?.status !== "connected") return;
    const lastSeenAt = this.now();
    this.connection.set(serverId, {
      status: "reconnecting",
      lastSeenAt,
      ...this.armGrace(serverId),
    });
    this.log.info({ serverId, graceMs: this.offlineGraceMs, reason }, "server reconnecting");
    this.emitEvent("serverStatusChanged", {
      serverId,
      status: "reconnecting",
      previous: "connected",
      lastSeenAt,
      ...(reason !== undefined ? { reason } : {}),
    });
  }

  /** Start a grace period for a reconnecting server, from now. */
  private armGrace(serverId: string): { graceTimer: unknown; graceArmedAt: number } {
    const graceArmedAt = this.now();
    const graceTimer = this.timers.setTimer(
      () => this.onGraceElapsed(serverId, graceArmedAt),
      this.offlineGraceMs,
    );
    return { graceTimer, graceArmedAt };
  }

  /**
   * A grace timer fired. If the wall clock says far more than the grace period
   * has passed, the PC slept through it: the timer can fire on waking before
   * the host has reported the wake ({@link resumeFromSleep}), and the server
   * has not had its chance to reconnect, so start a fresh grace period instead
   * of reporting it `offline`. Whichever comes first at wake, the grace runs
   * from the wake.
   */
  private onGraceElapsed(serverId: string, armedAt: number): void {
    const entry = this.connection.get(serverId);
    if (entry?.status !== "reconnecting") return;
    const elapsedMs = this.now() - armedAt;
    if (elapsedMs > this.offlineGraceMs + GRACE_SLEEP_SLACK_MS) {
      this.log.info(
        { serverId, elapsedMs, graceMs: this.offlineGraceMs },
        "grace period slept through: restarting it from now",
      );
      Object.assign(entry, this.armGrace(serverId));
      return;
    }
    this.markOffline(serverId);
  }

  /** The grace period passed without a reconnect: report `offline`. */
  private markOffline(serverId: string): void {
    const entry = this.connection.get(serverId);
    if (entry?.status !== "reconnecting") return;
    const { lastSeenAt, connectingSince, connectingAfterPairing, logged } = entry;
    const pairing = connectingAfterPairing ? { connectingAfterPairing: true } : {};
    this.connection.set(serverId, {
      status: "offline",
      lastSeenAt,
      connectingSince,
      ...pairing,
      // The same outage goes on.
      logged,
    });
    const firstConnect =
      connectingSince === undefined
        ? {}
        : connectingAfterPairing
          ? { afterPairing: true }
          : { atStartUp: true };
    this.log.warn(
      { serverId, graceMs: this.offlineGraceMs, ...firstConnect },
      "server offline: not back in time",
    );
    // An alarm server's line is owed from now until it is posted (see
    // getDueAlarmWatchNotices), and the event below is the cue to post it.
    const alarmLine = this.alarmServerOfflineNotice(serverId);
    const alarmOffline = alarmLine !== undefined;
    if (alarmLine) this.alarmLinesOwed.add(serverId);
    this.emitEvent("serverStatusChanged", {
      serverId,
      status: "offline",
      previous: "reconnecting",
      ...(lastSeenAt !== undefined ? { lastSeenAt } : {}),
      ...(connectingSince !== undefined ? { connectingSince } : {}),
      ...pairing,
      ...(alarmOffline ? { alarmServer: true as const } : {}),
    });
    if (alarmLine) this.emitAlarmWatch(alarmLine);
    // A push notice due now may have to name this server.
    this.updateDueNotice();
  }

  /** How long a server has been down, for the log; undefined if never seen. */
  private downFor(entry: ServerStatus): number | undefined {
    return entry.lastSeenAt === undefined ? undefined : this.now() - entry.lastSeenAt;
  }

  /**
   * Create (if needed) and connect the {@link RustPlusClient} for a paired
   * server. Idempotent: if already connected, re-issues getEntityInfo for tracked
   * entities (so the server resumes broadcasting after a manual reconnect).
   *
   * Rejects if this attempt fails, so the caller can show why. The client then
   * keeps trying by itself (a server that is down when the app starts connects
   * once it is up); `serverStatusChanged` reports it when it gets through.
   * The one exception: a {@link stop} asked for before this has built its
   * client rejects it with a `StateError`, and nothing is built or retried.
   */
  async connectServer(serverId: string): Promise<void> {
    // Overlapping calls (the startup connect and a pairing push replayed during
    // it, say) share one attempt. Run independently, both would pass the
    // no-client-yet check across the credential read below and each build a
    // client, or race connect() into "already in progress".
    const inFlight = this.connecting.get(serverId);
    if (inFlight) return inFlight;
    const attempt = this.connectServerOnce(serverId).finally(() => {
      this.connecting.delete(serverId);
    });
    this.connecting.set(serverId, attempt);
    return attempt;
  }

  private async connectServerOnce(serverId: string): Promise<void> {
    // A server on its way out gets no new client (see removeServer).
    if (this.removing.has(serverId)) {
      throw new StateError(`Server ${serverId} is being removed`);
    }
    const server = this.store.getServer(serverId);
    if (!server) throw new StateError(`Unknown server: ${serverId}`);
    // A removal that lands during any wait below has already dropped whatever
    // client this server had and cleared its status: this attempt is abandoned
    // there, so it leaves no client (and no status) behind for a server gone.
    const removals = this.removalCount(serverId);
    const removed = (): boolean => this.removalCount(serverId) !== removals;
    const removedError = (cause?: unknown): StateError =>
      new StateError(`Server ${serverId} was removed while connecting`, { cause });
    // The first connect of this session counts as a fresh drop (a stop clears
    // every status, so the next start counts again).
    this.markConnecting(serverId);

    // Refresh the cached companion auth token before (re)connecting.
    const epoch = this.stopEpoch;
    const credentials = await this.store.getCredentials();
    // A stop during that read has already disconnected every client; one built
    // now would outlive it (see {@link stopEpoch}).
    if (epoch !== this.stopEpoch) {
      throw new StateError(`Conduit was stopped while connecting to server ${serverId}`);
    }
    if (removed()) throw removedError();
    this.companionAuthToken = credentials?.fcm.steamAuthToken;

    let managed = this.clients.get(serverId);
    if (!managed) {
      // Facepunch's companion socket, addressed by the server id and
      // authenticated with the Steam login token (read at every reconnect, so a
      // renewed token is picked up). Current servers advertise no direct address.
      const client = this.clientFactory({
        companion: {
          serverId: server.id,
          getAuthToken: () => (this.authTokenRejected ? undefined : this.companionAuthToken),
        },
        ip: server.ip,
        port: server.port,
        playerId: server.playerId,
        playerToken: server.playerToken,
        // bot-core re-subscribes itself on reconnect (resyncInterest), because
        // it needs the results; the client's own pass would request each
        // entity a second time.
        resubscribeOnReconnect: false,
      });
      managed = {
        server,
        client,
        interest: new Set<number>(),
        seeded: false,
        needsResync: false,
        awaitingFrame: false,
        resync: null,
        opens: 0,
        resubscribedOpens: -1,
        live: new Set<number>(),
      };
      this.clients.set(serverId, managed);
      this.wireClient(managed);
    }

    try {
      await managed.client.connect();
    } catch (err) {
      // The removal disconnected this client, which is what failed the connect.
      if (removed()) throw removedError(err);
      // The client keeps trying by itself (and reports a token it gives up on
      // as `authRejected`). When it gets through, the `connected` handler has
      // to request the entities: this call no longer will.
      managed.needsResync = true;
      throw err;
    }
    if (removed()) throw removedError();
    // After a disconnect, the `connected` handler has already started this
    // pass; joining it requests each entity once.
    await this.resyncInterest(managed);
    if (removed()) throw removedError();
  }

  /** How many times a server has been removed (see {@link removals}). */
  private removalCount(serverId: string): number {
    return this.removals.get(serverId) ?? 0;
  }

  /**
   * Run {@link reregisterInterest}, or join the pass already in flight. Two
   * triggers can coincide: `connectServer`, and the client's `connected` event
   * after a disconnect (which also fires for a `connectServer` reconnect). A
   * pass joined after a new socket opened starts over by itself (see
   * {@link reregisterInterest}), so joining it still requests every entity on
   * the live socket.
   */
  private resyncInterest(managed: ManagedClient): Promise<void> {
    if (!managed.resync) {
      managed.resync = this.reregisterInterest(managed)
        .finally(() => {
          managed.resync = null;
        })
        .then((completed) => {
          // A completed pass is one of the device check's two moments (it
          // removes nothing unless the server was re-paired or wiped).
          if (completed) this.requestDeviceCheck(managed.server.id);
        });
    }
    return managed.resync;
  }

  /**
   * On (re)connect, re-issue getEntityInfo for every entity we hold interest in,
   * so the server resumes broadcasting changes; re-arm each switch's
   * auto-revert from its current state; and emit `entityRefreshed` so panels
   * catch up with anything that changed while the server was unreachable.
   * Seeds interest from the persisted entities the first time, so panels
   * rebuilt on startup work.
   *
   * The server broadcasts an entity's changes only on the socket that asked
   * for it, and a pass can outlive its socket: with more devices than the
   * client's rate limit lets through at once, its remaining requests wait
   * there across a drop and go out on the next socket. So when a new socket
   * has opened under a pass, the pass starts over from the first entity;
   * carrying on would leave the entities it had already done unrequested on
   * the live socket, their rows stale and their toggles unconfirmed, with
   * nothing to notice it.
   *
   * An entity the server says cannot be reached (`EntityNotFoundError`) leaves
   * the interest set, as it leaves the client's tracked set: neither layer
   * requests it again until something asks for it ({@link getEntity}). Its
   * persisted entity and panel stay: a device is removed only by the operator,
   * or by the device check after a re-pair or a wipe ({@link checkDevices}).
   *
   * Resolves `true` once a pass has completed on the live socket, `false` when
   * the server was removed meanwhile (the pass then stops where it is).
   */
  private async reregisterInterest(managed: ManagedClient): Promise<boolean> {
    const serverId = managed.server.id;
    const removals = this.removalCount(serverId);
    const removed = (): boolean => this.removalCount(serverId) !== removals;
    if (!managed.seeded) {
      managed.seeded = true;
      for (const e of this.store.listEntities(serverId)) {
        // Cameras are addressed by identifier, not a broadcastable entity id.
        if (e.entityType !== "camera") managed.interest.add(e.entityId);
      }
    }
    for (;;) {
      const opens = managed.opens;
      const overtaken = (): boolean => managed.opens !== opens;
      const requested = managed.interest.size;
      let failed = 0;
      let done = 0;
      for (const entityId of [...managed.interest]) {
        if (overtaken() || removed()) break;
        done += 1;
        let info: EntityInfo;
        try {
          info = await managed.client.getEntityInfo(entityId);
        } catch (err) {
          failed += 1;
          this.dropInterestIfGone(managed, entityId, err);
          const line = "re-subscribe getEntityInfo failed";
          const fields = { err: errorForLog(err), serverId, entityId };
          // Not found is about this one device, and the only trace that it
          // could not be watched: always logged. Anything else is the server's
          // failure, the same for every device, so once for all of them.
          if (err instanceof EntityNotFoundError) this.log.warn(fields, line);
          else this.logInOutage("warn", failureKey(err), fields, line);
          continue;
        }
        // Nothing more is reported for a server removed meanwhile.
        if (removed()) break;
        if (!overtaken()) this.changeAlarmWatch(serverId, () => managed.live.add(entityId));
        // Arm-on-connect: a switch already sitting in its trigger state should
        // begin its auto-revert countdown immediately, not wait for a toggle.
        this.evaluateAutoTimer(serverId, entityId, info.value ?? false);
        this.emitEvent("entityRefreshed", { serverId, entityId, info });
      }
      if (removed()) {
        this.log.info(
          { serverId, requested, done },
          "rust+ re-subscription stopped: server removed",
        );
        return false;
      }
      if (overtaken()) {
        this.logInOutage(
          "info",
          "",
          { serverId, requested, done },
          "rust+ re-subscription overtaken by a new connection: starting over",
        );
        continue;
      }
      // The pass on this socket is done: its alarms are watched from here on
      // (see isAlarmWatched), and their watched stretch starts now.
      this.changeAlarmWatch(serverId, () => {
        managed.resubscribedOpens = opens;
      });
      this.logInOutage(
        "info",
        "",
        { serverId, requested, refreshed: requested - failed, failed },
        "rust+ entities re-subscribed",
      );
      return true;
    }
  }

  /**
   * Forget interest in an entity the server says this player cannot reach, so
   * a later reconnect does not request it again. (The client has already
   * stopped tracking it.)
   */
  private dropInterestIfGone(managed: ManagedClient, entityId: number, err: unknown): void {
    if (err instanceof EntityNotFoundError) {
      managed.interest.delete(entityId);
      managed.live.delete(entityId);
    }
  }

  /** `getEntityInfo` answered for an entity on the socket that was open when it was asked. */
  private noteLive(managed: ManagedClient, entityId: number, opens: number): void {
    if (managed.opens !== opens || !managed.client.connected) return;
    this.changeAlarmWatch(managed.server.id, () => managed.live.add(entityId));
  }

  // ── operations (every Discord command lands here) ──────────────────────────

  /**
   * Set a switch on/off then return its info. The confirming `entityChanged`
   * domain event arrives separately as the tier-3 broadcast; the adapter closes
   * the state-lock on that event.
   */
  async toggleEntity(serverId: string, entityId: number, on: boolean): Promise<EntityInfo> {
    const managed = this.requireClient(serverId);
    this.registerInterest(managed, entityId);
    const opens = managed.opens;
    try {
      await managed.client.setEntityValue(entityId, on);
      const info = await managed.client.getEntityInfo(entityId);
      this.noteLive(managed, entityId, opens);
      return info;
    } catch (err) {
      this.dropInterestIfGone(managed, entityId, err);
      throw err;
    }
  }

  /**
   * Fetch an entity's info. Issuing getEntityInfo also registers interest, so the
   * server starts broadcasting subsequent changes and the client re-subscribes on
   * reconnect — this is the call a panel makes on creation.
   */
  async getEntity(serverId: string, entityId: number): Promise<EntityInfo> {
    const managed = this.requireClient(serverId);
    this.registerInterest(managed, entityId);
    const opens = managed.opens;
    try {
      const info = await managed.client.getEntityInfo(entityId);
      this.noteLive(managed, entityId, opens);
      return info;
    } catch (err) {
      this.dropInterestIfGone(managed, entityId, err);
      throw err;
    }
  }

  /**
   * Forget a paired entity entirely: drop it from persistence, stop tracking
   * interest — both bot-core's own set and the client's re-subscription set, so
   * neither a manual nor an automatic reconnect re-requests it — and clear any
   * armed auto-revert timer. The symmetric inverse of {@link onEntityPairing}.
   * Emits `entityRemoved` so the adapter can take it off the panel. No-ops if
   * the entity is unknown.
   *
   * The game server goes on pushing a removed alarm's firings, and each shows
   * as an unnamed alarm push while its server is not watched (always, once the
   * server has no paired alarm left). Left as it is: Rust+ subscribes the Steam
   * account to an alarm, not Conduit's device, so switching it off here
   * (`setSubscription`) would silence the operator's phone too.
   */
  async removeEntity(serverId: string, entityId: number): Promise<void> {
    await this.forgetEntity(serverId, entityId);
  }

  /**
   * {@link removeEntity}, with the device check's cause when the check removed
   * it (carried on `entityRemoved`).
   */
  private async forgetEntity(
    serverId: string,
    entityId: number,
    cause?: DeviceClearCause,
  ): Promise<void> {
    const entity = this.store.getEntity(serverId, entityId);
    if (!entity) return;

    const managed = this.clients.get(serverId);
    if (managed) {
      managed.interest.delete(entityId);
      managed.live.delete(entityId);
      // The client keeps its own tracked set (filled by every getEntityInfo) and
      // re-issues those requests on each automatic reconnect. Dropping only our
      // interest would leave it re-requesting — and spending rate-limit tokens
      // on — a device the operator removed, for the life of the client.
      managed.client.untrackEntity(entityId);
    }

    const key = BotCore.autoTimerKey(serverId, entityId);
    const timer = this.autoTimers.get(key);
    if (timer !== undefined) {
      this.timers.clearTimer(timer);
      this.autoTimers.delete(key);
    }

    await this.store.removeEntity(serverId, entityId);
    await this.dropFromSwitchGroups(serverId, entityId);
    this.emitEvent("entityRemoved", { serverId, entityId, ...(cause ? { cause } : {}) });
    // Its last alarm gone, an offline server is no longer an alarm server.
    if (entity.entityType === "alarm") this.updateDueNotice();
  }

  /**
   * Remove a paired server entirely, on the operator's word (Discord's
   * "Remove this server", in its panel's settings): its client is dropped
   * and disconnected; its auto-revert timers, connection status and grace
   * timer, frame record, held alarm pushes, alarm flag, owed ⚠️ line and any
   * device check are cleared; then it is removed from the store with its
   * devices. Emits `serverRemoved` with what it held (taken before anything
   * changed), and no event names it afterwards. A {@link connectServer} in
   * flight for it is abandoned with a `StateError` and leaves no client
   * behind. A no-op for an unknown id; overlapping calls share one run.
   *
   * If the store refuses the removal (its save failed), the error is rethrown
   * and nothing is announced: the server stays held, as the files still hold
   * it, but its client and status are already gone, so it reads offline (its
   * alarm pushes shown, as for any server not watched) until Conduit restarts
   * or the operator removes it again. Only the store goes back.
   */
  removeServer(serverId: string): Promise<void> {
    const inFlight = this.removing.get(serverId);
    if (inFlight) return inFlight;
    const server = this.store.getServer(serverId);
    if (!server) return Promise.resolve();
    const run = this.removeServerOnce(server).finally(() => {
      this.removing.delete(serverId);
    });
    this.removing.set(serverId, run);
    return run;
  }

  private async removeServerOnce(server: PairedServer): Promise<void> {
    const serverId = server.id;
    const entities = this.store.listEntities(serverId);
    // Before any wait: a connect, a re-subscription pass or a device check in
    // flight for this server stops at its next step (see removals).
    this.removals.set(serverId, this.removalCount(serverId) + 1);
    this.log.info({ serverId, devices: entities.length }, "server removal started");
    // Its status goes first, and silently: the client's drop below must not
    // report the server reconnecting (and then offline) on its way out.
    const entry = this.connection.get(serverId);
    if (entry?.graceTimer !== undefined) this.timers.clearTimer(entry.graceTimer);
    this.connection.delete(serverId);
    // A held push waited on a broadcast from a line that is going: dropped,
    // unresolved, as at a stop (no line can name a server that is gone).
    for (const held of this.takeHeldAlarmPushes(serverId)) {
      this.logAlarmPush("droppedUnresolved", held.alarm, { why: "server removed" });
    }
    this.frameRecords.delete(serverId);
    this.alarmFlags.delete(serverId);
    this.settleAlarmLine(serverId, "server removed");
    this.pairedThisSession.delete(serverId);
    this.deviceChecks.delete(serverId);
    this.clearAutoTimersForServer(serverId);
    await this.dropClient(serverId, "server removed");
    await this.store.removeServer(serverId);
    this.log.info(
      { serverId, devices: entities.length, panels: Boolean(server.panelMessageIds) },
      "server removed",
    );
    this.emitEvent("serverRemoved", { server, entities });
    // An offline alarm server a push notice names may have gone.
    this.updateDueNotice();
  }

  /**
   * Register a panel's interest in an entity: issues getEntityInfo so
   * the server begins broadcasting changes, and records the id so the client
   * re-subscribes on reconnect. The discord adapter calls this when it creates or
   * reconstructs an entity panel.
   */
  async registerEntityInterest(serverId: string, entityId: number): Promise<EntityInfo> {
    return this.getEntity(serverId, entityId);
  }

  /**
   * Register a CCTV camera by the string identifier the player set on the in-game
   * Computer Station. Unlike switches/alarms, cameras are not FCM-paired — they are
   * addressed by identifier, so this is their dedicated add path. A stable negative
   * `entityId` is derived from the identifier (real Rust entity ids are positive, so
   * there is no collision) and used as the persistence/panel key. Re-adding the same
   * identifier updates the existing camera's label rather than duplicating it. Emits
   * `entityPaired` so the adapter lays out a panel.
   */
  async addCamera(serverId: string, identifier: string, label?: string): Promise<PairedEntity> {
    const trimmed = identifier.trim();
    if (!trimmed) {
      throw new ValidationError("addCamera: camera identifier must not be empty");
    }
    if (!this.store.getServer(serverId)) {
      throw new StateError(`addCamera: unknown server ${serverId}`);
    }
    const entityId = cameraEntityId(trimmed);
    const existing = this.store.getEntity(serverId, entityId);
    const entity: PairedEntity = {
      serverId,
      entityId,
      entityType: "camera",
      identifier: trimmed,
      label: label?.trim() || existing?.label,
      panelMessageId: existing?.panelMessageId,
    };
    await this.store.upsertEntity(entity);
    this.emitEvent("entityPaired", entity);
    return entity;
  }

  /**
   * Capture a single still image from a registered camera (by its identifier).
   *
   * @throws {CameraUnavailableError} (re-exported from this package) when the
   *   server will not show the camera; its `reason` says why: the player is
   *   in-game (`playerOnline`), no such camera (`notFound`), or no image arrived
   *   (`noFrames`).
   */
  async getCameraFrame(serverId: string, identifier: string): Promise<Uint8Array> {
    const managed = this.requireClient(serverId);
    return managed.client.getCameraFrame(identifier, 0);
  }

  async getServerInfo(serverId: string): Promise<ServerInfo> {
    return this.requireClient(serverId).client.getInfo();
  }

  /** Fetch the server's in-game clock (`getTime`). */
  async getServerTime(serverId: string): Promise<GameTime> {
    return this.requireClient(serverId).client.getTime();
  }

  async getTeam(serverId: string): Promise<TeamInfo> {
    return this.requireClient(serverId).client.getTeamInfo();
  }

  async sendTeamMessage(serverId: string, message: string): Promise<void> {
    await this.requireClient(serverId).client.sendTeamMessage(message);
  }

  // ── configuration (persisted here; submitted from Discord panels) ──────────

  async setControlChannel(channelId: string): Promise<void> {
    const config = this.store.getConfig();
    config.controlChannelId = channelId;
    await this.store.setConfig(config);
  }

  async setLoggingChannel(channelId: string): Promise<void> {
    const config = this.store.getConfig();
    config.loggingChannelId = channelId;
    await this.store.setConfig(config);
  }

  /**
   * Persist the start-on-login preference and announce it with
   * `startOnLoginChanged`. bot-core has no access to the OS (no Electron here):
   * registering the login item is the desktop host's job, driven by that event.
   * A save that fails is rethrown. The store has then put the stored value back
   * (the {@link StateStore} contract), and nothing is announced, unless another
   * write overtook the failing save and kept the change: then the change is
   * stored, and announced before the rethrow, so the OS login item follows the
   * stored preference, which is what the host shows.
   */
  async setStartOnLogin(enabled: boolean): Promise<void> {
    const config = this.store.getConfig();
    config.startOnLogin = enabled;
    try {
      await this.store.setConfig(config);
    } catch (err) {
      if (this.store.getConfig().startOnLogin === enabled) {
        this.emitEvent("startOnLoginChanged", { enabled });
      }
      throw err;
    }
    this.emitEvent("startOnLoginChanged", { enabled });
  }

  async setEntityLabel(serverId: string, entityId: number, label: string): Promise<void> {
    const entity = this.store.getEntity(serverId, entityId);
    if (!entity) {
      throw new StateError(`Unknown entity ${entityId} on server ${serverId}`);
    }
    entity.label = label;
    await this.store.upsertEntity(entity);
  }

  /**
   * Set the global Pushover credentials (both required). Enables Pushover
   * delivery for any alarm that has a {@link PairedEntity.pushoverSeverity}.
   */
  async setPushoverCredentials(appToken: string, userKey: string): Promise<void> {
    const config = this.store.getConfig();
    config.pushover = { appToken, userKey };
    await this.store.setConfig(config);
  }

  /**
   * Clear the global Pushover credentials, disabling Pushover delivery. Any
   * per-alarm severity settings remain stored but inert until credentials are
   * re-entered.
   */
  async clearPushoverCredentials(): Promise<void> {
    const config = this.store.getConfig();
    config.pushover = undefined;
    await this.store.setConfig(config);
  }

  /** True when both Pushover credentials are present. */
  isPushoverConfigured(): boolean {
    const p = this.store.getConfig().pushover;
    return Boolean(p?.appToken && p?.userKey);
  }

  /**
   * Set (or clear, with `null`) a smart alarm's Pushover severity. Throws if the
   * entity is unknown or is not an alarm.
   */
  async setAlarmPushoverSeverity(
    serverId: string,
    entityId: number,
    severity: PushoverSeverity | null,
  ): Promise<void> {
    const entity = this.store.getEntity(serverId, entityId);
    if (!entity) {
      throw new StateError(`Unknown entity ${entityId} on server ${serverId}`);
    }
    if (entity.entityType !== "alarm") {
      throw new StateError(`Entity ${entityId} on server ${serverId} is not an alarm`);
    }
    entity.pushoverSeverity = severity ?? undefined;
    await this.store.upsertEntity(entity);
  }

  /**
   * Set (or clear back to Normal, with `null`) a smart alarm's notification
   * level — how its logging-channel line notifies when it fires. Throws if the
   * entity is unknown or is not an alarm.
   */
  async setAlarmNotificationLevel(
    serverId: string,
    entityId: number,
    level: AlarmNotificationLevel | null,
  ): Promise<void> {
    const entity = this.store.getEntity(serverId, entityId);
    if (!entity) {
      throw new StateError(`Unknown entity ${entityId} on server ${serverId}`);
    }
    if (entity.entityType !== "alarm") {
      throw new StateError(`Entity ${entityId} on server ${serverId} is not an alarm`);
    }
    entity.notificationLevel = level ?? undefined;
    await this.store.upsertEntity(entity);
  }

  /**
   * Set (or clear, with `null`) a smart switch's timed auto-revert mode. Throws
   * if the entity is unknown or is not a switch. After persisting, the timer is
   * re-evaluated against the switch's current state so enabling it on a switch
   * already in the trigger state arms the countdown immediately.
   */
  async setSwitchAutoAction(
    serverId: string,
    entityId: number,
    action: SwitchAutoAction | null,
  ): Promise<void> {
    const entity = this.requireSwitch(serverId, entityId);
    entity.autoAction = action ?? undefined;
    await this.store.upsertEntity(entity);
    await this.rearmAutoTimer(serverId, entityId);
  }

  /**
   * Set a smart switch's auto-revert delay (seconds). Throws if the entity is
   * unknown, is not a switch, or the delay is outside
   * {@link SWITCH_AUTO_DELAY_MIN}…{@link SWITCH_AUTO_DELAY_MAX}. Re-evaluates the
   * timer so a retime takes effect immediately.
   */
  async setSwitchAutoDelaySeconds(
    serverId: string,
    entityId: number,
    seconds: number,
  ): Promise<void> {
    if (
      !Number.isInteger(seconds) ||
      seconds < SWITCH_AUTO_DELAY_MIN ||
      seconds > SWITCH_AUTO_DELAY_MAX
    ) {
      throw new ValidationError(
        `Auto-revert delay must be a whole number between ${SWITCH_AUTO_DELAY_MIN} and ${SWITCH_AUTO_DELAY_MAX} seconds`,
      );
    }
    const entity = this.requireSwitch(serverId, entityId);
    entity.autoActionDelaySeconds = seconds;
    await this.store.upsertEntity(entity);
    await this.rearmAutoTimer(serverId, entityId);
  }

  async setRoleCapabilities(map: RoleCapabilityMap): Promise<void> {
    const config = this.store.getConfig();
    config.roleCapabilities = { admin: [...map.admin], user: [...map.user] };
    await this.store.setConfig(config);
  }

  // ── panel message ids (Components V2 panels survive restarts) ──────────────

  /**
   * Persist the message ids of a server's Conduit Panel so the adapter
   * can edit it in place across restarts. Replaces the whole record;
   * `undefined` clears it (the panel is gone and will be posted afresh).
   */
  async setServerPanelIds(serverId: string, ids: ServerPanelIds | undefined): Promise<void> {
    const server = this.store.getServer(serverId);
    if (!server) {
      throw new StateError(`Unknown server: ${serverId}`);
    }
    server.panelMessageIds = ids ? copyPanelIds(ids) : undefined;
    await this.store.upsertServer(server);
  }

  /**
   * Clear deprecated per-device panel ids once the adapter has deleted their
   * messages (the one-time migration to the Conduit Panel): the old status and team panels,
   * and each listed entity's own panel.
   */
  async clearLegacyPanelIds(serverId: string, legacy: LegacyPanelIds): Promise<void> {
    const server = this.store.getServer(serverId);
    if (!server) {
      throw new StateError(`Unknown server: ${serverId}`);
    }
    if (legacy.status || legacy.team) {
      if (legacy.status) server.statusPanelMessageId = undefined;
      if (legacy.team) server.teamPanelMessageId = undefined;
      await this.store.upsertServer(server);
    }
    for (const entityId of legacy.entityIds ?? []) {
      const entity = this.store.getEntity(serverId, entityId);
      if (!entity?.panelMessageId) continue;
      entity.panelMessageId = undefined;
      await this.store.upsertEntity(entity);
    }
  }

  /**
   * Toggle a storage monitor's opt-in change posts; persisted so the
   * preference survives restarts.
   */
  async setEntityWatch(serverId: string, entityId: number, watch: boolean): Promise<void> {
    const entity = this.store.getEntity(serverId, entityId);
    if (!entity) {
      throw new StateError(`Unknown entity ${entityId} on server ${serverId}`);
    }
    entity.watchChanges = watch;
    await this.store.upsertEntity(entity);
  }

  // ── switch groups ──────────────────────────────────────────────────────────

  /**
   * A server's switch groups, in creation order. Members that are no longer
   * paired switches are left out, and so is a group left with none; a switch
   * listed in two groups (hand-edited state) counts only for the first. Empty
   * for an unknown server.
   */
  listSwitchGroups(serverId: string): SwitchGroup[] {
    const server = this.store.getServer(serverId);
    if (!server?.switchGroups?.length) return [];
    const switches = new Set(
      this.store
        .listEntities(serverId)
        .filter((e) => e.entityType === "switch")
        .map((e) => e.entityId),
    );
    const seen = new Set<number>();
    const groups: SwitchGroup[] = [];
    for (const group of server.switchGroups) {
      const entityIds = group.entityIds.filter((id) => {
        if (!switches.has(id) || seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      if (entityIds.length > 0) groups.push({ id: group.id, name: group.name, entityIds });
    }
    return groups;
  }

  /**
   * Create a switch group from a name and its member switches. Throws
   * {@link StateError} for an unknown server or a member that is not a paired
   * switch there, and {@link ValidationError} for an empty or over-long name, no
   * members, more than {@link SWITCH_GROUP_MAX_MEMBERS}, or a switch already in
   * another group.
   */
  async createSwitchGroup(
    serverId: string,
    name: string,
    entityIds: readonly number[],
  ): Promise<SwitchGroup> {
    const server = this.requireServer(serverId);
    const groupName = validateGroupName(name);
    const members = this.validateGroupMembers(server, entityIds);
    const groups = server.switchGroups ?? [];
    const group: SwitchGroup = { id: this.newGroupId(groups), name: groupName, entityIds: members };
    server.switchGroups = [...groups, group];
    await this.store.upsertServer(server);
    this.log.info({ serverId, groupId: group.id, members: members.length }, "switch group created");
    return structuredClone(group);
  }

  /** Rename a switch group. Throws like {@link createSwitchGroup}. */
  async renameSwitchGroup(serverId: string, groupId: string, name: string): Promise<void> {
    const server = this.requireServer(serverId);
    const group = requireGroup(server, groupId);
    group.name = validateGroupName(name);
    await this.store.upsertServer(server);
    this.log.info({ serverId, groupId }, "switch group renamed");
  }

  /**
   * Replace a switch group's members. Throws like {@link createSwitchGroup}; a
   * group cannot be emptied this way ({@link deleteSwitchGroup} removes it).
   */
  async setSwitchGroupMembers(
    serverId: string,
    groupId: string,
    entityIds: readonly number[],
  ): Promise<void> {
    const server = this.requireServer(serverId);
    const group = requireGroup(server, groupId);
    group.entityIds = this.validateGroupMembers(server, entityIds, groupId);
    await this.store.upsertServer(server);
    this.log.info(
      { serverId, groupId, members: group.entityIds.length },
      "switch group members set",
    );
  }

  /** Delete a switch group; its switches are on their own again. */
  async deleteSwitchGroup(serverId: string, groupId: string): Promise<void> {
    const server = this.requireServer(serverId);
    requireGroup(server, groupId);
    const rest = (server.switchGroups ?? []).filter((g) => g.id !== groupId);
    server.switchGroups = rest.length > 0 ? rest : undefined;
    await this.store.upsertServer(server);
    this.log.info({ serverId, groupId }, "switch group deleted");
  }

  private requireServer(serverId: string): PairedServer {
    const server = this.store.getServer(serverId);
    if (!server) throw new StateError(`Unknown server: ${serverId}`);
    return server;
  }

  /**
   * Check a group's proposed members (deduplicated, in order): at least one, at
   * most {@link SWITCH_GROUP_MAX_MEMBERS}, each a paired switch on the server
   * and in no group but `groupId`.
   */
  private validateGroupMembers(
    server: PairedServer,
    entityIds: readonly number[],
    groupId?: string,
  ): number[] {
    const members = [...new Set(entityIds)];
    if (members.length === 0) throw new ValidationError("A switch group needs at least one switch");
    if (members.length > SWITCH_GROUP_MAX_MEMBERS) {
      throw new ValidationError(
        `A switch group holds at most ${SWITCH_GROUP_MAX_MEMBERS} switches`,
      );
    }
    for (const entityId of members) {
      this.requireSwitch(server.id, entityId);
      const other = (server.switchGroups ?? []).find(
        (g) => g.id !== groupId && g.entityIds.includes(entityId),
      );
      if (other) {
        throw new ValidationError(`Switch ${entityId} is already in another group`);
      }
    }
    return members;
  }

  /** A group id not yet used on the server: the clock in base 36, bumped past a clash. */
  private newGroupId(groups: readonly SwitchGroup[]): string {
    const taken = new Set(groups.map((g) => g.id));
    let n = this.now();
    while (taken.has(`g${n.toString(36)}`)) n += 1;
    return `g${n.toString(36)}`;
  }

  /**
   * Take a removed switch out of its group, deleting the group if that leaves
   * it empty. A no-op when the switch is in no group.
   */
  private async dropFromSwitchGroups(serverId: string, entityId: number): Promise<void> {
    const server = this.store.getServer(serverId);
    if (!server?.switchGroups?.some((g) => g.entityIds.includes(entityId))) return;
    const groups: SwitchGroup[] = [];
    for (const group of server.switchGroups) {
      const entityIds = group.entityIds.filter((id) => id !== entityId);
      if (entityIds.length > 0) groups.push({ ...group, entityIds });
      else this.log.info({ serverId, groupId: group.id }, "switch group deleted: no members left");
    }
    server.switchGroups = groups.length > 0 ? groups : undefined;
    await this.store.upsertServer(server);
  }

  // ── pairing ────────────────────────────────────────────────────────────────

  /**
   * Wait for the next pairing push (server or entity) for the desktop setup
   * wizard's "pair your server" step, arming the push listener first if the
   * runtime has not ({@link startPushListener}). Resolves `{ paired: true }` when
   * one arrives, or `{ paired: false }` after the pairing timeout
   * ({@link DEFAULT_PAIRING_TIMEOUT_MS}) with none. Rejects, as the arm does,
   * when no credentials are stored or the push service refuses them. The
   * pairing listeners are attached before the arm, so a pairing that arrives
   * while it settles is not missed. Settling the wait never disarms the
   * listener: only {@link stop} and {@link reset} do, since alarm and death
   * pushes ride on it too; a stop or reset ends the wait (`{ paired: false }`).
   */
  async beginPairing(): Promise<{ paired: boolean }> {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settle!: (paired: boolean) => void;
    const outcome = new Promise<{ paired: boolean }>((resolve) => {
      settle = (paired) => resolve({ paired });
    });
    const done = (paired: boolean, why: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      this.fcm.off("serverPairing", onPairing);
      this.fcm.off("entityPairing", onPairing);
      this.pairingWaits.delete(end);
      this.log.info({ paired }, why);
      settle(paired);
    };
    const onPairing = (): void => done(true, "pairing received");
    const end = (): void => done(false, "pairing wait ended: the push listener was closed");
    this.fcm.on("serverPairing", onPairing);
    this.fcm.on("entityPairing", onPairing);
    try {
      await this.armPushListener("wizard");
    } catch (err) {
      settled = true;
      this.fcm.off("serverPairing", onPairing);
      this.fcm.off("entityPairing", onPairing);
      throw err;
    }
    if (!settled) {
      this.pairingWaits.add(end);
      timer = setTimeout(() => done(false, "pairing wait timed out"), this.pairingTimeoutMs);
    }
    return outcome;
  }

  // ── credentials (bot-core is their only writer) ────────────────────────────
  //
  // Every job that changes the stored credentials (refresh, renewal, the
  // wizard's first registration, the Discord bot token save) runs through
  // runCredentialJob, which counts it from start to end. It does its human and
  // network steps first, then writes through the credential queue: one write at
  // a time, each re-reading the stored bundle when its turn comes and changing
  // only the fields it produced. So a refresh in flight across a renewal cannot
  // write the older token back, and the queue is never held while a person
  // signs in with Steam. A reset since the job started refuses its write.

  /**
   * Whether a credential job (refresh, renewal, the wizard's registration, a
   * bot token save) is in flight, its Steam window and network steps included.
   */
  get credentialJobRunning(): boolean {
    return this.credentialJobs > 0;
  }

  /**
   * Refresh a near-expiry Steam token via fcm and save it. Game servers are
   * reconnected only if the token actually changed (or had been refused): the
   * clients read it at every reconnect. If another job saved a different Steam
   * token while this refresh was in flight, this refresh's result is the older
   * one and is dropped; the stored credentials are returned instead. The
   * *scheduling* of this call is the desktop app's job; bot-core provides the
   * mechanism.
   */
  async refreshCredentials(): Promise<FcmCredentials> {
    return this.runCredentialJob("refresh", async (epoch) => {
      const before = await this.requireStoredCredentials();
      const fresh = await this.fcm.refresh(before.fcm);
      const outcome: { superseded?: StoredCredentials } = {};
      const write = await this.writeCredentials("refresh", epoch, (stored) => {
        if (!stored) throw new StateError("The stored credentials were cleared during the refresh");
        if (stored.fcm.steamAuthToken !== before.fcm.steamAuthToken) {
          outcome.superseded = stored;
          return undefined;
        }
        return withSteamToken(stored, fresh);
      });
      if (outcome.superseded) {
        this.log.info({}, "credential refresh dropped: a newer Steam token was saved meanwhile");
        return outcome.superseded.fcm;
      }
      await this.afterCredentialWrite(write);
      return write?.fcm ?? fresh;
    });
  }

  /**
   * Sign in with Steam again (the host opens the login window through
   * `opts.onSteamLogin` and hands the token to `fcm.submitSteamToken`), then
   * save the new token and reconnect every server with it. This is how an
   * expired or rejected auth token is replaced: Facepunch refuses to refresh
   * an expired one. The sign-in runs before the credential queue is joined.
   */
  async renewCredentials(opts: FcmRegisterOptions): Promise<FcmCredentials> {
    return this.runCredentialJob("renew", async (epoch) => {
      const before = await this.requireStoredCredentials();
      const fresh = await this.fcm.renew(before.fcm, opts);
      const write = await this.writeCredentials("renew", epoch, (stored) => {
        if (!stored) {
          throw new StateError("The stored credentials were cleared during the Steam sign-in");
        }
        return withSteamToken(stored, fresh);
      });
      await this.afterCredentialWrite(write);
      return write?.fcm ?? fresh;
    });
  }

  /**
   * First-run registration for the setup wizard: register this device with
   * Google's push service and Rust+ (fcm opens the Steam window through
   * `opts.onSteamLogin`), then save the new credentials. `discordBotToken` is the
   * bot token the wizard holds when nothing was stored yet to save it to; without
   * it the stored one is kept. If the push listener is already armed, it is
   * re-opened on the new device.
   */
  async registerCredentials(
    opts: FcmRegisterOptions,
    extra: { discordBotToken?: string } = {},
  ): Promise<FcmCredentials> {
    return this.runCredentialJob("register", async (epoch) => {
      const fresh = await this.fcm.register(opts);
      const write = await this.writeCredentials("register", epoch, (stored) => ({
        fcm: fresh,
        discordBotToken: extra.discordBotToken ?? stored?.discordBotToken ?? "",
        steamTokenExpiresAt: fresh.steamTokenExpiresAt,
      }));
      await this.afterCredentialWrite(write);
      return fresh;
    });
  }

  /**
   * Save the Discord bot token into the stored credentials. Resolves `false`,
   * writing nothing, when no credentials are stored yet (the wizard asks for the
   * bot token before the Steam step and hands it to {@link registerCredentials}).
   */
  async saveDiscordBotToken(token: string): Promise<boolean> {
    if (!token) throw new ValidationError("saveDiscordBotToken: the bot token must not be empty");
    return this.runCredentialJob("discordBotToken", async (epoch) => {
      const write = await this.writeCredentials("discordBotToken", epoch, (stored) =>
        stored ? { ...stored, discordBotToken: token } : undefined,
      );
      await this.afterCredentialWrite(write);
      return write !== undefined;
    });
  }

  /**
   * Check the companion auth token and emit `authRenewalNeeded` if the operator
   * must sign in again: once per reminder milestone
   * ({@link AUTH_RENEWAL_MILESTONES_MS}, then expiry) and token expiry. Only the
   * milestone in force is sent, so milestones missed while the PC slept do not
   * arrive in a burst. The host calls this at each milestone and hourly, after
   * its automatic refresh attempt.
   */
  async checkAuthToken(now: number = Date.now()): Promise<AuthTokenState> {
    const expiresAt = (await this.store.getCredentials())?.steamTokenExpiresAt;
    if (this.authTokenRejected) {
      await this.noticeRenewal({ reason: "rejected", expiresAt });
      return "rejected";
    }
    if (!expiresAt) return "missing";
    const milestoneMs = authRenewalMilestone(expiresAt, now);
    if (milestoneMs === undefined) return "ok";
    const reason = milestoneMs === 0 ? "expired" : "expiring";
    await this.noticeRenewal({ reason, expiresAt, milestoneMs });
    return reason;
  }

  /**
   * Emit `authRenewalNeeded`, unless this exact reminder was already sent, by
   * this process or (per the persisted config) before a restart, then persist
   * it. Never throws.
   */
  private async noticeRenewal(notice: AuthRenewalNotice): Promise<void> {
    const sent = [this.lastRenewalNotice, this.store.getConfig().steamRenewalReminder];
    if (sent.some((last) => last !== undefined && sameReminder(last, notice))) return;
    this.lastRenewalNotice = notice;
    this.log.warn(notice, "steam sign-in needs renewing");
    this.emitEvent("authRenewalNeeded", notice);
    const record: RenewalReminderRecord = { reason: notice.reason };
    if (notice.expiresAt !== undefined) record.expiresAt = notice.expiresAt;
    if (notice.milestoneMs !== undefined) record.milestoneMs = notice.milestoneMs;
    // Read the config afresh after the listeners ran, so nothing they wrote is lost.
    const config = this.store.getConfig();
    config.steamRenewalReminder = record;
    try {
      await this.store.setConfig(config);
    } catch (err) {
      this.log.warn({ err }, "persisting the steam sign-in reminder failed");
    }
    // A push "rejected" notice waiting on a Steam sign-in folds into this one.
    this.updateDueNotice();
  }

  /**
   * Record that the companion socket refused the auth token, if `err` says so.
   * Withdraws the token from every client (a server with a direct address then
   * falls back to it) and tells the operator. Returns whether it was that.
   */
  private noteAuthTokenRejected(err: unknown): boolean {
    if (!(err instanceof AuthError) || err.credential !== "authToken") return false;
    if (!this.companionAuthToken) return true; // never signed in: nothing to renew
    if (!this.authTokenRejected) {
      this.authTokenRejected = true;
      void this.store.getCredentials().then(
        (creds) =>
          this.noticeRenewal({ reason: "rejected", expiresAt: creds?.steamTokenExpiresAt }),
        () => this.noticeRenewal({ reason: "rejected" }),
      );
    }
    return true;
  }

  /**
   * Run one credential job, counted in {@link credentialJobRunning} from its
   * start to its end, its Steam window and network steps included. `job`
   * receives the reset epoch at its start, for {@link writeCredentials}.
   */
  private async runCredentialJob<T>(
    job: CredentialJob,
    run: (epoch: number) => Promise<T>,
  ): Promise<T> {
    this.credentialJobs += 1;
    this.log.debug({ job, running: this.credentialJobs }, "credentials: job started");
    try {
      return await run(this.resetEpoch);
    } finally {
      this.credentialJobs -= 1;
      // An automatic push recovery held back by this job may run now.
      if (this.credentialJobs === 0 && this.recoveryWaiting) {
        void this.tryAutoRecovery(`the ${job} credential job ended`);
      }
    }
  }

  /** Run `job` alone on the credential queue, after every job queued before it. */
  private enqueueCredentialJob<T>(job: () => Promise<T>): Promise<T> {
    const run = this.credentialQueue.then(job);
    this.credentialQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /**
   * Write the stored credentials on the credential queue. `produce` receives the
   * bundle as stored when this job's turn comes, never a copy read before a wait,
   * and returns the bundle to store, or `undefined` to write nothing. A job that
   * signs in (every one but the bot token save) adopts its Steam token at once,
   * on the queue, so the token clients are offered always matches the last write.
   * A write that changes the push device also clears the handled push ids, which
   * were the old device's (see {@link clearHandledPushIds}).
   * Throws a `StateError`, writing nothing, if a {@link reset} has happened since
   * the job started (`epoch`). The caller finishes with {@link afterCredentialWrite},
   * off the queue.
   *
   * `baseline`, for a write retried after a failure: what changed is measured
   * against it rather than against the bundle stored now. A store may keep a
   * bundle whose save failed in memory (one that another write overtook while
   * the save was pending, or one its files already held when a later step of
   * the save failed: see {@link StateStore}), and the retry would then find
   * nothing changed: no listener on the new device, its handled push ids kept,
   * its Steam token not adopted.
   */
  private writeCredentials(
    job: CredentialJob,
    epoch: number,
    produce: (stored: StoredCredentials | undefined) => StoredCredentials | undefined,
    baseline?: { stored: StoredCredentials | undefined },
  ): Promise<CredentialWrite | undefined> {
    return this.enqueueCredentialJob(async () => {
      if (epoch !== this.resetEpoch) {
        this.log.info({ job }, "credentials: job refused, Conduit was reset while it ran");
        throw new StateError(
          `Conduit was reset during the ${job} credential job; nothing was saved`,
        );
      }
      const stored = await this.store.getCredentials();
      const next = produce(stored);
      if (!next) {
        this.log.info({ job }, "credentials: nothing to save");
        return undefined;
      }
      await this.store.setCredentials(next);
      const before = baseline ? baseline.stored : stored;
      const change = credentialsChange(before, next);
      // The device Google knows is its androidId and securityToken (fcm's own
      // rule); a change elsewhere in the bundle (the Expo token, the keys)
      // keeps the device, and so its handled push ids.
      const identityChanged = before === undefined || !samePushDevice(before.fcm, next.fcm);
      // After the credentials, on purpose: a crash between the two leaves the
      // new device with the old ids (harmless, and how it always was), never
      // the old device with its ids forgotten, which would replay its pushes.
      if (identityChanged) await this.clearHandledPushIds(job);
      // Clients read the token at every reconnect, so an unchanged one needs no
      // reconnect, unless the companion socket had refused it and the clients
      // stopped offering it.
      const reconnect =
        job !== "discordBotToken" && (change.steamTokenChanged || this.authTokenRejected);
      if (reconnect) this.acceptAuthToken(next.fcm.steamAuthToken);
      this.log.info({ job, ...change, identityChanged, reconnect }, "credentials saved");
      return { ...change, identityChanged, reconnect, fcm: next.fcm };
    });
  }

  /**
   * Forget the handled push ids, for a credential write that saved a new push
   * device (a new `androidId`/`securityToken`: the wizard's registration, or a
   * push recovery): an id belongs to the device that received it, and a browser
   * wipes its own list when its registration changes. This is the only place
   * they are cleared (a reset wipes the whole store); a refresh, a renewal and
   * a bot token save keep the device and so the ids. Never throws: the credentials
   * are saved, and ids left behind are only sent along with the new device's
   * login, as they all were before.
   *
   * The listener is re-opened on the new device after this, off the queue (see
   * {@link afterCredentialWrite}). Until then the old device's connection is
   * still up, and a push it handles in that moment puts its id in the cleared
   * list. Nothing guards against that: such an id is as harmless as the ones
   * just cleared, and it ages out of the list like any other.
   */
  private async clearHandledPushIds(job: CredentialJob): Promise<void> {
    try {
      const cleared = (await this.store.getPersistentIds()).length;
      await this.store.clearPersistentIds();
      this.log.info({ job, cleared }, "handled push ids cleared: a new push device was saved");
    } catch (err) {
      this.log.warn({ err, job }, "clearing the handled push ids for a new push device failed");
    }
  }

  /**
   * Act on a credential write, off the queue: re-open the push listener on a
   * new device, reconnect the game servers when the Steam token changed, then
   * emit `credentialsChanged`. A listener that throws is logged: the write has
   * landed and its job succeeded.
   */
  private async afterCredentialWrite(write: CredentialWrite | undefined): Promise<void> {
    if (!write) return;
    if (write.deviceChanged) await this.restartPushListener(write.identityChanged);
    if (write.reconnect) await this.reconnectAllServers();
    // Push recovery that waits on a Steam sign-in may go once a new token is
    // saved; it runs when this job has ended (see runCredentialJob).
    if (
      write.steamTokenChanged &&
      this.recovery.phase === "needsAction" &&
      this.recovery.cause === "steam"
    ) {
      this.recoveryWaiting = true;
    }
    const change: CredentialsChange = {
      steamTokenChanged: write.steamTokenChanged,
      deviceChanged: write.deviceChanged,
    };
    try {
      this.emitEvent("credentialsChanged", change);
    } catch (err) {
      this.log.warn({ err }, "a credentialsChanged listener threw");
    }
  }

  /**
   * Replace every server's client, so each reconnects with the adopted Steam
   * token. It runs off the credential queue and waits on the network between
   * servers, so a {@link stop} can land in the middle: it then ends where it
   * is, leaving the servers it has not reached to the stop.
   */
  private async reconnectAllServers(): Promise<void> {
    const epoch = this.stopEpoch;
    const stopped = (): boolean => epoch !== this.stopEpoch;
    for (const serverId of [...this.clients.keys()]) {
      if (stopped()) return;
      try {
        await this.clients.get(serverId)!.client.disconnect();
      } catch (err) {
        this.log.warn({ err, serverId }, "reconnect: disconnect failed");
      }
      if (stopped()) return;
      this.clients.delete(serverId);
      // A deliberate disconnect emits no `disconnected`; report the gap ourselves,
      // so a reconnect that fails turns `offline` after the grace period.
      this.markDropped(serverId, "reconnecting with new credentials");
      // The line dropped: a push held for it is shown now, not hidden by a
      // frame on the new client's line (the broadcast it waited on died here).
      this.onAlarmLineReset(serverId, true);
      try {
        await this.connectServer(serverId);
      } catch (err) {
        this.log.warn({ err: errorForLog(err), serverId }, "reconnect after refresh failed");
      }
    }
  }

  // ── the device check (devices that vanished after a re-pair or a wipe) ──────
  //
  // Devices are removed at two moments only: a re-pair of the same server (the
  // operator's own act: `deviceCheckPending`), and a connect that sees the
  // server's wipe date changed from the stored one. Never at a plain reconnect:
  // a device blown up in a raid while Conduit was away also answers
  // `EntityNotFound`, and removing it then would look like Conduit losing the
  // operator's devices. Only a device the server says no longer exists goes; a
  // device whose request fails any other way is kept, and the check is owed
  // again at the next connect.
  //
  // Seen live: a map wipe changes the wipe date (`AppInfo.wipeTime`) and keeps
  // the server id and player token working, with every device from before it
  // answering not found; a restart without a wipe leaves the date unchanged.

  /**
   * Run the device check for a server, or, while one is running, run it again
   * once that one ends. It runs only on a live socket whose re-subscription
   * pass has completed and with no pass running: otherwise that pass's end asks
   * again (see {@link resyncInterest}).
   */
  private requestDeviceCheck(serverId: string): void {
    const running = this.deviceChecks.get(serverId);
    if (running) {
      running.again = true;
      return;
    }
    const state = { again: false };
    this.deviceChecks.set(serverId, state);
    void this.runDeviceChecks(serverId, state);
  }

  private async runDeviceChecks(serverId: string, state: { again: boolean }): Promise<void> {
    try {
      do {
        state.again = false;
        const managed = this.clients.get(serverId);
        if (!managed?.client.connected) return;
        if (managed.resync || managed.resubscribedOpens !== managed.opens) return;
        await this.checkDevices(managed);
        // A stop or the server's removal forgets the run: it ends here.
      } while (state.again && this.deviceChecks.get(serverId) === state);
    } catch (err) {
      this.log.warn({ err, serverId }, "device check failed");
    } finally {
      if (this.deviceChecks.get(serverId) === state) this.deviceChecks.delete(serverId);
    }
  }

  /**
   * The device check on one socket. Reads the server's wipe date (`getInfo`);
   * 0 means the server sent none, and nothing is compared. The first date seen
   * is only stored. A date that differs from the stored one makes the check
   * due (`wiped`), as does a re-pair (`deviceCheckPending`, `repaired`). When
   * due, each stored device except cameras is requested: `EntityNotFoundError`
   * removes it, any other error keeps it and leaves the check owed. Only when
   * every device answered is the pending flag cleared and the new wipe date
   * stored: a check cut short must run again, and a changed date stored
   * before its check completed would hide the wipe from the next connect.
   *
   * Abandoned (owing what it owed) when a new socket opens, the server is
   * removed, or Conduit stops or resets.
   */
  private async checkDevices(managed: ManagedClient): Promise<void> {
    const serverId = managed.server.id;
    const opens = managed.opens;
    const stopEpoch = this.stopEpoch;
    const resetEpoch = this.resetEpoch;
    const removals = this.removalCount(serverId);
    const abandonedBy = (): string | undefined => {
      if (this.stopEpoch !== stopEpoch) return "Conduit stopped";
      if (this.resetEpoch !== resetEpoch) return "Conduit reset";
      if (this.removalCount(serverId) !== removals) return "server removed";
      if (managed.opens !== opens || this.clients.get(serverId) !== managed) {
        return "new connection";
      }
      return undefined;
    };

    let info: ServerInfo;
    try {
      info = await managed.client.getInfo();
    } catch (err) {
      this.logInOutage(
        "warn",
        failureKey(err),
        { err: errorForLog(err), serverId },
        "device check: getInfo failed; left for the next connect",
      );
      return;
    }
    let why = abandonedBy();
    if (why) {
      this.log.info({ serverId, why }, "device check abandoned");
      return;
    }
    const server = this.store.getServer(serverId);
    if (!server) return;
    // 0 (or absent): the server sent no wipe date, so there is nothing to compare.
    const wipeTime = info.wipeTime > 0 ? info.wipeTime : undefined;
    const wiped =
      wipeTime !== undefined && server.wipeTime !== undefined && wipeTime !== server.wipeTime;
    const cause: DeviceClearCause | undefined = wiped
      ? "wiped"
      : server.deviceCheckPending
        ? "repaired"
        : undefined;
    if (!cause) {
      // The first wipe date seen is only recorded: with nothing to compare it
      // to, a missing device may as well be a raid's.
      if (wipeTime !== undefined && server.wipeTime === undefined) {
        await this.changeServer(serverId, (s) => {
          s.wipeTime = wipeTime;
        });
        this.log.info({ serverId, wipeTime }, "server wipe date recorded");
      }
      return;
    }

    // Cameras are addressed by an identifier, not an entity id the server can
    // answer for, so there is no asking whether one still exists.
    const devices = this.store.listEntities(serverId).filter((e) => e.entityType !== "camera");
    this.log.info(
      {
        serverId,
        cause,
        devices: devices.length,
        ...(wiped ? { wipeTime, previousWipeTime: server.wipeTime } : {}),
      },
      "device check started",
    );
    const removed: PairedEntity[] = [];
    let checked = 0;
    let failed = 0;
    for (const device of devices) {
      why = abandonedBy();
      if (why) break;
      // The operator may have removed it meanwhile.
      if (!this.store.getEntity(serverId, device.entityId)) continue;
      checked += 1;
      try {
        await managed.client.getEntityInfo(device.entityId);
      } catch (err) {
        why = abandonedBy();
        if (why) break;
        if (err instanceof EntityNotFoundError) {
          await this.forgetEntity(serverId, device.entityId, cause);
          removed.push(device);
        } else {
          failed += 1;
          this.logInOutage(
            "warn",
            failureKey(err),
            { err: errorForLog(err), serverId, entityId: device.entityId },
            "device check: getEntityInfo failed; device kept",
          );
        }
      }
    }
    why ??= abandonedBy();
    if (!why && failed === 0) {
      await this.changeServer(serverId, (s) => {
        delete s.deviceCheckPending;
        if (wipeTime !== undefined) s.wipeTime = wipeTime;
      });
    }
    const counts = { serverId, cause, checked, removed: removed.length, failed };
    if (why) this.log.info({ ...counts, why }, "device check abandoned");
    else if (failed > 0) this.log.info(counts, "device check incomplete: owed at the next connect");
    else this.log.info(counts, "device check done");
    // Devices already removed are named even when the check stopped early
    // (each one's own entityRemoved said a check would), unless the server
    // itself is gone.
    const current = this.store.getServer(serverId);
    if (removed.length > 0 && current) {
      this.emitEvent("devicesCleared", {
        serverId,
        serverName: current.name,
        cause,
        devices: removed.map((e) => ({
          entityId: e.entityId,
          entityType: e.entityType,
          ...(e.label !== undefined ? { label: e.label } : {}),
        })),
      });
    }
  }

  /** Read a server afresh, change it, and store it; nothing when it is gone. */
  private async changeServer(
    serverId: string,
    change: (server: PairedServer) => void,
  ): Promise<void> {
    const server = this.store.getServer(serverId);
    if (!server) return;
    change(server);
    await this.store.upsertServer(server);
  }

  /**
   * Disconnect and forget a server's client (its interest and auto-revert
   * timers go with it); the next {@link connectServer} builds a fresh one.
   */
  private async dropClient(serverId: string, why: string): Promise<void> {
    const managed = this.clients.get(serverId);
    if (!managed) return;
    this.clients.delete(serverId);
    this.markDropped(serverId, why);
    this.clearAutoTimersForServer(serverId);
    this.log.info({ serverId }, `rust+ client replaced: ${why}`);
    // A deliberate disconnect emits no `disconnected`: show a push held for
    // this line now, before the next client's first frame could hide it.
    this.onAlarmLineReset(serverId, true);
    try {
      await managed.client.disconnect();
    } catch (err) {
      this.log.warn({ err, serverId }, "disconnect of replaced client failed");
    }
  }

  /** Adopt a new companion auth token: clients offer it from their next connect. */
  private acceptAuthToken(token: string): void {
    this.companionAuthToken = token;
    this.authTokenRejected = false;
    this.lastRenewalNotice = undefined;
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private requireClient(serverId: string): ManagedClient {
    const managed = this.clients.get(serverId);
    if (!managed) {
      throw new StateError(`Server ${serverId} is not connected; call connectServer first`);
    }
    return managed;
  }

  private registerInterest(managed: ManagedClient, entityId: number): void {
    managed.interest.add(entityId);
  }

  // ── switch auto-revert engine ──────────────────────────────────────────────

  private requireSwitch(serverId: string, entityId: number): PairedEntity {
    const entity = this.store.getEntity(serverId, entityId);
    if (!entity) {
      throw new StateError(`Unknown entity ${entityId} on server ${serverId}`);
    }
    if (entity.entityType !== "switch") {
      throw new StateError(`Entity ${entityId} on server ${serverId} is not a switch`);
    }
    return entity;
  }

  private static autoTimerKey(serverId: string, entityId: number): string {
    return `${serverId}:${entityId}`;
  }

  /**
   * (Re)evaluate the auto-revert timer for one switch against a known state.
   * Always clears any pending timer first; then, if the switch has an auto
   * action and `value` is the trigger state (the state we want to revert
   * *away* from), arms a fresh one-shot to flip it back after the delay.
   */
  private evaluateAutoTimer(serverId: string, entityId: number, value: boolean): void {
    const key = BotCore.autoTimerKey(serverId, entityId);
    const existing = this.autoTimers.get(key);
    if (existing !== undefined) {
      this.timers.clearTimer(existing);
      this.autoTimers.delete(key);
    }

    const entity = this.store.getEntity(serverId, entityId);
    if (entity?.entityType !== "switch" || !entity.autoAction) return;

    const target = entity.autoAction === "on";
    const triggerValue = !target;
    if (value !== triggerValue) return;

    const delaySeconds = entity.autoActionDelaySeconds ?? SWITCH_AUTO_DELAY_DEFAULT;
    const handle = this.timers.setTimer(() => {
      void this.fireAutoAction(serverId, entityId, target);
    }, delaySeconds * 1000);
    this.autoTimers.set(key, handle);
  }

  /**
   * Re-evaluate a switch's timer from its current live state (used after a
   * setting change). No-ops when the server isn't connected — the timer then
   * arms on the next connect via {@link reregisterInterest}.
   */
  private async rearmAutoTimer(serverId: string, entityId: number): Promise<void> {
    const managed = this.clients.get(serverId);
    if (!managed?.client.connected) {
      // Not connected: drop any stale handle; reregisterInterest re-arms later.
      const key = BotCore.autoTimerKey(serverId, entityId);
      const existing = this.autoTimers.get(key);
      if (existing !== undefined) {
        this.timers.clearTimer(existing);
        this.autoTimers.delete(key);
      }
      return;
    }
    try {
      const info = await managed.client.getEntityInfo(entityId);
      this.evaluateAutoTimer(serverId, entityId, info.value ?? false);
    } catch (err) {
      this.log.warn(
        { err: errorForLog(err), serverId, entityId },
        "auto-revert re-arm getEntityInfo failed",
      );
    }
  }

  /** Fire a switch's auto-revert: flip it to the target state. Never throws. */
  private async fireAutoAction(serverId: string, entityId: number, target: boolean): Promise<void> {
    this.autoTimers.delete(BotCore.autoTimerKey(serverId, entityId));
    this.log.info({ serverId, entityId, target: target ? "on" : "off" }, "auto-revert fired");
    try {
      await this.toggleEntity(serverId, entityId, target);
    } catch (err) {
      this.log.warn({ err: errorForLog(err), serverId, entityId }, "auto-revert toggle failed");
    }
  }

  private clearAutoTimersForServer(serverId: string): void {
    const prefix = `${serverId}:`;
    for (const [key, handle] of this.autoTimers) {
      if (key.startsWith(prefix)) {
        this.timers.clearTimer(handle);
        this.autoTimers.delete(key);
      }
    }
  }

  private clearAllAutoTimers(): void {
    for (const handle of this.autoTimers.values()) {
      this.timers.clearTimer(handle);
    }
    this.autoTimers.clear();
  }

  private async requireStoredCredentials(): Promise<
    NonNullable<Awaited<ReturnType<StateStore["getCredentials"]>>>
  > {
    const stored = await this.store.getCredentials();
    if (!stored) throw new AuthError("No stored credentials");
    return stored;
  }

  private async requireFcmCredentials(): Promise<FcmCredentials> {
    return (await this.requireStoredCredentials()).fcm;
  }

  /** Subscribe to fcm pairing/alarm events and translate to domain events. */
  private wireFcm(): void {
    this.fcm.on("serverPairing", (n) => {
      void this.onServerPairing(n);
    });
    this.fcm.on("entityPairing", (n) => {
      void this.onEntityPairing(n);
    });
    this.fcm.on("alarm", (a) => {
      this.onAlarmPush(a);
    });
    this.fcm.on("death", (d) => {
      this.emitEvent("playerDeath", d);
    });
    // fcm's `credentialsRefreshed` is deliberately not handled: refreshes and
    // renewals are bot-core's own jobs, saved through the credential queue.
    // The listener's status, for the push health (bot-core's one copy of it).
    this.fcm.on("pushStatusChanged", (status: PushStatus) => {
      this.onPushStatus(status);
    });
    // Persist each handled push id so the next startListening seeds it and a
    // restart never replays an old pairing or alarm.
    this.fcm.on("pushHandled", (persistentId: string) => {
      void this.onPushHandled(persistentId);
    });
    // A FcmService emits "error" for any push it cannot decode. Node's
    // EventEmitter rethrows "error" as an uncaught exception when nothing is
    // listening — which would crash the host process — so absorb it here.
    this.fcm.on("error", (err) => {
      this.log.warn({ err: err.message }, "fcm: listener error (ignored)");
    });
  }

  private async onPushHandled(persistentId: string): Promise<void> {
    try {
      await this.store.addPersistentIds([persistentId]);
    } catch (err) {
      // Losing one id only risks one replay after a restart; never crash on it.
      this.log.warn(
        { err: (err as Error).message, persistentId },
        "fcm: failed to persist push id",
      );
    }
  }

  private async onServerPairing(n: PairingNotification): Promise<void> {
    // A pairing that lands while its server is being removed waits for the
    // removal, then pairs it afresh as a new server (a pairing never removes).
    const removing = this.removing.get(n.id);
    if (removing) await removing.catch(() => {});
    const existing = this.store.getServer(n.id);
    const server: PairedServer = {
      id: n.id,
      name: n.name,
      desc: n.desc,
      ip: n.ip,
      port: n.port,
      playerId: n.playerId,
      playerToken: n.playerToken,
      addedAt: existing?.addedAt ?? new Date().toISOString(),
      panelMessageIds: existing?.panelMessageIds,
      statusPanelMessageId: existing?.statusPanelMessageId,
      teamPanelMessageId: existing?.teamPanelMessageId,
      switchGroups: existing?.switchGroups,
      wipeTime: existing?.wipeTime,
      // A re-pair is one of the two moments devices the server no longer has
      // are cleared (see checkDevices); owed until a check completes, so one
      // cut short by a drop or a restart runs again at the next connect.
      deviceCheckPending: existing ? true : undefined,
    };
    await this.store.upsertServer(server);
    // A new server's first connect (the host connects on serverPaired) is the
    // pairing's, unless Conduit is connecting it already.
    if (!existing && !this.connection.has(server.id)) this.pairedThisSession.add(server.id);
    this.log.info(
      { serverId: server.id, name: server.name, repaired: Boolean(existing) },
      "server paired",
    );
    // A re-pair after `app.regeneratetoken` carries a new playerToken. The live
    // client still sends the old one, and connectServer would keep reusing it:
    // drop it, so the next connect (the host connects on serverPaired) builds
    // one with the new credentials.
    const credentialsChanged =
      existing !== undefined &&
      (existing.playerId !== server.playerId || existing.playerToken !== server.playerToken);
    if (credentialsChanged) await this.dropClient(server.id, "re-paired with new credentials");
    this.emitEvent("serverPaired", server, { repaired: existing !== undefined });
    // A re-pair with unchanged credentials opens no new socket, so no
    // re-subscription pass would come to run the check: run it now if the
    // server is connected and no pass is running (else that pass's end runs it).
    if (existing) this.requestDeviceCheck(server.id);
  }

  private async onEntityPairing(n: PairingNotification): Promise<void> {
    const entityId = n.entityId ?? 0;
    const existing = this.store.getEntity(n.id, entityId);
    const entity: PairedEntity = {
      serverId: n.id,
      entityId,
      entityType: mapEntityType(n.entityType),
      identifier: existing?.identifier,
      label: existing?.label,
      panelMessageId: existing?.panelMessageId,
      watchChanges: existing?.watchChanges,
      // Preserve the switch safety setting so re-pairing a device doesn't
      // silently drop its timed auto-revert.
      autoAction: existing?.autoAction,
      autoActionDelaySeconds: existing?.autoActionDelaySeconds,
    };
    await this.store.upsertEntity(entity);
    this.log.info(
      {
        serverId: entity.serverId,
        entityId: entity.entityId,
        entityType: entity.entityType,
        repaired: Boolean(existing),
      },
      "device paired",
    );
    this.emitEvent("entityPaired", entity);
    // A first alarm makes an offline server an alarm server.
    if (entity.entityType === "alarm") this.updateDueNotice();
  }

  /**
   * Send a Pushover notification for a fired alarm, if it has an opted-in
   * severity. No-ops for non-alarm entities or alarms without a severity.
   * Skips (with a warning) when global Pushover credentials are missing so a
   * stale per-alarm setting surfaces a meaningful log line rather than failing
   * silently. Never throws — delivery errors are logged, not propagated.
   */
  private async maybeSendAlarmPushover(server: PairedServer, entityId: number): Promise<void> {
    const entity = this.store.getEntity(server.id, entityId);
    if (entity?.entityType !== "alarm" || !entity.pushoverSeverity) return;

    const creds = this.store.getConfig().pushover;
    if (!creds?.appToken || !creds?.userKey) {
      this.log.warn(
        { serverId: server.id, entityId, severity: entity.pushoverSeverity },
        "alarm has a Pushover severity but no Pushover credentials are configured; skipping",
      );
      return;
    }

    const name = entity.label ?? "Smart Alarm";
    try {
      await this.pushover({
        appToken: creds.appToken,
        userKey: creds.userKey,
        title: `🚨 ${name}`,
        message: `${name} triggered on ${server.name}.`,
        priority: severityToPriority(entity.pushoverSeverity),
      });
    } catch (err) {
      this.log.warn({ err, serverId: server.id, entityId }, "pushover: send failed");
    }
  }

  /** Subscribe to a client's broadcasts and re-emit them as domain events. */
  private wireClient(managed: ManagedClient): void {
    const { server, client } = managed;
    client.on("entityChanged", (change: EntityChange) => {
      // A storage monitor's broadcast (it reports a capacity) also logs its
      // shape and upkeep, never its contents.
      const storage =
        change.capacity === undefined
          ? {}
          : {
              items: change.items?.length ?? 0,
              capacity: change.capacity,
              hasProtection: change.hasProtection,
              protectionExpiry: change.protectionExpiry,
            };
      this.log.debug(
        { serverId: server.id, entityId: change.entityId, value: change.value, ...storage },
        "rust+ entity changed",
      );
      this.emitEvent("entityChanged", { serverId: server.id, change });
      // A smart alarm firing is an alarm entity flipping to `true`. The server
      // only broadcasts on change, so `value === true` is a genuine rising edge.
      if (change.value === true) {
        void this.maybeSendAlarmPushover(server, change.entityId);
      }
      // A switch entering its trigger state arms (or, leaving it, disarms) the
      // timed auto-revert. Mutual exclusivity of the modes prevents a loop: the
      // revert flips to the non-trigger state, which only ever clears the timer.
      this.evaluateAutoTimer(server.id, change.entityId, change.value ?? false);
    });
    client.on("teamChat", (message: TeamChatMessage) => {
      this.emitEvent("teamChat", { serverId: server.id, message });
    });
    client.on("connected", () => {
      // Only the server's current client: one dropped (re-paired with new
      // credentials, or its server removed) must not report the server back.
      if (this.clients.get(server.id) !== managed) {
        this.log.debug({ serverId: server.id }, "rust+ connected on a dropped client: ignored");
        return;
      }
      // After the client dropped a silent line, an open socket proves nothing
      // (that one opened too, then said nothing): stay `reconnecting`, its
      // grace still running, until the server sends a frame. The re-requests
      // below give it something to answer, or else the request for the time.
      const awaitingFrame = client.killsSinceLastFrame > 0;
      const opened = { serverId: server.id, route: client.route };
      if (awaitingFrame) {
        this.logInOutage(
          "info",
          String(client.route),
          { ...opened, awaitingFrame },
          "rust+ connected",
        );
      } else {
        this.log.info(opened, "rust+ connected");
      }
      managed.awaitingFrame = awaitingFrame;
      // Before any pass is started or joined below: one still running from the
      // socket before this one must start over.
      managed.opens += 1;
      // A new socket broadcasts nothing until its entities are requested on it.
      managed.live.clear();
      this.onAlarmLineReset(server.id, false);
      if (!awaitingFrame) this.markConnected(server.id);
      // Back after a drop (the client's automatic reconnect, or connectServer):
      // re-request every entity, which re-arms the auto-revert timers the
      // disconnect cleared and refreshes the panels. A first connect is left
      // to connectServer.
      if (managed.needsResync) {
        managed.needsResync = false;
        void this.resyncInterest(managed);
      }
      // A server with nothing to re-request (no device paired, or cameras
      // only, which are not entities it broadcasts) would have nothing to
      // answer until the client's own probe, 20 s after the open, and would
      // show as reconnecting all that time though it is back. Ask it the
      // time, the cheapest request there is. Only its frame matters; if none
      // comes, the client drops the line as it would for any request.
      if (awaitingFrame && managed.interest.size === 0) {
        client.getTime().catch(() => {});
      }
    });
    client.on("frameReceived", () => {
      // Only the server's current client: one replaced (re-paired) is gone.
      if (this.clients.get(server.id) === managed) this.onAlarmLineFrame(server.id);
      if (!managed.awaitingFrame) return;
      managed.awaitingFrame = false;
      this.log.info({ serverId: server.id }, "rust+ server answered after a silent drop");
      this.markConnected(server.id);
    });
    client.on("reconnecting", (info: { attempt: number; delayMs: number }) => {
      this.logInOutage(
        "info",
        "",
        { serverId: server.id, attempt: info.attempt, delayMs: info.delayMs },
        "rust+ reconnect scheduled",
      );
    });
    client.on("disconnected", (info: { code: number; reason: string }) => {
      // With the route: a handshake the client gave up (reason "handshake
      // timeout") never connected, so no other line says which route hung.
      this.logInOutage(
        "info",
        `${client.route} ${info?.code} ${info?.reason}`,
        { serverId: server.id, route: client.route, code: info?.code, reason: info?.reason },
        "rust+ disconnected",
      );
      // A pending auto-revert can't actuate while offline; clear it so a stale
      // timer can't fire mid-reconnect. The `connected` handler re-arms it from
      // the switch's state once the server is back.
      this.clearAutoTimersForServer(server.id);
      managed.needsResync = true;
      managed.awaitingFrame = false;
      managed.live.clear();
      this.onAlarmLineReset(server.id, true);
      this.markDropped(server.id, info?.reason);
    });
    client.on("error", (err: Error) => {
      // One refused handshake is not yet a refused token: the client retries it
      // and reports `authRejected` if the retries are refused too.
      // The client stops after a few refusals, so each is logged.
      const fields = { err: errorForLog(err), serverId: server.id };
      if (err instanceof AuthError) this.log.warn(fields, "rustplus client error");
      else this.logInOutage("warn", failureKey(err), fields, "rustplus client error");
    });
    client.on("authRejected", (err: Error) => {
      // The companion socket refused the auth token on every retry, and the
      // client has stopped. Withdraw the token and tell the operator to sign in
      // again; a server with a direct address reconnects that way meanwhile.
      this.log.warn({ err, serverId: server.id }, "rust+ auth token refused: retries used up");
      this.noteAuthTokenRejected(err);
      if (server.ip && server.port !== undefined) {
        this.connectServer(server.id).catch((directErr: unknown) => {
          this.log.warn(
            { err: errorForLog(directErr), serverId: server.id },
            "direct fallback failed",
          );
        });
      }
    });
  }
}

/**
 * Map the raw proto `entityType` number on an entity pairing push to our logical
 * kind. The pairing payload uses Facepunch's `AppEntityType` enum
 * (1=switch, 2=alarm, 3=storageMonitor); cameras pair as a server-side type that
 * is addressed by identifier, handled separately.
 */
/**
 * Derive a stable, negative `entityId` for a camera from its identifier. Cameras
 * are addressed by string identifier, but the store/panel key on a numeric id; a
 * negative id (real Rust entity ids are positive) keyed off the identifier hash
 * makes the same camera map to the same key without colliding with a real entity.
 */
/** A switch group's name, trimmed; throws a {@link ValidationError} if empty or too long. */
function validateGroupName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new ValidationError("A switch group needs a name");
  if (trimmed.length > SWITCH_GROUP_NAME_MAX) {
    throw new ValidationError(`A switch group name is at most ${SWITCH_GROUP_NAME_MAX} characters`);
  }
  return trimmed;
}

/** The server's group with this id (a live reference into `server`); StateError if none. */
function requireGroup(server: PairedServer, groupId: string): SwitchGroup {
  const group = server.switchGroups?.find((g) => g.id === groupId);
  if (!group) throw new StateError(`Unknown switch group ${groupId} on server ${server.id}`);
  return group;
}

/** What bot-core decided for an alarm push, as logged. */
type AlarmPushDecision =
  | "shownUnknownServer"
  | "shownLate"
  | "hiddenByRecord"
  | "shownNotWatched"
  | "shownWatchedAfterSent"
  | "held"
  | "hiddenAfterFrame"
  | "shownAfterDrop"
  | "shownAfterBackstop"
  | "droppedUnresolved";

const ALARM_PUSH_DECISION_TEXT: Record<AlarmPushDecision, string> = {
  shownUnknownServer: "shown: it names no paired server",
  shownLate: "shown late: the frame record does not show the line watched when it was sent",
  hiddenByRecord: "hidden: the frame record shows the line watched when it was sent",
  shownNotWatched: "shown: the server's alarms are not watched",
  shownWatchedAfterSent: "shown: the server's alarms were not yet watched when it was sent",
  held: "held until the server's next frame",
  hiddenAfterFrame: "hidden: a frame followed it on the watched line",
  shownAfterDrop: "shown: the line dropped while it was held",
  shownAfterBackstop: "shown: no frame came while it was held",
  droppedUnresolved:
    "dropped unresolved: Conduit stopped or was reset, or its server was removed, while it was held",
};

/** The text and timings of an alarm push, as {@link AlarmPushShown} carries them. */
function pushText(
  alarm: AlarmNotification,
): Pick<AlarmPushShown, "title" | "message" | "sentAt" | "receivedAt"> {
  return {
    title: alarm.title,
    message: alarm.message,
    ...(alarm.sentAt !== undefined ? { sentAt: alarm.sentAt } : {}),
    receivedAt: alarm.receivedAt,
  };
}

/** How a server not connected since Conduit began connecting it reads its since, if so. */
function firstConnectOf(entry: { connectingSince?: number; connectingAfterPairing?: boolean }): {
  firstConnect?: "startUp" | "pairing";
} {
  if (entry.connectingSince === undefined) return {};
  return { firstConnect: entry.connectingAfterPairing ? "pairing" : "startUp" };
}

/** The ids of the alarm servers a push notice names, for the log. */
function alarmServerIds(notice: PushNotice): string[] | undefined {
  if (notice.kind !== "offline" && notice.kind !== "back") return undefined;
  return notice.alarmServers?.map((s) => s.serverId);
}

/** A copy of a push health, so callers cannot change bot-core's. */
function copyPushHealth(health: PushHealth): PushHealth {
  const copy: PushHealth = { level: health.level };
  if (health.since !== undefined) copy.since = health.since;
  if (health.needsAction) copy.needsAction = { cause: health.needsAction.cause };
  return copy;
}

/** `health` with `since`, when it is known. */
function withSince(health: PushHealth, since: number | undefined): PushHealth {
  return since === undefined ? health : { ...health, since };
}

/** A recovery run found the listener closed under it (a stop or reset). */
function recoveryStopped(): PushRecoveryStoppedError {
  return new PushRecoveryStoppedError(
    "Conduit was stopped or reset during the push recovery; nothing more was done",
  );
}

/** A deep copy of panel ids, keeping only the pages that are set. */
function copyPanelIds(ids: ServerPanelIds): ServerPanelIds {
  const copy: ServerPanelIds = {};
  if (ids.server) copy.server = ids.server;
  for (const kind of ["switches", "alarms", "storage", "cameras"] as const) {
    const pages = ids[kind];
    if (pages?.length) copy[kind] = [...pages];
  }
  return copy;
}

function cameraEntityId(identifier: string): number {
  // FNV-1a 32-bit hash → positive int, then negate.
  let hash = 0x811c9dc5;
  for (let i = 0; i < identifier.length; i++) {
    hash ^= identifier.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return -((hash >>> 0) % 0x7fffffff) - 1;
}

function mapEntityType(raw: number | undefined): PairedEntity["entityType"] {
  switch (raw) {
    case 1:
      return "switch";
    case 2:
      return "alarm";
    case 3:
      return "storageMonitor";
    default:
      return "switch";
  }
}
