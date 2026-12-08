import { describe, it, expect } from "vitest";

import { SENSITIVE_KEYS } from "@conduit/fcm";

import { assembleDiagnostics, PushStatusMemory, type DiagnosticsInput } from "./diagnostics.js";

function baseInput(overrides: Partial<DiagnosticsInput> = {}): DiagnosticsInput {
  return {
    appVersion: "2026.11.0",
    platform: { electron: "33.4.11", node: "22.0.0", os: "Windows 10", arch: "x64" },
    status: {
      overall: "idle",
      overallCaption: "Discord: reconnecting…",
      rows: [
        {
          id: "fcm",
          level: "online",
          label: "Push notifications (pairings, death notices & alarm backup)",
          caption: "listening",
        },
        { id: "discord", level: "idle", label: "Discord", caption: "reconnecting…" },
      ],
      tokenCaption: "Steam token renews in 9 days",
    },
    counts: {
      servers: 1,
      entities: 3,
      persistentIds: 12,
      hasCredentials: true,
      hasDiscordToken: true,
    },
    steamTokenExpiresAt: "2026-06-22T00:00:00.000Z",
    dataDirOverridden: false,
    recentLogLines: ['{"level":30,"msg":"started"}'],
    generatedAt: Date.parse("2026-06-13T00:00:00.000Z"),
    ...overrides,
  };
}

describe("assembleDiagnostics", () => {
  it("includes app/platform/health/state sections", () => {
    const out = assembleDiagnostics(baseInput());
    expect(out).toContain("Conduit diagnostics");
    expect(out).toContain("app:       2026.11.0");
    expect(out).toContain("electron 33.4.11");
    expect(out).toContain("overall: idle");
    expect(out).toContain("Push notifications (pairings, death notices & alarm backup)");
    expect(out).toContain("servers:        1");
    expect(out).toContain("credentials:    present");
  });

  // A store that could not be read holds an empty document: its zeros would
  // read as "nothing saved" in a bug report.
  it("says the saved data was not loaded instead of counting an unread store", () => {
    const { counts: _counts, ...withoutCounts } = baseInput({
      status: {
        overall: "down",
        overallCaption: "Saved data: can't decrypt the saved sign-ins",
        rows: [
          {
            id: "savedData",
            level: "down",
            label: "Saved data",
            caption: "can't decrypt the saved sign-ins · Reset configuration to set up again",
          },
        ],
        tokenCaption: "",
      },
    });

    const out = assembleDiagnostics(withoutCounts);

    expect(out).toContain("[down] Saved data — can't decrypt the saved sign-ins");
    expect(out).toContain("saved data:     not loaded (see the Saved data row under health)");
    expect(out).not.toContain("servers:");
    expect(out).not.toContain("credentials:    none");
  });

  it("redacts secret-shaped fragments leaking into log lines", () => {
    const out = assembleDiagnostics(
      baseInput({
        recentLogLines: [
          '{"steamAuthToken":"LEAKED_SECRET","playerToken":"ALSO_LEAKED"}',
          '{"token":"BOT_TOKEN_LEAK"}',
        ],
      }),
    );
    expect(out).not.toContain("LEAKED_SECRET");
    expect(out).not.toContain("ALSO_LEAKED");
    expect(out).not.toContain("BOT_TOKEN_LEAK");
    expect(out).toContain("[REDACTED]");
  });

  it("scrubs every string-valued key in the shared SENSITIVE_KEYS list", () => {
    const out = assembleDiagnostics(
      baseInput({
        recentLogLines: SENSITIVE_KEYS.map((key, i) => `{"${key}":"LEAK_${i}","msg":"kept"}`),
      }),
    );
    expect(out).not.toMatch(/LEAK_\d+/);
    expect(out).toContain('"msg":"kept"');
  });

  it("never prints raw credential material (only counts/flags)", () => {
    const out = assembleDiagnostics(baseInput());
    // No credential values are part of the input; assert flags are used instead.
    expect(out).toContain("discord token:  present");
    expect(out).toContain("steam token expires: 2026-06-22T00:00:00.000Z");
  });

  it("says whether the data folder is the default one", () => {
    expect(assembleDiagnostics(baseInput())).toContain("data folder:    default");
  });

  // A flag, never the folder: its path would show the Windows account's name.
  it("marks a test instance's overridden data folder without naming the folder", () => {
    const out = assembleDiagnostics(baseInput({ dataDirOverridden: true }));
    expect(out).toContain("data folder:    overridden (CONDUIT_DATA_DIR)");
    expect(out).not.toContain("data folder:    default");
  });
});

describe("diagnostics: push", () => {
  it("shows push health, the last failure kind, the last connect time and the port", () => {
    const memory = new PushStatusMemory();
    const connectedAt = Date.parse("2026-06-12T23:00:00.000Z");
    memory.observe({
      generation: 1,
      state: "connected",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
      connectedAt,
      port: 443,
    });
    // Disconnected: fcm drops the port and connect time, and records the failure.
    memory.observe({
      generation: 1,
      state: "connecting",
      consecutiveFailures: 2,
      consecutiveRejections: 0,
      lastFailure: "network",
    });
    // A later login clears the failure in fcm's status; the memory keeps it.
    memory.observe({
      generation: 1,
      state: "connecting",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
    });
    const since = Date.parse("2026-06-12T23:30:00.000Z");
    const out = assembleDiagnostics(
      baseInput({ push: memory.diagnostics({ level: "unreachable", since }) }),
    );
    expect(out).toContain("----- push -----");
    expect(out).toContain("health:         unreachable");
    expect(out).toContain("since:          2026-06-12T23:30:00.000Z");
    expect(out).toContain("last failure:   network");
    expect(out).toContain("last connected: 2026-06-12T23:00:00.000Z");
    expect(out).toContain("port:           443");
  });

  it("says what a rejection needs, and never when nothing connected yet", () => {
    const out = assembleDiagnostics(
      baseInput({
        push: new PushStatusMemory().diagnostics({
          level: "rejected",
          since: 0,
          needsAction: { cause: "steam" },
        }),
      }),
    );
    expect(out).toContain("health:         rejected (needs action: steam)");
    expect(out).toContain("last failure:   none");
    expect(out).toContain("last connected: never");
    expect(out).toContain("port:           unknown");
  });
});
