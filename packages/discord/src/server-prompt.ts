/**
 * The prompt a new server's pairing posts in the logging channel.
 *
 * Conduit keeps several servers, and a pairing never removes one by itself:
 * removal is the operator's call. So when a server that was not held before
 * is paired while others are, one plain message (with buttons) names the
 * servers Conduit still watches and offers to remove each. It is posted in
 * the logging channel, never the control channel, so nothing ever sits
 * between two servers' panel groups. It is not persisted and never repeated;
 * ignoring it keeps every server.
 *
 * Pure: the adapter posts what {@link buildServerPrompt} returns, and edits the
 * prompt with {@link withoutServerButton} once a server it names is removed.
 */

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  escapeMarkdown,
  type APIActionRowComponent,
  type APIComponentInMessageActionRow,
} from "discord.js";

import type { PairedEntity } from "@conduit/bot-core";

import { formatTimestamp } from "./audit-log.js";
import { buildCustomId, parseCustomId } from "./customId.js";
import { trimText } from "./panels.js";

/**
 * The most Remove buttons one prompt carries: one action row, which holds
 * five buttons. A prompt naming more servers points to Forget this server
 * for the rest.
 */
export const PROMPT_MAX_BUTTONS = 5;

/** The longest server name the prompt shows. */
const PROMPT_NAME_MAX = 100;

/** Discord's cap on a button label is 80; "Remove " takes 7 of it. */
const BUTTON_NAME_MAX = 73;

/** How many devices of each kind a server has, as the prompt names them. */
export interface DeviceCounts {
  alarms: number;
  switches: number;
  monitors: number;
  cameras: number;
}

/** Count a server's devices by kind. */
export function countDevices(entities: readonly PairedEntity[]): DeviceCounts {
  const counts: DeviceCounts = { alarms: 0, switches: 0, monitors: 0, cameras: 0 };
  for (const entity of entities) {
    switch (entity.entityType) {
      case "alarm":
        counts.alarms++;
        break;
      case "switch":
        counts.switches++;
        break;
      case "storageMonitor":
        counts.monitors++;
        break;
      case "camera":
        counts.cameras++;
        break;
    }
  }
  return counts;
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/**
 * "2 alarms, 5 switches", alarms first (what stops being watched matters
 * most), kinds with none left out; "no devices" for none at all.
 */
export function deviceCountsText(counts: DeviceCounts): string {
  const parts = [
    counts.alarms > 0 ? plural(counts.alarms, "alarm", "alarms") : "",
    counts.switches > 0 ? plural(counts.switches, "switch", "switches") : "",
    counts.monitors > 0 ? plural(counts.monitors, "storage monitor", "storage monitors") : "",
    counts.cameras > 0 ? plural(counts.cameras, "camera", "cameras") : "",
  ].filter(Boolean);
  return parts.length > 0 ? parts.join(", ") : "no devices";
}

/** A server the prompt names: its handle (for the button), name and devices. */
export interface PromptServer {
  handle: string;
  name: string;
  counts: DeviceCounts;
}

/** "A", "A and B", "A, B and C". */
function andList(items: readonly string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
}

function boldName(name: string, max: number): string {
  return `**${escapeMarkdown(trimText(name, max))}**`;
}

/**
 * The prompt: "🔗 Paired with **New**. Conduit is still watching **Old** (2
 * alarms, 5 switches). Remove a server you've left?", with one "Remove Old"
 * button per other server, at most {@link PROMPT_MAX_BUTTONS}. With more, the
 * first ones are named and get a button, and the text points to Forget this
 * server for the rest. `others` is never empty.
 */
export function buildServerPrompt(args: {
  time: Date;
  newName: string;
  others: readonly PromptServer[];
}): { content: string; components: APIActionRowComponent<APIComponentInMessageActionRow>[] } {
  const shown = args.others.slice(0, PROMPT_MAX_BUTTONS);
  const rest = args.others.length - shown.length;
  const watched = shown.map(
    (s) => `${boldName(s.name, PROMPT_NAME_MAX)} (${deviceCountsText(s.counts)})`,
  );
  if (rest > 0) watched.push(plural(rest, "more server", "more servers"));
  const forget =
    rest > 0
      ? " For a server not listed here, use **Forget this server** in its ⚙ Settings on its panel."
      : "";
  const content =
    `${formatTimestamp(args.time)} 🔗 Paired with ${boldName(args.newName, PROMPT_NAME_MAX)}. ` +
    `Conduit is still watching ${andList(watched)}. Remove a server you've left?${forget}`;
  const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
    shown.map((s) =>
      new ButtonBuilder()
        .setCustomId(buildCustomId({ domain: "server", action: "remove", server: s.handle }))
        .setLabel(`Remove ${trimText(s.name, BUTTON_NAME_MAX) || "server"}`)
        .setEmoji("🗑")
        .setStyle(ButtonStyle.Danger),
    ),
  );
  return { content, components: [row.toJSON()] };
}

/**
 * A prompt's components without the Remove button for `serverHandle`, as
 * plain JSON ready to edit the message with (a row left empty goes too, since
 * Discord refuses an empty row). `undefined` when no such button is there, so
 * nothing needs editing. Reads discord.js component objects through their API
 * (`toJSON`) shape, and anything that is not a row of buttons is kept as is.
 */
export function withoutServerButton(
  components: unknown,
  serverHandle: string,
): unknown[] | undefined {
  if (!Array.isArray(components)) return undefined;
  const json = (node: unknown): unknown =>
    node && typeof node === "object" && typeof (node as { toJSON?: unknown }).toJSON === "function"
      ? (node as { toJSON(): unknown }).toJSON()
      : node;
  const isOurs = (node: unknown): boolean => {
    const id = (node as { custom_id?: unknown } | undefined)?.custom_id;
    if (typeof id !== "string") return false;
    const parsed = parseCustomId(id);
    return (
      parsed?.domain === "server" && parsed.action === "remove" && parsed.server === serverHandle
    );
  };
  let removed = false;
  const next: unknown[] = [];
  for (const raw of components) {
    const row = json(raw) as { type?: unknown; components?: unknown } | undefined;
    if (row?.type !== ComponentType.ActionRow || !Array.isArray(row.components)) {
      next.push(row);
      continue;
    }
    const kept = row.components.map(json).filter((c) => !isOurs(c));
    if (kept.length === row.components.length) {
      next.push(row);
      continue;
    }
    removed = true;
    if (kept.length > 0) next.push({ ...row, components: kept });
  }
  return removed ? next : undefined;
}
