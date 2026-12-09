import { EventEmitter } from "node:events";

import type { PairedServer, PushHealth } from "@conduit/bot-core";
import { describe, expect, it } from "vitest";

import { PairingWait } from "./pairing-wait.js";
import type { WizardEvent } from "./wizard-machine.js";

/** A bot-core stand-in: its events, its push health, and each pairing wait to settle by hand. */
class FakeCore extends EventEmitter {
  health: PushHealth = { level: "connecting", since: 1 };
  readonly waits: { resolve: (r: { paired: boolean }) => void; reject: (e: unknown) => void }[] =
    [];
  getPushHealth(): PushHealth {
    return this.health;
  }
  beginPairing(): Promise<{ paired: boolean }> {
    return new Promise((resolve, reject) => this.waits.push({ resolve, reject }));
  }
  pair(name: string, repaired = false): void {
    this.emit("serverPaired", { id: `id-${name}`, name } as PairedServer, { repaired });
  }
}

function harness() {
  const core = new FakeCore();
  const events: WizardEvent[] = [];
  const wait = new PairingWait(core, (event) => events.push(event));
  return { core, events, wait, types: () => events.map((e) => e.type) };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("PairingWait (the wizard's pair step)", () => {
  it("starts with the push caption, follows push health, and moves on when a pairing arrives", async () => {
    const h = harness();
    h.wait.arm();
    expect(h.events).toEqual([{ type: "pair.start", listening: false }]);

    h.core.emit("pushHealthChanged", { level: "listening" });
    h.core.pair("US East Facepunch Verified 1");
    h.core.waits[0]!.resolve({ paired: true });
    await flush();

    expect(h.events.slice(1)).toEqual([
      { type: "pair.push", listening: true },
      { type: "pair.received", serverName: "US East Facepunch Verified 1" },
    ]);
    expect(h.core.listenerCount("serverPaired")).toBe(0);
    expect(h.core.listenerCount("pushHealthChanged")).toBe(0);
  });

  it("moves on for a re-pair of a server already held, too", async () => {
    const h = harness();
    h.wait.arm();
    h.core.pair("US East Facepunch Verified 1", true);
    h.core.waits[0]!.resolve({ paired: true });
    await flush();

    expect(h.events.at(-1)).toEqual({
      type: "pair.received",
      serverName: "US East Facepunch Verified 1",
    });
    expect(h.core.listenerCount("serverPaired")).toBe(0);
  });

  it("is a no-op while a wait is in flight", () => {
    const h = harness();
    h.wait.arm();
    h.wait.arm();
    expect(h.core.waits).toHaveLength(1);
    expect(h.core.listenerCount("serverPaired")).toBe(1);
  });

  it("a pairing that arrives after the timeout still moves the wizard on", async () => {
    const h = harness();
    h.wait.arm();
    h.core.waits[0]!.resolve({ paired: false });
    await flush();
    expect(h.types()).toEqual(["pair.start", "pair.timeout"]);
    // The caption no longer follows push once the wait has timed out.
    h.core.emit("pushHealthChanged", { level: "listening" });
    expect(h.types()).toEqual(["pair.start", "pair.timeout"]);

    // Rust took six minutes to start and join: the pairing comes now.
    h.core.pair("US East Facepunch Verified 1");

    expect(h.events.at(-1)).toEqual({
      type: "pair.received",
      serverName: "US East Facepunch Verified 1",
    });
    expect(h.core.listenerCount("serverPaired")).toBe(0);
  });

  it("Try again after a timeout takes over the late-pairing listener rather than add one", async () => {
    const h = harness();
    h.wait.arm();
    h.core.waits[0]!.resolve({ paired: false });
    await flush();

    h.wait.arm();

    expect(h.core.waits).toHaveLength(2);
    expect(h.core.listenerCount("serverPaired")).toBe(1);
    h.core.pair("US East Facepunch Verified 1");
    expect(h.types().filter((t) => t === "pair.received")).toHaveLength(1);
  });

  it("a wait a reset ended that settles during a newer wait changes nothing", async () => {
    const h = harness();
    h.wait.arm();
    h.wait.cancel(); // the reset
    h.wait.arm(); // the wizard is back at the pair step

    // The first wait's timeout lands two minutes into the second.
    h.core.waits[0]!.resolve({ paired: false });
    await flush();

    expect(h.types()).toEqual(["pair.start", "pair.start"]);
    expect(h.core.listenerCount("serverPaired")).toBe(1);
    expect(h.core.listenerCount("pushHealthChanged")).toBe(1);
    h.core.pair("US East Facepunch Verified 1");
    expect(h.events.at(-1)).toEqual({
      type: "pair.received",
      serverName: "US East Facepunch Verified 1",
    });
  });

  it("a rejected wait sends the wizard back to the Steam step and detaches", async () => {
    const h = harness();
    h.wait.arm();
    h.core.waits[0]!.reject(new Error("no credentials"));
    await flush();

    expect(h.types()).toEqual(["pair.start", "pair.rejected"]);
    expect(h.core.listenerCount("serverPaired")).toBe(0);
  });

  it("cancel detaches a timed-out wait's late-pairing listener", async () => {
    const h = harness();
    h.wait.arm();
    h.core.waits[0]!.resolve({ paired: false });
    await flush();

    h.wait.cancel();

    expect(h.core.listenerCount("serverPaired")).toBe(0);
  });
});
