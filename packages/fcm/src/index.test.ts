import { describe, it, expect, vi } from "vitest";

import {
  ConnectionError,
  FcmError,
  FcmService,
  PairingError,
  ProtocolError,
  redact,
  REDACTED,
  SENSITIVE_KEYS,
  decodePush,
} from "./index.js";
import type { PushConnection, PushDriver, RawPush } from "./driver/pushDriver.js";
import type { FcmCredentials } from "./types.js";

/** When the fake driver says each push was read, unless a test says otherwise. */
const RECEIVED_AT = Date.parse("2026-11-27T12:00:00Z");

/** A raw push as a test writes it: `receivedAt` defaults to {@link RECEIVED_AT}. */
type TestPush = Omit<RawPush, "receivedAt"> & { receivedAt?: number };

/** A fake driver whose register output and listen callback the test controls. */
function makeFakeDriver(): {
  driver: PushDriver;
  emit: (push: TestPush) => void;
  destroyed: () => boolean;
} {
  let onPush: ((p: RawPush) => void) | undefined;
  let destroyed = false;
  const driver: PushDriver = {
    register: vi.fn(async () => ({
      fcm: { fcm: { token: "device-token-abc" }, keys: { privateKey: "pk" } },
      gcm: { androidId: "111", securityToken: "222" },
    })),
    listen: vi.fn(async (_creds, _ids, cb): Promise<PushConnection> => {
      onPush = cb;
      return {
        destroy: () => {
          destroyed = true;
        },
        reconnectNow: () => {},
      };
    }),
    testLogin: vi.fn(async () => {}),
  };
  return {
    driver,
    emit: (push) => onPush?.({ receivedAt: RECEIVED_AT, ...push }),
    destroyed: () => destroyed,
  };
}

function serverPairingBody() {
  return JSON.stringify({
    img: "",
    port: "28017",
    ip: "1.2.3.4",
    name: "My Server",
    id: "srv-uuid",
    type: "server",
    url: "",
    desc: "a server",
    playerId: "765",
    playerToken: "PLAYER-SECRET",
  });
}

function entityPairingBody() {
  return JSON.stringify({
    port: "28017",
    ip: "1.2.3.4",
    name: "Base Lights",
    id: "srv-uuid",
    type: "entity",
    desc: "",
    playerId: "765",
    playerToken: "PLAYER-SECRET",
    entityId: "4242",
    entityType: "1",
  });
}

// ── sanitised live captures ──────────────────────────────────────────────────
//
// Each is a real push's `notification.data` (the stanza's app_data folded into
// one object) from the live check, with every identifying value (server id,
// name and description, playerId, playerToken, entityId, persistent ids)
// replaced by a fake of the same type and shape. The sender id, experienceId,
// scopeKey and projectId are the Rust+ app's own public constants and are real.
// Every value is a string, and `body` is compact JSON in a string. No death or
// team-login push was ever captured (the game sent no death push for a
// self-inflicted or animal death, and no teammate was online), so the death
// tests below keep their synthetic payloads.

/** A persistent id as Google sends it: `0:`, 16 digits, `%`, 16 hex digits. */
const LIVE_PERSISTENT_ID = "0:1700000000000001%0000000000000001";

/** The server id every capture names (fake, the shape of a real one). */
const LIVE_SERVER_ID = "00000000-0000-4000-8000-000000000001";

/** A server pairing: `body` carries no ip or port. */
const LIVE_SERVER_PAIRING: Record<string, string> = {
  "google.c.sender.id": "976529667804",
  "gcm.notification.title": "Test Server",
  title: "Test Server",
  body: '{"id":"00000000-0000-4000-8000-000000000001","name":"Test Server","desc":"A test server","img":"","logo":"","url":"","playerId":"76561198000000001","playerToken":"1234567890","type":"server"}',
  message: "Tap to pair with this server.",
  "gcm.notification.android_channel_id": "pairing",
  experienceId: "@facepunch/RustCompanion",
  "google.c.a.e": "1",
  scopeKey: "@facepunch/RustCompanion",
  "gcm.notification.e": "1",
  projectId: "49451aca-a822-41e6-ad59-955718d0ff9c",
  channelId: "pairing",
  "gcm.notification.body": "Tap to pair with this server.",
};

/** An entity pairing (a Smart Alarm): entityId and entityType are strings; the title is the device kind. */
const LIVE_ENTITY_PAIRING: Record<string, string> = {
  "google.c.sender.id": "976529667804",
  "gcm.notification.title": "Smart Alarm",
  title: "Smart Alarm",
  message: "Tap to pair with this device.",
  body: '{"id":"00000000-0000-4000-8000-000000000001","name":"Test Server","desc":"A test server","img":"","logo":"","url":"","playerId":"76561198000000001","playerToken":"1234567890","entityId":"1234567","entityType":"2","entityName":"Smart Alarm","type":"entity"}',
  "gcm.notification.android_channel_id": "pairing",
  experienceId: "@facepunch/RustCompanion",
  "google.c.a.e": "1",
  scopeKey: "@facepunch/RustCompanion",
  "gcm.notification.e": "1",
  projectId: "49451aca-a822-41e6-ad59-955718d0ff9c",
  channelId: "pairing",
  "gcm.notification.body": "Tap to pair with this device.",
};

/**
 * A smart alarm: `title` and `message` are the alarm's own (here the game's
 * defaults) and sit beside `body`; `body` names the server only, never the
 * alarm, and carries no player fields.
 */
const LIVE_ALARM: Record<string, string> = {
  "google.c.sender.id": "976529667804",
  "gcm.notification.title": "Alarm",
  body: '{"id":"00000000-0000-4000-8000-000000000001","name":"Test Server","desc":"A test server","img":"","logo":"","url":"","type":"alarm"}',
  title: "Alarm",
  message: "Your base is under attack!",
  "gcm.notification.android_channel_id": "alarm",
  experienceId: "@facepunch/RustCompanion",
  scopeKey: "@facepunch/RustCompanion",
  "gcm.notification.e": "1",
  "google.c.a.e": "1",
  projectId: "49451aca-a822-41e6-ad59-955718d0ff9c",
  channelId: "alarm",
  "gcm.notification.body": "Your base is under attack!",
};

/**
 * Real send and receive times (ms epoch) of alarm pushes. A fresh push reads as
 * sent up to 1.7 s in the future (the PC clock runs behind Google's); a held
 * one arrives at the next login with its original send time.
 */
const LIVE_TIMES = {
  fresh: { sentAt: 1796237579093, receivedAt: 1796237577934 },
  freshToo: { sentAt: 1796271256867, receivedAt: 1796271255209 },
  heldMinutes: { sentAt: 1796236741231, receivedAt: 1796237383424 },
  heldSeconds: { sentAt: 1796272316814, receivedAt: 1796272354022 },
} as const;

/** `data` with its keys in another order (the order varies from push to push). */
function reordered(data: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(data).reverse());
}

const baseCreds: FcmCredentials = {
  fcm: { fcm: { token: "device-token-abc" } },
  gcm: { androidId: "111", securityToken: "222" },
  expoPushToken: "ExponentPushToken[xyz]",
  steamAuthToken: "STEAM-OLD",
  steamTokenExpiresAt: "2026-01-01T00:00:00.000Z",
};

describe("FcmService.register", () => {
  it("produces FcmCredentials via the full happy path", async () => {
    const { driver } = makeFakeDriver();
    const expoExchange = vi.fn(async () => "ExponentPushToken[new]");
    const companionRegister = vi.fn(async () => ({
      steamAuthToken: "STEAM-FRESH",
      steamTokenExpiresAt: "2026-06-27T00:00:00.000Z",
    }));

    const svc = new FcmService({ driver, expoExchange, companionRegister });

    const onSteamLogin = vi.fn(async (url: string) => {
      // Without the returnUrl chain Facepunch ends the login on its landing
      // page and never hands over a token.
      expect(url).toBe(
        "https://companion-rust.facepunch.com/login?returnUrl=" +
          "%2Fapp%3FreturnUrl%3Drust-plus%253A%252F%252Frust-auth-session",
      );
      // Round-trip the captured Steam token back into fcm.
      svc.submitSteamToken("STEAM-CAPTURED");
    });

    const creds = await svc.register({ onSteamLogin });

    expect(onSteamLogin).toHaveBeenCalledOnce();
    expect(expoExchange).toHaveBeenCalledWith("device-token-abc");
    expect(companionRegister).toHaveBeenCalledWith({
      expoPushToken: "ExponentPushToken[new]",
      steamAuthToken: "STEAM-CAPTURED",
      deviceId: "111",
    });
    expect(creds).toMatchObject({
      expoPushToken: "ExponentPushToken[new]",
      steamAuthToken: "STEAM-FRESH",
      steamTokenExpiresAt: "2026-06-27T00:00:00.000Z",
    });
    expect(creds.gcm).toBeDefined();
  });

  it("sends the Expo and Companion calls through the injected fetch, each with a deadline", async () => {
    const { driver } = makeFakeDriver();
    const calls: { url: string; signal: unknown }[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      calls.push({ url: String(input), signal: init?.signal });
      return String(input).includes("exp.host")
        ? Response.json({ data: { expoPushToken: "ExponentPushToken[via-fetch]" } })
        : Response.json({ AuthToken: "STEAM-VIA-FETCH" });
    };
    const svc = new FcmService({ driver, fetch });

    const creds = await svc.register({
      onSteamLogin: async () => svc.submitSteamToken("STEAM-CAPTURED"),
    });

    expect(calls.map((c) => new URL(c.url).host)).toEqual([
      "exp.host",
      "companion-rust.facepunch.com",
    ]);
    for (const call of calls) expect(call.signal).toBeInstanceOf(AbortSignal);
    expect(creds).toMatchObject({
      expoPushToken: "ExponentPushToken[via-fetch]",
      steamAuthToken: "STEAM-VIA-FETCH",
    });
  });

  it("a Companion call that times out fails register() with a ConnectionError", async () => {
    const { driver } = makeFakeDriver();
    const fetch: typeof globalThis.fetch = async (input) => {
      if (String(input).includes("exp.host")) {
        return Response.json({ data: { expoPushToken: "ExponentPushToken[x]" } });
      }
      throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    };
    const svc = new FcmService({ driver, fetch });
    await expect(
      svc.register({ onSteamLogin: async () => svc.submitSteamToken("STEAM-CAPTURED") }),
    ).rejects.toBeInstanceOf(ConnectionError);
  });

  it("supports submitSteamToken being called after onSteamLogin resolves", async () => {
    const { driver } = makeFakeDriver();
    const svc = new FcmService({
      driver,
      expoExchange: vi.fn(async () => "ExponentPushToken[new]"),
      companionRegister: vi.fn(async () => ({
        steamAuthToken: "STEAM-FRESH",
        steamTokenExpiresAt: "2026-06-27T00:00:00.000Z",
      })),
    });

    // onSteamLogin resolves immediately; token is submitted on a later tick.
    const onSteamLogin = vi.fn(async () => {
      setTimeout(() => svc.submitSteamToken("STEAM-LATE"), 5);
    });

    const creds = await svc.register({ onSteamLogin });
    expect(creds.steamAuthToken).toBe("STEAM-FRESH");
  });
});

// Recovery from rejected push credentials needs a new device that can be
// checked with Google before anything is sent to Facepunch, so registration
// comes in three steps; register() is the three run in a row.
describe("FcmService.prepareDevice / testDevice / completeRegistration", () => {
  function makeService() {
    const { driver } = makeFakeDriver();
    const expoExchange = vi.fn(async () => "ExponentPushToken[new]");
    const companionRegister = vi.fn(async () => ({
      steamAuthToken: "STEAM-FRESH",
      steamTokenExpiresAt: "2026-06-27T00:00:00.000Z",
    }));
    const lines: unknown[] = [];
    const record = (obj: unknown, msg?: string): void => {
      lines.push({ obj, msg });
    };
    const logger = { debug: record, info: record, warn: record, error: record };
    const svc = new FcmService({ driver, expoExchange, companionRegister, logger });
    return { svc, driver, expoExchange, companionRegister, lines };
  }

  it("prepareDevice registers with Google and Expo only, touching no Facepunch call", async () => {
    const { svc, driver, expoExchange, companionRegister } = makeService();

    const candidate = await svc.prepareDevice();

    expect(driver.register).toHaveBeenCalledOnce();
    expect(expoExchange).toHaveBeenCalledWith("device-token-abc");
    expect(companionRegister).not.toHaveBeenCalled();
    expect(candidate).toEqual({
      fcm: { fcm: { token: "device-token-abc" }, keys: { privateKey: "pk" } },
      gcm: { androidId: "111", securityToken: "222" },
      expoPushToken: "ExponentPushToken[new]",
    });
  });

  it("testDevice runs the driver's login test with the candidate's device ids", async () => {
    const { svc, driver } = makeService();
    const candidate = await svc.prepareDevice();

    await svc.testDevice(candidate);

    expect(driver.testLogin).toHaveBeenCalledWith({ fcm: candidate.fcm, gcm: candidate.gcm });
  });

  it("testDevice passes the driver's failure, with its kind, through unchanged", async () => {
    const { svc, driver } = makeService();
    const rejected = new ConnectionError("rejected", { failure: "credentials" });
    vi.mocked(driver.testLogin).mockRejectedValueOnce(rejected);

    await expect(svc.testDevice(await svc.prepareDevice())).rejects.toBe(rejected);
  });

  it("completeRegistration registers the candidate with Facepunch and returns the bundle", async () => {
    const { svc, companionRegister } = makeService();
    const candidate = await svc.prepareDevice();

    const creds = await svc.completeRegistration(candidate, "STEAM-STORED");

    expect(companionRegister).toHaveBeenCalledWith({
      expoPushToken: "ExponentPushToken[new]",
      steamAuthToken: "STEAM-STORED",
      deviceId: "111",
    });
    expect(creds).toEqual({
      ...candidate,
      steamAuthToken: "STEAM-FRESH",
      steamTokenExpiresAt: "2026-06-27T00:00:00.000Z",
    });
  });

  it("never logs a candidate's secrets", async () => {
    const { svc, lines } = makeService();
    const candidate = await svc.prepareDevice();
    await svc.testDevice(candidate);
    await svc.completeRegistration(candidate, "STEAM-STORED");

    const logged = JSON.stringify(lines);
    expect(logged).toContain("fcm: device prepared");
    for (const secret of ["device-token-abc", "ExponentPushToken[new]", "222", "pk", "STEAM"]) {
      expect(logged).not.toContain(secret);
    }
  });
});

describe("FcmService.startListening — decoding & routing", () => {
  it("decodes a server-pairing payload → serverPairing event", async () => {
    const { driver, emit } = makeFakeDriver();
    const svc = new FcmService({ driver });
    const handler = vi.fn();
    svc.on("serverPairing", handler);

    await svc.startListening(baseCreds);
    emit({
      persistentId: "p1",
      notification: { data: { body: serverPairingBody() } },
    });

    expect(handler).toHaveBeenCalledOnce();
    expect(handler.mock.calls[0][0]).toEqual({
      type: "server",
      ip: "1.2.3.4",
      port: 28017,
      name: "My Server",
      desc: "a server",
      id: "srv-uuid",
      playerId: "765",
      playerToken: "PLAYER-SECRET",
      receivedAt: RECEIVED_AT,
    });
  });

  // Each decoded push is logged with its kind and ids, never its token.
  it("logs the decoded kind of a push, without the pairing's playerToken", async () => {
    const { driver, emit } = makeFakeDriver();
    const lines: { obj: unknown; msg?: string }[] = [];
    const logger = {
      debug: () => {},
      info: (obj: unknown, msg?: string) => lines.push({ obj, msg }),
      warn: () => {},
      error: () => {},
    };
    const svc = new FcmService({ driver, logger });
    svc.on("serverPairing", () => {});

    await svc.startListening(baseCreds);
    emit({ persistentId: "p9", notification: { data: { body: serverPairingBody() } } });

    const line = lines.find((l) => l.msg === "fcm: push decoded");
    expect(line?.obj).toEqual({ persistentId: "p9", kind: "serverPairing", serverId: "srv-uuid" });
    expect(JSON.stringify(lines)).not.toContain("PLAYER-SECRET");
  });

  it("decodes an entity payload → entityPairing with entityId/entityType", async () => {
    const { driver, emit } = makeFakeDriver();
    const svc = new FcmService({ driver });
    const handler = vi.fn();
    svc.on("entityPairing", handler);

    await svc.startListening(baseCreds);
    emit({
      persistentId: "p2",
      notification: { data: { body: entityPairingBody() } },
    });

    expect(handler).toHaveBeenCalledOnce();
    const n = handler.mock.calls[0][0];
    expect(n.type).toBe("entity");
    expect(n.entityId).toBe(4242);
    expect(n.entityType).toBe(1);
  });

  it("routes a live alarm push → alarm event, its title and message read from beside body", async () => {
    const { driver, emit } = makeFakeDriver();
    const svc = new FcmService({ driver });
    const handler = vi.fn();
    svc.on("alarm", handler);

    await svc.startListening(baseCreds);
    emit({
      persistentId: LIVE_PERSISTENT_ID,
      notification: { data: LIVE_ALARM },
      ...LIVE_TIMES.fresh,
    });

    expect(handler).toHaveBeenCalledWith({
      title: "Alarm",
      message: "Your base is under attack!",
      serverId: LIVE_SERVER_ID,
      playerId: undefined,
      ...LIVE_TIMES.fresh,
    });
  });

  it("routes live server and entity pairings, whatever the order of their keys", async () => {
    const { driver, emit } = makeFakeDriver();
    const svc = new FcmService({ driver });
    const servers = vi.fn();
    const entities = vi.fn();
    svc.on("serverPairing", servers);
    svc.on("entityPairing", entities);

    await svc.startListening(baseCreds);
    emit({ persistentId: "s1", notification: { data: LIVE_SERVER_PAIRING } });
    emit({ persistentId: "s2", notification: { data: reordered(LIVE_SERVER_PAIRING) } });
    emit({ persistentId: "e1", notification: { data: LIVE_ENTITY_PAIRING } });
    emit({ persistentId: "e2", notification: { data: reordered(LIVE_ENTITY_PAIRING) } });

    const server = {
      type: "server",
      ip: undefined,
      port: undefined,
      name: "Test Server",
      desc: "A test server",
      id: LIVE_SERVER_ID,
      playerId: "76561198000000001",
      playerToken: "1234567890",
      receivedAt: RECEIVED_AT,
    };
    expect(servers.mock.calls.map((c) => c[0])).toEqual([server, server]);
    const entity = { ...server, type: "entity", entityId: 1234567, entityType: 2 };
    expect(entities.mock.calls.map((c) => c[0])).toEqual([entity, entity]);
  });

  // A server plugin can send its own alerts on the game's alarm channel. They
  // are not the game's smart alarm, nor malformed: logged with their payload's
  // field shapes (never values) and dropped.
  it.each([
    ["a body of another type", { type: "raidAlert" }],
    ["a body with no type", { name: "Test Server", title: "Raid at B4" }],
  ])("ignores a plugin's alert on the alarm channel: %s", async (_label, body) => {
    const { driver, emit } = makeFakeDriver();
    const lines: { obj: unknown; msg?: string }[] = [];
    const logger = {
      debug: () => {},
      info: (obj: unknown, msg?: string) => lines.push({ obj, msg }),
      warn: (obj: unknown, msg?: string) => lines.push({ obj, msg }),
      error: () => {},
    };
    const svc = new FcmService({ driver, logger });
    const alarms = vi.fn();
    const errors = vi.fn();
    const handled = vi.fn();
    svc.on("alarm", alarms);
    svc.on("error", errors);
    svc.on("pushHandled", handled);

    await svc.startListening(baseCreds);
    emit({
      persistentId: "plugin",
      notification: { data: { ...LIVE_ALARM, body: JSON.stringify(body), title: "SECRET-TITLE" } },
    });

    expect(alarms).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
    // Handled all the same, so a restart does not process it again.
    expect(handled).toHaveBeenCalledWith("plugin");
    const line = lines.find((l) => l.msg?.startsWith("fcm: push ignored"));
    expect(line?.obj).toMatchObject({
      persistentId: "plugin",
      reason: "pluginAlert",
      payloadShape: Object.fromEntries(Object.keys(body).map((k) => [k, "string"])),
    });
    expect(JSON.stringify(lines)).not.toContain("SECRET-TITLE");
    expect(JSON.stringify(lines)).not.toContain("Raid at B4");
  });

  it("ignores a push on the alarm channel whose body is not JSON, rather than reporting it malformed", async () => {
    const { driver, emit } = makeFakeDriver();
    const svc = new FcmService({ driver });
    const errors = vi.fn();
    const alarms = vi.fn();
    svc.on("error", errors);
    svc.on("alarm", alarms);

    await svc.startListening(baseCreds);
    emit({ persistentId: "odd", notification: { data: { ...LIVE_ALARM, body: "not-json{{{" } } });

    expect(alarms).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  // Synthetic: no death push was ever captured live (see the captures above).
  it("routes a death payload → death event", async () => {
    const { driver, emit } = makeFakeDriver();
    const svc = new FcmService({ driver });
    const handler = vi.fn();
    svc.on("death", handler);

    await svc.startListening(baseCreds);
    emit({
      persistentId: "p4",
      notification: {
        data: {
          body: JSON.stringify({
            type: "death",
            targetName: "Survivor",
            targetId: "76561198000000000",
            message: "was killed by a bear",
            id: "srv-uuid",
          }),
        },
      },
    });

    expect(handler).toHaveBeenCalledWith({
      name: "Survivor",
      targetId: "76561198000000000",
      message: "was killed by a bear",
      serverId: "srv-uuid",
      receivedAt: RECEIVED_AT,
    });
  });

  it("copies receivedAt and sentAt from the raw push onto every decoded push", async () => {
    const { driver, emit } = makeFakeDriver();
    const svc = new FcmService({ driver });
    const pairings = vi.fn();
    const alarms = vi.fn();
    svc.on("serverPairing", pairings);
    svc.on("alarm", alarms);
    await svc.startListening(baseCreds);

    emit({
      persistentId: "timed",
      notification: { data: { body: serverPairingBody() } },
      receivedAt: 5_000,
      sentAt: 4_000,
      queuedMs: 1_000,
    });
    emit({
      persistentId: "untimed",
      notification: { data: LIVE_ALARM },
      receivedAt: 6_000,
    });

    expect(pairings.mock.calls[0][0]).toMatchObject({ receivedAt: 5_000, sentAt: 4_000 });
    // queuedMs is the transport's detail; only the two times are carried on.
    expect(pairings.mock.calls[0][0]).not.toHaveProperty("queuedMs");
    expect(alarms.mock.calls[0][0]).toMatchObject({ receivedAt: 6_000 });
    // An unknown send time stays unknown: no key, never a guess.
    expect(alarms.mock.calls[0][0]).not.toHaveProperty("sentAt");
  });

  it("emits a PairingError (not crash) for a malformed payload; listener survives", async () => {
    const { driver, emit } = makeFakeDriver();
    const svc = new FcmService({ driver });
    const errHandler = vi.fn();
    const okHandler = vi.fn();
    svc.on("error", errHandler);
    svc.on("serverPairing", okHandler);

    await svc.startListening(baseCreds);

    // Malformed: body is not valid JSON.
    emit({
      persistentId: "bad",
      notification: { data: { body: "not-json{{{" } },
    });
    expect(errHandler).toHaveBeenCalledOnce();
    expect(errHandler.mock.calls[0][0]).toBeInstanceOf(PairingError);

    // The connection is still alive: a good payload still routes.
    emit({
      persistentId: "good",
      notification: { data: { body: serverPairingBody() } },
    });
    expect(okHandler).toHaveBeenCalledOnce();
  });

  it("dedupes by persistentId to prevent replay", async () => {
    const { driver, emit } = makeFakeDriver();
    const svc = new FcmService({ driver });
    const handler = vi.fn();
    svc.on("serverPairing", handler);

    // Pre-seed a persistentId as already-seen.
    await svc.startListening(baseCreds, ["dup"]);

    // Replayed id is dropped.
    emit({
      persistentId: "dup",
      notification: { data: { body: serverPairingBody() } },
    });
    expect(handler).not.toHaveBeenCalled();

    // First delivery of a fresh id routes.
    emit({
      persistentId: "fresh",
      notification: { data: { body: serverPairingBody() } },
    });
    expect(handler).toHaveBeenCalledOnce();

    // Re-delivery of that same id is suppressed.
    emit({
      persistentId: "fresh",
      notification: { data: { body: serverPairingBody() } },
    });
    expect(handler).toHaveBeenCalledOnce();
  });

  it("emits pushHandled once per new id, for decoded and undecodable pushes alike", async () => {
    const { driver, emit } = makeFakeDriver();
    const svc = new FcmService({ driver });
    const handled: string[] = [];
    svc.on("pushHandled", (id: string) => handled.push(id));
    svc.on("error", () => {});

    await svc.startListening(baseCreds, ["seeded"]);

    emit({ persistentId: "ok", notification: { data: { body: serverPairingBody() } } });
    emit({ persistentId: "bad", notification: { data: { body: "not-json{{{" } } });
    emit({ persistentId: "ok", notification: { data: { body: serverPairingBody() } } });
    emit({ persistentId: "seeded", notification: { data: { body: serverPairingBody() } } });
    emit({ notification: { data: { body: serverPairingBody() } } });

    expect(handled).toEqual(["ok", "bad"]);
  });

  it("a push handled before a restart is not processed again after it", async () => {
    const before = makeFakeDriver();
    const first = new FcmService({ driver: before.driver });
    const persisted: string[] = [];
    first.on("pushHandled", (id: string) => persisted.push(id));
    first.on("error", () => {});
    await first.startListening(baseCreds);
    before.emit({ persistentId: "alarm-1", notification: { data: { body: serverPairingBody() } } });
    before.emit({ persistentId: "garbled", notification: { data: { body: "not-json{{{" } } });
    await first.stopListening();

    // A fresh service (the restarted process), seeded from what was persisted.
    const after = makeFakeDriver();
    const second = new FcmService({ driver: after.driver });
    const routed = vi.fn();
    const errors = vi.fn();
    second.on("serverPairing", routed);
    second.on("error", errors);
    await second.startListening(baseCreds, persisted);

    after.emit({ persistentId: "alarm-1", notification: { data: { body: serverPairingBody() } } });
    after.emit({ persistentId: "garbled", notification: { data: { body: "not-json{{{" } } });

    expect(routed).not.toHaveBeenCalled();
    expect(errors).not.toHaveBeenCalled();
  });

  it("stopListening destroys the connection", async () => {
    const { driver, destroyed } = makeFakeDriver();
    const svc = new FcmService({ driver });
    await svc.startListening(baseCreds);
    expect(destroyed()).toBe(false);
    await svc.stopListening();
    expect(destroyed()).toBe(true);
  });
});

describe("FcmService.refresh", () => {
  it("returns refreshed creds and emits credentialsRefreshed", async () => {
    const { driver } = makeFakeDriver();
    const companionRegister = vi.fn(async () => ({
      steamAuthToken: "STEAM-REFRESHED",
      steamTokenExpiresAt: "2026-07-01T00:00:00.000Z",
    }));
    const svc = new FcmService({ driver, companionRegister });

    const emitted = vi.fn();
    svc.on("credentialsRefreshed", emitted);

    const out = await svc.refresh(baseCreds);

    expect(companionRegister).toHaveBeenCalledWith({
      expoPushToken: "ExponentPushToken[xyz]",
      steamAuthToken: "STEAM-OLD",
      deviceId: "111",
    });
    expect(out.steamAuthToken).toBe("STEAM-REFRESHED");
    expect(out.steamTokenExpiresAt).toBe("2026-07-01T00:00:00.000Z");
    // Unchanged fields are preserved.
    expect(out.expoPushToken).toBe("ExponentPushToken[xyz]");
    expect(emitted).toHaveBeenCalledWith(out);
  });
});

// The companion auth token expires after 14 days and Facepunch refuses to
// refresh an expired one, so the operator signs in with Steam again.
describe("FcmService.renew", () => {
  it("signs in again and re-registers on the existing device, without a new FCM registration", async () => {
    const { driver } = makeFakeDriver();
    const register = vi.spyOn(driver, "register");
    const expoExchange = vi.fn(async () => "ExponentPushToken[new]");
    const companionRegister = vi.fn(async () => ({
      steamAuthToken: "STEAM-RENEWED",
      steamTokenExpiresAt: "2026-12-01T00:00:00.000Z",
    }));
    const svc = new FcmService({ driver, expoExchange, companionRegister });
    const emitted = vi.fn();
    svc.on("credentialsRefreshed", emitted);

    const onSteamLogin = vi.fn(async () => {
      svc.submitSteamToken("STEAM-SIGNED-IN");
    });
    const out = await svc.renew(baseCreds, { onSteamLogin });

    expect(onSteamLogin).toHaveBeenCalledOnce();
    expect(register).not.toHaveBeenCalled();
    expect(expoExchange).not.toHaveBeenCalled();
    expect(companionRegister).toHaveBeenCalledWith({
      expoPushToken: "ExponentPushToken[xyz]",
      steamAuthToken: "STEAM-SIGNED-IN",
      deviceId: "111",
    });
    expect(out).toEqual({
      ...baseCreds,
      steamAuthToken: "STEAM-RENEWED",
      steamTokenExpiresAt: "2026-12-01T00:00:00.000Z",
    });
    expect(emitted).toHaveBeenCalledWith(out);
  });

  it("propagates a failed sign-in and emits nothing", async () => {
    const { driver } = makeFakeDriver();
    const companionRegister = vi.fn();
    const svc = new FcmService({ driver, companionRegister });
    const emitted = vi.fn();
    svc.on("credentialsRefreshed", emitted);

    await expect(
      svc.renew(baseCreds, {
        onSteamLogin: async () => {
          throw new Error("window closed");
        },
      }),
    ).rejects.toThrow();
    expect(companionRegister).not.toHaveBeenCalled();
    expect(emitted).not.toHaveBeenCalled();
  });
});

describe("redaction", () => {
  it("never leaks tokens / playerToken / fcm-gcm secrets", () => {
    const redacted = redact({
      steamAuthToken: "STEAM-SECRET",
      expoPushToken: "ExponentPushToken[secret]",
      gcm: { securityToken: "sec", androidId: "111" },
      pairing: { name: "ok", playerToken: "PLAYER-SECRET", ip: "1.2.3.4" },
    }) as Record<string, any>;

    const blob = JSON.stringify(redacted);
    expect(blob).not.toContain("STEAM-SECRET");
    expect(blob).not.toContain("PLAYER-SECRET");
    expect(blob).not.toContain("ExponentPushToken[secret]");
    expect(redacted.steamAuthToken).toBe(REDACTED);
    expect(redacted.pairing.playerToken).toBe(REDACTED);
    // Non-sensitive values survive.
    expect(redacted.pairing.name).toBe("ok");
    expect(redacted.pairing.ip).toBe("1.2.3.4");
  });

  it("masks every key in the shared SENSITIVE_KEYS list, case-insensitively", () => {
    expect(SENSITIVE_KEYS.length).toBeGreaterThan(0);
    for (const key of SENSITIVE_KEYS) {
      const redacted = redact({
        [key]: "LEAK",
        nested: { [key.toUpperCase()]: "LEAK", [key.toLowerCase()]: "LEAK" },
      }) as Record<string, any>;
      expect(redacted[key], key).toBe(REDACTED);
      expect(JSON.stringify(redacted), key).not.toContain("LEAK");
    }
  });

  it("covers the Pushover credentials the host persists", () => {
    const redacted = redact({ pushover: { appToken: "APP", userKey: "USER" } }) as Record<
      string,
      any
    >;
    expect(redacted.pushover).toEqual({ appToken: REDACTED, userKey: REDACTED });
  });

  it("masks a bare androidId, which the push client handles outside gcm", () => {
    const redacted = redact({ device: { androidId: "4123456789012345678" } });
    expect(JSON.stringify(redacted)).not.toContain("4123456789012345678");
  });

  it("handles cycles without throwing", () => {
    const a: Record<string, unknown> = { name: "x" };
    a.self = a;
    expect(() => redact(a)).not.toThrow();
  });
});

describe("typed errors", () => {
  it("ProtocolError is an FcmError in the protocol category", () => {
    const err = new ProtocolError("bad frame", { cause: new Error("inner") });
    expect(err).toBeInstanceOf(FcmError);
    expect(err.name).toBe("ProtocolError");
    expect(err.category).toBe("protocol");
    expect(err.cause).toBeInstanceOf(Error);
  });

  it("ConnectionError carries its safe-to-log failure kind, code and retry delay", () => {
    const err = new ConnectionError("register3 failed", {
      failure: "refused",
      code: "PHONE_REGISTRATION_ERROR",
      retryAfterMs: 30_000,
    });
    expect(err.category).toBe("connection");
    expect(err.failure).toBe("refused");
    expect(err.code).toBe("PHONE_REGISTRATION_ERROR");
    expect(err.retryAfterMs).toBe(30_000);
    const bare = new ConnectionError("dropped");
    expect(bare.failure).toBeUndefined();
    expect(bare.code).toBeUndefined();
    expect(bare.retryAfterMs).toBeUndefined();
  });
});

describe("decodePush (direct)", () => {
  it("decodes the live alarm the same whatever the order of its keys", () => {
    const expected = {
      kind: "alarm",
      alarm: {
        title: "Alarm",
        message: "Your base is under attack!",
        serverId: LIVE_SERVER_ID,
        playerId: undefined,
      },
    };
    expect(decodePush({ data: LIVE_ALARM })).toEqual(expected);
    expect(decodePush({ data: reordered(LIVE_ALARM) })).toEqual(expected);
    // Moved as the live pushes moved them: body after title and message.
    const { body, ...rest } = LIVE_ALARM;
    expect(decodePush({ data: { ...rest, body } })).toEqual(expected);
  });

  it("reads an alarm's renamed title and message from beside body, never from inside it", () => {
    const body = JSON.stringify({
      ...JSON.parse(LIVE_ALARM.body!),
      title: "body title",
      message: "body message",
    });
    const out = decodePush({
      data: { ...LIVE_ALARM, body, title: "Front door", message: "Someone is at the door" },
    });
    expect(out).toMatchObject({
      kind: "alarm",
      alarm: { title: "Front door", message: "Someone is at the door" },
    });
  });

  it("falls back to the game's default title when an alarm's is missing", () => {
    const { title: _title, message: _message, ...rest } = LIVE_ALARM;
    expect(decodePush({ data: rest })).toMatchObject({
      kind: "alarm",
      alarm: { title: "Alarm", message: "" },
    });
  });

  it("returns a plugin's alert as ignored, with its body's field shapes only", () => {
    const out = decodePush({
      data: { ...LIVE_ALARM, body: JSON.stringify({ id: "x", name: "y", note: "" }) },
    });
    expect(out).toEqual({
      kind: "ignored",
      reason: "pluginAlert",
      payloadShape: { id: "string", name: "string", note: "empty string" },
    });
  });

  it.each(Object.entries(LIVE_TIMES))(
    "the service carries the live timing pair %s unchanged",
    async (_label, times) => {
      const { driver, emit } = makeFakeDriver();
      const svc = new FcmService({ driver });
      const alarms = vi.fn();
      svc.on("alarm", alarms);
      await svc.startListening(baseCreds);

      emit({ persistentId: LIVE_PERSISTENT_ID, notification: { data: LIVE_ALARM }, ...times });

      expect(alarms.mock.calls[0]?.[0]).toMatchObject(times);
    },
  );

  it("decodes the live server and entity pairings", () => {
    expect(decodePush({ data: LIVE_SERVER_PAIRING })).toMatchObject({
      kind: "serverPairing",
      pairing: { id: LIVE_SERVER_ID, name: "Test Server", playerToken: "1234567890" },
    });
    expect(decodePush({ data: reordered(LIVE_ENTITY_PAIRING) })).toMatchObject({
      kind: "entityPairing",
      pairing: { id: LIVE_SERVER_ID, entityId: 1234567, entityType: 2 },
    });
  });

  it("parses a server pairing with numeric coercion", () => {
    const out = decodePush({ data: { body: serverPairingBody() } });
    expect(out.kind).toBe("serverPairing");
    if (out.kind === "serverPairing") {
      expect(out.pairing.port).toBe(28017);
      expect(out.pairing.playerToken).toBe("PLAYER-SECRET");
    }
  });

  it("throws PairingError on missing required fields", () => {
    expect(() => decodePush({ data: { body: JSON.stringify({ type: "server" }) } })).toThrow(
      PairingError,
    );
  });

  it("reports the payload's field shapes, never its values, when a field is unusable", () => {
    const body = JSON.stringify({
      type: "server",
      ip: "",
      port: 28082,
      name: "My Server",
      id: "bd66965a-0000-4000-8000-000000000000",
      playerId: "",
      playerToken: "PLAYER-SECRET",
      extra: null,
    });
    let caught: unknown;
    try {
      decodePush({ data: { body } });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PairingError);
    const err = caught as PairingError;
    expect(err.message).toBe('pairing payload has an unusable (empty string) "playerId"');
    expect(err.payloadShape).toEqual({
      type: "string",
      ip: "empty string",
      port: "number",
      name: "string",
      id: "string",
      playerId: "empty string",
      playerToken: "string",
      extra: "null",
    });
    expect(JSON.stringify(err.payloadShape)).not.toContain("PLAYER-SECRET");
  });

  // Regression (live test 2026-11-16): since Facepunch's companion socket, a
  // server pairing push carries no ip/port. This is the exact field set seen.
  it("decodes a current server pairing that carries no ip or port", () => {
    const body = JSON.stringify({
      id: "ccaf8155-b9cd-42ff-a288-5942a31aba42",
      name: "My Server",
      desc: "",
      img: "",
      logo: "",
      url: "",
      playerId: "76561198000000000",
      playerToken: "-123456",
      type: "server",
    });
    const out = decodePush({ data: { body } });
    expect(out.kind).toBe("serverPairing");
    if (out.kind === "serverPairing") {
      expect(out.pairing.id).toBe("ccaf8155-b9cd-42ff-a288-5942a31aba42");
      expect(out.pairing.ip).toBeUndefined();
      expect(out.pairing.port).toBeUndefined();
      expect(out.pairing.playerToken).toBe("-123456");
    }
  });

  it("decodes an entity pairing without ip/port and never mistakes it for an alarm", () => {
    const body = JSON.stringify({
      id: "ccaf8155-b9cd-42ff-a288-5942a31aba42",
      name: "Smart Switch",
      title: "Smart Switch",
      playerId: "76561198000000000",
      playerToken: "42",
      type: "entity",
      entityId: "123456",
      entityType: "1",
    });
    const out = decodePush({ data: { body } });
    expect(out.kind).toBe("entityPairing");
    if (out.kind === "entityPairing") expect(out.pairing.entityId).toBe(123456);
  });

  // Entity ids are 64-bit; long-running servers issue ids above 2^32.
  function entityBody(entityId: unknown): string {
    return JSON.stringify({
      id: "ccaf8155-b9cd-42ff-a288-5942a31aba42",
      name: "Smart Switch",
      playerId: "76561198000000000",
      playerToken: "42",
      type: "entity",
      entityId,
      entityType: "1",
    });
  }

  it("keeps an entity id above 2^32 exactly", () => {
    const out = decodePush({ data: { body: entityBody("4294967301") } });
    expect(out.kind).toBe("entityPairing");
    if (out.kind === "entityPairing") expect(out.pairing.entityId).toBe(4294967301);
  });

  it.each([["9007199254740993"], ["-5"], ["12.5"], ["0x10"], [""]])(
    "rejects entity id %j instead of rounding it onto another id",
    (entityId) => {
      expect(() => decodePush({ data: { body: entityBody(entityId) } })).toThrow(PairingError);
    },
  );

  it("throws PairingError on an unrecognised type", () => {
    expect(() => decodePush({ data: { body: JSON.stringify({ type: "wat" }) } })).toThrow(
      PairingError,
    );
  });
});
