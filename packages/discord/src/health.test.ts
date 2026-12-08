import { describe, it, expect } from "vitest";

import { describeDiscordHealth, type DiscordHealthParts } from "./health.js";

const healthy: DiscordHealthParts = {
  gateway: "ready",
  refusedChannels: [],
  lastSendFailed: false,
  editsPaused: false,
};

describe("describeDiscordHealth", () => {
  it("is connected when nothing is wrong", () => {
    expect(describeDiscordHealth(healthy)).toEqual({
      ...healthy,
      level: "ok",
      caption: "connected",
    });
  });

  it("names the worst thing first: unreachable, then a channel refusing posts", () => {
    const parts: DiscordHealthParts = {
      gateway: "unreachable",
      gatewaySince: 1,
      refusedChannels: [{ channelId: "c", role: "control" }],
      lastSendFailed: true,
      editsPaused: true,
    };
    expect(describeDiscordHealth(parts)).toMatchObject({
      level: "down",
      caption: "can't reach Discord · retrying",
    });
    expect(describeDiscordHealth({ ...parts, gateway: "reconnecting" })).toMatchObject({
      level: "degraded",
      caption: "can't post in the control channel · check the bot's permissions there",
    });
  });

  it("a gateway Discord closed for good comes first, and names what to do by its close code", () => {
    const closed: DiscordHealthParts = {
      ...healthy,
      gateway: "closed",
      refusedChannels: [{ channelId: "c", role: "control" }],
      lastSendFailed: true,
    };
    expect(describeDiscordHealth({ ...closed, closeCode: 4004 })).toMatchObject({
      level: "down",
      caption: "Discord refused the bot token · set up the bot again",
    });
    expect(describeDiscordHealth({ ...closed, closeCode: 4014 }).caption).toBe(
      "Discord refused the Server Members intent · turn it on for the bot, then restart Conduit",
    );
    expect(describeDiscordHealth({ ...closed, closeCode: 4012 }).caption).toBe(
      "Discord closed the connection · restart Conduit",
    );
  });

  it("names each refusing channel, by name when it has one", () => {
    expect(
      describeDiscordHealth({
        ...healthy,
        refusedChannels: [
          { channelId: "c", role: "control", name: "conduit", code: 50013 },
          { channelId: "l", role: "logging", code: 10003 },
        ],
      }).caption,
    ).toBe("can't post in #conduit and the log channel · check the bot's permissions there");
  });

  it("puts the gateway before paused edits, and paused edits before a failed send", () => {
    const all = { ...healthy, lastSendFailed: true, editsPaused: true };
    expect(describeDiscordHealth({ ...all, gateway: "connecting" }).caption).toBe("connecting…");
    expect(describeDiscordHealth({ ...all, gateway: "reconnecting" }).caption).toBe(
      "reconnecting…",
    );
    expect(describeDiscordHealth(all).caption).toBe(
      "panels update less often · Discord is limiting edits for now",
    );
    expect(describeDiscordHealth({ ...healthy, lastSendFailed: true })).toMatchObject({
      level: "degraded",
      caption: "connected, but the last message didn't send",
    });
  });
});
