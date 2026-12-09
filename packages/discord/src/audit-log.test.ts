import { describe, it, expect } from "vitest";

import {
  formatTimestamp,
  alarmMentionPrefix,
  roleMentionPrefix,
  auditInteraction,
  auditDenied,
  auditSwitchToggle,
  auditSlash,
  auditModal,
  auditAlarmPush,
  auditAlarmServerBack,
  auditAlarmServerOffline,
  auditAsleep,
  auditAuthRenewal,
  auditDeath,
  auditTeamChat,
  auditEntityChange,
  auditServerStatus,
  auditServerPaired,
  auditEntityPaired,
  formatOutage,
  auditPushBack,
  auditPushOffline,
  auditServerRemoved,
  auditDevicesCleared,
  AUDIT_LINE_MAX,
  PAIRED_OTHERS_NAMED,
} from "./audit-log.js";

// A fixed local-time instant so timestamp assertions are deterministic.
const t = new Date(2026, 5, 16, 14, 3, 5);

describe("auditAuthRenewal", () => {
  const FIX = "right-click its tray icon and choose **Sign in with Steam again…**";

  it("an expiring sign-in names the expiry as a Discord relative timestamp", () => {
    const line = auditAuthRenewal({
      time: t,
      reason: "expiring",
      expiresAt: "2026-11-18T00:00:00.000Z",
    });
    expect(line).toContain("[14:03:05] 🔑");
    expect(line).toContain(`<t:${Date.parse("2026-11-18T00:00:00.000Z") / 1000}:R>`);
    expect(line).toContain(FIX);
    expect(line).toContain("keeps working");
  });

  it.each([
    ["expired", "has expired"],
    ["rejected", "no longer accepts"],
  ] as const)("a %s sign-in says Conduit can't reach the servers", (reason, what) => {
    const line = auditAuthRenewal({ time: t, reason });
    expect(line).toContain(what);
    expect(line).toContain("can't reach your Rust servers");
    expect(line).toContain(FIX);
  });
});

describe("audit-log formatters", () => {
  it("formatTimestamp zero-pads to [HH:MM:SS]", () => {
    expect(formatTimestamp(t)).toBe("[14:03:05]");
    expect(formatTimestamp(new Date(2026, 0, 1, 0, 0, 0))).toBe("[00:00:00]");
  });

  it("renders a user mention when a userId is present", () => {
    expect(auditInteraction({ time: t, userId: "123", summary: "did a thing" })).toBe(
      "[14:03:05] 🎛 <@123> did a thing",
    );
  });

  it("falls back to @name then 'someone' without a userId", () => {
    expect(auditInteraction({ time: t, userName: "Rich", summary: "x" })).toBe(
      "[14:03:05] 🎛 @Rich x",
    );
    expect(auditInteraction({ time: t, summary: "x" })).toBe("[14:03:05] 🎛 someone x");
  });

  it("formats a switch toggle with label and ON/OFF", () => {
    expect(auditSwitchToggle({ time: t, userId: "1", label: "Front Door", on: true })).toBe(
      '[14:03:05] 🔘 <@1> toggled "Front Door" → ON',
    );
    expect(auditSwitchToggle({ time: t, userId: "1", label: "Front Door", on: false })).toBe(
      '[14:03:05] 🔘 <@1> toggled "Front Door" → OFF',
    );
  });

  it("formats a permission denial", () => {
    expect(auditDenied({ time: t, userId: "9", domain: "switch", action: "on" })).toBe(
      "[14:03:05] ⛔ <@9> denied: switch:on",
    );
  });

  it("formats slash + modal lines", () => {
    expect(auditSlash({ time: t, userId: "1", command: "conduit setup" })).toBe(
      "[14:03:05] ⌨ <@1> ran /conduit setup",
    );
    expect(auditModal({ time: t, userId: "1", summary: "sent to team chat: hi" })).toBe(
      "[14:03:05] 📝 <@1> sent to team chat: hi",
    );
  });

  it("formats in-game events", () => {
    expect(auditDeath({ time: t, name: "ShadowCat" })).toBe("[14:03:05] 💀 ShadowCat died");
    expect(auditDeath({ time: t, name: "ShadowCat", message: "by Bob" })).toBe(
      "[14:03:05] 💀 ShadowCat died: by Bob",
    );
    expect(auditTeamChat({ time: t, name: "Bob", message: "incoming C4" })).toBe(
      "[14:03:05] 💬 [TEAM] Bob: incoming C4",
    );
  });

  it("formats entity changes by type", () => {
    expect(auditEntityChange({ time: t, label: "Light", entityType: "switch", value: true })).toBe(
      '[14:03:05] 🔀 "Light" → ON',
    );
    expect(auditEntityChange({ time: t, label: "Box", entityType: "storageMonitor" })).toBe(
      '[14:03:05] 📦 "Box" contents changed',
    );
  });

  it("prefixes a role mention per role", () => {
    expect(roleMentionPrefix(["1", "2"])).toBe("<@&1> <@&2> ");
    expect(roleMentionPrefix([])).toBe("");
  });

  it("maps alarm notification levels to a mention prefix + delivery", () => {
    expect(alarmMentionPrefix("silent")).toEqual({ text: "", delivery: {} });
    expect(alarmMentionPrefix(undefined)).toEqual({ text: "", delivery: { notify: true } });
    expect(alarmMentionPrefix("active")).toEqual({
      text: "@here ",
      delivery: { notify: true, mentions: { everyone: true } },
    });
    expect(alarmMentionPrefix("everyone")).toEqual({
      text: "@everyone ",
      delivery: { notify: true, mentions: { everyone: true } },
    });
  });

  it("formats server/device status + pairings", () => {
    expect(
      auditServerStatus({ time: t, name: "US East Facepunch Verified 1", status: "online" }),
    ).toBe("[14:03:05] 🟢 US East Facepunch Verified 1 online");
    expect(
      auditServerStatus({ time: t, name: "US East Facepunch Verified 1", status: "offline" }),
    ).toBe("[14:03:05] 🔴 US East Facepunch Verified 1 offline");
    expect(auditServerPaired({ time: t, name: "US East Facepunch Verified 1" })).toBe(
      "[14:03:05] 🛰 Server paired: US East Facepunch Verified 1",
    );
    expect(auditServerPaired({ time: t, name: "US East Facepunch Verified 1", others: [] })).toBe(
      "[14:03:05] 🛰 Server paired: US East Facepunch Verified 1",
    );
    expect(auditEntityPaired({ time: t, label: "Front Door", entityType: "switch" })).toBe(
      "[14:03:05] ➕ Device paired: Front Door (switch)",
    );
  });
});

describe("push notice formatting", () => {
  it("formatOutage reads in minutes, hours and days", () => {
    expect(formatOutage(30_000)).toBe("1 min");
    expect(formatOutage(29 * 60_000 + 59_000)).toBe("29 min");
    expect(formatOutage(60 * 60_000)).toBe("1 h");
    expect(formatOutage(125 * 60_000)).toBe("2 h 5 min");
    expect(formatOutage(24 * 3_600_000)).toBe("1 day");
    expect(formatOutage(76 * 3_600_000)).toBe("3 days 4 h");
  });

  it("a server offline since start-up says when Conduit started", () => {
    expect(
      auditServerStatus({
        time: t,
        name: "US East Facepunch Verified 1",
        status: "offline",
        connectingSince: new Date(2026, 5, 16, 9, 14, 59),
      }),
    ).toBe("[14:03:05] 🔴 US East Facepunch Verified 1 offline since Conduit started at 09:14");
    // Paired during the session: its first connect began at the pairing.
    expect(
      auditServerStatus({
        time: t,
        name: "US East Facepunch Verified 1",
        status: "offline",
        connectingSince: new Date(2026, 5, 16, 14, 32, 10),
        afterPairing: true,
      }),
    ).toBe("[14:03:05] 🔴 US East Facepunch Verified 1 offline since it was paired at 14:32");
    expect(
      auditServerStatus({ time: t, name: "US East Facepunch Verified 1", status: "offline" }),
    ).toBe("[14:03:05] 🔴 US East Facepunch Verified 1 offline");
  });
});

describe("alarm push and alarm watch formatting", () => {
  const SENT = Date.UTC(2026, 5, 16, 12, 2, 0);
  const ts = (ms: number): string => `<t:${Math.floor(ms / 1000)}:t>`;
  const push = {
    time: t,
    serverId: "srv-1",
    serverName: "US East Facepunch Verified 1",
    title: "Alarm",
    message: "Your base is under attack!",
    sentAt: SENT,
    receivedAt: SENT + 1_000,
    late: false,
  };

  it("a fresh push names the server, its sent time, and that Rust+ doesn't say which alarm", () => {
    expect(auditAlarmPush(push)).toBe(
      `[14:03:05] 🚨 Rust+ alarm notification while Conduit wasn't connected to _US East Facepunch Verified 1_, sent ${ts(SENT)}: "Alarm — Your base is under attack!" (Rust+ doesn't say which alarm)`,
    );
  });

  it("leaves out the sent time when the push carried none", () => {
    const { sentAt: _sentAt, ...noSent } = push;
    expect(auditAlarmPush(noSent)).toBe(
      `[14:03:05] 🚨 Rust+ alarm notification while Conduit wasn't connected to _US East Facepunch Verified 1_: "Alarm — Your base is under attack!" (Rust+ doesn't say which alarm)`,
    );
  });

  it("a late push says how late it was delivered", () => {
    const sentAt = SENT - (5 * 60 + 31) * 60_000;
    expect(auditAlarmPush({ ...push, sentAt, receivedAt: SENT, late: true })).toBe(
      `[14:03:05] 🚨 Rust+ alarm notification while Conduit wasn't connected to _US East Facepunch Verified 1_, sent ${ts(sentAt)}, delivered 5 h 31 min late: "Alarm — Your base is under attack!"`,
    );
  });

  it("a push naming no server, or one Conduit hasn't paired, has no server clause", () => {
    const { serverId: _id, serverName: _name, ...bare } = push;
    expect(auditAlarmPush(bare)).toBe(
      `[14:03:05] 🚨 Rust+ alarm notification, sent ${ts(SENT)}: "Alarm — Your base is under attack!" (no server named)`,
    );
    expect(auditAlarmPush({ ...bare, serverId: "srv-unknown" })).toBe(
      `[14:03:05] 🚨 Rust+ alarm notification, sent ${ts(SENT)}: "Alarm — Your base is under attack!" (from a server Conduit hasn't paired)`,
    );
  });

  it("quotes the title alone when the message is empty, and escapes the server name", () => {
    expect(auditAlarmPush({ ...push, serverName: "my_server", message: "" })).toBe(
      `[14:03:05] 🚨 Rust+ alarm notification while Conduit wasn't connected to _my\\_server_, sent ${ts(SENT)}: "Alarm" (Rust+ doesn't say which alarm)`,
    );
  });

  it("breaks @everyone and @here in the server's name and the alarm's text, so they never ping", () => {
    expect(
      auditAlarmPush({
        ...push,
        serverName: "@everyone server",
        title: "@here",
        message: "raid @EVERYONE",
      }),
    ).toBe(
      `[14:03:05] 🚨 Rust+ alarm notification while Conduit wasn't connected to _@\u200beveryone server_, sent ${ts(SENT)}: "@\u200bhere — raid @\u200bEVERYONE" (Rust+ doesn't say which alarm)`,
    );
  });

  it("a server offline with push healthy says its alarm notifications will be posted here", () => {
    expect(
      auditAlarmServerOffline({
        time: t,
        serverName: "US East Facepunch Verified 1",
        since: SENT,
        pushDown: false,
      }),
    ).toBe(
      `[14:03:05] ⚠️ _US East Facepunch Verified 1_ offline since ${ts(SENT)}: its alarms aren't being watched. Any Rust+ alarm notification for it will be posted here, without the alarm's name. Keep Rust+ notifications on your phone.`,
    );
  });

  it("a server offline with push down says no alarm alert for it can reach Discord", () => {
    expect(
      auditAlarmServerOffline({
        time: t,
        serverName: "US East Facepunch Verified 1",
        since: SENT,
        pushDown: true,
      }),
    ).toBe(
      `[14:03:05] ⚠️ _US East Facepunch Verified 1_ offline since ${ts(SENT)}: its alarms aren't being watched, and push notifications are down too, so no alarm alert for it can reach Discord. Keep Rust+ notifications on your phone.`,
    );
  });

  it("a server down since start-up or pairing says since when", () => {
    const base = {
      time: t,
      serverName: "US East Facepunch Verified 1",
      since: SENT,
      pushDown: false,
    };
    expect(auditAlarmServerOffline({ ...base, firstConnect: "startUp" })).toContain(
      `_US East Facepunch Verified 1_ offline since Conduit started at ${ts(SENT)}: its alarms`,
    );
    expect(auditAlarmServerOffline({ ...base, firstConnect: "pairing" })).toContain(
      `_US East Facepunch Verified 1_ offline since it was paired at ${ts(SENT)}: its alarms`,
    );
  });

  it("a server back says when its alarms weren't watched, and for how long", () => {
    const backAt = SENT + 6 * 60_000 + 20_000;
    expect(
      auditAlarmServerBack({
        time: t,
        serverName: "US East Facepunch Verified 1",
        since: SENT,
        backAt,
      }),
    ).toBe(
      `[14:03:05] ✅ _US East Facepunch Verified 1_ back online. Its alarms weren't watched ${ts(SENT)}–${ts(backAt)} (6 min).`,
    );
  });

  it("the asleep line spans the sleep, or says until when without its start", () => {
    const resumedAt = SENT + 6 * 3_600_000;
    expect(auditAsleep({ time: t, suspendedAt: SENT, resumedAt })).toBe(
      `[14:03:05] 💤 Conduit's PC was asleep ${ts(SENT)}–${ts(resumedAt)}; alarms weren't watched.`,
    );
    expect(auditAsleep({ time: t, resumedAt })).toBe(
      `[14:03:05] 💤 Conduit's PC was asleep until ${ts(resumedAt)}; alarms weren't watched.`,
    );
  });

  it("a push offline line naming alarm servers says no alarm alert for them can reach Discord", () => {
    const base = { time: t, since: SENT, cause: "unreachable" as const };
    expect(
      auditPushOffline({ ...base, alarmServers: [{ serverName: "US East Facepunch Verified 1" }] }),
    ).toBe(
      `[14:03:05] 🔴 Push notifications offline since ${ts(SENT)}: can't reach Google. _US East Facepunch Verified 1_ is also offline, so no alarm alert for it can reach Discord until one is back. Conduit keeps retrying.`,
    );
    expect(
      auditPushOffline({
        ...base,
        cause: "googleErrors",
        alarmServers: [{ serverName: "A" }, { serverName: "B" }, { serverName: "C" }],
      }),
    ).toBe(
      `[14:03:05] 🔴 Push notifications offline since ${ts(SENT)}: Google not responding. _A_, _B_ and _C_ are also offline, so no alarm alert for them can reach Discord until one is back. Conduit keeps retrying.`,
    );
    expect(auditPushOffline(base)).toBe(
      `[14:03:05] 🔴 Push notifications offline since ${ts(SENT)}: can't reach Google. New pairings and death notices won't arrive, and alarms have no backup, until it reconnects; Conduit keeps retrying.`,
    );
  });

  it("a push back line naming alarm servers says their notifications will be posted again", () => {
    const base = { time: t, since: SENT, backAt: SENT + 29 * 60_000 };
    expect(
      auditPushBack({ ...base, alarmServers: [{ serverName: "A" }, { serverName: "B" }] }),
    ).toBe(
      "[14:03:05] 🟢 Push notifications back after 29 min. Rust+ alarm notifications for _A_ and _B_ will be posted here again.",
    );
    expect(auditPushBack(base)).toBe(
      "[14:03:05] 🟢 Push notifications back after 29 min. Pairings, death notices and Rust+ alarm notifications sent meanwhile may arrive late.",
    );
  });
});

describe("server names on lines, while several servers are held", () => {
  it("leads with the server, escaped, its mass mentions broken", () => {
    const line = auditEntityChange({
      time: t,
      label: "Door",
      entityType: "alarm",
      value: true,
      serverName: "@everyone *Rust*",
    });
    expect(line).toBe('[14:03:05] 🔀 _@​everyone \\*Rust\\*_ · "Door" → ON');
  });

  it("names who removed a server, when anyone did, and what stops", () => {
    expect(auditServerRemoved({ time: t, name: "Old", userId: "U1", alarms: 1 })).toBe(
      "[14:03:05] 🗑️ **Old** removed by <@U1>: its panels are gone and its alarm is no longer watched.",
    );
    expect(auditServerRemoved({ time: t, name: "Old", alarms: 0 })).toBe(
      "[14:03:05] 🗑️ **Old** removed: its panels are gone.",
    );
  });
});

describe("auditDevicesCleared", () => {
  /** A device with a label near the longest a user can give, which escaping lengthens. */
  const device = (i: number) => ({
    entityId: 1000 + i,
    entityType: "storageMonitor",
    label: `Main *TC* upkeep box _${i}_ by the north gate and the airlock`,
  });

  it("names every device in one line when they fit", () => {
    expect(
      auditDevicesCleared({
        time: t,
        serverName: "US East Facepunch Verified 1",
        cause: "wiped",
        devices: [device(1), device(2)],
      }),
    ).toEqual([
      "[14:03:05] 🧹 **US East Facepunch Verified 1** was wiped: Main \\*TC\\* upkeep box \\_1\\_ by the north gate and the airlock (storage monitor) and " +
        "Main \\*TC\\* upkeep box \\_2\\_ by the north gate and the airlock (storage monitor) no longer exist there and were removed.",
    ]);
  });

  it("splits a wipe of many devices into lines Discord accepts, naming each device once, in order", () => {
    const devices = Array.from({ length: 40 }, (_, i) => device(i + 1));

    const lines = auditDevicesCleared({
      time: t,
      serverName: "US East Facepunch Verified 1",
      cause: "wiped",
      devices,
    });

    expect(lines.length).toBeGreaterThan(1);
    for (const line of lines) {
      expect(line.length).toBeLessThanOrEqual(AUDIT_LINE_MAX);
      expect(line).toMatch(
        /^\[14:03:05\] 🧹 \*\*US East Facepunch Verified 1\*\* was wiped: .* removed\.$/,
      );
    }
    const named = lines.join("\n").match(/upkeep box \\_\d+\\_/g) ?? [];
    expect(named).toEqual(devices.map((_, i) => `upkeep box \\_${i + 1}\\_`));
  });

  it("cuts a line whose one name cannot fit, rather than lose it", () => {
    const [line, ...more] = auditDevicesCleared({
      time: t,
      serverName: "R".repeat(3000),
      cause: "repaired",
      devices: [device(1)],
    });

    expect(more).toEqual([]);
    expect(line!.length).toBe(AUDIT_LINE_MAX);
    expect(line!.endsWith("…")).toBe(true);
  });
});

describe("auditServerPaired beside other servers", () => {
  const POINTER =
    "to remove a server you've left, use ⚙ Settings → **Remove this server** on its panel.";

  it("names the others, escaped, and points to a server's ⚙ Settings", () => {
    expect(auditServerPaired({ time: t, name: "New *Wipe*", others: ["Old"] })).toBe(
      `[14:03:05] 🔗 Paired with **New \\*Wipe\\***. Conduit is still watching **Old** too; ${POINTER}`,
    );
    expect(auditServerPaired({ time: t, name: "New", others: ["A", "B", "C"] })).toBe(
      `[14:03:05] 🔗 Paired with **New**. Conduit is still watching **A**, **B** and **C** too; ${POINTER}`,
    );
  });

  it("names the first few of many and counts the rest, under Discord's limit", () => {
    const others = Array.from({ length: 40 }, (_, i) => `${"_".repeat(300)} ${i}`);

    const line = auditServerPaired({ time: t, name: "*".repeat(300), others });

    expect(line.length).toBeLessThan(AUDIT_LINE_MAX);
    expect(line).toContain(` and ${40 - PAIRED_OTHERS_NAMED} more too; `);
    expect(line.endsWith(POINTER)).toBe(true);
    // Each name shown is cut short: the new one, and the first few others.
    expect(line.match(/…\*\*/g)).toHaveLength(1 + PAIRED_OTHERS_NAMED);
  });
});
