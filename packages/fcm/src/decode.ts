/**
 * Pairing/alarm payload decoding.
 *
 * A Rust+ push carries its data as string-valued keys (the stanza's
 * `app_data`, folded into `data`). Its real payload is a JSON string in
 * `data.body` (the envelope with id/name/desc/img/logo/url/type, plus
 * playerId/playerToken on a pairing and entityId/entityType for an entity;
 * servers from before Facepunch's companion socket also sent ip/port). An
 * alarm's own title and message are not in `body`: they sit beside it, as
 * `data.title` and `data.message`, on the `alarm` channel (`data.channelId`).
 * The order of the keys varies from push to push, so nothing here depends on
 * it. This module is the ONLY place that parses a push, and it does so
 * defensively: any malformed payload throws a typed {@link PairingError}
 * rather than crashing the listener, which catches it and keeps the connection
 * alive.
 *
 * Output is one of a few discriminated results so the service can route to the
 * right event without re-inspecting the payload.
 */

import { PairingError } from "./errors.js";
import type {
  AlarmNotification,
  DeathNotification,
  PairingNotification,
  PushTiming,
} from "./types.js";

/** What a payload says, without the timing the service adds from the raw push. */
export type Decoded<T extends PushTiming> = Omit<T, keyof PushTiming>;

/**
 * Discriminated decode result routed to the matching FcmService event.
 * `ignored` is a push the service logs (with its payload's field shapes, never
 * its values) and drops: today only a plugin's alert, see {@link decodePush}.
 */
export type DecodedPush =
  | { kind: "serverPairing"; pairing: Decoded<PairingNotification> }
  | { kind: "entityPairing"; pairing: Decoded<PairingNotification> }
  | { kind: "alarm"; alarm: Decoded<AlarmNotification> }
  | { kind: "death"; death: Decoded<DeathNotification> }
  | { kind: "ignored"; reason: "pluginAlert"; payloadShape: Record<string, string> };

/** The Android notification channel the game server sends its smart alarms on. */
const ALARM_CHANNEL = "alarm";

/** The push's string-valued data (`data`), the object every other field sits in. */
function extractData(notification: unknown): Record<string, unknown> {
  if (!notification || typeof notification !== "object") {
    throw new PairingError("push notification was not an object");
  }
  const note = notification as Record<string, unknown>;
  // Envelope shape: `{ data: { body: "<json string>", … }, … }`. Some
  // transports deliver the data object itself; handle both.
  const data = note.data ?? note;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new PairingError("push notification had no data object");
  }
  return data as Record<string, unknown>;
}

/** Pull the JSON `body` out of a push's data, parsed. */
function extractBody(data: Record<string, unknown>): Record<string, unknown> {
  const rawBody = data.body ?? data;

  if (typeof rawBody === "string") {
    try {
      const parsed = JSON.parse(rawBody) as unknown;
      if (!parsed || typeof parsed !== "object") {
        throw new PairingError("decoded push body was not a JSON object");
      }
      return parsed as Record<string, unknown>;
    } catch (cause) {
      if (cause instanceof PairingError) throw cause;
      throw new PairingError("push body was not valid JSON", { cause });
    }
  }
  if (rawBody && typeof rawBody === "object") {
    return rawBody as Record<string, unknown>;
  }
  throw new PairingError("push notification had no decodable body");
}

/** Describe a value's shape without revealing it (see {@link PairingError.payloadShape}). */
function shapeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "string") return v.length === 0 ? "empty string" : "string";
  return typeof v;
}

/** Every field of a payload mapped to its value's shape. Values never leave this function. */
export function payloadShape(obj: Record<string, unknown>): Record<string, string> {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, shapeOf(v)]));
}

/** Require a non-empty string field, else raise a typed PairingError. */
function reqStr(obj: Record<string, unknown>, key: string, label: string): string {
  const v = obj[key];
  if (typeof v === "string" && v.length > 0) return v;
  if (typeof v === "number") return String(v);
  const problem = v === undefined ? "missing required field" : `has an unusable (${shapeOf(v)})`;
  throw new PairingError(`pairing payload ${problem} "${label}"`, {
    payloadShape: payloadShape(obj),
  });
}

/** Parse a numeric field that may arrive as a string (e.g. `"28017"`). */
/**
 * A required entity id. The server's ids are 64-bit; Conduit holds them as JS
 * numbers, exact up to 2^53, so anything that is not a non-negative safe
 * integer is rejected rather than rounded onto another device's id. The
 * payload usually carries it as a decimal string.
 */
function reqEntityId(obj: Record<string, unknown>, key: string): number {
  const v = obj[key];
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) return n;
  throw new PairingError(`pairing payload field "${key}" was not a valid entity id`, {
    payloadShape: payloadShape(obj),
  });
}

function optStr(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** A plugin's alert on the alarm channel: dropped, with the shape of what it carried. */
function pluginAlert(payload: Record<string, unknown>): DecodedPush {
  return { kind: "ignored", reason: "pluginAlert", payloadShape: payloadShape(payload) };
}

function optNum(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null || v === "") return undefined;
  const n = typeof v === "string" ? Number(v) : v;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/**
 * Decode a raw push into a typed, routed result. Throws {@link PairingError}
 * for any payload it cannot safely interpret.
 *
 * A push on the alarm channel that is not the game's own smart alarm (its
 * `body` has no `type: "alarm"`, or no usable body at all) is a server plugin's
 * alert sent on the same channel: it is `ignored`, not malformed, since there
 * is nothing wrong with it and nothing Conduit can do with it.
 */
export function decodePush(notification: unknown): DecodedPush {
  const data = extractData(notification);
  const onAlarmChannel = data.channelId === ALARM_CHANNEL;
  let body: Record<string, unknown>;
  try {
    body = extractBody(data);
  } catch (err) {
    if (onAlarmChannel && err instanceof PairingError) return pluginAlert(data);
    throw err;
  }
  const type = typeof body.type === "string" ? body.type : undefined;
  if (onAlarmChannel && type !== "alarm") return pluginAlert(body);

  // Death pushes fire when the operator's player dies. No live capture exists
  // (the game sent none for a self-inflicted or animal death), so this reads
  // the fields defensively from `body`.
  if (type === "death") {
    const targetName =
      typeof body.targetName === "string" && body.targetName.length > 0
        ? body.targetName
        : undefined;
    const message =
      typeof body.message === "string" && body.message.length > 0
        ? body.message
        : typeof body.name === "string" && body.name.length > 0
          ? body.name
          : undefined;
    return {
      kind: "death",
      death: {
        name: targetName ?? "A player",
        targetId: typeof body.targetId === "string" ? body.targetId : undefined,
        message,
        serverId:
          typeof body.id === "string"
            ? body.id
            : typeof body.serverId === "string"
              ? body.serverId
              : undefined,
      },
    };
  }

  // A smart alarm. Its title and message are the alarm's own (the game's
  // defaults "Alarm" and "Your base is under attack!" unless renamed in game)
  // and sit beside `body`, not in it; `body` names the server only, never the
  // alarm.
  if (type === "alarm") {
    return {
      kind: "alarm",
      alarm: {
        title: optStr(data, "title") ?? "Alarm",
        message: typeof data.message === "string" ? data.message : "",
        serverId:
          typeof body.id === "string"
            ? body.id
            : typeof body.serverId === "string"
              ? body.serverId
              : undefined,
        playerId: typeof body.playerId === "string" ? body.playerId : undefined,
      },
    };
  }

  if (type !== "server" && type !== "entity") {
    throw new PairingError(`unrecognised pairing payload type: ${type ?? "<missing>"}`);
  }

  const pairing: Decoded<PairingNotification> = {
    type,
    // Absent on current servers (companion socket); kept when a server sends them.
    ip: optStr(body, "ip"),
    port: optNum(body, "port"),
    name: reqStr(body, "name", "name"),
    desc: typeof body.desc === "string" ? body.desc : "",
    id: reqStr(body, "id", "id"),
    playerId: reqStr(body, "playerId", "playerId"),
    playerToken: reqStr(body, "playerToken", "playerToken"),
  };

  if (type === "entity") {
    pairing.entityId = reqEntityId(body, "entityId");
    pairing.entityType = optNum(body, "entityType");
    return { kind: "entityPairing", pairing };
  }

  return { kind: "serverPairing", pairing };
}
