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

  it("a watch start opens a new interval at once, even within 30 s of the last frame", () => {
    const record = new FrameRecord();
    record.add(T);
    record.watchStarted(T + 5_000);
    expect(record.snapshot()).toEqual([
      { start: T, end: T },
      { start: T + 5_000, end: T + 5_000 },
    ]);
    expect(record.openSince()).toBe(T + 5_000);
    // Frames while it stays watched grow it; its start stays.
    record.add(T + 25_000);
    expect(record.openSince()).toBe(T + 5_000);
  });

  it("has no open stretch when empty or interrupted", () => {
    const record = new FrameRecord();
    expect(record.openSince()).toBeUndefined();
    record.watchStarted(T);
    record.interrupt();
    expect(record.openSince()).toBeUndefined();
  });

  it("a send time counts as watched only if an interval began 30 s or more before it and was alive at or after it", () => {
    const record = new FrameRecord();
    record.watchStarted(T);
    record.add(T + 25_000);
    record.add(T + 50_000);
    // Began exactly 30 s before, alive after: watched.
    expect(record.watchedAt(T + ALARM_FRAME_WINDOW_MS)).toBe(true);
    // Began 1 ms less than 30 s before: not.
    expect(record.watchedAt(T + ALARM_FRAME_WINDOW_MS - 1)).toBe(false);
    // Sent while it was watched, its last frame at the send time: watched.
    expect(record.watchedAt(T + 50_000)).toBe(true);
    // Sent after its last frame: not (the line may have dropped).
    expect(record.watchedAt(T + 50_001)).toBe(false);
    expect(new FrameRecord().watchedAt(T)).toBe(false);
  });

  it("a send time is judged by one interval: an earlier one does not vouch for a later start", () => {
    const record = new FrameRecord();
    record.watchStarted(T);
    record.add(T + 20_000);
    record.interrupt();
    record.watchStarted(T + 40_000);
    record.add(T + 60_000);
    // The first interval began long enough before but ended before the send;
    // the second was alive after it but began too late.
    expect(record.watchedAt(T + 50_000)).toBe(false);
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
