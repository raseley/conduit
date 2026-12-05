/**
 * Focused suite for the pure alarm-push rules (`alarms.ts`): lateness, the
 * level and Pushover severity a shown push takes, and the frame record. How
 * bot-core applies them is in `bot-core.test.ts`.
 */

import { describe, expect, it } from "vitest";

import {
  ALARM_FRAME_WINDOW_MS,
  ALARM_PUSH_LATE_MS,
  alarmPushLevel,
  FRAME_RECORD_KEEP_MS,
  FRAME_RECORD_MAX_INTERVALS,
  FrameRecord,
  isLatePush,
  strongestPushoverSeverity,
  type AlarmNotificationLevel,
  type PushoverSeverity,
} from "./index.js";

const T = Date.UTC(2026, 11, 4, 14, 2, 10);

describe("isLatePush", () => {
  it("is late only when sent more than 2 minutes before it arrived", () => {
    expect(isLatePush({ sentAt: T, receivedAt: T + ALARM_PUSH_LATE_MS + 1 })).toBe(true);
    expect(isLatePush({ sentAt: T, receivedAt: T + ALARM_PUSH_LATE_MS })).toBe(false);
  });

  // Real times from the live check: the PC clock ran behind Google's.
  it("a push that reads as sent in the future is fresh", () => {
    expect(isLatePush({ sentAt: 1796237579093, receivedAt: 1796237577934 })).toBe(false);
    expect(isLatePush({ sentAt: 1796271256867, receivedAt: 1796271255209 })).toBe(false);
  });

  it("the live held pushes: 10.7 minutes is late, 37 seconds is not", () => {
    expect(isLatePush({ sentAt: 1796236741231, receivedAt: 1796237383424 })).toBe(true);
    expect(isLatePush({ sentAt: 1796272316814, receivedAt: 1796272354022 })).toBe(false);
  });

  it("a push with no send time is fresh", () => {
    expect(isLatePush({ receivedAt: T })).toBe(false);
  });
});

describe("alarmPushLevel", () => {
  const alarms = (...levels: (AlarmNotificationLevel | undefined)[]) =>
    levels.map((notificationLevel) => ({ notificationLevel }));

  it.each<[string, (AlarmNotificationLevel | undefined)[], AlarmNotificationLevel | undefined]>([
    ["no alarms: Normal", [], undefined],
    ["everyone is lowered to active", ["everyone", "silent"], "active"],
    ["active beats Normal", [undefined, "active"], "active"],
    ["Normal beats silent", ["silent", undefined], undefined],
    ["all silent stays silent", ["silent", "silent"], "silent"],
    ["a single Normal alarm", [undefined], undefined],
  ])("%s", (_label, levels, expected) => {
    expect(alarmPushLevel(alarms(...levels))).toBe(expected);
  });
});

describe("strongestPushoverSeverity", () => {
  const alarms = (...severities: (PushoverSeverity | undefined)[]) =>
    severities.map((pushoverSeverity) => ({ pushoverSeverity }));

  it("takes the strongest set, and none when no alarm has one", () => {
    expect(strongestPushoverSeverity(alarms("low", "high", undefined))).toBe("high");
    expect(strongestPushoverSeverity(alarms(undefined, "medium", "low"))).toBe("medium");
    expect(strongestPushoverSeverity(alarms(undefined, undefined))).toBeUndefined();
    expect(strongestPushoverSeverity([])).toBeUndefined();
  });
});

describe("FrameRecord", () => {
  it("merges frames no more than 30 s apart into one interval", () => {
    const record = new FrameRecord();
    record.add(T);
    record.add(T + 20_000);
    record.add(T + 20_000 + ALARM_FRAME_WINDOW_MS);
    expect(record.snapshot()).toEqual([{ start: T, end: T + 50_000 }]);
  });

  it("starts a new interval after a longer gap", () => {
    const record = new FrameRecord();
    record.add(T);
    record.add(T + ALARM_FRAME_WINDOW_MS + 1);
    expect(record.snapshot()).toEqual([
      { start: T, end: T },
      { start: T + ALARM_FRAME_WINDOW_MS + 1, end: T + ALARM_FRAME_WINDOW_MS + 1 },
    ]);
  });

  it("never spans a moment the server was not watched", () => {
    const record = new FrameRecord();
    record.add(T);
    record.interrupt();
    record.add(T + 5_000);
    expect(record.snapshot()).toEqual([
      { start: T, end: T },
      { start: T + 5_000, end: T + 5_000 },
    ]);
  });

  it("answers whether a frame fell in a window", () => {
    const record = new FrameRecord();
    record.add(T);
    record.add(T + 25_000);
    // Inside the interval: a frame within 30 s of any moment in it.
    expect(record.hasFrameIn(T + 10_000, T + 10_000 + ALARM_FRAME_WINDOW_MS)).toBe(true);
    // Just before it starts.
    expect(record.hasFrameIn(T - ALARM_FRAME_WINDOW_MS, T)).toBe(true);
    // Before and after it.
    expect(record.hasFrameIn(T - 60_000, T - 1)).toBe(false);
    expect(record.hasFrameIn(T + 25_001, T + 60_000)).toBe(false);
    expect(new FrameRecord().hasFrameIn(T, T + ALARM_FRAME_WINDOW_MS)).toBe(false);
  });

  it("keeps 24 hours", () => {
    const record = new FrameRecord();
    record.add(T);
    record.add(T + FRAME_RECORD_KEEP_MS);
    expect(record.snapshot()).toEqual([{ start: T, end: T }, expect.anything()]);
    record.add(T + FRAME_RECORD_KEEP_MS + ALARM_FRAME_WINDOW_MS + 1);
    expect(record.snapshot().map((i) => i.start)).toEqual([
      T + FRAME_RECORD_KEEP_MS,
      T + FRAME_RECORD_KEEP_MS + ALARM_FRAME_WINDOW_MS + 1,
    ]);
  });

  it("keeps at most 1,000 intervals, dropping the oldest", () => {
    const record = new FrameRecord();
    for (let n = 0; n <= FRAME_RECORD_MAX_INTERVALS; n++) {
      record.add(T + n * (ALARM_FRAME_WINDOW_MS + 1));
    }
    const intervals = record.snapshot();
    expect(intervals).toHaveLength(FRAME_RECORD_MAX_INTERVALS);
    expect(intervals[0]?.start).toBe(T + ALARM_FRAME_WINDOW_MS + 1);
  });
});
