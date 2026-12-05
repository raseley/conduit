/**
 * Push health: the one status of the push listener (pairings, death notices
 * and the alarm backup arrive on it) that the tray, the panels and the log all
 * show, and the `#conduit-log` notices it leads to. bot-core holds the state
 * (`BotCore.getPushHealth`, `pushHealthChanged`); this module has its types,
 * its timing values and the pure rule for which notice is due.
 */

import type { AlarmServerRef } from "./alarms.js";
import type { PushNoticeRecord } from "./types.js";

/**
 * How the push listener is doing:
 * - `listening`: connected, and the login has held for {@link PUSH_HELD_MS}.
 * - `connecting`: not connected, for under {@link PUSH_OFFLINE_GRACE_MS}.
 * - `unreachable`: not connected for the grace period or more, and the last
 *   failure was `network` (or none was recorded yet: the first attempt is still
 *   running).
 * - `googleErrors`: not connected for the grace period or more, and Google
 *   answered but not usefully (`refused`, or `credentials` fewer than
 *   {@link PUSH_REJECTIONS_FOR_RECOVERY} times in a row).
 * - `rejected`: Google rejected the device's credentials
 *   {@link PUSH_REJECTIONS_FOR_RECOVERY} or more times in a row and someone
 *   must act; see {@link PushHealth.needsAction}.
 * - `recovering`: rejected, and the automatic re-registration is in its dwell
 *   or running.
 * - `stopped`: not listening (setup unfinished, a reset, or its connection
 *   could not be opened on the stored device).
 */
export type PushHealthLevel =
  | "listening"
  | "connecting"
  | "unreachable"
  | "googleErrors"
  | "rejected"
  | "recovering"
  | "stopped";

/**
 * What would fix rejected push credentials:
 * - `steam`: sign in with Steam again (Facepunch needs a working Steam token to
 *   register a new device).
 * - `google`: Google refused a new registration, or Facepunch could not be
 *   reached for it; Conduit tries again daily, and "Retry push notifications now" runs it.
 * - `ourBug`: the new device was rejected too, which points at Conduit (or a
 *   change in Google's protocol); the same remedy as `google`.
 */
export type PushActionCause = "steam" | "google" | "ourBug";

/** The push listener's health; see {@link PushHealthLevel}. */
export interface PushHealth {
  level: PushHealthLevel;
  /**
   * When the connection was last lost (the moment the drop was detected), ms
   * epoch; for `rejected` and `recovering`, when the rejection began. Absent
   * while `listening` and `stopped`.
   */
  since?: number;
  /** With `rejected`: what would fix it. */
  needsAction?: { cause: PushActionCause };
}

/** A notice for `#conduit-log` about push notifications; see `BotCore.getDuePushNotice`. */
export type PushNotice =
  /**
   * 🔴 Push has been red for the grace period: `unreachable` ("can't reach
   * Google") or `googleErrors` ("Google not responding"). Silent, no ping.
   *
   * With `alarmServers` (never empty when present): alarm servers are offline
   * too and no line has yet said that no alarm alert for them can reach
   * Discord. The line names them (in the logging channel, or the control
   * channel when there is none), is not held back by the 15-minute limit, and
   * recording it sets each named server's "already said" flag. `ping` (set
   * with `alarmServers`) says whether it pings the admin roles: "admins, this
   * once", so only when no pinging line of this kind was posted in the last
   * {@link PUSH_NOTICE_MIN_INTERVAL_MS}. Each "back" clears the flags, so a
   * push connection flapping while a server stays offline brings this line on
   * every cycle; within the window it is posted silently.
   */
  | {
      kind: "offline";
      since: number;
      cause: "unreachable" | "googleErrors";
      alarmServers?: AlarmServerRef[];
      ping?: boolean;
    }
  /**
   * 🟢 Push is listening again after an `offline` notice: it was down from
   * `since` to `backAt`. Goes to `channelId`, where the opener went, when known.
   *
   * With `alarmServers` (never empty when present): these alarm servers are
   * still offline and a line said no alarm alert for them could reach Discord;
   * the line says alarm pushes for them will be posted again. Silent. Due also
   * after a push outage too short for an `offline` notice, when such a line
   * was posted during it (`since` is then when push went down). Recording it
   * clears every server's flag.
   */
  | {
      kind: "back";
      since: number;
      backAt: number;
      channelId?: string;
      alarmServers?: AlarmServerRef[];
    }
  /**
   * 🔑 Google rejects the push credentials and someone must act (`cause`).
   * Notifying, pinging the admin roles. `steamNoticeSent`: the Steam sign-in
   * notice (`authRenewalNeeded`, rejected or expired) for the same Steam token
   * has already gone out, so the two fold into one.
   */
  | { kind: "rejected"; since: number; cause: PushActionCause; steamNoticeSent: boolean }
  /**
   * 🟢 Push is back after a rejection. `reregistered`: Conduit registered a new
   * device, so pairing requests sent to the old one since `rejectedSince` were
   * lost (pair again); otherwise Google simply accepted the old device again.
   * Silent. Goes to `channelId`, where the rejected notice went, when known.
   */
  | { kind: "recovered"; rejectedSince: number; reregistered: boolean; channelId?: string };

/**
 * How long the push listener may be without a connection before it is
 * reported red: the same 60 s as a game server's offline grace, so one rule
 * reads the same everywhere.
 */
export const PUSH_OFFLINE_GRACE_MS = 60_000;

/**
 * How long a login must hold before it counts as `listening`: the connection
 * client's own flap-guard window. A login that drops sooner never turns the row
 * green or restarts the grace.
 */
export const PUSH_HELD_MS = 10_000;

/** Credential rejections in a row at which push counts as rejected. */
export const PUSH_REJECTIONS_FOR_RECOVERY = 3;

/**
 * How long push stays rejected, with no successful login, before Conduit
 * registers a new device by itself. A swap cannot be undone, and it loses the
 * pushes Google still holds for the old device, so a passing fault at Google
 * must not trigger one: ten minutes covers a short incident at Google while
 * still restoring pairings and death notices the same evening.
 */
export const PUSH_RECOVERY_DWELL_MS = 10 * 60_000;

/**
 * The least time between two automatic re-registrations (persisted, so it
 * holds across restarts). A swap cannot be undone and loses the pushes Google
 * still holds for the old device, and each one creates a device at Google and
 * at Facepunch: a crash loop under start-on-login, or a new device that is
 * rejected too, must not create a device per boot or per hour.
 */
export const PUSH_AUTO_RECOVERY_INTERVAL_MS = 24 * 60 * 60_000;

/**
 * Waits between attempts at the Facepunch registration of a recovery (step 4)
 * that fail for want of a response: about 15 minutes in all, then the
 * recovery gives up and asks for action. Only automatic runs wait; a manual
 * run reports at once, since someone is waiting on it.
 */
export const PUSH_RECOVERY_REGISTER_RETRY_MS: readonly number[] = [
  30_000, 60_000, 120_000, 240_000, 480_000,
];

/** First wait before saving a recovered device again after the write failed. */
export const PUSH_RECOVERY_WRITE_RETRY_INITIAL_MS = 5_000;
/** Longest wait between attempts to save a recovered device. */
export const PUSH_RECOVERY_WRITE_RETRY_MAX_MS = 5 * 60_000;

/**
 * At most one offline/back pair per this long: a push connection that flaps
 * must not fill `#conduit-log`. An outage that begins sooner is posted when the
 * window ends (with its true since), so it is delayed, never hidden.
 */
export const PUSH_NOTICE_MIN_INTERVAL_MS = 15 * 60_000;

/** Whether two healths are the same (level, since and needed action). */
export function samePushHealth(a: PushHealth, b: PushHealth): boolean {
  return (
    a.level === b.level && a.since === b.since && a.needsAction?.cause === b.needsAction?.cause
  );
}

/** What {@link duePushNotice} decides from. */
export interface PushNoticeInput {
  health: PushHealth;
  /** The notice posted and not yet closed, as persisted. */
  posted?: PushNoticeRecord;
  /** A recovery that re-registered the device and whose line is not posted yet. */
  recovered?: { rejectedSince: number };
  /** When the current `listening` began. */
  listeningAt?: number;
  /** The earliest time a new `offline` notice may be posted (the 15-minute limit). */
  offlineAllowedAt?: number;
  /**
   * The earliest time an `offline` notice naming alarm servers may ping the
   * admin roles again (15 minutes after the last one that did).
   */
  alarmPingAllowedAt?: number;
  now: number;
  /** The Steam sign-in's rejected/expired notice already went out for the current token. */
  steamNoticeSent: boolean;
  /** The offline alarm servers, by whether a line already said no alarm alert for them can arrive. */
  alarms?: AlarmNoticeInput;
}

/** The offline alarm servers, as {@link duePushNotice} reads them. */
export interface AlarmNoticeInput {
  /** Offline alarm servers no line has yet said are cut off from alarm alerts. */
  unflagged: AlarmServerRef[];
  /** Offline alarm servers a line said are cut off from alarm alerts (their flag is set). */
  flagged: AlarmServerRef[];
  /** With `flagged`: when push went down, as the earliest of those lines saw it. */
  flaggedSince?: number;
}

/**
 * The notice due now, if any. One notice is open at a time (`posted`): an
 * `offline` is closed by `back`, a `rejected` by `recovered`; a `rejected`
 * supersedes an open `offline` (never both for one episode). A `rejected`
 * notice is posted once per episode and remedy, an `offline` once per outage
 * and no sooner than `offlineAllowedAt`, unless it names alarm servers (see
 * {@link PushNotice}; it then pings only from `alarmPingAllowedAt`). A `back` naming flagged alarm servers is due once push
 * is listening again, after an offline notice or not.
 */
export function duePushNotice(input: PushNoticeInput): PushNotice | undefined {
  const { health, posted } = input;
  if (input.recovered) {
    return withChannel(
      { kind: "recovered", rejectedSince: input.recovered.rejectedSince, reregistered: true },
      posted,
    );
  }
  const flagged = input.alarms?.flagged ?? [];
  const alarmBack = flagged.length > 0 ? { alarmServers: flagged } : {};
  if (health.level === "listening") {
    const backAt = input.listeningAt ?? input.now;
    if (posted?.kind === "offline") {
      return withChannel({ kind: "back", since: posted.since, backAt, ...alarmBack }, posted);
    }
    if (posted?.kind === "rejected") {
      return withChannel(
        { kind: "recovered", rejectedSince: posted.since, reregistered: false },
        posted,
      );
    }
    // A push outage too short for an offline notice, during which a line said
    // no alarm alert for an offline server could arrive: say they can again.
    if (flagged.length > 0 && input.alarms?.flaggedSince !== undefined) {
      return { kind: "back", since: input.alarms.flaggedSince, backAt, alarmServers: flagged };
    }
    return undefined;
  }
  if (health.level === "rejected" && health.needsAction && health.since !== undefined) {
    const { cause } = health.needsAction;
    // Posted once per episode: a change of cause within it (Google refusing
    // today, the new device rejected tomorrow) posts again only when the fix
    // it asks for changes, so the admins are not pinged twice with the same words.
    if (
      posted?.kind === "rejected" &&
      posted.since === health.since &&
      posted.cause !== undefined &&
      sameRemedy(posted.cause, cause)
    ) {
      return undefined;
    }
    return {
      kind: "rejected",
      since: health.since,
      cause,
      steamNoticeSent: cause === "steam" && input.steamNoticeSent,
    };
  }
  if (
    (health.level === "unreachable" || health.level === "googleErrors") &&
    health.since !== undefined &&
    posted === undefined
  ) {
    // Alarm servers offline that no line has said are cut off: this outage's
    // line names them, and so is not held back by the 15-minute limit (it is
    // the only word that no alarm alert can reach Discord). It pings the
    // admins once per 15 minutes, not on every line: each "back" clears the
    // flags, so a flapping push connection brings this line on every cycle,
    // and must not ping on every cycle too.
    const unflagged = input.alarms?.unflagged ?? [];
    if (unflagged.length > 0) {
      const ping = input.alarmPingAllowedAt === undefined || input.now >= input.alarmPingAllowedAt;
      return {
        kind: "offline",
        since: health.since,
        cause: health.level,
        alarmServers: unflagged,
        ping,
      };
    }
    if (input.offlineAllowedAt !== undefined && input.now < input.offlineAllowedAt) {
      return undefined;
    }
    return { kind: "offline", since: health.since, cause: health.level };
  }
  return undefined;
}

/**
 * Whether a rejected notice for `posted` already asks for the fix `cause`
 * needs: a Steam sign-in for `steam`; Conduit's daily retry and "Try again
 * now" for `google` and `ourBug` alike. A cause of another notice kind never matches.
 */
function sameRemedy(
  posted: NonNullable<PushNoticeRecord["cause"]>,
  cause: PushActionCause,
): boolean {
  if (posted === "unreachable" || posted === "googleErrors") return false;
  return (posted === "steam") === (cause === "steam");
}

/** `notice` with the open notice's channel, when it recorded one. */
function withChannel(
  notice: Extract<PushNotice, { kind: "back" | "recovered" }>,
  posted: PushNoticeRecord | undefined,
): PushNotice {
  return posted?.channelId === undefined ? notice : { ...notice, channelId: posted.channelId };
}
