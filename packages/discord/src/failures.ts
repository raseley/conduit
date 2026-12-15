/**
 * What a failed call to Discord means: which failures are the channel refusing
 * the bot, and which are expected, so they are logged without their stack.
 */

import { HTTPError } from "discord.js";

import { errorForLog, failureCode, failureForLog } from "@conduit/bot-core";

/** Discord error codes that mean a channel refuses the bot, or is gone. */
const DISCORD_UNKNOWN_CHANNEL = 10003;
const DISCORD_MISSING_ACCESS = 50001;
const DISCORD_MISSING_PERMISSIONS = 50013;

/** Discord's numeric error code on a failure, when it has one. */
export function discordErrorCode(err: unknown): number | undefined {
  const code = (err as { code?: unknown } | undefined)?.code;
  return typeof code === "number" ? code : undefined;
}

/**
 * Whether a failure means Discord refuses the bot's posts in a channel until
 * someone acts: no permission (50013) or access (50001), or the channel is
 * gone (10003). Anything else is passing.
 */
export function isChannelRefusal(err: unknown): boolean {
  const code = discordErrorCode(err);
  return (
    code === DISCORD_UNKNOWN_CHANNEL ||
    code === DISCORD_MISSING_ACCESS ||
    code === DISCORD_MISSING_PERMISSIONS
  );
}

/**
 * The codes of a network that is down or a connection that broke: Node's own,
 * which undici (discord.js's HTTP client) passes on as they are, and undici's.
 * Listed one by one because undici gives its usage errors a code of the same
 * form (`UND_ERR_INVALID_ARG`), and those are bugs, whose stack is needed.
 */
const NETWORK_FAILURE_CODES: ReadonlySet<string | number> = new Set([
  "EACCES", // on Windows, a firewall or VPN blocking the program
  "EADDRNOTAVAIL",
  "EAI_AGAIN",
  "EAI_FAIL",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "EHOSTDOWN",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "ENETUNREACH",
  "ENOTCONN",
  "ENOTFOUND",
  "EPIPE",
  "ETIMEDOUT",
  "UND_ERR_ABORTED",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_INFO", // undici dropped the connection itself ("reset", "socket idle timeout")
  "UND_ERR_RES_CONTENT_LENGTH_MISMATCH", // the answer was cut short
  "UND_ERR_SOCKET", // the other side closed it
]);

/**
 * The value for the `err` field of a log line about a failed call to Discord:
 * name, message and code for an expected failure, and anything else as it is,
 * to be logged with its stack. Expected is Discord being unreachable or failing,
 * or a channel refusing the bot; the health reports both already.
 */
export function discordErrorForLog(err: unknown): unknown {
  // discord.js throws it for a 5xx answer and nothing else. It keeps the status
  // apart from any code, and its message is empty for one Node has no words for
  // (Cloudflare's 520 to 527).
  if (err instanceof HTTPError) {
    const failure = failureForLog(err);
    failure.code ??= err.status;
    failure.message ||= `HTTP ${err.status}`;
    return failure;
  }
  if (err instanceof Error && isExpected(err)) return failureForLog(err);
  return errorForLog(err);
}

function isExpected(err: Error): boolean {
  // discord.js aborts a request that takes too long (15 s); that error's code is
  // the DOM's legacy number, so it goes by its name.
  if (err.name === "AbortError" || isChannelRefusal(err)) return true;
  const code = failureCode(err);
  return code !== undefined && NETWORK_FAILURE_CODES.has(code);
}
