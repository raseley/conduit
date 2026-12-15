import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import pino from "pino";

import { errorForLog } from "@conduit/bot-core";
import { REDACTED, SENSITIVE_KEYS } from "@conduit/fcm";
import { ConnectionError } from "@conduit/rustplus-client";

import { createLogger, LogRing, REDACT_PATHS } from "./logger.js";

/** A pino instance configured like the app logger, writing lines into an array. */
function makeCapturingLogger(): { logger: pino.Logger; lines: string[] } {
  const lines: string[] = [];
  const logger = pino(
    { level: "info", redact: { paths: REDACT_PATHS, censor: REDACTED }, base: undefined },
    { write: (line: string) => void lines.push(line) },
  );
  return { logger, lines };
}

describe("REDACT_PATHS", () => {
  it("is derived from the shared SENSITIVE_KEYS list (top level + one level down)", () => {
    expect(REDACT_PATHS).toHaveLength(SENSITIVE_KEYS.length * 2);
    for (const key of SENSITIVE_KEYS) {
      expect(REDACT_PATHS).toContain(key);
      expect(REDACT_PATHS).toContain(`*.${key}`);
    }
  });

  it("makes pino censor every shared sensitive key, top-level and nested", () => {
    for (const key of SENSITIVE_KEYS) {
      const { logger, lines } = makeCapturingLogger();
      logger.info({ [key]: "TOP_LEAK", payload: { [key]: "NESTED_LEAK", name: "ok" } }, "msg");

      expect(lines, key).toHaveLength(1);
      const line = lines[0]!;
      expect(line, key).not.toContain("TOP_LEAK");
      expect(line, key).not.toContain("NESTED_LEAK");
      const parsed = JSON.parse(line) as Record<string, any>;
      expect(parsed[key], key).toBe(REDACTED);
      expect(parsed.payload[key], key).toBe(REDACTED);
      // Non-sensitive siblings survive.
      expect(parsed.payload.name).toBe("ok");
    }
  });
});

// pino writes `err` its own way (a type from the constructor's name, a stack),
// so what a failure looks like in the log file shows only through the real logger.
describe("createLogger: how a failure is written", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), "conduit-logger-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** The `err` field of the one line the log file holds after logging `err`. */
  async function writtenErr(err: unknown): Promise<Record<string, unknown>> {
    // The logger keeps its file open for the life of the app. Closing it here
    // waits for the line to be written, and lets the folder be deleted.
    const open = vi.spyOn(fs, "open");
    const { logger, logFile } = await createLogger(dir);
    logger.warn({ err: errorForLog(err) }, "failed");
    await (await open.mock.results[0]!.value).close();
    return JSON.parse(await fs.readFile(logFile, "utf8")).err;
  }

  it("writes an expected failure's type, message and code, and no stack", async () => {
    // Every address of the host refused: the reasons are only on the inner errors.
    const refused = ["::1", "127.0.0.1"].map((address) =>
      Object.assign(new Error(`connect ECONNREFUSED ${address}:28082`), { code: "ECONNREFUSED" }),
    );
    const err = await writtenErr(new ConnectionError("", { cause: new AggregateError(refused) }));

    expect(err).toMatchObject({
      type: "ConnectionError",
      message: "connect ECONNREFUSED ::1:28082; connect ECONNREFUSED 127.0.0.1:28082",
      code: "ECONNREFUSED",
    });
    // pino adds an empty stack to anything with a message.
    expect(err.stack || undefined).toBeUndefined();
  });

  it("writes an unexpected error with its stack", async () => {
    const err = await writtenErr(new TypeError("boom"));

    expect(err).toMatchObject({ type: "TypeError", message: "boom" });
    expect(err.stack).toContain("logger.test.ts");
  });
});

describe("LogRing", () => {
  it("keeps only the most recent lines up to its cap", () => {
    const ring = new LogRing(3);
    for (const line of ["a", "b", "c", "d"]) ring.push(line);
    expect(ring.lines()).toEqual(["b", "c", "d"]);
  });

  it("returns a copy so callers can't mutate the buffer", () => {
    const ring = new LogRing();
    ring.push("a");
    ring.lines().push("tampered");
    expect(ring.lines()).toEqual(["a"]);
  });
});
