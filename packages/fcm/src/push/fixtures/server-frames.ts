/**
 * Test support for the connection client: encoders for the frames Google's MCS
 * server sends (the client only decodes them, so `messages.ts` has no
 * encoders), and a reader for the parts of the client's `LoginRequest` the
 * tests check. Field numbers as in `messages.ts` (Chromium's mcs.proto).
 *
 * Every id and payload the tests build with these is MADE UP.
 */

import { encodeFrame } from "../framer.js";
import { MCS_VERSION, McsTag } from "../messages.js";
import { Reader, WireType, Writer } from "../wire.js";

/** The version byte the server sends before its first frame. */
export const SERVER_VERSION_BYTE = Uint8Array.of(MCS_VERSION);

export function loginResponse(
  fields: { heartbeatIntervalMs?: number; error?: { code: number; type?: string } } = {},
): Uint8Array {
  const w = new Writer();
  w.string(1, "made-up-login-id");
  if (fields.error) {
    const { code, type } = fields.error;
    w.message(3, (e) => {
      e.int32(1, code);
      if (type !== undefined) e.string(3, type);
    });
  }
  if (fields.heartbeatIntervalMs !== undefined) {
    const interval = fields.heartbeatIntervalMs;
    w.message(7, (c) => c.int32(3, interval));
  }
  return encodeFrame(McsTag.LoginResponse, w.finish());
}

export interface DataMessageFields {
  persistentId?: string;
  appData?: readonly (readonly [string, string])[];
  /** `sent`, in seconds. */
  sent?: bigint;
  /** `queued`, in seconds. */
  queued?: number;
  rawData?: Uint8Array;
}

export function dataMessage(fields: DataMessageFields = {}): Uint8Array {
  const w = new Writer();
  w.string(3, "000000000000");
  w.string(5, "com.facepunch.rust.companion");
  for (const [key, value] of fields.appData ?? [["body", "{}"]]) {
    w.message(7, (a) => {
      a.string(1, key);
      a.string(2, value);
    });
  }
  if (fields.persistentId !== undefined) w.string(9, fields.persistentId);
  if (fields.sent !== undefined) w.int64(18, fields.sent);
  if (fields.queued !== undefined) w.int32(19, fields.queued);
  if (fields.rawData !== undefined) w.bytes(21, fields.rawData);
  return encodeFrame(McsTag.DataMessageStanza, w.finish());
}

export function heartbeatPing(): Uint8Array {
  return encodeFrame(McsTag.HeartbeatPing, new Uint8Array(0));
}

export function heartbeatAck(): Uint8Array {
  return encodeFrame(McsTag.HeartbeatAck, new Uint8Array(0));
}

export function closeFrame(): Uint8Array {
  return encodeFrame(McsTag.Close, new Uint8Array(0));
}

export function streamError(type: string, text: string): Uint8Array {
  const w = new Writer();
  w.string(1, type);
  w.string(2, text);
  return encodeFrame(McsTag.StreamErrorStanza, w.finish());
}

export function iqStanza(): Uint8Array {
  // An IqStanza's content is never read; any bytes do.
  return encodeFrame(McsTag.IqStanza, Uint8Array.of(0x08, 0x01));
}

export function rawFrame(tag: number, payload: Uint8Array = new Uint8Array(0)): Uint8Array {
  return encodeFrame(tag, payload);
}

/** The `received_persistent_id` list of a `LoginRequest` payload. */
export function loginPersistentIds(payload: Uint8Array): string[] {
  const r = new Reader(payload);
  const ids: string[] = [];
  while (!r.done) {
    const { field, wireType } = r.tag();
    if (field === 10 && wireType === WireType.LengthDelimited) ids.push(r.string());
    else r.skip(wireType);
  }
  return ids;
}

/** Concatenate byte arrays. */
export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}
