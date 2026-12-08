/**
 * The Discord connection's health, as the adapter works it out: one value the
 * host renders (the tray's Discord row) and keeps no copy of. See
 * {@link DiscordHealth}.
 */

/**
 * How long the gateway may be reconnecting after a drop before the health
 * turns red, the same grace a game server and the push connection get.
 */
export const DISCORD_GATEWAY_GRACE_MS = 60_000;

/** A configured channel Discord refuses Conduit's posts in. */
export interface DiscordRefusedChannel {
  channelId: string;
  /** Which configured channel it is (the same channel as both reads `control`). */
  role: "control" | "logging";
  /** The channel's name, when Discord has told the bot it. */
  name?: string;
  /**
   * Discord's error code: 50013 Missing Permissions, 50001 Missing Access,
   * 10003 Unknown Channel (it was deleted). None when the channel resolved but
   * cannot hold messages.
   */
  code?: number;
}

/**
 * The Discord connection as the adapter sees it, with the level and caption
 * that sum it up. Reported to the host through
 * `DiscordAdapterOptions.onHealthChanged` each time it changes.
 */
export interface DiscordHealth {
  /** `ok` (green), `degraded` (amber) or `down` (red). */
  level: "ok" | "degraded" | "down";
  /**
   * Plain words, "state · action" when someone has something to do (the part
   * before " · " stands alone, e.g. in a tooltip).
   */
  caption: string;
  /**
   * The gateway: `connecting` until its first ready since the adapter started,
   * `ready`, `reconnecting` for {@link DISCORD_GATEWAY_GRACE_MS} after a drop,
   * then `unreachable`. `closed` when Discord closed it with a code that
   * discord.js does not reconnect after ({@link closeCode}): nothing retries,
   * so someone must act.
   */
  gateway: "connecting" | "ready" | "reconnecting" | "unreachable" | "closed";
  /** While the gateway is not ready: when it dropped, or when the adapter started (epoch ms). */
  gatewaySince?: number;
  /** While `closed`: Discord's close code (4004 the bot token, 4014 an intent not enabled, …). */
  closeCode?: number;
  /**
   * The configured control and logging channels that refused a post for want
   * of permission or access, or are gone; each until a write to it succeeds.
   */
  refusedChannels: DiscordRefusedChannel[];
  /**
   * A post or panel edit failed for a passing reason (Discord or the network
   * unreachable, a 5xx). Cleared by the next successful write to Discord, or
   * the next gateway ready.
   */
  lastSendFailed: boolean;
  /**
   * Discord refused a panel edit with 30046 (its cap on edits to messages
   * older than an hour) and that panel's edits are paused; until the pause
   * ends.
   */
  editsPaused: boolean;
}

/** What the level and caption are worked out from. */
export type DiscordHealthParts = Omit<DiscordHealth, "level" | "caption">;

/** The words for a refused channel: `#name`, else which one it is. */
function channelWords(channel: DiscordRefusedChannel): string {
  if (channel.name) return `#${channel.name}`;
  return channel.role === "logging" ? "the log channel" : "the control channel";
}

/**
 * Gateway close codes after which discord.js does not reconnect (it emits
 * `ShardDisconnect` for these only): 4004 Authentication failed, 4010 Invalid
 * shard, 4011 Sharding required, 4012 Invalid API version, 4013 Invalid
 * intents, 4014 Disallowed intents.
 */
export const DISCORD_UNRECOVERABLE_CLOSE_CODES: ReadonlySet<number> = new Set([
  4004, 4010, 4011, 4012, 4013, 4014,
]);

/** Discord's close code for a bot token it refused (reset in the Developer Portal). */
const CLOSE_AUTHENTICATION_FAILED = 4004;
/** Discord's close code for a privileged intent the bot asked for but has not enabled. */
const CLOSE_DISALLOWED_INTENTS = 4014;

/** The caption for a gateway Discord closed for good, by its close code. */
function closedCaption(code: number | undefined): string {
  if (code === CLOSE_AUTHENTICATION_FAILED) {
    return "Discord refused the bot token · set up the bot again";
  }
  if (code === CLOSE_DISALLOWED_INTENTS) {
    return "Discord refused the Server Members intent · turn it on for the bot, then restart Conduit";
  }
  return "Discord closed the connection · restart Conduit";
}

/**
 * The level and caption for a health, the worst first: the gateway closed
 * for good (red, someone must act), Discord unreachable (red), a channel
 * refusing posts (someone must fix its permissions), the gateway
 * (re)connecting, panel edits paused, the last send failed.
 */
export function describeDiscordHealth(parts: DiscordHealthParts): DiscordHealth {
  const summary = ((): Pick<DiscordHealth, "level" | "caption"> => {
    if (parts.gateway === "closed") {
      return { level: "down", caption: closedCaption(parts.closeCode) };
    }
    if (parts.gateway === "unreachable") {
      return { level: "down", caption: "can't reach Discord · retrying" };
    }
    if (parts.refusedChannels.length > 0) {
      const where = parts.refusedChannels.map(channelWords).join(" and ");
      return {
        level: "degraded",
        caption: `can't post in ${where} · check the bot's permissions there`,
      };
    }
    if (parts.gateway === "connecting") return { level: "degraded", caption: "connecting…" };
    if (parts.gateway === "reconnecting") return { level: "degraded", caption: "reconnecting…" };
    if (parts.editsPaused) {
      return {
        level: "degraded",
        caption: "panels update less often · Discord is limiting edits for now",
      };
    }
    if (parts.lastSendFailed) {
      return { level: "degraded", caption: "connected, but the last message didn't send" };
    }
    return { level: "ok", caption: "connected" };
  })();
  return { ...summary, ...parts };
}
