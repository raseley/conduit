import { describe, it, expect } from "vitest";

import type { DriverStatus, PushDriver, PushStatus, RawPush } from "./driver/pushDriver.js";
import { ConnectionError } from "./errors.js";
import { FcmService, MAX_SEEN_PERSISTENT_IDS } from "./service.js";
import type { FcmCredentials, FcmRawCredentials } from "./types.js";

/** One `listen()` call the fake driver received, which the test settles. */
interface ListenCall {
  credentials: FcmRawCredentials;
  persistentIds: string[];
  onPush: (push: RawPush) => void;
  onStatus: (status: DriverStatus) => void;
  /** Settle the call with a connection (or reject it). */
  resolve(): void;
  reject(err: Error): void;
  destroyed: number;
  reconnects: number;
}

/**
 * A fake driver whose `listen()` calls stay pending until the test settles
 * them, so the races between starts and stops can be played out in order.
 */
function makeDriver(options: { autoResolve?: boolean } = {}) {
  const calls: ListenCall[] = [];
  const driver: PushDriver = {
    register: async () => {
      throw new Error("not used");
    },
    testLogin: async () => {
      throw new Error("not used");
    },
    listen: (credentials, persistentIds, onPush, onStatus) =>
      new Promise((resolve, reject) => {
        const call: ListenCall = {
          credentials,
          persistentIds,
          onPush,
          onStatus,
          destroyed: 0,
          reconnects: 0,
          resolve: () =>
            resolve({
              destroy: () => {
                call.destroyed++;
              },
              reconnectNow: () => {
                call.reconnects++;
              },
            }),
          reject,
        };
        calls.push(call);
        if (options.autoResolve !== false) call.resolve();
      }),
  };
  return { driver, calls };
}

function creds(androidId = "111", securityToken = "222"): FcmCredentials {
  return {
    fcm: { token: "device-token" },
    gcm: { androidId, securityToken },
    expoPushToken: "ExponentPushToken[xyz]",
    steamAuthToken: "STEAM",
    steamTokenExpiresAt: "2026-12-01T00:00:00.000Z",
  };
}

const connecting: DriverStatus = {
  state: "connecting",
  consecutiveFailures: 0,
  consecutiveRejections: 0,
};
const connected: DriverStatus = {
  state: "connected",
  consecutiveFailures: 0,
  consecutiveRejections: 0,
  connectedAt: 1_000,
  port: 5228,
};

function pairingPush(persistentId: string): RawPush {
  return {
    persistentId,
    receivedAt: 1_000,
    notification: {
      data: {
        body: JSON.stringify({
          type: "server",
          name: "My Server",
          id: "srv",
          playerId: "765",
          playerToken: "TOKEN",
        }),
      },
    },
  };
}

function recordStatuses(svc: FcmService): PushStatus[] {
  const seen: PushStatus[] = [];
  svc.on("pushStatusChanged", (s: PushStatus) => seen.push(s));
  return seen;
}

describe("FcmService push status", () => {
  it("has no status before listening, and stamps the driver's with the generation", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    const seen = recordStatuses(svc);
    expect(svc.pushStatus).toBeUndefined();

    await svc.startListening(creds());
    calls[0]!.onStatus(connecting);
    calls[0]!.onStatus(connected);

    expect(seen).toEqual([
      { ...connecting, generation: 1 },
      { ...connected, generation: 1 },
    ]);
    expect(svc.pushStatus).toEqual({ ...connected, generation: 1 });
  });

  it("stopListening emits a stopped status itself, once", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    const seen = recordStatuses(svc);
    await svc.startListening(creds());
    calls[0]!.onStatus(connected);

    await svc.stopListening();
    await svc.stopListening();

    expect(calls[0]!.destroyed).toBe(1);
    expect(seen.map((s) => s.state)).toEqual(["connected", "stopped"]);
    expect(svc.pushStatus).toMatchObject({ state: "stopped", generation: 2 });
  });

  it("a status the driver sends for an earlier generation is dropped", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    const seen = recordStatuses(svc);
    await svc.startListening(creds("111", "222"));
    await svc.startListening(creds("333", "444"));

    // A late report from the replaced connection must not overwrite the new one's.
    calls[0]!.onStatus(connected);
    calls[1]!.onStatus(connecting);
    calls[0]!.onStatus(connected);

    expect(seen).toEqual([{ ...connecting, generation: 2 }]);
    expect(svc.pushStatus).toEqual({ ...connecting, generation: 2 });
  });

  it("a status sent after stopListening is dropped", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    await svc.startListening(creds());
    await svc.stopListening();

    calls[0]!.onStatus(connected);

    expect(svc.pushStatus?.state).toBe("stopped");
  });

  it("a start the driver rejects after a running listener was replaced reports stopped", async () => {
    const { driver, calls } = makeDriver({ autoResolve: false });
    const svc = new FcmService({ driver });
    const first = svc.startListening(creds("111", "222"));
    calls[0]!.resolve();
    await first;
    calls[0]!.onStatus(connected);

    // Well-formed ids the driver still refuses.
    const second = svc.startListening(creds("333", "444"));
    calls[1]!.reject(new ConnectionError("bad ids", { failure: "credentials" }));

    await expect(second).rejects.toBeInstanceOf(ConnectionError);
    expect(calls[0]!.destroyed).toBe(1);
    expect(svc.pushStatus).toMatchObject({ state: "stopped" });
  });

  it("logs a status at info only when more than its failure count changed", async () => {
    const { driver, calls } = makeDriver();
    const lines: { level: string; msg?: string }[] = [];
    const log = {
      debug: (_: unknown, msg?: string) => lines.push({ level: "debug", msg }),
      info: (_: unknown, msg?: string) => lines.push({ level: "info", msg }),
      warn: (_: unknown, msg?: string) => lines.push({ level: "warn", msg }),
      error: (_: unknown, msg?: string) => lines.push({ level: "error", msg }),
    };
    const svc = new FcmService({ driver, logger: log });
    const seen = recordStatuses(svc);
    await svc.startListening(creds());
    const failing = (n: number): DriverStatus => ({
      ...connecting,
      consecutiveFailures: n,
      lastFailure: "network",
    });
    calls[0]!.onStatus(connecting);
    // A long outage: a new status on every retry, differing only in the count.
    for (let n = 1; n <= 100; n++) calls[0]!.onStatus(failing(n));
    calls[0]!.onStatus(connected);

    const statusLines = lines.filter((l) => l.msg === "fcm: push status changed");
    expect(statusLines.map((l) => l.level)).toEqual([
      "info", // connecting
      "info", // the first network failure
      ...Array<string>(99).fill("debug"),
      "info", // connected
    ]);
    // Every status is still published.
    expect(seen).toHaveLength(102);
  });
});

describe("FcmService.startListening lifecycle", () => {
  it("is a no-op for the same device while listening, merging the persistent ids", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    const routed: string[] = [];
    svc.on("serverPairing", () => routed.push("pairing"));
    await svc.startListening(creds(), ["a"]);

    // Same androidId and securityToken; the Steam token may differ.
    await svc.startListening({ ...creds(), steamAuthToken: "NEWER" }, ["b"]);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.destroyed).toBe(0);
    // The merged id is treated as handled, like one passed at the first start.
    calls[0]!.onPush(pairingPush("b"));
    calls[0]!.onPush(pairingPush("c"));
    expect(routed).toEqual(["pairing"]);
  });

  it("restarts when the device's androidId or securityToken differ", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    await svc.startListening(creds("111", "222"), ["a"]);

    await svc.startListening(creds("111", "999"));

    expect(calls).toHaveLength(2);
    expect(calls[0]!.destroyed).toBe(1);
    expect(calls[1]!.credentials.gcm).toEqual({ androidId: "111", securityToken: "999" });
    // Ids belong to a device: the old device's are not sent at the new one's login.
    expect(calls[1]!.persistentIds).toEqual([]);

    await svc.startListening(creds("555", "999"));
    expect(calls).toHaveLength(3);
    expect(calls[1]!.destroyed).toBe(1);
  });

  it("a stop while a start is still arming closes the connection it gets", async () => {
    const { driver, calls } = makeDriver({ autoResolve: false });
    const svc = new FcmService({ driver });
    const seen = recordStatuses(svc);

    const starting = svc.startListening(creds());
    await svc.stopListening();
    calls[0]!.resolve();
    await starting;

    expect(calls[0]!.destroyed).toBe(1);
    expect(seen.map((s) => s.state)).toEqual(["stopped"]);
    // Nothing is listening: a reconnect has nothing to act on.
    svc.reconnectNow();
    expect(calls[0]!.reconnects).toBe(0);
  });

  it("two concurrent starts for the same device open one connection", async () => {
    const { driver, calls } = makeDriver({ autoResolve: false });
    const svc = new FcmService({ driver });

    const first = svc.startListening(creds(), ["a"]);
    const second = svc.startListening(creds(), ["b"]);
    expect(calls).toHaveLength(1);

    let secondSettled = false;
    void second.then(() => {
      secondSettled = true;
    });
    await Promise.resolve();
    // The second start shares the first's outcome; it does not settle early.
    expect(secondSettled).toBe(false);

    calls[0]!.resolve();
    await Promise.all([first, second]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.destroyed).toBe(0);
  });

  it("two concurrent starts for different devices leave only the later connection", async () => {
    const { driver, calls } = makeDriver({ autoResolve: false });
    const svc = new FcmService({ driver });

    const first = svc.startListening(creds("111", "222"));
    const second = svc.startListening(creds("333", "444"));
    expect(calls).toHaveLength(2);

    // The later one arms first, then the overtaken one arrives.
    calls[1]!.resolve();
    await second;
    calls[0]!.resolve();
    await first;

    expect(calls[0]!.destroyed).toBe(1);
    expect(calls[1]!.destroyed).toBe(0);
    svc.reconnectNow();
    expect(calls[1]!.reconnects).toBe(1);
  });

  it("a rejected start leaves nothing running, and the next start tries again", async () => {
    const { driver, calls } = makeDriver({ autoResolve: false });
    const svc = new FcmService({ driver });
    const seen = recordStatuses(svc);

    const failing = svc.startListening(creds());
    calls[0]!.reject(new ConnectionError("bad ids", { failure: "credentials" }));
    await expect(failing).rejects.toMatchObject({ failure: "credentials" });
    // Never listened, so there was no status to replace with "stopped".
    expect(seen).toEqual([]);

    const retry = svc.startListening(creds());
    expect(calls).toHaveLength(2);
    calls[1]!.resolve();
    await retry;
  });

  it.each([
    ["a missing androidId", { securityToken: "444" }],
    ["a malformed androidId", { androidId: "abc", securityToken: "444" }],
    ["a missing securityToken", { androidId: "333" }],
    ["a malformed securityToken", { androidId: "333", securityToken: "sec-444" }],
  ])("a start with %s rejects before touching the working listener", async (_label, gcm) => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    const seen = recordStatuses(svc);
    await svc.startListening(creds(), ["a"]);
    calls[0]!.onStatus(connected);

    const bad = svc.startListening({ ...creds(), gcm }, ["b"]);

    await expect(bad).rejects.toBeInstanceOf(ConnectionError);
    await expect(bad).rejects.toMatchObject({ failure: "credentials" });
    // The driver was never asked, and the working listener is untouched.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.destroyed).toBe(0);
    expect(seen).toEqual([{ ...connected, generation: 1 }]);
    expect(svc.pushStatus).toEqual({ ...connected, generation: 1 });
    calls[0]!.onStatus(connecting);
    expect(svc.pushStatus).toEqual({ ...connecting, generation: 1 });
    svc.reconnectNow();
    expect(calls[0]!.reconnects).toBe(1);
  });

  it("starts again after a stop", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    await svc.startListening(creds());
    await svc.stopListening();

    await svc.startListening(creds());

    expect(calls).toHaveLength(2);
    calls[1]!.onStatus(connecting);
    expect(svc.pushStatus).toEqual({ ...connecting, generation: 3 });
  });
});

describe("FcmService seen persistent ids", () => {
  it("a same-device restart sends the ids passed in and those handled since", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    await svc.startListening(creds(), ["a"]);
    calls[0]!.onPush(pairingPush("b"));
    await svc.stopListening();

    await svc.startListening(creds());

    expect(calls[1]!.persistentIds).toEqual(["a", "b"]);
  });

  it("forgets the previous device's ids when the device changes, even after a stop", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    const routed: string[] = [];
    svc.on("serverPairing", () => routed.push("pairing"));
    await svc.startListening(creds("111", "222"), ["a"]);
    calls[0]!.onPush(pairingPush("b"));
    await svc.stopListening();

    await svc.startListening(creds("333", "444"), ["c"]);

    expect(calls[1]!.persistentIds).toEqual(["c"]);
    // An id seen only on the old device is new to this one.
    calls[1]!.onPush(pairingPush("b"));
    expect(routed).toEqual(["pairing", "pairing"]);
  });

  it(`keeps at most ${MAX_SEEN_PERSISTENT_IDS} ids, dropping the oldest first`, async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    const ids = Array.from({ length: MAX_SEEN_PERSISTENT_IDS + 100 }, (_, i) => `p${i}`);
    await svc.startListening(creds(), ids);
    expect(calls[0]!.persistentIds).toEqual(ids.slice(-MAX_SEEN_PERSISTENT_IDS));

    // A push handled now evicts the oldest remaining id.
    calls[0]!.onPush(pairingPush("new"));
    await svc.stopListening();
    await svc.startListening(creds());
    const sent = calls[1]!.persistentIds;
    expect(sent).toHaveLength(MAX_SEEN_PERSISTENT_IDS);
    expect(sent[0]).toBe("p101");
    expect(sent.at(-1)).toBe("new");
  });

  it("delivers, once, a push that a replaced connection emits, leaving its id out of the service's ids for the new device", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    const routed: string[] = [];
    const handled: string[] = [];
    svc.on("serverPairing", () => routed.push("pairing"));
    svc.on("pushHandled", (id: string) => handled.push(id));
    await svc.startListening(creds("111", "222"));
    await svc.startListening(creds("333", "444"));
    expect(calls[0]!.destroyed).toBe(1);

    // Pushes are not gated by generation: a real alarm is never dropped.
    calls[0]!.onPush(pairingPush("old"));

    expect(routed).toEqual(["pairing"]);
    expect(handled).toEqual(["old"]);
    // The id belongs to the old device, so the service leaves it out of the new
    // device's next login; the host, whose list has no device, would pass it back.
    await svc.stopListening();
    await svc.startListening(creds("333", "444"));
    expect(calls[2]!.persistentIds).toEqual([]);
  });
});

describe("FcmService.reconnectNow", () => {
  it("passes through to the live connection", async () => {
    const { driver, calls } = makeDriver();
    const svc = new FcmService({ driver });
    await svc.startListening(creds());

    svc.reconnectNow();

    expect(calls[0]!.reconnects).toBe(1);
  });

  it("is a no-op when not listening", () => {
    const { driver } = makeDriver();
    const svc = new FcmService({ driver });
    expect(() => svc.reconnectNow()).not.toThrow();
  });
});
