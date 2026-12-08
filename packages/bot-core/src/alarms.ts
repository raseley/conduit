/**
 * Alarm pushes and alarm watching: the types, timing values and pure rules
 * behind which Rust+ alarm pushes Conduit shows, and the `#conduit-log` notices
 * that say when a server's alarms are not being watched. bot-core holds the
 * state (`BotCore`'s `alarmPushShown` and `alarmWatch` events); this module has
 * no state of its own beyond {@link FrameRecord}.
 *
 * The game server connection is the alarm alert source: each broadcast of a
 * paired alarm is alerted, named and at that alarm's level. The game server
 * also sends a push for every alarm firing, to every device registered for the
 * Steam account, Conduit's included. That push names the server but never the
 * alarm, so it is a backup, shown only when the connection could not have
 * alerted the firing: when the server was not already _watched_ (see
 * `BotCore.isAlarmWatched`) when the push was sent, give or take
 * {@link ALARM_FRAME_WINDOW_MS}.
 */

import type { AlarmNotificationLevel, PairedEntity, PushoverSeverity } from "./types.js";

/**
 * A push sent more than this long before it arrived is late: Google held it
 * while Conduit was not listening (closed, asleep, offline), and delivered it
 * at the next login. Judged by the push's send time against its arrival only:
 * the stanza's `queued` field never appears, and the PC clock runs a second or
 * two behind Google's, so a fresh push can read as sent slightly in the future
 * (a negative lateness, which is fresh). Two minutes is far above that skew
 * and the usual delivery time (well under a second), and far below how long a
 * held push usually waits (until Conduit is back, or an hour at most: Google
 * drops a Rust+ push it has held that long).
 */
export const ALARM_PUSH_LATE_MS = 2 * 60_000;

/**
 * How long a fresh push is held, at most, waiting for the next frame on its
 * server's watched line. The connection check (heartbeat) guarantees a frame
 * or a drop within about 30 s; this backstop shows the push if neither came.
 */
export const ALARM_PUSH_HOLD_MS = 60_000;

/**
 * The most a watched line can go without a frame (the heartbeat's 20 s idle
 * probe plus its 10 s answer timeout), so frames this close together are one
 * stretch of liveness in the {@link FrameRecord}; a late push is hidden only
 * when a watched interval holds a frame within this long after it was sent.
 *
 * Also the margin by which a server must have been watched before a push was
 * sent for the push to be hidden (fresh or late; see `BotCore.onAlarmPush`).
 * The push's send time is Google's clock and the watched stretch is the PC's,
 * which is not synced (seen about 2 s behind and drifting), so a small margin
 * could misjudge a push sent just before the line came back. The cost: an
 * alarm that fires within this long after a server becomes watched again may
 * be alerted twice (its broadcast, and its push), which fails safe.
 */
export const ALARM_FRAME_WINDOW_MS = 30_000;

/** How long the frame record keeps an interval after its last frame. */
export const FRAME_RECORD_KEEP_MS = 24 * 60 * 60_000;

/** The most intervals one server's frame record keeps (oldest dropped first). */
export const FRAME_RECORD_MAX_INTERVALS = 1_000;

/** A paired server named in an alarm notice. */
export interface AlarmServerRef {
  serverId: string;
  serverName: string;
}

/**
 * A Rust+ alarm push Conduit shows; see `BotCoreEventMap.alarmPushShown`.
 *
 * - `serverId`/`serverName`: the server the push names. `serverName` is absent
 *   when no paired server has that id (or the push named none, when
 *   `serverId` is absent too): the line then has no server clause.
 * - `title`/`message`: the alarm's own words, as the push carried them. The
 *   push never says which alarm fired.
 * - `sentAt` (Google's clock, when known) and `receivedAt` (Conduit's clock),
 *   ms epoch.
 * - `late`: sent more than {@link ALARM_PUSH_LATE_MS} before it arrived.
 * - `level`: how the line notifies, as an alarm's level does (`undefined` is
 *   Normal). A fresh push for a paired server takes the loudest level among
 *   that server's alarms (`everyone` lowered to `active`); a late one is
 *   `silent`; one for no paired server is Normal.
 * - `pushoverSeverity`: the severity bot-core sends a Pushover notification at
 *   (when Pushover is configured): the strongest among the server's alarms,
 *   for a fresh push only. bot-core sends it; the adapter does not.
 */
export interface AlarmPushShown {
  serverId?: string;
  serverName?: string;
  title: string;
  message: string;
  sentAt?: number;
  receivedAt: number;
  late: boolean;
  level: AlarmNotificationLevel | undefined;
  pushoverSeverity?: PushoverSeverity;
}

/**
 * A `#conduit-log` line about a server's alarms not being watched; see
 * `BotCoreEventMap.alarmWatch`. Each is true when posted and is never edited.
 * The ⚠️ `serverOffline` line stays owed until it is posted (see
 * `BotCore.getDueAlarmWatchNotices`); a failed ✅ `serverBack` or 💤 `asleep`
 * line is dropped, not retried. The push notices that name alarm servers, rows
 * "push drops" and "push back", travel as `PushNotice`s instead, which also
 * stay due. The push connection's state is read when the notice is built.
 */
export type AlarmWatchNotice =
  /**
   * ⚠️ An alarm server went `offline` (its grace period ran out): its alarms
   * are not watched since `since`. Pings the admin roles (in the logging
   * channel, or the control channel when there is none). One per outage: it
   * is owed from the moment the server goes offline until a post is recorded
   * (`BotCore.recordAlarmWatchPosted`), the server is back or removed, or a
   * pinging push "offline" notice named it; one that failed to post is built
   * again, from the state at that moment, by `BotCore.getDueAlarmWatchNotices`.
   *
   * - `firstConnect`: the server has not connected since Conduit began
   *   connecting it: `startUp` reads "since Conduit started at …" (the
   *   "already down at start-up" row), `pairing` "since it was paired at …".
   *   Absent after a drop ("offline since …").
   * - `pushDown`: the push connection is not connected at this moment
   *   (mid-reconnect counts), so no alarm alert for the server can reach
   *   Discord; else any alarm push for it will be posted, without the alarm's
   *   name. `pushDownSince` is when push went down. With `pushDown`, the
   *   adapter reports a successful post with `BotCore.recordAlarmWatchPosted`,
   *   which sets the server's "already said no alerts can arrive" flag.
   */
  | {
      kind: "serverOffline";
      serverId: string;
      serverName: string;
      since: number;
      firstConnect?: "startUp" | "pairing";
      pushDown: boolean;
      pushDownSince?: number;
      ping: true;
    }
  /**
   * ✅ An alarm server that was `offline` is connected again: its alarms
   * were not watched from `since` to `backAt`. Silent. `firstConnect` as for
   * `serverOffline`.
   */
  | {
      kind: "serverBack";
      serverId: string;
      serverName: string;
      since: number;
      backAt: number;
      firstConnect?: "startUp" | "pairing";
      ping: false;
    }
  /**
   * 💤 The PC was asleep (from `suspendedAt`, when the host saw the sleep
   * begin, to `resumedAt`), and no alarm was watched meanwhile. Emitted only
   * when at least one alarm server exists. The adapter posts it once Discord
   * is connected again after the wake, before the late alarm lines the wake
   * brings. Silent.
   */
  | { kind: "asleep"; suspendedAt?: number; resumedAt: number; ping: false };

/** The ⚠️ alarm watch notice: an alarm server went offline (see {@link AlarmWatchNotice}). */
export type AlarmServerOfflineNotice = Extract<AlarmWatchNotice, { kind: "serverOffline" }>;

/** Loudness of a level: silent < Normal (unset) < active (@here) < everyone. */
function loudness(level: AlarmNotificationLevel | undefined): number {
  switch (level) {
    case "silent":
      return 0;
    case undefined:
      return 1;
    case "active":
      return 2;
    case "everyone":
      return 3;
  }
}

/**
 * The level a fresh alarm push for a server notifies at: the loudest among the
 * server's paired alarms, ordered everyone > active > Normal > silent, with
 * `everyone` lowered to `active` (the push cannot say which alarm fired, so it
 * never pings everyone). Only when every alarm is silent is it silent; with no
 * alarm at all it is Normal (`undefined`).
 */
export function alarmPushLevel(
  alarms: readonly Pick<PairedEntity, "notificationLevel">[],
): AlarmNotificationLevel | undefined {
  if (alarms.length === 0) return undefined;
  const loudest = Math.max(...alarms.map((a) => loudness(a.notificationLevel)));
  if (loudest >= 2) return "active";
  return loudest === 1 ? undefined : "silent";
}

const SEVERITY_ORDER: readonly PushoverSeverity[] = ["low", "medium", "high"];

/**
 * The Pushover severity a fresh alarm push for a server is sent at: the
 * strongest set among the server's paired alarms, or none when no alarm has
 * one.
 */
export function strongestPushoverSeverity(
  alarms: readonly Pick<PairedEntity, "pushoverSeverity">[],
): PushoverSeverity | undefined {
  let strongest = -1;
  for (const { pushoverSeverity } of alarms) {
    if (pushoverSeverity !== undefined) {
      strongest = Math.max(strongest, SEVERITY_ORDER.indexOf(pushoverSeverity));
    }
  }
  return strongest < 0 ? undefined : SEVERITY_ORDER[strongest];
}

/**
 * Whether a push is late (see {@link ALARM_PUSH_LATE_MS}). A push with no send
 * time is fresh: nothing says it was held.
 */
export function isLatePush(push: { sentAt?: number; receivedAt: number }): boolean {
  return push.sentAt !== undefined && push.receivedAt - push.sentAt > ALARM_PUSH_LATE_MS;
}

/**
 * One server's frame record, in memory: when its line was watched and alive.
 * Liveness intervals `[start, lastFrame]`. An interval starts when the server
 * becomes watched ({@link watchStarted}: its re-subscription pass completes
 * with an alarm live), not at the next frame, and grows with each frame
 * received while it stays watched, two frames no more than
 * {@link ALARM_FRAME_WINDOW_MS} apart falling in one interval (after a longer
 * gap the next watched frame starts a new one). An interval never spans a
 * moment the server was not watched ({@link interrupt}). Kept for
 * {@link FRAME_RECORD_KEEP_MS}, at most {@link FRAME_RECORD_MAX_INTERVALS}.
 *
 * It answers two questions: since when has the server been watched without a
 * break ({@link openSince}, for a fresh push), and was it already watched when
 * a late push was sent ({@link watchedAt})? Every way an interval can start
 * late (a gap, a watch start the record did not see) only shows more pushes.
 * A record is lost when Conduit closes, so a push from before has no record
 * and is shown.
 */
export class FrameRecord {
  private readonly intervals: { start: number; end: number }[] = [];
  /** Whether the last interval may grow: no unwatched moment since its last frame. */
  private open = false;

  /** A frame arrived at `at` (ms epoch) while the server was watched. */
  add(at: number): void {
    const last = this.intervals.at(-1);
    if (this.open && last !== undefined && at - last.end <= ALARM_FRAME_WINDOW_MS) {
      last.end = Math.max(last.end, at);
    } else {
      this.intervals.push({ start: at, end: at });
      this.open = true;
    }
    this.prune(at);
  }

  /** The server became watched at `at` (ms epoch): a new interval starts there. */
  watchStarted(at: number): void {
    this.open = false;
    this.add(at);
  }

  /** The server stopped being watched: the next watched frame starts a new interval. */
  interrupt(): void {
    this.open = false;
  }

  /**
   * When the open interval began: the start of the server's current watched
   * stretch, or `undefined` when no interval is open (the server is not
   * watched, or the record has not seen it become so).
   */
  openSince(): number | undefined {
    return this.open ? this.intervals.at(-1)?.start : undefined;
  }

  /**
   * Whether the server was already watched when a push was sent at `sentAt`
   * (ms epoch, Google's clock): an interval began at or before
   * `sentAt - ALARM_FRAME_WINDOW_MS` and holds a frame in
   * `[sentAt, sentAt + ALARM_FRAME_WINDOW_MS]` (given that start, a frame at or
   * after `sentAt`). A line watched only from after that margin may have come
   * back after the firing, its broadcast lost while it was down.
   */
  watchedAt(sentAt: number): boolean {
    return this.intervals.some((i) => i.start <= sentAt - ALARM_FRAME_WINDOW_MS && i.end >= sentAt);
  }

  /** The intervals held, oldest first (a copy). */
  snapshot(): { start: number; end: number }[] {
    return this.intervals.map((i) => ({ ...i }));
  }

  private prune(now: number): void {
    while (this.intervals.length > 0 && this.intervals[0]!.end < now - FRAME_RECORD_KEEP_MS) {
      this.intervals.shift();
    }
    while (this.intervals.length > FRAME_RECORD_MAX_INTERVALS) this.intervals.shift();
  }
}
