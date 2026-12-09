import type { EntityInfo, PushHealth, TeamInfo } from "@conduit/bot-core";
import { describe, expect, it } from "vitest";

import { buildCustomId } from "./customId.js";
import { ITEM_NAMES } from "./item-names.js";
import {
  MESSAGE_MAX_COMPONENTS,
  MESSAGE_MAX_TEXT,
  NEW_GROUP_OPTION,
  buildAlarmSettingsPanel,
  buildServerRemoveConfirmPanel,
  buildServerSettingsPanel,
  buildMonitorContentsPanel,
  buildSwitchGroupPanel,
  layoutServer,
  measurePayload,
  monitorContents,
  pushPanelLine,
  pushStatusText,
  switchGroupState,
  toPanelPayload,
  trimText,
  upkeepState,
  type AlarmRowState,
  type CameraRowState,
  type MonitorRowState,
  type PanelMessage,
  type ServerLayoutState,
  type SwitchGroupRowState,
  type SwitchRowState,
} from "./panels.js";

function monitor(items: Array<[itemId: number, quantity: number]>): EntityInfo {
  return {
    entityId: 1,
    type: "storageMonitor",
    capacity: 24,
    items: items.map(([itemId, quantity]) => ({ itemId, quantity, itemIsBlueprint: false })),
  };
}

describe("upkeepState", () => {
  it("tells a protected tool cupboard, a spent one and a plain box apart", () => {
    expect(upkeepState({ hasProtection: true, protectionExpiry: 1_700_000_000 })).toBe("protected");
    expect(upkeepState({ hasProtection: true, protectionExpiry: 0 })).toBe("decaying");
    expect(upkeepState({ hasProtection: true })).toBe("decaying");
    expect(upkeepState({ hasProtection: false, protectionExpiry: 0 })).toBe("none");
    expect(upkeepState({})).toBe("none");
  });
});

describe("monitorContents", () => {
  it("reads a tool cupboard like the in-game upkeep list", () => {
    const tc = monitor([
      [-151838493, 451],
      [69511070, 100],
      [-151838493, 49],
    ]);

    expect(monitorContents(tc)).toBe("Wood ×500 · Metal Fragments ×100");
  });

  it("shows an item the table does not know by its id", () => {
    expect(monitorContents(monitor([[123, 2]]))).toBe("#123 ×2");
  });

  it("lists only as many items as asked, then how many more", () => {
    const tc = monitor([
      [-151838493, 3],
      [69511070, 2],
      [123, 1],
    ]);
    expect(monitorContents(tc, 1)).toBe("Wood ×3 · +2 more");
  });
});

describe("alarm notification-level select", () => {
  type Option = { label: string; value: string; default?: boolean; emoji?: { name?: string } };
  function notifyOptions(notificationLevel?: "silent" | "active" | "everyone"): Option[] {
    const panel = buildAlarmSettingsPanel({
      serverHandle: "s",
      entityHandle: "e",
      label: "Gate",
      notificationLevel,
      pushoverConfigured: true,
    });
    const notifyId = buildCustomId({ domain: "alarm", action: "notify", server: "s", entity: "e" });
    const components = panel.toJSON().components as Array<{
      components?: Array<{ custom_id?: string; options?: Option[] }>;
    }>;
    const select = components
      .flatMap((c) => c.components ?? [])
      .find((c) => c.custom_id === notifyId);
    return select?.options ?? [];
  }

  it("lists the four levels, quietest first, and marks Normal selected for an unset alarm", () => {
    const options = notifyOptions(undefined);
    expect(options.map((o) => [o.label, o.value, o.emoji?.name])).toEqual([
      ["Silent", "silent", "🔕"],
      ["Normal (default)", "default", "🔔"],
      ["Active", "active", "📣"],
      ["Everyone", "everyone", "📢"],
    ]);
    expect(options.filter((o) => o.default).map((o) => o.value)).toEqual(["default"]);
  });

  it("marks a stored level selected", () => {
    expect(notifyOptions("silent").find((o) => o.default)?.value).toBe("silent");
  });
});

// ── layoutServer ─────────────────────────────────────────────────────────────

/** A name far longer than any panel shows, with markdown and emoji in it. */
const LONG_NAME = `**Very* _long_ name 🔌 ${"with lots of words ".repeat(20)}`.trim();

/** Every item the game knows, longest names first: the heaviest possible box. */
const HEAVY_ITEMS = [...ITEM_NAMES]
  .sort((a, b) => b[1].length - a[1].length)
  .slice(0, 48)
  .map(([itemId], i) => ({ itemId, quantity: 1_000_000 + i, itemIsBlueprint: false }));

function switchRow(i: number, overrides: Partial<SwitchRowState> = {}): SwitchRowState {
  return {
    kind: "switch",
    entityHandle: `sw${i}`,
    label: `Switch ${i}`,
    lock: { phase: "synced", value: i % 2 === 0, buttonsDisabled: false },
    ...overrides,
  };
}

function alarmRow(i: number, overrides: Partial<AlarmRowState> = {}): AlarmRowState {
  return {
    entityHandle: `al${i}`,
    label: `Alarm ${i}`,
    firing: false,
    paging: false,
    ...overrides,
  };
}

function monitorRow(i: number, overrides: Partial<MonitorRowState> = {}): MonitorRowState {
  return { entityHandle: `mo${i}`, label: `Box ${i}`, watch: false, ...overrides };
}

function cameraRow(i: number, overrides: Partial<CameraRowState> = {}): CameraRowState {
  return { entityHandle: `ca${i}`, label: `Cam ${i}`, ...overrides };
}

function bigTeam(size: number, name: string): TeamInfo {
  return {
    leaderSteamId: "1",
    members: Array.from({ length: size }, (_, i) => ({
      steamId: String(i + 1),
      name: `${name} ${i}`,
      x: 0,
      y: 0,
      isOnline: i % 2 === 0,
      spawnTime: 0,
      isAlive: true,
      deathTime: 0,
    })),
  };
}

function baseState(overrides: Partial<ServerLayoutState> = {}): ServerLayoutState {
  return {
    serverHandle: "srv",
    name: "US East Facepunch Verified 1",
    status: "connected",
    info: { players: 1, maxPlayers: 10, queuedPlayers: 0 } as ServerLayoutState["info"],
    switches: [],
    alarms: [],
    monitors: [],
    cameras: [],
    ...overrides,
  };
}

const range = (n: number): number[] => Array.from({ length: n }, (_, i) => i);

/** A component tree as plain JSON, for walking. */
interface Node {
  type?: number;
  content?: string;
  custom_id?: string;
  label?: string;
  disabled?: boolean;
  accent_color?: number;
  emoji?: { name?: string };
  options?: { label: string; value: string }[];
  components?: Node[];
  accessory?: Node;
}

function nodes(message: PanelMessage): Node[] {
  const out: Node[] = [];
  const visit = (node: Node | undefined): void => {
    if (!node) return;
    out.push(node);
    node.components?.forEach(visit);
    visit(node.accessory);
  };
  (message.payload.components as Node[]).forEach(visit);
  return out;
}

const texts = (m: PanelMessage): string[] =>
  nodes(m)
    .filter((n) => n.type === 10)
    .map((n) => n.content ?? "");
const buttons = (m: PanelMessage): Node[] => nodes(m).filter((n) => n.type === 2);
const selects = (m: PanelMessage): Node[] => nodes(m).filter((n) => n.type === 3);
const container = (m: PanelMessage): Node => m.payload.components[0] as Node;

/** Every message within Discord's limits, measured independently of the layout's own count. */
function expectWithinBudget(messages: PanelMessage[]): void {
  for (const m of messages) {
    const measured = measurePayload(m.payload);
    expect(measured).toEqual(m.budget);
    const galleryItems = nodes(m).reduce(
      (sum, n) => sum + ((n as { items?: unknown[] }).items?.length ?? 0),
      0,
    );
    expect(nodes(m).filter((n) => typeof n.type === "number").length + galleryItems).toBe(
      measured.components,
    );
    expect(texts(m).join("").length).toBe(measured.text);
    expect(measured.components, `${m.kind} ${m.page}`).toBeLessThanOrEqual(MESSAGE_MAX_COMPONENTS);
    expect(measured.text, `${m.kind} ${m.page}`).toBeLessThanOrEqual(MESSAGE_MAX_TEXT);
    // Custom IDs must be unique within a message.
    const ids = nodes(m)
      .map((n) => n.custom_id)
      .filter(Boolean);
    expect(new Set(ids).size).toBe(ids.length);
    for (const select of selects(m)) {
      expect(select.options!.length).toBeGreaterThan(0);
      expect(select.options!.length).toBeLessThanOrEqual(25);
      for (const o of select.options!) expect(o.label.length).toBeLessThanOrEqual(100);
    }
  }
}

describe("layoutServer: messages and order", () => {
  it("lays out only the Server message for a server without devices", () => {
    const messages = layoutServer(baseState());
    expect(messages.map((m) => m.kind)).toEqual(["server"]);
    expect(texts(messages[0])[0]).toBe(
      "### US East Facepunch Verified 1\n🟢 Online · 1/10 players",
    );
    expect(buttons(messages[0]).map((b) => [b.label, b.disabled])).toEqual([
      ["Refresh", false],
      ["Settings", false],
    ]);
  });

  it("posts Server, Switches, Alarms, Storage, Cameras, each only when it has a device", () => {
    const all = layoutServer(
      baseState({
        switches: [switchRow(1)],
        alarms: [alarmRow(1)],
        monitors: [monitorRow(1)],
        cameras: [cameraRow(1)],
      }),
    );
    expect(all.map((m) => m.kind)).toEqual(["server", "switches", "alarms", "storage", "cameras"]);

    const some = layoutServer(baseState({ monitors: [monitorRow(1)], switches: [switchRow(1)] }));
    expect(some.map((m) => m.kind)).toEqual(["server", "switches", "storage"]);
  });

  it("ends every device-type message with one Manage select listing that page's devices", () => {
    const messages = layoutServer(
      baseState({ switches: [switchRow(1), switchRow(2)], alarms: [alarmRow(1)] }),
    );
    const [, switches, alarms] = messages;
    expect(selects(switches).map((s) => s.custom_id)).toEqual([
      buildCustomId({ domain: "switch", action: "manage", server: "srv" }),
    ]);
    expect(selects(switches)[0].options!.map((o) => [o.label, o.value])).toEqual([
      ["Switch 1", "sw1"],
      ["Switch 2", "sw2"],
      ["New group…", NEW_GROUP_OPTION],
    ]);
    expect(selects(alarms)[0].custom_id).toBe(
      buildCustomId({ domain: "alarm", action: "manage", server: "srv" }),
    );
  });

  it("makes every button grey with one emoji", () => {
    const messages = layoutServer(
      baseState({
        switches: [
          switchRow(1),
          switchRow(2),
          switchRow(3, { lock: { phase: "synced", buttonsDisabled: false } }),
        ],
        monitors: [monitorRow(1)],
        cameras: [cameraRow(1)],
      }),
    );
    for (const b of messages.flatMap(buttons)) {
      expect((b as { style?: number }).style).toBe(2);
      expect(b.emoji?.name).toBeTruthy();
    }
  });
});

describe("layoutServer: switch rows", () => {
  const rowOf = (row: SwitchRowState, status: ServerLayoutState["status"] = "connected") => {
    const switches = layoutServer(baseState({ status, switches: [row] }))[1];
    return { text: texts(switches)[1], button: buttons(switches)[0] };
  };
  const id = (action: string) =>
    buildCustomId({ domain: "switch", action, server: "srv", entity: "sw1" });

  it("an On switch offers ❌ Turn off with an explicit off target", () => {
    const { text, button } = rowOf(
      switchRow(1, { lock: { phase: "synced", value: true, buttonsDisabled: false } }),
    );
    expect(text).toBe("🔌 **Switch 1** · 🟢 On");
    expect([button.emoji?.name, button.label, button.custom_id, button.disabled]).toEqual([
      "❌",
      "Turn off",
      id("off"),
      false,
    ]);
  });

  it("an Off switch offers ✅ Turn on with an explicit on target", () => {
    const { text, button } = rowOf(
      switchRow(1, { lock: { phase: "synced", value: false, buttonsDisabled: false } }),
    );
    expect(text).toBe("🔌 **Switch 1** · 🔴 Off");
    expect([button.emoji?.name, button.label, button.custom_id]).toEqual([
      "✅",
      "Turn on",
      id("on"),
    ]);
  });

  it("an unknown switch is never guessed: ⚪ Unknown with 🔄 Refresh", () => {
    const { text, button } = rowOf(
      switchRow(1, { lock: { phase: "synced", buttonsDisabled: false } }),
    );
    expect(text).toBe("🔌 **Switch 1** · ⚪ Unknown");
    expect([button.emoji?.name, button.label, button.custom_id]).toEqual([
      "🔄",
      "Refresh",
      id("refresh"),
    ]);
  });

  it("a pending click shows what was asked for, and a disabled ⏳ Waiting…", () => {
    const { text, button } = rowOf(
      switchRow(1, {
        lock: { phase: "pending", value: false, requested: true, buttonsDisabled: true },
      }),
    );
    expect(text).toBe("🔌 **Switch 1** · ⏳ Switching on…");
    expect([button.label, button.disabled]).toEqual(["Waiting…", true]);
  });

  it("shows the auto-revert under the switch", () => {
    const { text } = rowOf(
      switchRow(1, {
        lock: { phase: "synced", value: true, buttonsDisabled: false },
        autoAction: "off",
        autoDelaySeconds: 30,
      }),
    );
    expect(text).toBe("🔌 **Switch 1** · 🟢 On\n-# auto-off after 30s");
  });

  it("reconnecting keeps the state and disables the button", () => {
    const { text, button } = rowOf(
      switchRow(1, { lock: { phase: "synced", value: true, buttonsDisabled: false } }),
      "reconnecting",
    );
    expect(text).toBe("🔌 **Switch 1** · 🟢 On");
    expect(button.disabled).toBe(true);
  });

  it("offline says last reported and disables the button", () => {
    const { text, button } = rowOf(
      switchRow(1, { lock: { phase: "synced", value: false, buttonsDisabled: false } }),
      "offline",
    );
    expect(text).toBe("🔌 **Switch 1** · last reported 🔴 Off");
    expect(button.disabled).toBe(true);
  });

  it("escapes markdown in a name so it cannot break the row", () => {
    const { text } = rowOf(switchRow(1, { label: "a*b_c" }));
    expect(text).toBe("🔌 **a\\*b\\_c** · 🔴 Off");
  });
});

describe("layoutServer: server, alarms, storage and cameras", () => {
  it("offline: red accent, last seen, no team, and every action disabled", () => {
    const messages = layoutServer(
      baseState({
        status: "offline",
        lastSeenAt: 1_700_000_000_000,
        team: bigTeam(2, "Alice"),
        switches: [switchRow(1)],
        monitors: [monitorRow(1)],
        cameras: [cameraRow(1)],
      }),
    );
    expect(texts(messages[0])).toEqual([
      "### US East Facepunch Verified 1\n🔴 Offline · last seen <t:1700000000:R>",
    ]);
    for (const m of messages) {
      expect(container(m).accent_color).toBe(0xf23f43);
      for (const b of buttons(m)) {
        // ⚙ Settings stays usable: an offline server may be one to remove.
        if (b.label === "Settings") expect(b.disabled).toBe(false);
        else expect(b.disabled).toBe(true);
      }
    }
  });

  it("reconnecting: yellow accent, the last known numbers and team, Refresh disabled", () => {
    const [server] = layoutServer(baseState({ status: "reconnecting", team: bigTeam(1, "Alice") }));
    expect(texts(server)).toEqual([
      "### US East Facepunch Verified 1\n🟡 Reconnecting… · 1/10 players",
      "**Team · 1 of 1 online**\n🟢 Alice 0 👑",
    ]);
    expect(container(server).accent_color).toBe(0xf0b232);
    expect(buttons(server)[0].disabled).toBe(true);
  });

  it("a manual refresh shows ⏳ Refreshing… and then the game clock", () => {
    const [busy] = layoutServer(baseState({ refreshing: true }));
    expect([buttons(busy)[0].label, buttons(busy)[0].disabled]).toEqual(["Refreshing…", true]);
    const [done] = layoutServer(baseState({ timeLabel: "12:30" }));
    expect(texts(done)[0]).toContain("1/10 players · 🕑 12:30");
  });

  it("a failed status read says why", () => {
    const [server] = layoutServer(baseState({ info: undefined, statusNote: "⚠️ Couldn't" }));
    expect(texts(server)[0]).toBe("### US East Facepunch Verified 1\n🟢 Online · ⚠️ Couldn't");
  });

  it("the team list marks the leader and the connected account", () => {
    const [server] = layoutServer(baseState({ team: bigTeam(2, "p"), connectedSteamId: "2" }));
    expect(texts(server)[1]).toBe("**Team · 1 of 2 online**\n🟢 p 0 👑\n-# ⚪ p 1 🔗");
  });

  it("shows the queue only while someone waits in it, in plain words", () => {
    const line = (queuedPlayers: number) =>
      texts(
        layoutServer(
          baseState({
            info: { players: 350, maxPlayers: 350, queuedPlayers } as ServerLayoutState["info"],
          }),
        )[0],
      )[0];
    expect(line(0)).toBe("### US East Facepunch Verified 1\n🟢 Online · 350/350 players");
    expect(line(12)).toBe(
      "### US East Facepunch Verified 1\n🟢 Online · 350/350 players · 12 in queue",
    );
  });

  it("says when the server wiped, live or last known, never while offline", () => {
    const info = {
      players: 93,
      maxPlayers: 350,
      queuedPlayers: 4,
      wipeTime: 1_700_000_000,
    } as ServerLayoutState["info"];
    const line = (status: ServerLayoutState["status"]) =>
      texts(layoutServer(baseState({ status, info, lastSeenAt: 1_700_000_500_000 }))[0])[0];
    expect(line("connected")).toBe(
      "### US East Facepunch Verified 1\n🟢 Online · 93/350 players · 4 in queue · wiped <t:1700000000:R>",
    );
    expect(line("reconnecting")).toBe(
      "### US East Facepunch Verified 1\n🟡 Reconnecting… · 93/350 players · 4 in queue · wiped <t:1700000000:R>",
    );
    expect(line("offline")).toBe(
      "### US East Facepunch Verified 1\n🔴 Offline · last seen <t:1700000500:R>",
    );
    // A server that reports no wipe time says nothing about it.
    const unwiped = layoutServer(baseState({ info: { ...info!, wipeTime: 0 } }))[0];
    expect(texts(unwiped)[0]).not.toContain("wiped");
  });
});

describe("layoutServer: the Server message's team list", () => {
  const member = (steamId: string, name: string, isOnline: boolean): TeamInfo["members"][0] => ({
    steamId,
    name,
    x: 0,
    y: 0,
    isOnline,
    spawnTime: 0,
    isAlive: true,
    deathTime: 0,
  });
  const teamText = (team: TeamInfo, connectedSteamId?: string): string =>
    texts(layoutServer(baseState({ team, connectedSteamId }))[0])[1]!;

  it("puts one member on each line, online first, offline in subtext, each in server order", () => {
    const team: TeamInfo = {
      leaderSteamId: "3",
      members: [
        member("1", "Sam", false),
        member("2", "Alice", true),
        member("3", "Max", false),
        member("4", "Bob", true),
      ],
    };
    expect(teamText(team, "1")).toBe(
      ["**Team · 2 of 4 online**", "🟢 Alice", "🟢 Bob", "-# ⚪ Sam 🔗", "-# ⚪ Max 👑"].join("\n"),
    );
  });

  it("marks a team of one, and a player with no team gets 🔗 but no crown", () => {
    const solo = { leaderSteamId: "7", members: [member("7", "Alice", true)] };
    expect(teamText(solo, "7")).toBe("**Team · 1 of 1 online**\n🟢 Alice 👑 🔗");
    // With no team the server names no leader (id 0): nobody is crowned.
    const none = { leaderSteamId: "0", members: [member("7", "Alice", true)] };
    expect(teamText(none, "7")).toBe("**Team · 1 of 1 online**\n🟢 Alice 🔗");
  });

  it("caps the list at ten members, cutting offline members first", () => {
    const team: TeamInfo = {
      leaderSteamId: "0",
      members: [
        ...range(8).map((i) => member(`off${i}`, `off ${i}`, false)),
        ...range(4).map((i) => member(`on${i}`, `on ${i}`, true)),
      ],
    };
    const lines = teamText(team).split("\n");
    expect(lines[0]).toBe("**Team · 4 of 12 online**");
    expect(lines.slice(1, 5)).toEqual(["🟢 on 0", "🟢 on 1", "🟢 on 2", "🟢 on 3"]);
    expect(lines.slice(1, -1)).toHaveLength(10);
    expect(lines.at(-1)).toBe("-# +2 more offline");
  });

  it("says only how many more when online members had to be cut too", () => {
    const team: TeamInfo = {
      leaderSteamId: "0",
      members: range(13).map((i) => member(String(i), `on ${i}`, i < 12)),
    };
    const lines = teamText(team).split("\n");
    expect(lines[0]).toBe("**Team · 12 of 13 online**");
    expect(lines.slice(1, -1).every((l) => l.startsWith("🟢 "))).toBe(true);
    expect(lines.at(-1)).toBe("-# +3 more");
  });

  it("starts every line with its dot, so no name becomes a heading or a list item", () => {
    const team: TeamInfo = {
      leaderSteamId: "0",
      members: [member("1", "# Big", true), member("2", "- x", false), member("3", "**b**", true)],
    };
    const lines = teamText(team).split("\n").slice(1);
    expect(lines.every((l) => l.startsWith("🟢 ") || l.startsWith("-# ⚪ "))).toBe(true);
    expect(lines).toContain("🟢 \\*\\*b\\*\\*");
  });

  it("divides the status from the team, and has no divider without a team", () => {
    const types = (m: PanelMessage) => (container(m).components ?? []).map((n) => n.type);
    // Text, separator, team, then the action row.
    expect(types(layoutServer(baseState({ team: bigTeam(2, "p") }))[0])).toEqual([10, 14, 10, 1]);
    expect(types(layoutServer(baseState())[0])).toEqual([10, 1]);
    const offline = layoutServer(baseState({ status: "offline", team: bigTeam(2, "p") }))[0];
    expect(types(offline)).toEqual([10, 1]);
  });

  it("puts Refresh and Settings together on one row at the bottom", () => {
    const [server] = layoutServer(baseState({ team: bigTeam(2, "p") }));
    const row = container(server).components!.at(-1)!;
    expect(row.type).toBe(1);
    expect(row.components!.map((b) => b.label)).toEqual(["Refresh", "Settings"]);
    expectWithinBudget([server]);
  });

  it("a firing alarm turns its line and its message red", () => {
    const [, alarms] = layoutServer(
      baseState({ alarms: [alarmRow(1, { firing: true, paging: true }), alarmRow(2)] }),
    );
    expect(texts(alarms).slice(1)).toEqual([
      "🚨 **Alarm 1** · **firing** · paging on",
      "🔔 **Alarm 2** · quiet · paging off",
    ]);
    expect(container(alarms).accent_color).toBe(0xf23f43);
    const [, quiet] = layoutServer(baseState({ alarms: [alarmRow(1)] }));
    expect(container(quiet).accent_color).toBe(0x5865f2);
  });

  it("an alarm's state is unknown, in words, while its server is not connected", () => {
    for (const status of ["reconnecting", "offline"] as const) {
      const [, alarms] = layoutServer(
        baseState({ status, alarms: [alarmRow(1, { firing: true, paging: true })] }),
      );
      expect(texts(alarms).slice(1)).toEqual(["🔔 **Alarm 1** · state unknown · paging on"]);
    }
    // A firing alarm last heard before the drop does not turn the message red.
    const [, reconnecting] = layoutServer(
      baseState({ status: "reconnecting", alarms: [alarmRow(1, { firing: true })] }),
    );
    expect(container(reconnecting).accent_color).toBe(0xf0b232);
  });

  it("a storage row shows slots, upkeep, watch and a short item summary, with 🔍 Contents", () => {
    const info = {
      ...monitor([
        [-151838493, 2900],
        [69511070, 100],
      ]),
      protectionExpiry: 1_700_000_000,
    };
    const [, storage] = layoutServer(
      baseState({ monitors: [monitorRow(1, { info, watch: true })] }),
    );
    expect(texts(storage)[1]).toBe(
      "📦 **Box 1** · 2/24 slots · 🛡️ upkeep ends <t:1700000000:R> · 👁 watching\n-# Wood ×2,900 · Metal Fragments ×100",
    );
    expect(buttons(storage).map((b) => [b.label, b.custom_id])).toEqual([
      [
        "Contents",
        buildCustomId({ domain: "monitor", action: "contents", server: "srv", entity: "mo1" }),
      ],
    ]);
  });

  it("a tool cupboard whose upkeep is spent shows it is decaying", () => {
    const info = { ...monitor([]), hasProtection: true, protectionExpiry: 0 };
    const [, storage] = layoutServer(baseState({ monitors: [monitorRow(1, { info })] }));
    expect(texts(storage)[1]).toBe(
      "📦 **Box 1** · 0/24 slots · ⚠️ **no upkeep: decaying**\n-# Empty",
    );
    const contents = JSON.stringify(
      toPanelPayload(buildMonitorContentsPanel({ label: "TC", info })),
    );
    expect(contents).toContain("⚠️ Upkeep: none left, the base is decaying");
  });

  it("a monitor not read yet says so instead of claiming it is empty", () => {
    const [, storage] = layoutServer(baseState({ monitors: [monitorRow(1)] }));
    expect(texts(storage)[1]).toBe("📦 **Box 1** · contents unknown");
  });

  it("a camera row offers 📷 Capture", () => {
    const [, cameras] = layoutServer(baseState({ cameras: [cameraRow(1)] }));
    expect(texts(cameras)).toEqual(["### 📷 Cameras", "📷 **Cam 1**"]);
    expect(buttons(cameras).map((b) => b.custom_id)).toEqual([
      buildCustomId({ domain: "camera", action: "capture", server: "srv", entity: "ca1" }),
    ]);
  });
});

describe("layoutServer: budget (≤ 40 components, ≤ 4,000 characters)", () => {
  it("fits 11 switches on one page, and pages the 12th", () => {
    const eleven = layoutServer(baseState({ switches: range(11).map((i) => switchRow(i)) }));
    expect(eleven.map((m) => m.kind)).toEqual(["server", "switches"]);
    expect(texts(eleven[1])[0]).toBe("### 🔌 Switches");
    expectWithinBudget(eleven);

    const twelve = layoutServer(baseState({ switches: range(12).map((i) => switchRow(i)) }));
    expect(twelve.filter((m) => m.kind === "switches").map((m) => texts(m)[0])).toEqual([
      "### 🔌 Switches 1/2",
      "### 🔌 Switches 2/2",
    ]);
    expect(selects(twelve[2])[0].options!.map((o) => o.value)).toEqual(["sw11", NEW_GROUP_OPTION]);
    expectWithinBudget(twelve);
  });

  it("with a banner, a page holds 10 switches", () => {
    const messages = layoutServer(baseState({ switches: range(11).map((i) => switchRow(i)) }), {
      bannerUrl: "https://example.com/banner.png",
    });
    expect(messages.filter((m) => m.kind === "switches").map((m) => m.pages)).toEqual([2, 2]);
    expect(nodes(messages[1]).filter((n) => n.type === 12)).toHaveLength(1);
    expectWithinBudget(messages);
  });

  it("30 switches with very long names, auto-revert and every state fit three pages", () => {
    const states: SwitchRowState["lock"][] = [
      { phase: "synced", value: true, buttonsDisabled: false },
      { phase: "synced", value: false, buttonsDisabled: false },
      { phase: "synced", buttonsDisabled: false },
      { phase: "pending", value: true, requested: false, buttonsDisabled: true },
    ];
    for (const status of ["connected", "reconnecting", "offline"] as const) {
      const messages = layoutServer(
        baseState({
          status,
          name: LONG_NAME.repeat(4),
          team: bigTeam(40, LONG_NAME),
          switches: range(30).map((i) =>
            switchRow(i, {
              label: `${LONG_NAME} ${i}`,
              lock: states[i % states.length],
              autoAction: i % 2 ? "on" : "off",
              autoDelaySeconds: 86_400,
            }),
          ),
        }),
        { bannerUrl: "https://example.com/banner.png" },
      );
      expect(messages.filter((m) => m.kind === "switches")).toHaveLength(3);
      expectWithinBudget(messages);
    }
  });

  it("long names are trimmed with an ellipsis, never cut mid-emoji", () => {
    const [, switches] = layoutServer(
      baseState({ switches: [switchRow(1, { label: LONG_NAME })] }),
    );
    const row = texts(switches)[1];
    expect(row).toMatch(/…\*\* · /);
    expect(row).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    expect(trimText("🔌🔌🔌", 3)).toBe("🔌…");
    expect(trimText("🔌🔌🔌", 4)).toBe("🔌…");
  });

  it("60 firing alarms with long names page by 25", () => {
    const messages = layoutServer(
      baseState({
        alarms: range(60).map((i) =>
          alarmRow(i, { label: `${LONG_NAME} ${i}`, firing: true, paging: true }),
        ),
      }),
    );
    expect(
      messages.filter((m) => m.kind === "alarms").map((m) => selects(m)[0].options!.length),
    ).toEqual([25, 25, 10]);
    expectWithinBudget(messages);
  });

  it("30 full storage monitors with long names fit, trimming the item lists", () => {
    const info: EntityInfo = {
      entityId: 1,
      type: "storageMonitor",
      capacity: 48,
      items: HEAVY_ITEMS,
      protectionExpiry: 1_700_000_000,
    };
    const messages = layoutServer(
      baseState({
        monitors: range(30).map((i) =>
          monitorRow(i, { label: `${LONG_NAME} ${i}`, info, watch: true }),
        ),
      }),
      { bannerUrl: "https://example.com/banner.png" },
    );
    expect(messages.filter((m) => m.kind === "storage")).toHaveLength(3);
    expectWithinBudget(messages);
    // Still says what is inside, as far as it fits.
    expect(texts(messages[1])[1]).toContain("+");
  });

  it("30 cameras with long names fit three pages", () => {
    const messages = layoutServer(
      baseState({ cameras: range(30).map((i) => cameraRow(i, { label: `${LONG_NAME} ${i}` })) }),
    );
    expect(messages.filter((m) => m.kind === "cameras")).toHaveLength(3);
    expectWithinBudget(messages);
  });

  it("a huge team is cut to fit, saying how many more", () => {
    const [server] = layoutServer(baseState({ team: bigTeam(500, LONG_NAME) }));
    expect(texts(server)[1]).toMatch(/\+\d+ more$/);
    expectWithinBudget([server]);
  });

  it("keeps the push line when the team is cut to the least detail, and counts it", () => {
    const push: PushHealth = { level: "rejected", since: 1_700_000_000_000 };
    const [server] = layoutServer(
      baseState({ name: LONG_NAME, team: bigTeam(500, LONG_NAME), push }),
    );
    expect(texts(server)[1]).toContain("Push notifications stopped");
    expect(texts(server)[2]).toMatch(/\+\d+ more$/);
    expectWithinBudget([server]);
  });
});

// ── push notifications ───────────────────────────────────────────────────────

describe("layoutServer: server names on the headings, only when several servers are held", () => {
  const everyType = {
    switches: [switchRow(1)],
    alarms: [alarmRow(1)],
    monitors: [monitorRow(1)],
    cameras: [cameraRow(1)],
  };
  const headings = (messages: PanelMessage[]): string[] => messages.map((m) => texts(m)[0]!);

  it("with one server, every heading reads as it always has", () => {
    expect(headings(layoutServer(baseState(everyType)))).toEqual([
      "### US East Facepunch Verified 1\n🟢 Online · 1/10 players",
      "### 🔌 Switches",
      "### 🔔 Alarms",
      "### 📦 Storage",
      "### 📷 Cameras",
    ]);
  });

  it("with two or more, each device-type heading names its server, after the page", () => {
    expect(headings(layoutServer(baseState({ ...everyType, nameHeadings: true })))).toEqual([
      // The Server message names it already.
      "### US East Facepunch Verified 1\n🟢 Online · 1/10 players",
      "### 🔌 Switches · US East Facepunch Verified 1",
      "### 🔔 Alarms · US East Facepunch Verified 1",
      "### 📦 Storage · US East Facepunch Verified 1",
      "### 📷 Cameras · US East Facepunch Verified 1",
    ]);
    const paged = layoutServer(
      baseState({ nameHeadings: true, switches: range(12).map((i) => switchRow(i)) }),
    );
    expect(paged.filter((m) => m.kind === "switches").map((m) => texts(m)[0])).toEqual([
      "### 🔌 Switches 1/2 · US East Facepunch Verified 1",
      "### 🔌 Switches 2/2 · US East Facepunch Verified 1",
    ]);
  });

  it("escapes and trims the name, and the heaviest pages still fit", () => {
    const info: EntityInfo = {
      entityId: 1,
      type: "storageMonitor",
      capacity: 48,
      items: HEAVY_ITEMS,
      protectionExpiry: 1_700_000_000,
    };
    const messages = layoutServer(
      baseState({
        nameHeadings: true,
        name: LONG_NAME.repeat(4),
        switches: range(30).map((i) => switchRow(i, { label: `${LONG_NAME} ${i}` })),
        alarms: range(60).map((i) =>
          alarmRow(i, { label: `${LONG_NAME} ${i}`, firing: true, paging: true }),
        ),
        monitors: range(30).map((i) =>
          monitorRow(i, { label: `${LONG_NAME} ${i}`, info, watch: true }),
        ),
        cameras: range(30).map((i) => cameraRow(i, { label: `${LONG_NAME} ${i}` })),
      }),
      { bannerUrl: "https://example.com/banner.png" },
    );
    const switches = texts(messages.find((m) => m.kind === "switches")!)[0]!;
    expect(switches.startsWith("### 🔌 Switches 1/3 · \\*\\*Very\\* \\_long\\_ name")).toBe(true);
    expect(switches).toMatch(/…$/);
    expect(switches.length).toBeLessThan(140);
    expectWithinBudget(messages);
  });
});

describe("a server's settings and its removal", () => {
  it("the Server message has a grey ⚙ Settings button, enabled whatever the connection", () => {
    for (const status of ["connected", "reconnecting", "offline"] as const) {
      const [server] = layoutServer(baseState({ status }));
      const settings = buttons(server).find((b) => b.label === "Settings")!;
      expect(settings.custom_id).toBe(
        buildCustomId({ domain: "server", action: "settings", server: "srv" }),
      );
      expect(settings.disabled).toBe(false);
      expect((settings as { style?: number }).style).toBe(2);
      expectWithinBudget([server]);
    }
  });

  it("the settings offer Remove this server, saying what stops", () => {
    const panel = toPanelPayload(
      buildServerSettingsPanel({ serverHandle: "srv", name: "Old *Wipe*", alarms: 2 }),
    );
    const json = JSON.stringify(panel);
    expect(json).toContain("Old \\\\*Wipe\\\\*");
    expect(json).toContain("stops watching its 2 alarms and deletes its panels");
    expect(json).toContain("Remove this server");
    expect(json).toContain("Remove a server you've left");
    expect(json).not.toContain("Forget");
    expect(json).toContain(
      buildCustomId({ domain: "server", action: "remove-ask", server: "srv" }),
    );
    expect(json).toContain('"style":4');
  });

  it("the confirmation names what goes", () => {
    const two = JSON.stringify(
      toPanelPayload(
        buildServerRemoveConfirmPanel({ serverHandle: "srv", name: "Old", alarms: 2 }),
      ),
    );
    expect(two).toContain(
      "**Remove Old?** Its panels are deleted and its 2 alarms are no longer watched.",
    );
    for (const action of ["remove-confirm", "remove-cancel"]) {
      expect(two).toContain(`"${buildCustomId({ domain: "server", action, server: "srv" })}"`);
    }

    const none = JSON.stringify(
      toPanelPayload(
        buildServerRemoveConfirmPanel({ serverHandle: "srv", name: "Old", alarms: 0 }),
      ),
    );
    expect(none).toContain("**Remove Old?** Its panels are deleted. You can pair it again");
    const one = JSON.stringify(
      toPanelPayload(
        buildServerRemoveConfirmPanel({ serverHandle: "srv", name: "Old", alarms: 1 }),
      ),
    );
    expect(one).toContain("and its alarm is no longer watched");
  });
});

describe("the Server message's push line", () => {
  const SINCE = 1_700_000_000_000;
  const lost = (status: ServerLayoutState["status"]) =>
    texts(
      layoutServer(
        baseState({
          status,
          team: bigTeam(1, "Alice"),
          push: { level: "unreachable", since: SINCE },
        }),
      )[0],
    );

  it("sits between the status and the team list, as -# subtext with ⚠️ and a relative time", () => {
    expect(lost("connected")).toEqual([
      "### US East Facepunch Verified 1\n🟢 Online · 1/10 players",
      "-# ⚠️ Push notifications lost <t:1700000000:R> · new pairings, death notices and the alarm backup are paused · switches and alarms still work",
      "**Team · 1 of 1 online**\n🟢 Alice 0 👑",
    ]);
  });

  it("drops what still works while the server itself is reconnecting or offline", () => {
    const line =
      "-# ⚠️ Push notifications lost <t:1700000000:R> · new pairings, death notices and the alarm backup are paused";
    expect(lost("reconnecting")[1]).toBe(line);
    expect(lost("offline")[1]).toBe(line);
  });

  it("says Google not responding the same way as can't reach Google", () => {
    expect(pushPanelLine({ level: "googleErrors", since: SINCE }, "connected")).toBe(
      pushPanelLine({ level: "unreachable", since: SINCE }, "connected"),
    );
  });

  it("says who must act when Google rejects the registration, and that switches and alarms still work", () => {
    const stopped =
      "-# ⚠️ Push notifications stopped: rejected by Google <t:1700000000:R> · new pairings, death notices and the alarm backup are paused until an admin fixes it on the PC running Conduit";
    const health: PushHealth = {
      level: "rejected",
      since: SINCE,
      needsAction: { cause: "google" },
    };
    expect(pushPanelLine(health, "connected")).toBe(`${stopped} · switches and alarms still work`);
    // Not claimed while the server itself is down.
    expect(pushPanelLine(health, "reconnecting")).toBe(stopped);
    expect(pushPanelLine(health, "offline")).toBe(stopped);
  });

  it.each<PushHealth>([
    { level: "listening" },
    { level: "connecting", since: SINCE },
    { level: "recovering", since: SINCE },
    { level: "stopped" },
  ])("shows nothing while $level", (push) => {
    expect(pushPanelLine(push, "connected")).toBeUndefined();
    const [server] = layoutServer(baseState({ push, team: bigTeam(1, "Alice") }));
    expect(texts(server)).toHaveLength(2);
  });

  it("leaves the accent colour to the server's connection", () => {
    const [server] = layoutServer(baseState({ push: { level: "rejected", since: SINCE } }));
    expect(container(server).accent_color).toBe(0x5865f2);
  });
});

describe("pushStatusText", () => {
  it.each<[PushHealth, string]>([
    [{ level: "listening" }, "listening ✓"],
    [{ level: "connecting", since: 1 }, "connecting…"],
    [{ level: "unreachable", since: 1 }, "can't reach Google · retrying"],
    [{ level: "googleErrors", since: 1 }, "Google not responding · retrying"],
    [{ level: "recovering", since: 1 }, "rejected by Google · re-registering"],
    [{ level: "stopped" }, "stopped"],
  ])("%j reads %s", (health, text) => {
    expect(pushStatusText(health)).toBe(text);
  });

  it("says what fixes a rejection, by its cause", () => {
    const rejected = (cause: "steam" | "google" | "ourBug"): string =>
      pushStatusText({ level: "rejected", since: 1, needsAction: { cause } });
    expect(rejected("steam")).toMatch(/^rejected by Google · sign in with Steam again/);
    expect(rejected("google")).toMatch(
      /^rejected by Google · retrying daily, or choose Retry push notifications now/,
    );
    expect(rejected("ourBug")).toBe(rejected("google"));
  });
});

// ── switch groups ────────────────────────────────────────────────────────────

const ON: SwitchRowState["lock"] = { phase: "synced", value: true, buttonsDisabled: false };
const OFF: SwitchRowState["lock"] = { phase: "synced", value: false, buttonsDisabled: false };
const UNKNOWN: SwitchRowState["lock"] = { phase: "synced", buttonsDisabled: false };
const pendingTo = (requested: boolean): SwitchRowState["lock"] => ({
  phase: "pending",
  value: !requested,
  requested,
  buttonsDisabled: true,
});

/** A group row whose members hold these locks (member n of group i is `g{i}m{n}`). */
function groupRow(
  i: number,
  locks: SwitchRowState["lock"][],
  overrides: Partial<SwitchGroupRowState> = {},
): SwitchGroupRowState {
  return {
    kind: "group",
    groupHandle: `gr${i}`,
    label: `Group ${i}`,
    members: locks.map((lock, n) => ({ entityHandle: `g${i}m${n}`, label: `Member ${n}`, lock })),
    ...overrides,
  };
}

/** A group of ten members in every state, with a long name. */
const fullGroup = (i: number): SwitchGroupRowState =>
  groupRow(
    i,
    range(10).map((n) => [ON, OFF, UNKNOWN, pendingTo(true)][n % 4]!),
    { label: `${LONG_NAME} ${i}` },
  );

describe("switchGroupState: only confirmed states count", () => {
  it("is On or Off only when every member is confirmed so", () => {
    expect(switchGroupState([ON, ON, ON])).toEqual({ kind: "on" });
    expect(switchGroupState([OFF, OFF])).toEqual({ kind: "off" });
  });

  it("is mixed when every member is confirmed but they differ", () => {
    expect(switchGroupState([ON, OFF, ON])).toEqual({ kind: "mixed", on: 2, total: 3 });
  });

  it("is unknown when any member is unknown, whatever the others say", () => {
    expect(switchGroupState([ON, ON, UNKNOWN])).toEqual({ kind: "unknown" });
    expect(switchGroupState([])).toEqual({ kind: "unknown" });
  });

  it("is pending while any member's click is in flight, naming one shared target", () => {
    expect(switchGroupState([pendingTo(true), ON, UNKNOWN])).toEqual({
      kind: "pending",
      requested: true,
    });
    expect(switchGroupState([pendingTo(true), pendingTo(false)])).toEqual({ kind: "pending" });
  });
});

describe("layoutServer: switch group rows", () => {
  const rowOf = (row: SwitchGroupRowState, status: ServerLayoutState["status"] = "connected") => {
    const switches = layoutServer(baseState({ status, switches: [row] }))[1];
    return { text: texts(switches)[1], button: buttons(switches)[0] };
  };
  const id = (action: string) =>
    buildCustomId({ domain: "group", action, server: "srv", entity: "gr1" });

  it("confirmed On: the name, member count and ❌ Turn off with an explicit off target", () => {
    const { text, button } = rowOf(groupRow(1, [ON, ON, ON]));
    expect(text).toBe("🔌 **Group 1** (3) · 🟢 On");
    expect([button.emoji?.name, button.label, button.custom_id, button.disabled]).toEqual([
      "❌",
      "Turn off",
      id("off"),
      false,
    ]);
  });

  it("confirmed Off offers ✅ Turn on", () => {
    const { text, button } = rowOf(groupRow(1, [OFF, OFF]));
    expect(text).toBe("🔌 **Group 1** (2) · 🔴 Off");
    expect([button.emoji?.name, button.label, button.custom_id]).toEqual([
      "✅",
      "Turn on",
      id("on"),
    ]);
  });

  it("mixed shows how many are on and offers ✅ Turn on", () => {
    const { text, button } = rowOf(groupRow(1, [ON, OFF, ON]));
    expect(text).toBe("🔌 **Group 1** (3) · 🟡 2/3 on");
    expect([button.label, button.custom_id]).toEqual(["Turn on", id("on")]);
  });

  it("any unknown member makes it ⚪ Unknown with 🔄 Refresh, never a guess", () => {
    const { text, button } = rowOf(groupRow(1, [ON, UNKNOWN]));
    expect(text).toBe("🔌 **Group 1** (2) · ⚪ Unknown");
    expect([button.emoji?.name, button.label, button.custom_id]).toEqual([
      "🔄",
      "Refresh",
      id("refresh"),
    ]);
  });

  it("a pending click shows what was asked for, and a disabled ⏳ Waiting…", () => {
    const { text, button } = rowOf(groupRow(1, [pendingTo(false), ON]));
    expect(text).toBe("🔌 **Group 1** (2) · ⏳ Switching off…");
    expect([button.label, button.custom_id, button.disabled]).toEqual([
      "Waiting…",
      id("off"),
      true,
    ]);
  });

  it("offline says last reported and disables; reconnecting disables", () => {
    const offline = rowOf(groupRow(1, [ON, OFF]), "offline");
    expect(offline.text).toBe("🔌 **Group 1** (2) · last reported 🟡 1/2 on");
    expect(offline.button.disabled).toBe(true);
    expect(rowOf(groupRow(1, [ON]), "reconnecting").button.disabled).toBe(true);
  });

  it("the Manage select lists the group, then its members, then New group…", () => {
    const [, switches] = layoutServer(
      baseState({ switches: [switchRow(1), groupRow(2, [ON, OFF])] }),
    );
    const options = selects(switches)[0].options! as {
      label: string;
      value: string;
      description?: string;
    }[];
    expect(options.map((o) => [o.label, o.value])).toEqual([
      ["Switch 1", "sw1"],
      ["Group 2", "gr2"],
      ["↳ Member 0", "g2m0"],
      ["↳ Member 1", "g2m1"],
      ["New group…", NEW_GROUP_OPTION],
    ]);
    expect(options[1].description).toBe("Group of 2 switches");
    expect(options[2].description).toBe("In Group 2");
  });
});

describe("layoutServer: budget and pagination with switch groups", () => {
  it("a group row costs what a switch row costs: 11 rows a page, the 12th pages", () => {
    const eleven = layoutServer(
      baseState({
        switches: range(11).map((i) =>
          i % 2 ? fullGroup(i) : switchRow(i, { label: `${LONG_NAME} ${i}` }),
        ),
      }),
    );
    expect(eleven.filter((m) => m.kind === "switches")).toHaveLength(1);
    expectWithinBudget(eleven);

    const twelve = layoutServer(baseState({ switches: range(12).map(fullGroup) }));
    expect(twelve.filter((m) => m.kind === "switches").map((m) => m.pages)).toEqual([2, 2]);
    expectWithinBudget(twelve);
  });

  it("lists a group's members in the select only while all 25 options fit", () => {
    // 11 groups of 10: 11 rows and New group leave room for one group's members.
    const [, page] = layoutServer(baseState({ switches: range(11).map(fullGroup) }));
    const values = selects(page)[0].options!.map((o) => o.value);
    expect(values).toHaveLength(11 + 10 + 1);
    expect(values.filter((v) => v.startsWith("g0m"))).toHaveLength(10);
    expect(values.filter((v) => v.startsWith("g1m"))).toHaveLength(0);
    expect(values.at(-1)).toBe(NEW_GROUP_OPTION);
  });

  it("30 rows of groups and switches, in every state and connection, fit three pages", () => {
    for (const status of ["connected", "reconnecting", "offline"] as const) {
      const messages = layoutServer(
        baseState({
          status,
          switches: range(30).map((i) =>
            i % 3 ? fullGroup(i) : switchRow(i, { label: `${LONG_NAME} ${i}`, autoAction: "off" }),
          ),
        }),
        { bannerUrl: "https://example.com/banner.png" },
      );
      expect(messages.filter((m) => m.kind === "switches")).toHaveLength(3);
      expectWithinBudget(messages);
    }
  });
});

describe("switch group panel (ephemeral)", () => {
  const asMessage = (container: ReturnType<typeof buildSwitchGroupPanel>): PanelMessage => {
    const payload = toPanelPayload(container);
    return { kind: "switches", page: 0, pages: 1, payload, budget: measurePayload(payload) };
  };

  it("shows each member's state with its own button, and the group's admin controls", () => {
    const message = asMessage(
      buildSwitchGroupPanel({
        serverHandle: "srv",
        groupHandle: "gr1",
        name: "Turrets",
        status: "connected",
        members: groupRow(1, [ON, UNKNOWN]).members,
      }),
    );
    expect(texts(message)).toEqual([
      "## 🔌 Turrets\n2 switches · ⚪ Unknown",
      "🔌 **Member 0** · 🟢 On",
      "🔌 **Member 1** · ⚪ Unknown",
    ]);
    const member = (action: string, entity: string) =>
      buildCustomId({ domain: "switch", action, server: "srv", entity });
    const group = (action: string) =>
      buildCustomId({ domain: "group", action, server: "srv", entity: "gr1" });
    expect(buttons(message).map((b) => b.custom_id)).toEqual([
      member("off", "g1m0"),
      member("refresh", "g1m1"),
      group("rename"),
      group("members"),
      group("delete"),
    ]);
    expect(selects(message).map((s) => [s.custom_id, s.options!.map((o) => o.value)])).toEqual([
      [group("member"), ["g1m0", "g1m1"]],
    ]);
  });

  it("fits one message with ten members with long names", () => {
    const message = asMessage(
      buildSwitchGroupPanel({
        serverHandle: "srv",
        groupHandle: "gr1",
        name: LONG_NAME,
        status: "offline",
        members: fullGroup(1).members.map((m) => ({
          ...m,
          label: LONG_NAME,
          autoAction: "off" as const,
          autoDelaySeconds: 3600,
        })),
      }),
    );
    expectWithinBudget([message]);
    expect(message.budget.components).toBe(MESSAGE_MAX_COMPONENTS);
    for (const b of buttons(message).slice(0, 10)) expect(b.disabled).toBe(true);
  });
});
