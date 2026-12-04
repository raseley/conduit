import { EventEmitter } from "node:events";

import { describe, it, expect } from "vitest";

import { DesktopApp, relaySleep, runApp } from "./main.js";

/**
 * `main.ts` is Electron glue and cannot be exercised without an Electron binary
 * (a runtime smoke/E2E test of the wizard is a later milestone).
 * This test only asserts that the composition root *imports* cleanly and exposes
 * the expected surface — importing it must NOT boot the app (the module footer is
 * guarded on `process.versions.electron`, which is absent in plain Node/vitest).
 * The real logic is covered by the electron-free unit tests in this package.
 */
describe("@conduit/desktop main (composition root)", () => {
  it("exports DesktopApp + runApp without auto-booting under vitest", () => {
    expect(typeof DesktopApp).toBe("function");
    expect(typeof runApp).toBe("function");
    // No Electron runtime here → the module-footer guard did not call runApp.
    expect(process.versions.electron).toBeUndefined();
  });
});

// The one link between the OS and the reconnect on wake. `powerMonitor` is an
// event emitter; a plain one stands in for it.
describe("relaySleep", () => {
  function relayed() {
    const monitor = new EventEmitter();
    const calls: string[] = [];
    relaySleep(monitor, {
      onSuspend: () => void calls.push("onSuspend"),
      onResume: () => void calls.push("onResume"),
    });
    return { monitor, calls };
  }

  it("tells the coordinator of the sleep on suspend and of the wake on resume", () => {
    const { monitor, calls } = relayed();

    monitor.emit("suspend");
    expect(calls).toEqual(["onSuspend"]);
    monitor.emit("resume");
    expect(calls).toEqual(["onSuspend", "onResume"]);
  });

  it("relays every sleep and wake, and nothing else the monitor reports", () => {
    const { monitor, calls } = relayed();

    monitor.emit("lock-screen");
    monitor.emit("resume");
    monitor.emit("suspend");
    monitor.emit("resume");

    expect(calls).toEqual(["onResume", "onSuspend", "onResume"]);
  });
});
