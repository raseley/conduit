import { describe, it, expect } from "vitest";
import { DiscordAPIError, REST } from "discord.js";

import { StateError } from "@conduit/bot-core";

import { discordErrorForLog, isChannelRefusal } from "./failures.js";

/** An error as Node and undici make them: a name, a message and a string code. */
function codedError(code: string, message: string, name = "Error"): Error {
  return Object.assign(new Error(message), { name, code });
}

/** Discord's 4xx answer, as discord.js throws it. */
function apiError(code: number, status: number, message: string): DiscordAPIError {
  return new DiscordAPIError({ code, message }, code, status, "POST", "https://discord.test", {
    files: undefined,
    body: { content: "a line" },
  });
}

/** What discord.js itself throws when Discord answers with `status` every time. */
async function answeredWith(status: number, statusText: string): Promise<unknown> {
  const rest = new REST({
    retries: 0,
    makeRequest: async () =>
      ({ status, statusText, ok: false, headers: new Headers(), body: null }) as never,
  }).setToken("bot-token");
  return rest.get("/channels/1").then(
    () => undefined,
    (err: unknown) => err,
  );
}

describe("discordErrorForLog", () => {
  it.each([
    codedError("EACCES", "connect EACCES 203.0.113.1:443"),
    codedError("EADDRNOTAVAIL", "connect EADDRNOTAVAIL 203.0.113.1:443"),
    codedError("ECONNRESET", "read ECONNRESET"),
    codedError("ENOTFOUND", "getaddrinfo ENOTFOUND discord.com"),
    codedError("EAI_AGAIN", "getaddrinfo EAI_AGAIN discord.com"),
    codedError("ETIMEDOUT", "connect ETIMEDOUT 203.0.113.1:443"),
    codedError("UND_ERR_CONNECT_TIMEOUT", "Connect Timeout Error", "ConnectTimeoutError"),
    codedError("UND_ERR_HEADERS_TIMEOUT", "Headers Timeout Error", "HeadersTimeoutError"),
    codedError("UND_ERR_SOCKET", "other side closed", "SocketError"),
  ])("logs a network failure without its stack: $code", (err) => {
    expect(discordErrorForLog(err)).toEqual({
      type: err.name,
      message: err.message,
      code: (err as Error & { code: string }).code,
    });
  });

  it("finds the network's code on a cause", () => {
    const err = new TypeError("fetch failed", {
      cause: codedError("ECONNRESET", "read ECONNRESET"),
    });
    expect(discordErrorForLog(err)).toEqual({
      type: "TypeError",
      message: "fetch failed",
      code: "ECONNRESET",
    });
  });

  it("says what failed when every address of Discord did", () => {
    const err = Object.assign(
      new AggregateError([
        codedError("ECONNREFUSED", "connect ECONNREFUSED 203.0.113.1:443"),
        codedError("ECONNREFUSED", "connect ECONNREFUSED 203.0.113.2:443"),
      ]),
      { code: "ECONNREFUSED" },
    );
    expect(discordErrorForLog(err)).toEqual({
      type: "AggregateError",
      message: "connect ECONNREFUSED 203.0.113.1:443; connect ECONNREFUSED 203.0.113.2:443",
      code: "ECONNREFUSED",
    });
  });

  it("logs a request discord.js gave up on without its stack", () => {
    expect(discordErrorForLog(AbortSignal.abort().reason)).toMatchObject({
      type: "AbortError",
      message: "This operation was aborted",
    });
  });

  it("logs a 5xx answer with its status, and words when the status has none", async () => {
    expect(discordErrorForLog(await answeredWith(503, "Service Unavailable"))).toEqual({
      type: "HTTPError",
      message: "Service Unavailable",
      code: 503,
    });
    expect(discordErrorForLog(await answeredWith(520, ""))).toEqual({
      type: "HTTPError",
      message: "HTTP 520",
      code: 520,
    });
  });

  it.each([
    [10003, 404, "Unknown Channel"],
    [50001, 403, "Missing Access"],
    [50013, 403, "Missing Permissions"],
  ])("logs a channel refusing the bot without its stack: %i", (code, status, message) => {
    const err = apiError(code, status, message);
    expect(isChannelRefusal(err)).toBe(true);
    expect(discordErrorForLog(err)).toEqual({ type: `DiscordAPIError[${code}]`, message, code });
  });

  it.each([
    ["a bug", new TypeError("channel.send is not a function")],
    [
      "a bad argument to Node",
      codedError("ERR_INVALID_ARG_TYPE", "The argument must be of type string", "TypeError"),
    ],
    [
      "a bad argument to undici",
      codedError("UND_ERR_INVALID_ARG", "invalid request", "InvalidArgumentError"),
    ],
    ["a discord.js error", codedError("ChannelNotCached", "Could not find the channel")],
    ["a payload Discord refuses", apiError(50035, 400, "Invalid Form Body")],
    ["an answer about something else", apiError(0, 401, "401: Unauthorized")],
    ["another tier's error", new StateError("Server srv is not connected")],
    ["an error nobody knows", new Error("boom")],
    ["a cause nobody knows", new Error("boom", { cause: new Error("inner") })],
    ["something that is no error", "boom"],
    ["nothing", undefined],
  ])("leaves %s as it is, to be logged with its stack", (_what, err) => {
    expect(discordErrorForLog(err)).toBe(err);
  });
});
