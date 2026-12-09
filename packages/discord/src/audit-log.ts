/**
 * Audit-log line formatters.
 *
 * The logging channel (see `AppConfig.loggingChannelId`) receives a plain-text,
 * timestamped, append-only audit stream — every Discord interaction (with the
 * user who initiated it) and every in-game event the adapter observes. Unlike
 * the Components V2 panels in `panels.ts`, these are dumb one-line strings: no
 * buttons, no live editing.
 *
 * Each builder is a **pure function** — given a `time` plus the already-resolved
 * facts (label, user id, …), it returns a single line. All state lookups happen
 * in the adapter; nothing here touches bot-core or discord.js (beyond its
 * pure `escapeMarkdown`).
 */

import { escapeMarkdown } from "discord.js";

/** Zero-pad to two digits. */
function pad2(n: number): string {
  return n.toString().padStart(2, "0");
}

/** `[HH:MM:SS]` from a Date, in local time (matches the prior event-panel labels). */
export function formatTimestamp(time: Date): string {
  return `[${pad2(time.getHours())}:${pad2(time.getMinutes())}:${pad2(time.getSeconds())}]`;
}

/** A Discord mention for the actor, falling back to a name or a literal. */
function actor(userId?: string, userName?: string): string {
  if (userId) return `<@${userId}>`;
  if (userName) return `@${userName}`;
  return "someone";
}

/**
 * The server a line is about, leading it ("_US East Facepunch Verified 1_ · "),
 * for a line about one server's device or event that does not otherwise name
 * it. Given only while
 * Conduit holds two or more servers: with one, lines read as they always have.
 * `@everyone`/`@here` in the name are broken, since some of these lines are
 * sent with `@here` allowed (a firing alarm's).
 */
export interface AuditServer {
  serverName?: string;
}

/** "_US East Facepunch Verified 1_ · " for a named server, else nothing. */
function serverTag(serverName: string | undefined): string {
  return serverName !== undefined ? `${italicName(noMassMention(serverName))} · ` : "";
}

/** Common identity fields carried by every interaction-sourced line. */
export interface AuditActor {
  time: Date;
  userId?: string;
  userName?: string;
}

/** Generic component interaction (button/select) with no richer summary. */
export function auditInteraction(args: AuditActor & { summary: string }): string {
  return `${formatTimestamp(args.time)} 🎛 ${actor(args.userId, args.userName)} ${args.summary}`;
}

/** A permission denial (the "you need a role" path). */
export function auditDenied(args: AuditActor & { domain: string; action: string }): string {
  return `${formatTimestamp(args.time)} ⛔ ${actor(args.userId, args.userName)} denied: ${args.domain}:${args.action}`;
}

/** A switch toggle initiated from Discord. */
export function auditSwitchToggle(
  args: AuditActor & AuditServer & { label: string; on: boolean },
): string {
  return `${formatTimestamp(args.time)} 🔘 ${serverTag(args.serverName)}${actor(args.userId, args.userName)} toggled "${args.label}" → ${args.on ? "ON" : "OFF"}`;
}

/**
 * A switch group action from Discord: one line for the whole group, not
 * one per member.
 */
export function auditGroupToggle(
  args: AuditActor & AuditServer & { label: string; members: number; on: boolean },
): string {
  return `${formatTimestamp(args.time)} 🔘 ${serverTag(args.serverName)}${actor(args.userId, args.userName)} toggled group "${args.label}" (${args.members}) → ${args.on ? "ON" : "OFF"}`;
}

/** A slash command invocation. */
export function auditSlash(args: AuditActor & { command: string }): string {
  return `${formatTimestamp(args.time)} ⌨ ${actor(args.userId, args.userName)} ran /${args.command}`;
}

/** A modal submission (team-chat send, device label, …). */
export function auditModal(args: AuditActor & { summary: string }): string {
  return `${formatTimestamp(args.time)} 📝 ${actor(args.userId, args.userName)} ${args.summary}`;
}

/**
 * How one logging-channel line notifies. A line is `@silent` and pings nobody
 * unless its caller asks otherwise, so a busy log never pushes a notification
 * and a label or chat message containing `@everyone` or `<@&role>` never pings.
 */
export interface AuditDelivery {
  /** Send as an ordinary, notifying message instead of `@silent`. */
  notify?: boolean;
  /**
   * The mentions Discord may act on in this line. `everyone` covers both
   * `@here` and `@everyone`; `roles` lists the role ids that may be pinged.
   */
  mentions?: { everyone?: boolean; roles?: readonly string[] };
}

/**
 * The prefix and delivery for a firing alarm's audit line, per its notification
 * level: Silent → `@silent`, no mention; unset (Normal) → notifies, no mention;
 * Active → `@here`; Everyone → `@everyone`. `text` is prepended to the line.
 */
export function alarmMentionPrefix(level: "silent" | "active" | "everyone" | undefined): {
  text: string;
  delivery: AuditDelivery;
} {
  switch (level) {
    case "silent":
      return { text: "", delivery: {} };
    case "active":
      return { text: "@here ", delivery: { notify: true, mentions: { everyone: true } } };
    case "everyone":
      return { text: "@everyone ", delivery: { notify: true, mentions: { everyone: true } } };
    default:
      return { text: "", delivery: { notify: true } };
  }
}

/**
 * `<@&id> ` for each role, to prefix a line that must reach those roles (the
 * send opts in to them with `AuditDelivery.mentions.roles`). Empty for none.
 */
export function roleMentionPrefix(roleIds: readonly string[]): string {
  return roleIds.map((id) => `<@&${id}> `).join("");
}

/** The operator's player died (in-game). */
export function auditDeath(
  args: AuditServer & { time: Date; name: string; message?: string },
): string {
  const suffix = args.message ? `: ${args.message}` : "";
  return `${formatTimestamp(args.time)} 💀 ${serverTag(args.serverName)}${args.name} died${suffix}`;
}

/** A relayed in-game team-chat message. */
export function auditTeamChat(
  args: AuditServer & { time: Date; name: string; message: string },
): string {
  return `${formatTimestamp(args.time)} 💬 ${serverTag(args.serverName)}[TEAM] ${args.name}: ${args.message}`;
}

/** A device-state broadcast (switch flip / storage change), in-game or via Discord. */
export function auditEntityChange(
  args: AuditServer & {
    time: Date;
    label: string;
    entityType: string;
    value?: boolean;
  },
): string {
  const ts = formatTimestamp(args.time);
  const where = serverTag(args.serverName);
  if (args.entityType === "switch" || args.entityType === "alarm") {
    return `${ts} 🔀 ${where}"${args.label}" → ${args.value ? "ON" : "OFF"}`;
  }
  return `${ts} 📦 ${where}"${args.label}" contents changed`;
}

/** A server's connection health changed. */
export function auditServerStatus(args: {
  time: Date;
  name: string;
  /**
   * `offline`: not back within the grace period; `online`: connected after
   * being offline. A short drop writes no line.
   */
  status: "online" | "offline";
  /**
   * For `offline`: when Conduit began connecting a server that has not
   * connected since (its start-up counts as a fresh drop), so the line reads
   * "offline since Conduit started at 09:14".
   */
  connectingSince?: Date;
  /**
   * With `connectingSince`: the server was paired during this session, so
   * that is when it was paired, and the line reads "offline since it was
   * paired at 14:32" (Conduit started earlier).
   */
  afterPairing?: boolean;
}): string {
  const dot = args.status === "online" ? "🟢" : "🔴";
  const since =
    args.status === "offline" && args.connectingSince
      ? args.afterPairing
        ? ` since it was paired at ${formatClock(args.connectingSince)}`
        : ` since Conduit started at ${formatClock(args.connectingSince)}`
      : "";
  return `${formatTimestamp(args.time)} ${dot} ${args.name} ${args.status}${since}`;
}

/** `HH:MM` in local time, as the start-up offline line names Conduit's start. */
function formatClock(time: Date): string {
  return `${pad2(time.getHours())}:${pad2(time.getMinutes())}`;
}

/** Discord's `<t:…:style>` timestamp for a ms-epoch instant. */
function discordTime(ms: number, style: "t" | "f" | "R"): string {
  return `<t:${Math.floor(ms / 1000)}:${style}>`;
}

/**
 * A duration in words, to the minute, for the push "back after" line: "29
 * min", "2 h 5 min", "3 days 4 h". At least "1 min": a notice only opens after
 * a minute offline.
 */
export function formatOutage(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  const dayWord = days === 1 ? "day" : "days";
  return restHours > 0 ? `${days} ${dayWord} ${restHours} h` : `${days} ${dayWord}`;
}

/** A paired server named in an alarm line. */
export interface AlarmServerName {
  serverName: string;
}

/** A server's name in italics, as the alarm lines name it (its markdown escaped). */
/**
 * `text` with `@everyone` and `@here` broken by a zero-width space, so a line
 * sent with `@here` allowed cannot ping everyone through text Conduit did not
 * write (a server's name, an alarm's title or message from the game).
 */
function noMassMention(text: string): string {
  return text.replace(/@(everyone|here)/gi, "@\u200b$1");
}

function italicName(name: string): string {
  return `_${escapeMarkdown(name)}_`;
}

/** "_A_", "_A_ and _B_", "_A_, _B_ and _C_". */
function nameList(servers: readonly AlarmServerName[]): string {
  const names = servers.map((s) => italicName(s.serverName));
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * Push notifications have been down for the grace period (bot-core's
 * `offline` push notice). `since` is when the drop was detected.
 *
 * - Without `alarmServers`: silent, since Conduit keeps retrying by itself
 *   and pings nobody.
 * - With `alarmServers` (never empty): those alarm servers are offline too and
 *   no line has yet said so, so no alarm alert for them can reach Discord at
 *   all, neither from the game server connection nor as a Rust+ alarm
 *   notification. The caller pings the admin roles with it when bot-core's
 *   notice says so (at most once in 15 minutes), else posts it silently.
 */
export function auditPushOffline(args: {
  time: Date;
  since: number;
  cause: "unreachable" | "googleErrors";
  alarmServers?: readonly AlarmServerName[];
}): string {
  const what = args.cause === "googleErrors" ? "Google not responding" : "can't reach Google";
  const head = `${formatTimestamp(args.time)} 🔴 Push notifications offline since ${discordTime(args.since, "t")}: ${what}. `;
  const servers = args.alarmServers ?? [];
  if (servers.length > 0) {
    const one = servers.length === 1;
    return (
      head +
      `${nameList(servers)} ${one ? "is" : "are"} also offline, so no alarm alert for ${one ? "it" : "them"} can reach Discord until one is back. ` +
      "Conduit keeps retrying."
    );
  }
  return (
    head +
    "New pairings and death notices won't arrive, and alarms have no backup, until it reconnects; Conduit keeps retrying."
  );
}

/**
 * Push notifications are back (bot-core's `back` push notice), after an
 * `offline` line. Silent. With `alarmServers` (never empty): those alarm
 * servers are still offline and a line said no alarm alert for them could
 * reach Discord, so it says their Rust+ alarm notifications will be posted
 * again (also after a push outage too short for an `offline` line).
 */
export function auditPushBack(args: {
  time: Date;
  since: number;
  backAt: number;
  alarmServers?: readonly AlarmServerName[];
}): string {
  const head = `${formatTimestamp(args.time)} 🟢 Push notifications back after ${formatOutage(args.backAt - args.since)}. `;
  const servers = args.alarmServers ?? [];
  if (servers.length > 0) {
    return `${head}Rust+ alarm notifications for ${nameList(servers)} will be posted here again.`;
  }
  return `${head}Pairings, death notices and Rust+ alarm notifications sent meanwhile may arrive late.`;
}

/**
 * A Rust+ alarm push bot-core decided to show (its `alarmPushShown`): the
 * game server connection could not have alerted the firing, so this is the
 * only word of it. The push names the server, never the alarm. The caller
 * prefixes the mention for its level.
 *
 * - With `serverName`: "while Conduit wasn't connected to _X_".
 * - Without it, the push named no server (`serverId` absent: "(no server
 *   named)") or one Conduit has not paired ("(from a server Conduit hasn't
 *   paired)").
 * - `late`: Google held it while Conduit was not listening; says how late
 *   (`receivedAt - sentAt`). A fresh one says the push cannot name the alarm.
 * - `sentAt` absent: no "sent" time (nothing said when it was sent).
 * - The line may be sent with `@here` allowed: `@everyone`/`@here` in the
 *   server's name or the alarm's text are broken, so they never ping.
 */
export function auditAlarmPush(args: {
  time: Date;
  serverId?: string;
  serverName?: string;
  title: string;
  message: string;
  sentAt?: number;
  receivedAt: number;
  late: boolean;
}): string {
  const where =
    args.serverName !== undefined
      ? ` while Conduit wasn't connected to ${italicName(noMassMention(args.serverName))}`
      : "";
  const sent = args.sentAt !== undefined ? `, sent ${discordTime(args.sentAt, "t")}` : "";
  const late =
    args.late && args.sentAt !== undefined
      ? `, delivered ${formatOutage(args.receivedAt - args.sentAt)} late`
      : "";
  const words = noMassMention(args.message ? `${args.title} — ${args.message}` : args.title);
  const tail =
    args.serverName !== undefined
      ? args.late
        ? ""
        : " (Rust+ doesn't say which alarm)"
      : args.serverId !== undefined
        ? " (from a server Conduit hasn't paired)"
        : " (no server named)";
  return `${formatTimestamp(args.time)} 🚨 Rust+ alarm notification${where}${sent}${late}: "${words}"${tail}`;
}

/** "since 14:02", "since Conduit started at 09:14", "since it was paired at 14:32". */
function offlineSince(since: number, firstConnect?: "startUp" | "pairing"): string {
  const at = discordTime(since, "t");
  switch (firstConnect) {
    case "startUp":
      return `since Conduit started at ${at}`;
    case "pairing":
      return `since it was paired at ${at}`;
    default:
      return `since ${at}`;
  }
}

/**
 * An alarm server went offline (bot-core's `alarmWatch` `serverOffline`): its
 * alarms are not watched. Notifying; the caller prefixes the admin roles'
 * mentions. Worded from the push connection at that moment: up, any Rust+
 * alarm notification for the server is posted (without the alarm's name);
 * down too (`pushDown`), no alarm alert for it can reach Discord.
 */
export function auditAlarmServerOffline(args: {
  time: Date;
  serverName: string;
  since: number;
  firstConnect?: "startUp" | "pairing";
  pushDown: boolean;
}): string {
  const head = `${formatTimestamp(args.time)} ⚠️ ${italicName(args.serverName)} offline ${offlineSince(args.since, args.firstConnect)}: its alarms aren't being watched`;
  const middle = args.pushDown
    ? ", and push notifications are down too, so no alarm alert for it can reach Discord."
    : ". Any Rust+ alarm notification for it will be posted here, without the alarm's name.";
  return `${head}${middle} Keep Rust+ notifications on your phone.`;
}

/**
 * An alarm server that was offline is back (bot-core's `alarmWatch`
 * `serverBack`): says how long its alarms were not watched. Silent.
 */
export function auditAlarmServerBack(args: {
  time: Date;
  serverName: string;
  since: number;
  backAt: number;
}): string {
  return (
    `${formatTimestamp(args.time)} ✅ ${italicName(args.serverName)} back online. ` +
    `Its alarms weren't watched ${discordTime(args.since, "t")}–${discordTime(args.backAt, "t")} (${formatOutage(args.backAt - args.since)}).`
  );
}

/**
 * The PC slept (bot-core's `alarmWatch` `asleep`), so no alarm was watched.
 * Silent. Without a recorded start of the sleep, it says only until when.
 */
export function auditAsleep(args: { time: Date; suspendedAt?: number; resumedAt: number }): string {
  const span =
    args.suspendedAt !== undefined
      ? `${discordTime(args.suspendedAt, "t")}–${discordTime(args.resumedAt, "t")}`
      : `until ${discordTime(args.resumedAt, "t")}`;
  return `${formatTimestamp(args.time)} 💤 Conduit's PC was asleep ${span}; alarms weren't watched.`;
}

/** What would fix rejected push credentials (bot-core's `PushActionCause`). */
export type PushFixCause = "steam" | "google" | "ourBug";

/** The rejected push notice's remedy, by cause, after "On the PC running Conduit, ". */
function pushFix(cause: PushFixCause): string {
  switch (cause) {
    case "steam":
      return "right-click its tray icon and choose **Sign in with Steam again…**";
    case "google":
    case "ourBug":
      // A new device rejected too (our bug) has the same remedy as Google
      // refusing one: the daily retry, the tray's button, and an update.
      return `Conduit tries again daily; right-click its tray icon and choose **Retry push notifications now**, and check for a Conduit update`;
  }
}

/**
 * Google rejects Conduit's push credentials and someone must act (bot-core's
 * `rejected` push notice). Notifying, with the admin roles' mentions prefixed
 * by the caller, as the Steam sign-in notice is.
 */
export function auditPushRejected(args: { time: Date; cause: PushFixCause }): string {
  return (
    `${formatTimestamp(args.time)} 🔑 Push notifications stopped: Google no longer accepts Conduit, so new pairings and death notices can't arrive, and alarms have no backup. ` +
    `Switches and alarms still work. On the PC running Conduit, ${pushFix(args.cause)}.`
  );
}

/**
 * The sentence a rejected push notice adds to a Steam sign-in notice already
 * posted (the two fold into one): the same sign-in fixes both.
 */
export const PUSH_REJECTED_FOLD =
  "Push notifications stopped too: Google no longer accepts Conduit, so new pairings and death notices can't arrive, and alarms have no backup, until then; switches and alarms still work, and the same sign-in fixes it.";

/**
 * A rejected push notice folded into a Steam sign-in notice that could not be
 * edited (posted before a restart): one silent line, since that notice already
 * pinged the admins.
 */
export function auditPushRejectedFolded(args: { time: Date }): string {
  return (
    `${formatTimestamp(args.time)} 🔑 Push notifications stopped too: Google no longer accepts Conduit, so new pairings and death notices can't arrive, and alarms have no backup. ` +
    "Switches and alarms still work. The Steam sign-in asked for above fixes both."
  );
}

/**
 * Push notifications are back after a rejection (bot-core's `recovered` push
 * notice). Silent. `reregistered`: Conduit registered a new device, so
 * pairing requests sent to the old one since the rejection were lost.
 */
export function auditPushRecovered(args: {
  time: Date;
  rejectedSince: number;
  reregistered: boolean;
}): string {
  const ts = formatTimestamp(args.time);
  if (!args.reregistered) {
    return `${ts} 🟢 Push notifications back: Google accepts Conduit again.`;
  }
  return (
    `${ts} 🟢 Push notifications back: Conduit re-registered with Google. ` +
    `Pairing requests sent since it was rejected (${discordTime(args.rejectedSince, "f")}) were lost, so pair again if you tried.`
  );
}

/** The most other servers the pairing line names; the rest are counted. */
export const PAIRED_OTHERS_NAMED = 5;

/** The longest server name the pairing line shows, so it stays a line. */
const PAIRED_NAME_MAX = 100;

/**
 * A server was paired. `others` names the servers Conduit already held, given
 * only for a new server (not a re-pair): a pairing never removes a server by
 * itself, so the line names them and says where to remove one left behind
 * (its panel's ⚙ Settings). The first {@link PAIRED_OTHERS_NAMED} are named
 * and the rest counted, which keeps the line well inside
 * {@link AUDIT_LINE_MAX}. With none, the line is the plain one.
 */
export function auditServerPaired(args: {
  time: Date;
  name: string;
  others?: readonly string[];
}): string {
  const ts = formatTimestamp(args.time);
  const others = args.others ?? [];
  if (others.length === 0) return `${ts} 🛰 Server paired: ${args.name}`;
  const bold = (name: string) => `**${escapeMarkdown(clip(name, PAIRED_NAME_MAX))}**`;
  const named = others.slice(0, PAIRED_OTHERS_NAMED).map(bold);
  const rest = others.length - named.length;
  if (rest > 0) named.push(`${rest} more`);
  const line =
    `${ts} 🔗 Paired with ${bold(args.name)}. Conduit is still watching ${andList(named)} too; ` +
    "to remove a server you've left, use ⚙ Settings → **Remove this server** on its panel.";
  return clip(line, AUDIT_LINE_MAX);
}

/** A device was paired. */
export function auditEntityPaired(
  args: AuditServer & { time: Date; label: string; entityType: string },
): string {
  return `${formatTimestamp(args.time)} ➕ ${serverTag(args.serverName)}Device paired: ${args.label} (${args.entityType})`;
}

/**
 * A server was removed (Remove this server, in its panel's ⚙ Settings):
 * by whom, and that its panels are gone and its alarms no longer watched.
 */
export function auditServerRemoved(
  args: Partial<Omit<AuditActor, "time">> & { time: Date; name: string; alarms: number },
): string {
  const by = args.userId || args.userName ? ` by ${actor(args.userId, args.userName)}` : "";
  const alarms =
    args.alarms === 0
      ? ""
      : args.alarms === 1
        ? " and its alarm is no longer watched"
        : ` and its ${args.alarms} alarms are no longer watched`;
  return `${formatTimestamp(args.time)} 🗑️ **${escapeMarkdown(args.name)}** removed${by}: its panels are gone${alarms}.`;
}

/** A device's kind as the devices-cleared line names it. */
function deviceKind(entityType: string): string {
  return entityType === "storageMonitor" ? "storage monitor" : entityType;
}

/**
 * The most characters Discord accepts in a message's content. It refuses a
 * longer one outright (50035), so the whole line would be lost.
 */
export const AUDIT_LINE_MAX = 2000;

/**
 * A device check removed devices the server says no longer exist (bot-core's
 * `devicesCleared`): after the server was re-paired, or at the first connect
 * after its map was wiped. Names each device and its kind, labels escaped.
 *
 * Returns one line, or several when the names do not fit in one message: a
 * wipe can remove every device a clan paired, and each removed device must
 * still be named somewhere (its own removal writes no line). Each line is a
 * whole sentence about the devices it names, in order, within
 * {@link AUDIT_LINE_MAX}.
 */
export function auditDevicesCleared(args: {
  time: Date;
  serverName: string;
  cause: "repaired" | "wiped";
  devices: readonly { entityId: number; entityType: string; label?: string }[];
}): string[] {
  const names = args.devices.map((d) => {
    const label = d.label ?? `${deviceKind(d.entityType)} ${d.entityId}`;
    return `${escapeMarkdown(label)} (${deviceKind(d.entityType)})`;
  });
  const what = args.cause === "wiped" ? "was wiped" : "was re-paired";
  const head = `${formatTimestamp(args.time)} 🧹 **${escapeMarkdown(args.serverName)}** ${what}: `;
  const sentence = (part: readonly string[]): string => {
    const one = part.length === 1;
    return `${head}${andList(part)} no longer ${one ? "exists" : "exist"} there and ${one ? "was" : "were"} removed.`;
  };
  const lines: string[] = [];
  let part: string[] = [];
  for (const name of names) {
    if (part.length > 0 && sentence([...part, name]).length > AUDIT_LINE_MAX) {
      lines.push(sentence(part));
      part = [];
    }
    part.push(name);
  }
  if (part.length > 0 || lines.length === 0) lines.push(sentence(part));
  // A single name too long for a line (an unusually long server name) is cut
  // rather than lose the line.
  return lines.map((line) => clip(line, AUDIT_LINE_MAX));
}

/** `text` cut to `max` UTF-16 units with an ellipsis, never splitting a surrogate pair. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  let cut = text.slice(0, max - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** "A", "A and B", "A, B and C". */
function andList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

/**
 * The Steam sign-in needs renewing (bot-core `authRenewalNeeded`). Says what
 * happened and where to fix it: sign-in runs on the PC hosting Conduit, from
 * its tray menu. An expiry is shown as a Discord relative timestamp.
 */
export function auditAuthRenewal(args: {
  time: Date;
  reason: "expiring" | "expired" | "rejected";
  expiresAt?: string;
}): string {
  const fix =
    "On the PC running Conduit, right-click its tray icon and choose **Sign in with Steam again…**.";
  const expiry = args.expiresAt ? Date.parse(args.expiresAt) : NaN;
  let what: string;
  switch (args.reason) {
    case "expiring":
      what = Number.isNaN(expiry)
        ? "Conduit's Steam sign-in expires soon."
        : `Conduit's Steam sign-in expires <t:${Math.floor(expiry / 1000)}:R>.`;
      return `${formatTimestamp(args.time)} 🔑 ${what} ${fix} Until then, everything keeps working.`;
    case "expired":
      what = "Conduit's Steam sign-in has expired, so it can't reach your Rust servers.";
      break;
    case "rejected":
      what =
        "Facepunch no longer accepts Conduit's Steam sign-in, so it can't reach your Rust servers.";
      break;
  }
  return `${formatTimestamp(args.time)} 🔑 ${what} ${fix}`;
}

/**
 * An action that failed after it was allowed (the click line is written before
 * the action runs, so without this the channel only shows the attempt).
 * `reason` is short, plain copy, never an error message or stack.
 */
export function auditFailure(args: AuditActor & { summary: string; reason: string }): string {
  return `${formatTimestamp(args.time)} ⚠️ ${actor(args.userId, args.userName)} ${args.summary} failed: ${args.reason}`;
}

/** A switch change the server never confirmed (the state lock timed out). */
export function auditUnconfirmed(args: AuditServer & { time: Date; label: string }): string {
  return `${formatTimestamp(args.time)} ⚠️ ${serverTag(args.serverName)}"${args.label}": the server didn't confirm the change`;
}
