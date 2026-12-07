import { describe, expect, it } from "vitest";
import { ActionRowBuilder, ButtonBuilder, ButtonStyle } from "discord.js";

import { buildCustomId } from "./customId.js";
import { buildServerPrompt, deviceCountsText, withoutServerButton } from "./server-prompt.js";

const t = new Date(2026, 5, 16, 14, 3, 5);
const remove = (server: string) => buildCustomId({ domain: "server", action: "remove", server });
const none = { alarms: 0, switches: 0, monitors: 0, cameras: 0 };

describe("buildServerPrompt", () => {
  it("names each other server with its devices, and offers a Remove button for each", () => {
    const prompt = buildServerPrompt({
      time: t,
      newName: "New",
      others: [
        { handle: "a", name: "Old", counts: { ...none, alarms: 2, switches: 5 } },
        { handle: "b", name: "Bare", counts: none },
      ],
    });
    expect(prompt.content).toBe(
      "[14:03:05] 🔗 Paired with **New**. Conduit is still watching **Old** (2 alarms, 5 switches) " +
        "and **Bare** (no devices). Remove a server you've left?",
    );
    const [row] = prompt.components;
    expect(
      row!.components.map((b) => [
        (b as { label?: string }).label,
        (b as { custom_id?: string }).custom_id,
      ]),
    ).toEqual([
      ["Remove Old", remove("a")],
      ["Remove Bare", remove("b")],
    ]);
  });

  it("keeps a long name's button label within Discord's 80 characters", () => {
    const prompt = buildServerPrompt({
      time: t,
      newName: "New",
      others: [{ handle: "a", name: "x".repeat(200), counts: none }],
    });
    const label = (prompt.components[0]!.components[0] as { label: string }).label;
    expect(label.length).toBeLessThanOrEqual(80);
    expect(label).toMatch(/^Remove x+…$/);
  });
});

describe("deviceCountsText", () => {
  it("puts alarms first and leaves out kinds with none", () => {
    expect(deviceCountsText({ alarms: 1, switches: 0, monitors: 2, cameras: 1 })).toBe(
      "1 alarm, 2 storage monitors, 1 camera",
    );
    expect(deviceCountsText(none)).toBe("no devices");
  });
});

describe("withoutServerButton", () => {
  const row = (...servers: string[]) =>
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      servers.map((s) =>
        new ButtonBuilder().setCustomId(remove(s)).setLabel(s).setStyle(ButtonStyle.Danger),
      ),
    );

  it("drops one server's button, reading discord.js components through toJSON", () => {
    const next = withoutServerButton([row("a", "b")], "a") as { components: { label: string }[] }[];
    expect(next.map((r) => r.components.map((b) => b.label))).toEqual([["b"]]);
  });

  it("drops a row left empty, and answers undefined when there is nothing to drop", () => {
    expect(withoutServerButton([row("a").toJSON()], "a")).toEqual([]);
    expect(withoutServerButton([row("a").toJSON()], "b")).toBeUndefined();
    expect(withoutServerButton(undefined, "a")).toBeUndefined();
  });
});
