import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { AppConfig, PairedEntity, PairedServer, StoredCredentials } from "@conduit/bot-core";
import { MAX_PERSISTENT_IDS } from "@conduit/bot-core";

import {
  CredentialsUnreadableError,
  PersistentStateStore,
  SecureStorageUnavailableError,
  StateFileUnreadableError,
} from "./state-store.js";
import { FakeSecretBox, type DecryptedSecret } from "./secret-box.js";

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "conduit-store-"));
}

function makeServer(id: string): PairedServer {
  return {
    id,
    name: `Server ${id}`,
    desc: "desc",
    ip: "1.2.3.4",
    port: 28017,
    playerId: "765611980000000",
    playerToken: "PLAYER_TOKEN_SECRET",
    addedAt: new Date(0).toISOString(),
  };
}

function makeEntity(serverId: string, entityId: number): PairedEntity {
  return { serverId, entityId, entityType: "switch", label: `e${entityId}` };
}

function makeCreds(): StoredCredentials {
  return {
    fcm: {
      fcm: { token: "FCMTOK" },
      gcm: { androidId: "123" },
      expoPushToken: "ExponentPushToken[abc]",
      steamAuthToken: "STEAM_AUTH_TOKEN_SUPER_SECRET",
      steamTokenExpiresAt: new Date(0).toISOString(),
    },
    discordBotToken: "DISCORD_BOT_TOKEN_SECRET",
    steamTokenExpiresAt: new Date(0).toISOString(),
  };
}

const PUSHOVER = {
  appToken: "PUSHOVER_APP_TOKEN_SECRET",
  userKey: "PUSHOVER_USER_KEY_SECRET",
};

/** Decrypt `credentials.bin` in `dir` (written through a {@link FakeSecretBox}). */
async function readSecrets(dir: string): Promise<Record<string, any>> {
  const cipher = await fs.readFile(path.join(dir, "credentials.bin"));
  return JSON.parse((await new FakeSecretBox().decrypt(cipher)).plaintext) as Record<string, any>;
}

/**
 * A box whose key is gone: it cannot decrypt what was written before, as
 * `safeStorage` cannot once the data folder's `Local State` key is lost.
 */
class LostKeyBox extends FakeSecretBox {
  override async decrypt(): Promise<DecryptedSecret> {
    throw new Error(
      "Error while decrypting the ciphertext provided to safeStorage.decryptStringAsync.",
    );
  }
}

/** A box with no OS secure storage behind it. */
function unavailableBox(): FakeSecretBox {
  return Object.assign(new FakeSecretBox(), { available: false });
}

/** Save credentials, a paired server, a device and a handled push id in `dir`. */
async function seedSavedData(dir: string): Promise<void> {
  const store = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
  await store.load();
  await store.setCredentials(makeCreds());
  await store.upsertServer(makeServer("srv-a"));
  await store.upsertEntity(makeEntity("srv-a", 100));
  await store.addPersistentIds(["push-1"]);
}

/** Every file in `dir` with its bytes, to show that nothing was written, added or removed. */
async function filesIn(dir: string): Promise<Record<string, string>> {
  const files: Record<string, string> = {};
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    files[entry.name] = entry.isFile()
      ? (await fs.readFile(path.join(dir, entry.name))).toString("base64")
      : "(folder)";
  }
  return files;
}

/** Every write the store offers, each on a store whose load just failed. */
function everyWrite(store: PersistentStateStore): [string, () => Promise<void>][] {
  return [
    ["setConfig", () => store.setConfig({ ...store.getConfig(), controlChannelId: "chan-9" })],
    ["upsertServer", () => store.upsertServer(makeServer("srv-new"))],
    ["removeServer", () => store.removeServer("srv-a")],
    ["upsertEntity", () => store.upsertEntity(makeEntity("srv-a", 7))],
    ["removeEntity", () => store.removeEntity("srv-a", 100)],
    ["setCredentials", () => store.setCredentials(makeCreds())],
    ["addPersistentIds", () => store.addPersistentIds(["push-2"])],
    ["clearPersistentIds", () => store.clearPersistentIds()],
  ];
}

// These tests write real files in a temp dir. They take ~15 ms each, but a CI runner's
// disk can stall for seconds (one run took 8.7 s), so allow more than vitest's 5 s.
const REAL_FS_TIMEOUT_MS = 30_000;

describe("PersistentStateStore", { timeout: REAL_FS_TIMEOUT_MS }, () => {
  let dir: string;

  beforeEach(async () => {
    dir = await tmpDir();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("round-trips config, servers, entities, persistentIds across a reload", async () => {
    const s1 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s1.load();

    const config: AppConfig = {
      startOnLogin: true,
      controlChannelId: "chan-1",
      roleCapabilities: { admin: ["r1"], user: ["r2"] },
    };
    await s1.setConfig(config);
    await s1.upsertServer(makeServer("srv-a"));
    await s1.upsertServer(makeServer("srv-b"));
    await s1.upsertEntity(makeEntity("srv-a", 100));
    await s1.upsertEntity(makeEntity("srv-a", 101));
    await s1.addPersistentIds(["id1", "id2"]);
    await s1.addPersistentIds(["id2", "id3"]); // dedupe

    // Fresh instance reads the same dir.
    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();

    expect(s2.getConfig()).toEqual(config);
    expect(
      s2
        .listServers()
        .map((x) => x.id)
        .sort(),
    ).toEqual(["srv-a", "srv-b"]);
    expect(
      s2
        .listEntities("srv-a")
        .map((e) => e.entityId)
        .sort(),
    ).toEqual([100, 101]);
    expect((await s2.getPersistentIds()).sort()).toEqual(["id1", "id2", "id3"]);
  });

  it("round-trips a server's wipe date and owed device check across a reload", async () => {
    const s1 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s1.load();
    const checked: PairedServer = { ...makeServer("srv-a"), wipeTime: 1_733_400_000 };
    const owed: PairedServer = {
      ...makeServer("srv-b"),
      wipeTime: 1_733_500_000,
      deviceCheckPending: true,
    };
    await s1.upsertServer(checked);
    await s1.upsertServer(owed);
    await s1.upsertServer(makeServer("srv-c"));

    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    expect(s2.getServer("srv-a")).toEqual(checked);
    expect(s2.getServer("srv-b")).toEqual(owed);
    // A server that has neither (as in state files that predate them) reads without them.
    expect(s2.getServer("srv-c")).not.toHaveProperty("wipeTime");
    expect(s2.getServer("srv-c")).not.toHaveProperty("deviceCheckPending");
  });

  it("round-trips the push recovery record (bot-core's bookkeeping) across a reload", async () => {
    const s1 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s1.load();
    const config: AppConfig = {
      ...s1.getConfig(),
      pushRecovery: {
        lastAutoAttemptAt: 1_700_000_000_000,
        rejectedSince: 1_699_999_000_000,
        noticePosted: {
          kind: "rejected",
          since: 1_699_999_000_000,
          cause: "steam",
          channelId: "log-1",
        },
      },
    };
    await s1.setConfig(config);

    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    expect(s2.getConfig().pushRecovery).toEqual(config.pushRecovery);
  });

  it("caps persistentIds at MAX_PERSISTENT_IDS, evicting the oldest, across a reload", async () => {
    const s1 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s1.load();
    const ids = Array.from({ length: MAX_PERSISTENT_IDS + 2 }, (_, i) => `id${i}`);
    await s1.addPersistentIds(ids);

    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    const kept = await s2.getPersistentIds();
    expect(kept).toHaveLength(MAX_PERSISTENT_IDS);
    expect(kept).toEqual(ids.slice(2));
  });

  // bot-core clears them when it saves a new push device: they were the old one's.
  it("clearPersistentIds empties the list, and the empty list survives a reload", async () => {
    const s1 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s1.load();
    await s1.upsertServer(makeServer("srv-a"));
    await s1.setCredentials(makeCreds());
    await s1.addPersistentIds(["id1", "id2"]);

    await s1.clearPersistentIds();

    expect(await s1.getPersistentIds()).toEqual([]);
    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    expect(await s2.getPersistentIds()).toEqual([]);
    // Only the ids: everything else is as it was.
    expect(s2.listServers().map((x) => x.id)).toEqual(["srv-a"]);
    expect(await s2.getCredentials()).toEqual(makeCreds());
  });

  it("keeps the ids added after a clear, across a reload", async () => {
    const s1 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s1.load();
    await s1.addPersistentIds(["old-1", "old-2"]);

    // Not awaited one by one: the clear and the add queue their saves in order.
    await Promise.all([s1.clearPersistentIds(), s1.addPersistentIds(["new-1"])]);
    await s1.addPersistentIds(["new-2"]);

    expect(await s1.getPersistentIds()).toEqual(["new-1", "new-2"]);
    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    expect(await s2.getPersistentIds()).toEqual(["new-1", "new-2"]);
  });

  it("keeps an entity id above 2^32 exactly across a reload", async () => {
    const big = 2 ** 32 + 5;
    const s1 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s1.load();
    await s1.upsertEntity(makeEntity("srv-a", big));

    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    expect(s2.getEntity("srv-a", big)?.entityId).toBe(big);
  });

  // Live test 2026-11-16: an entity pairing push saved its push id and the new
  // device at the same moment; the second rename failed with EPERM.
  it("runs concurrent saves one at a time, and the file ends with every change", async () => {
    let renaming = 0;
    const rename = async (from: string, to: string): Promise<void> => {
      // Windows refuses a rename while another rename of the file is underway.
      if (renaming > 0) throw Object.assign(new Error("EPERM: rename"), { code: "EPERM" });
      renaming += 1;
      try {
        await new Promise((resolve) => setTimeout(resolve, 5));
        await fs.rename(from, to);
      } finally {
        renaming -= 1;
      }
    };
    const s1 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox(), rename });
    await s1.load();

    await Promise.all([
      s1.addPersistentIds(["push-1"]),
      s1.upsertEntity(makeEntity("srv-a", 1)),
      s1.addPersistentIds(["push-2"]),
    ]);

    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    expect(await s2.getPersistentIds()).toEqual(["push-1", "push-2"]);
    expect(s2.getEntity("srv-a", 1)).toBeDefined();
    expect((await fs.readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("retries a rename the OS briefly refuses", async () => {
    let refusals = 2;
    const rename = async (from: string, to: string): Promise<void> => {
      if (refusals-- > 0) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      await fs.rename(from, to);
    };
    const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox(), rename });
    await s.load();

    await s.addPersistentIds(["push-1"]);
    expect(await s.getPersistentIds()).toEqual(["push-1"]);
  });

  it("gives up on a persistent rename failure, removing its temp file", async () => {
    const s = new PersistentStateStore({
      dataDir: dir,
      secretBox: new FakeSecretBox(),
      rename: async () => {
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      },
    });
    await fs.writeFile(path.join(dir, "state.json"), JSON.stringify({ version: 1 }));
    await s.load();

    await expect(s.addPersistentIds(["push-1"])).rejects.toThrow("ENOSPC");
    expect((await fs.readdir(dir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  it("removes temp files left behind by an earlier run at load", async () => {
    await fs.writeFile(path.join(dir, "state.json.15332.1794855216437.tmp"), "{}");
    await fs.writeFile(path.join(dir, "other.tmp"), "keep");
    const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s.load();

    const files = await fs.readdir(dir);
    expect(files).not.toContain("state.json.15332.1794855216437.tmp");
    expect(files).toContain("other.tmp");
  });

  it("clear() waits for a save in flight, so it cannot bring the old state back", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s.load();

    const saving = s.addPersistentIds(["push-1"]);
    await s.clear();
    await saving;

    expect(await fs.readdir(dir)).not.toContain("state.json");
  });

  it("clear() wipes all state + credentials and deletes both backing files", async () => {
    const s1 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s1.load();
    await s1.setConfig({
      startOnLogin: true,
      controlChannelId: "chan-1",
      roleCapabilities: { admin: ["r1"], user: ["r2"] },
    });
    await s1.upsertServer(makeServer("srv-a"));
    await s1.upsertEntity(makeEntity("srv-a", 100));
    await s1.addPersistentIds(["id1"]);
    await s1.setCredentials(makeCreds());

    await s1.clear();

    // In-memory: vanilla defaults, nothing paired, no credentials.
    expect(s1.listServers()).toEqual([]);
    expect(s1.listEntities("srv-a")).toEqual([]);
    expect(await s1.getPersistentIds()).toEqual([]);
    expect(await s1.getCredentials()).toBeUndefined();
    expect(s1.getConfig().controlChannelId).toBeUndefined();

    // On disk: both files are gone.
    await expect(fs.access(path.join(dir, "state.json"))).rejects.toThrow();
    await expect(fs.access(path.join(dir, "credentials.bin"))).rejects.toThrow();

    // A fresh instance over the same dir loads an empty, vanilla document.
    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    expect(s2.listServers()).toEqual([]);
    expect(await s2.getCredentials()).toBeUndefined();
  });

  it("removeServer cascades to its entities", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s.load();
    await s.upsertServer(makeServer("srv-a"));
    await s.upsertEntity(makeEntity("srv-a", 1));
    await s.removeServer("srv-a");
    expect(s.getServer("srv-a")).toBeUndefined();
    expect(s.listEntities("srv-a")).toEqual([]);
  });

  it("encrypts credentials at rest — the raw token never appears on disk", async () => {
    const box = new FakeSecretBox();
    const s = new PersistentStateStore({ dataDir: dir, secretBox: box });
    await s.load();
    const creds = makeCreds();
    await s.setCredentials(creds);

    // The credentials file exists and is NOT plaintext.
    const credFile = path.join(dir, "credentials.bin");
    const bytes = await fs.readFile(credFile);
    const asText = bytes.toString("utf8");
    expect(asText).not.toContain("STEAM_AUTH_TOKEN_SUPER_SECRET");
    expect(asText).not.toContain("DISCORD_BOT_TOKEN_SECRET");
    expect(asText).not.toContain("PLAYER");

    // The non-secret state.json must never contain credential material either.
    const stateText = await fs.readFile(path.join(dir, "state.json"), "utf8");
    expect(stateText).not.toContain("STEAM_AUTH_TOKEN_SUPER_SECRET");
    expect(stateText).not.toContain("DISCORD_BOT_TOKEN_SECRET");

    // And it round-trips back through the box.
    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    expect(await s2.getCredentials()).toEqual(creds);
  });

  it("keeps player tokens and Pushover keys out of state.json — encrypted at rest", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s.load();
    await s.setCredentials(makeCreds());
    await s.upsertServer(makeServer("srv-a"));
    await s.setConfig({ ...s.getConfig(), pushover: PUSHOVER });

    const stateText = await fs.readFile(path.join(dir, "state.json"), "utf8");
    expect(stateText).not.toContain("PLAYER_TOKEN_SECRET");
    expect(stateText).not.toContain("PUSHOVER_APP_TOKEN_SECRET");
    expect(stateText).not.toContain("PUSHOVER_USER_KEY_SECRET");
    expect(stateText).not.toMatch(/playerToken|pushover|appToken|userKey/);
    // The non-secret server fields stay readable.
    expect(stateText).toContain("Server srv-a");

    const credText = (await fs.readFile(path.join(dir, "credentials.bin"))).toString("utf8");
    expect(credText).not.toContain("PLAYER_TOKEN_SECRET");
    expect(credText).not.toContain("PUSHOVER_APP_TOKEN_SECRET");
    expect(credText).not.toContain("PUSHOVER_USER_KEY_SECRET");
    expect(await readSecrets(dir)).toMatchObject({
      serverSecrets: { "srv-a": { playerToken: "PLAYER_TOKEN_SECRET" } },
      pushover: PUSHOVER,
    });
  });

  it("round-trips player tokens and Pushover keys across a reload", async () => {
    const s1 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s1.load();
    await s1.upsertServer(makeServer("srv-a"));
    await s1.upsertServer({ ...makeServer("srv-b"), playerToken: "OTHER_TOKEN" });
    await s1.setConfig({ ...s1.getConfig(), controlChannelId: "chan-1", pushover: PUSHOVER });
    await s1.setCredentials(makeCreds());

    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    expect(s2.getServer("srv-a")).toEqual(makeServer("srv-a"));
    expect(s2.getServer("srv-b")?.playerToken).toBe("OTHER_TOKEN");
    expect(s2.getConfig().pushover).toEqual(PUSHOVER);
    expect(s2.getConfig().controlChannelId).toBe("chan-1");
    expect(await s2.getCredentials()).toEqual(makeCreds());

    // Clearing the Pushover keys removes them from the encrypted store as well.
    const { pushover: _pushover, ...withoutPushover } = s2.getConfig();
    await s2.setConfig(withoutPushover);
    const s3 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s3.load();
    expect(s3.getConfig().pushover).toBeUndefined();
    expect((await readSecrets(dir)).pushover).toBeUndefined();
  });

  it("removeServer drops that server's player token from the encrypted store", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s.load();
    await s.upsertServer(makeServer("srv-a"));
    await s.upsertServer({ ...makeServer("srv-b"), playerToken: "OTHER_TOKEN" });

    await s.removeServer("srv-a");

    expect((await readSecrets(dir)).serverSecrets).toEqual({
      "srv-b": { playerToken: "OTHER_TOKEN" },
    });
    const s2 = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s2.load();
    expect(s2.getServer("srv-a")).toBeUndefined();
    expect(s2.getServer("srv-b")?.playerToken).toBe("OTHER_TOKEN");
  });

  it("writes a new token before state.json names its server, and removes it after", async () => {
    const renamed: string[] = [];
    const rename = async (from: string, to: string): Promise<void> => {
      renamed.push(path.basename(to));
      await fs.rename(from, to);
    };
    const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox(), rename });
    await s.load();
    renamed.length = 0;

    await s.upsertServer(makeServer("srv-a"));
    expect(renamed).toEqual(["credentials.bin", "state.json"]);

    renamed.length = 0;
    await s.removeServer("srv-a");
    expect(renamed).toEqual(["state.json", "credentials.bin"]);

    // A save that changes no secret leaves credentials.bin alone.
    renamed.length = 0;
    await s.addPersistentIds(["push-1"]);
    expect(renamed).toEqual(["state.json"]);
  });

  it("refuses a new player token or Pushover key when the SecretBox is unavailable, writing no plaintext", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: unavailableBox() });
    await s.load();

    await expect(s.upsertServer(makeServer("srv-a"))).rejects.toThrow(
      SecureStorageUnavailableError,
    );
    await expect(s.setConfig({ ...s.getConfig(), pushover: PUSHOVER })).rejects.toThrow(
      SecureStorageUnavailableError,
    );
    // Memory is left as it was: no pairing the disk could not keep.
    expect(s.getServer("srv-a")).toBeUndefined();
    expect(s.getConfig().pushover).toBeUndefined();

    // Non-secret changes still save.
    await s.addPersistentIds(["push-1"]);
    await s.upsertEntity(makeEntity("srv-a", 1));

    const stateText = await fs.readFile(path.join(dir, "state.json"), "utf8");
    expect(stateText).toContain("push-1");
    expect(stateText).not.toContain("PLAYER_TOKEN_SECRET");
    expect(stateText).not.toContain("PUSHOVER_APP_TOKEN_SECRET");
    expect(stateText).not.toContain("PUSHOVER_USER_KEY_SECRET");
    expect(await fs.readdir(dir)).not.toContain("credentials.bin");
  });

  it("returns undefined credentials when none are stored", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s.load();
    expect(await s.getCredentials()).toBeUndefined();
  });

  it("refuses to persist credentials when the SecretBox is unavailable", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: unavailableBox() });
    await s.load();
    await expect(s.setCredentials(makeCreds())).rejects.toThrow(/secure storage/i);
  });
});

/**
 * A rename seam that, once told to, lets `skip` renames through and then fails
 * (ENOSPC, which is not retried) the next `n`; otherwise it renames.
 */
function faultyRename(): {
  rename: (from: string, to: string) => Promise<void>;
  failNext: (n?: number, skip?: number) => void;
} {
  let skips = 0;
  let failures = 0;
  return {
    rename: async (from, to) => {
      if (skips > 0) {
        skips -= 1;
      } else if (failures > 0) {
        failures -= 1;
        throw Object.assign(new Error("ENOSPC: rename"), { code: "ENOSPC" });
      }
      await fs.rename(from, to);
    },
    failNext: (n = 1, skip = 0) => {
      failures = n;
      skips = skip;
    },
  };
}

/** Everything a store reads back, to compare before and after a refused write. */
async function readBack(store: PersistentStateStore): Promise<Record<string, unknown>> {
  return {
    config: store.getConfig(),
    servers: store.listServers(),
    entities: store.listEntities("srv-a"),
    persistentIds: await store.getPersistentIds(),
    credentials: await store.getCredentials(),
  };
}

/** Another sign-in than {@link makeCreds}, so saving it changes `credentials.bin`. */
function otherCreds(): StoredCredentials {
  return { ...makeCreds(), discordBotToken: "OTHER_DISCORD_BOT_TOKEN" };
}

// A write changes memory before its save; a save that fails must take the change
// back, or every reader sees a value the files lack and the next save writes it.
describe("PersistentStateStore: a write whose save fails", { timeout: REAL_FS_TIMEOUT_MS }, () => {
  let dir: string;

  beforeEach(async () => {
    dir = await tmpDir();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  /** A loaded store over `dir` holding a config, a sign-in, a server, a device and a push id. */
  async function seededStore(rename: (from: string, to: string) => Promise<void>) {
    const store = new PersistentStateStore({
      dataDir: dir,
      secretBox: new FakeSecretBox(),
      rename,
    });
    await store.load();
    await store.setConfig({ ...store.getConfig(), controlChannelId: "chan-1" });
    await store.setCredentials(makeCreds());
    await store.upsertServer(makeServer("srv-a"));
    await store.upsertEntity(makeEntity("srv-a", 100));
    await store.addPersistentIds(["push-1"]);
    return store;
  }

  /** A fresh store's view of what `dir` holds. */
  async function reloaded(): Promise<PersistentStateStore> {
    const store = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await store.load();
    return store;
  }

  // Each one changes a file, so each one reaches a rename.
  it.each<[string, (store: PersistentStateStore) => Promise<void>]>([
    ["setConfig", (s) => s.setConfig({ ...s.getConfig(), controlChannelId: "chan-9" })],
    ["upsertServer", (s) => s.upsertServer(makeServer("srv-new"))],
    ["removeServer", (s) => s.removeServer("srv-a")],
    ["setCredentials", (s) => s.setCredentials(otherCreds())],
    ["upsertEntity", (s) => s.upsertEntity(makeEntity("srv-a", 7))],
    ["removeEntity", (s) => s.removeEntity("srv-a", 100)],
    ["addPersistentIds", (s) => s.addPersistentIds(["push-2"])],
    ["clearPersistentIds", (s) => s.clearPersistentIds()],
  ])(
    "%s rejects, reads as before, and no later save writes the refused change",
    async (_name, write) => {
      const { rename, failNext } = faultyRename();
      const store = await seededStore(rename);
      const before = await readBack(store);

      failNext();
      await expect(write(store)).rejects.toThrow("ENOSPC");

      expect(await readBack(store)).toEqual(before);
      // An unrelated write that saves carries nothing of the refused one.
      await store.upsertEntity(makeEntity("srv-z", 999));
      expect(await readBack(store)).toEqual(before);
      const fresh = await reloaded();
      expect(await readBack(fresh)).toEqual(before);
      expect(fresh.getEntity("srv-z", 999)).toBeDefined();
    },
  );

  it("a failed setCredentials leaves the previous sign-in, in memory and on disk", async () => {
    const { rename, failNext } = faultyRename();
    const store = await seededStore(rename);

    failNext();
    await expect(store.setCredentials(otherCreds())).rejects.toThrow("ENOSPC");

    expect(await store.getCredentials()).toEqual(makeCreds());
    expect((await readSecrets(dir)).credentials).toEqual(makeCreds());
  });

  // Removing a server leaves its token in the first credentials.bin write (the
  // union), so the renames are state.json, then credentials.bin without it.
  it("a save that fails after it wrote state.json leaves memory as the files read back", async () => {
    const { rename, failNext } = faultyRename();
    const store = await seededStore(rename);

    failNext(1, 1);
    await expect(store.removeServer("srv-a")).rejects.toThrow("ENOSPC");

    // state.json no longer names the server: memory does not bring it back.
    expect(store.listServers()).toEqual([]);
    expect(store.listEntities("srv-a")).toEqual([]);
    const fresh = await reloaded();
    expect(fresh.listServers()).toEqual([]);
    expect(fresh.listEntities("srv-a")).toEqual([]);
  });

  it("a save that fails after it wrote state.json keeps the plain change and the removed secret, as the files do", async () => {
    const { rename, failNext } = faultyRename();
    const store = await seededStore(rename);
    await store.setConfig({ ...store.getConfig(), pushover: PUSHOVER });

    failNext(1, 1);
    const { pushover: _pushover, ...config } = store.getConfig();
    await expect(store.setConfig({ ...config, controlChannelId: "chan-9" })).rejects.toThrow(
      "ENOSPC",
    );

    const fresh = await reloaded();
    for (const s of [store, fresh]) {
      expect(s.getConfig().controlChannelId).toBe("chan-9");
      expect(s.getConfig().pushover).toEqual(PUSHOVER);
    }
  });

  it("keeps a write that saved after an earlier one, made while that one's save was pending, failed", async () => {
    const { rename, failNext } = faultyRename();
    const store = await seededStore(rename);

    failNext();
    const first = store.setConfig({ ...store.getConfig(), controlChannelId: "chan-9" });
    const second = store.addPersistentIds(["push-2"]);
    await expect(first).rejects.toThrow("ENOSPC");
    await second;

    // Only the second write's change is promised: the first's save failed with
    // another write already made on top of it, which may carry it (accepted).
    expect(await store.getPersistentIds()).toEqual(["push-1", "push-2"]);
    expect(await (await reloaded()).getPersistentIds()).toEqual(["push-1", "push-2"]);
  });

  it("puts memory back to the last save when overlapping writes all fail", async () => {
    const { rename, failNext } = faultyRename();
    const store = await seededStore(rename);
    const before = await readBack(store);

    failNext(Infinity);
    const first = store.setConfig({ ...store.getConfig(), controlChannelId: "chan-9" });
    const second = store.addPersistentIds(["push-2"]);
    await expect(first).rejects.toThrow("ENOSPC");
    await expect(second).rejects.toThrow("ENOSPC");

    expect(await readBack(store)).toEqual(before);
  });

  it("a clear() made while a save fails leaves memory empty, not the old document", async () => {
    const { rename, failNext } = faultyRename();
    const store = await seededStore(rename);

    failNext(Infinity);
    const write = store.setConfig({ ...store.getConfig(), controlChannelId: "chan-9" });
    const clearing = store.clear();
    await expect(write).rejects.toThrow("ENOSPC");
    await clearing;

    expect(store.getConfig().controlChannelId).toBeUndefined();
    expect(store.listServers()).toEqual([]);
    expect(store.listEntities("srv-a")).toEqual([]);
    expect(await store.getPersistentIds()).toEqual([]);
    expect(await store.getCredentials()).toBeUndefined();
    expect(await filesIn(dir)).toEqual({});
  });
});

// A file that is there but cannot be read may hold paired servers and sign-ins
// that are only out of reach for now. Taken for an empty one, the next save
// would overwrite it; so the load fails, and both files stay as they are.
describe(
  "PersistentStateStore: saved data that cannot be read",
  { timeout: REAL_FS_TIMEOUT_MS },
  () => {
    let dir: string;

    beforeEach(async () => {
      dir = await tmpDir();
    });
    afterEach(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    it("fails the load when credentials.bin cannot be decrypted, and leaves both files as they were", async () => {
      await seedSavedData(dir);
      // Left by an earlier run: a failed load removes nothing, not even this.
      await fs.writeFile(path.join(dir, "credentials.bin.15332.1794855216437.tmp"), "half-written");
      const before = await filesIn(dir);
      const store = new PersistentStateStore({ dataDir: dir, secretBox: new LostKeyBox() });

      const failure = await store.load().catch((err: unknown) => err);

      expect(failure).toBeInstanceOf(CredentialsUnreadableError);
      expect(failure).toMatchObject({ name: "CredentialsUnreadableError", reason: "decrypt" });
      expect(((failure as Error).cause as Error).message).toContain(
        "safeStorage.decryptStringAsync",
      );
      expect(await filesIn(dir)).toEqual(before);
      // Nothing of the unread files is taken into memory either.
      expect(store.listServers()).toEqual([]);
      expect(await store.getCredentials()).toBeUndefined();
    });

    it("fails the load when credentials.bin decrypts to something else, without quoting it", async () => {
      await seedSavedData(dir);
      const before = await filesIn(dir);
      // Another key: the bytes "decrypt", to text that is not the saved document.
      const store = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox(0x11) });

      const failure = await store.load().catch((err: unknown) => err);

      expect(failure).toMatchObject({ name: "CredentialsUnreadableError", reason: "format" });
      // No cause: a JSON SyntaxError quotes the text it failed on, here secrets.
      expect((failure as Error).cause).toBeUndefined();
      expect(await filesIn(dir)).toEqual(before);
    });

    it("fails the load when credentials.bin decrypts to JSON that is not the saved document", async () => {
      await fs.writeFile(
        path.join(dir, "credentials.bin"),
        await new FakeSecretBox().encrypt("[1,2,3]"),
      );
      const before = await filesIn(dir);
      const store = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });

      await expect(store.load()).rejects.toMatchObject({
        name: "CredentialsUnreadableError",
        reason: "format",
      });
      expect(await filesIn(dir)).toEqual(before);
    });

    it.each([
      ["cut short", '{"version":1,"config":{"startOnLo'],
      ["empty", ""],
      ["not JSON at all", "this is not json"],
      ["null", "null"],
      ["a list", "[]"],
      ["a bare number", "42"],
      ["servers that are not a list", '{"version":1,"servers":{"id":"srv-a"}}'],
      ["a server that is not an object", '{"version":1,"servers":[null]}'],
    ])(
      "fails the load when state.json is %s, and leaves both files as they were",
      async (_what, text) => {
        await seedSavedData(dir);
        await fs.writeFile(path.join(dir, "state.json"), text);
        const before = await filesIn(dir);
        const store = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });

        const failure = await store.load().catch((err: unknown) => err);

        expect(failure).toBeInstanceOf(StateFileUnreadableError);
        expect(failure).toMatchObject({ name: "StateFileUnreadableError", reason: "format" });
        // No cause: a JSON SyntaxError quotes the file's text, and the error is logged.
        expect((failure as Error).cause).toBeUndefined();
        expect(await filesIn(dir)).toEqual(before);
        expect(store.listServers()).toEqual([]);
        // The credentials were readable, but a load that failed loads nothing.
        expect(await store.getCredentials()).toBeUndefined();
      },
    );

    it("fails the load when state.json is invalid and there is no credentials.bin", async () => {
      await fs.writeFile(path.join(dir, "state.json"), "{ not json");
      const before = await filesIn(dir);
      const store = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });

      await expect(store.load()).rejects.toBeInstanceOf(StateFileUnreadableError);
      expect(await filesIn(dir)).toEqual(before);
    });

    it.each([
      ["state.json", "StateFileUnreadableError"],
      ["credentials.bin", "CredentialsUnreadableError"],
    ])("fails the load when %s is there but cannot be opened", async (file, name) => {
      // A folder of that name: it exists, and reading it as a file fails.
      await fs.mkdir(path.join(dir, file));
      const store = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });

      const failure = await store.load().catch((err: unknown) => err);

      expect(failure).toMatchObject({ name, reason: "read" });
      expect((failure as Error).cause).toBeInstanceOf(Error);
      expect(await filesIn(dir)).toEqual({ [file]: "(folder)" });
    });

    it("fails the load when there are saved secrets and no secure storage to decrypt them", async () => {
      await seedSavedData(dir);
      const before = await filesIn(dir);
      const store = new PersistentStateStore({ dataDir: dir, secretBox: unavailableBox() });

      await expect(store.load()).rejects.toBeInstanceOf(SecureStorageUnavailableError);
      expect(await filesIn(dir)).toEqual(before);
      await expect(store.addPersistentIds(["push-2"])).rejects.toBeInstanceOf(
        SecureStorageUnavailableError,
      );
      expect(await filesIn(dir)).toEqual(before);
    });

    it.each([
      [
        "credentials.bin cannot be decrypted",
        new LostKeyBox(),
        undefined,
        CredentialsUnreadableError,
      ],
      ["state.json is not valid JSON", new FakeSecretBox(), "{ not json", StateFileUnreadableError],
    ])(
      "refuses every write after a load that failed because %s, changing no file",
      async (_why, secretBox, stateText, errorClass) => {
        await seedSavedData(dir);
        if (stateText !== undefined) await fs.writeFile(path.join(dir, "state.json"), stateText);
        const before = await filesIn(dir);
        const store = new PersistentStateStore({ dataDir: dir, secretBox });
        await expect(store.load()).rejects.toBeInstanceOf(errorClass);

        for (const [name, write] of everyWrite(store)) {
          await expect(write(), name).rejects.toBeInstanceOf(errorClass);
        }

        expect(await filesIn(dir)).toEqual(before);
        // Refused before memory was touched, so nothing reads as saved.
        expect(store.listServers()).toEqual([]);
        expect(store.listEntities("srv-a")).toEqual([]);
        expect(await store.getPersistentIds()).toEqual([]);
        expect(await store.getCredentials()).toBeUndefined();
        expect(store.getConfig().controlChannelId).toBeUndefined();
      },
    );

    it("clear() after a failed load deletes both files and accepts writes again", async () => {
      await seedSavedData(dir);
      const store = new PersistentStateStore({ dataDir: dir, secretBox: new LostKeyBox() });
      await expect(store.load()).rejects.toBeInstanceOf(CredentialsUnreadableError);

      await store.clear();

      expect(await filesIn(dir)).toEqual({});
      // As bot-core's next start does: the load finds nothing and starts empty.
      await store.load();
      expect(store.listServers()).toEqual([]);
      await store.setCredentials(makeCreds());
      await store.upsertServer(makeServer("srv-b"));
      expect(Object.keys(await filesIn(dir)).sort()).toEqual(["credentials.bin", "state.json"]);
      expect((await readSecrets(dir)).serverSecrets).toEqual({
        "srv-b": { playerToken: "PLAYER_TOKEN_SECRET" },
      });
    });

    it("a later load that succeeds ends the refusal", async () => {
      await seedSavedData(dir);
      const good = await fs.readFile(path.join(dir, "state.json"));
      await fs.writeFile(path.join(dir, "state.json"), "{ not json");
      const store = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
      await expect(store.load()).rejects.toBeInstanceOf(StateFileUnreadableError);

      // Put right by hand, outside Conduit.
      await fs.writeFile(path.join(dir, "state.json"), good);
      await store.load();

      expect(store.listServers().map((server) => server.id)).toEqual(["srv-a"]);
      await store.addPersistentIds(["push-2"]);
      expect(await store.getPersistentIds()).toEqual(["push-1", "push-2"]);
    });

    it("still takes missing files for nothing saved, with or without secure storage", async () => {
      const store = new PersistentStateStore({ dataDir: dir, secretBox: unavailableBox() });

      await store.load();

      expect(store.listServers()).toEqual([]);
      expect(await store.getCredentials()).toBeUndefined();
      expect(Object.keys(await filesIn(dir)).sort()).toEqual(["state.json"]);
    });
  },
);

/** A logger that keeps what it was told, to check what the store logged. */
function recordingLogger() {
  const lines: { level: string; msg?: string }[] = [];
  const at =
    (level: string) =>
    (_obj: unknown, msg?: string): void => {
      lines.push({ level, msg });
    };
  return {
    lines,
    logger: { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") },
  };
}

/** A rename seam that records each target's file name, then renames. */
function recordingRename(inner: (from: string, to: string) => Promise<void> = fs.rename) {
  const renamed: string[] = [];
  return {
    renamed,
    rename: async (from: string, to: string): Promise<void> => {
      renamed.push(path.basename(to));
      await inner(from, to);
    },
  };
}

/** A box that counts its encryptions. */
class CountingBox extends FakeSecretBox {
  encryptions = 0;
  override async encrypt(plaintext: string): Promise<Buffer> {
    this.encryptions += 1;
    return super.encrypt(plaintext);
  }
}

/** A box whose availability answer waits until the test opens its gate. */
class GatedBox extends FakeSecretBox {
  private gate?: Promise<void>;
  private release?: () => void;
  close(): void {
    this.gate = new Promise((resolve) => {
      this.release = resolve;
    });
  }
  open(): void {
    this.release?.();
    this.gate = undefined;
  }
  override async isAvailable(): Promise<boolean> {
    if (this.gate) await this.gate;
    return super.isAvailable();
  }
}

// Electron's safeStorage answers asynchronously; a write must still show in
// memory at once, as bot-core's read-change-write setters rely on.
describe("PersistentStateStore: an asynchronous SecretBox", { timeout: REAL_FS_TIMEOUT_MS }, () => {
  let dir: string;

  beforeEach(async () => {
    dir = await tmpDir();
  });
  afterEach(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });

  it("a write shows in reads before its save settles", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await s.load();

    const saving = s.setConfig({ ...s.getConfig(), controlChannelId: "c" });
    expect(s.getConfig().controlChannelId).toBe("c");
    await saving;
  });

  it("never waits on the box before applying a write, so two read-change-writes both keep", async () => {
    const box = new GatedBox();
    const s = new PersistentStateStore({ dataDir: dir, secretBox: box });
    await s.load();

    box.close();
    const first = s.setConfig({ ...s.getConfig(), controlChannelId: "chan-1" });
    expect(s.getConfig().controlChannelId).toBe("chan-1");
    const second = s.setConfig({ ...s.getConfig(), loggingChannelId: "log-1" });
    expect(s.getConfig()).toMatchObject({ controlChannelId: "chan-1", loggingChannelId: "log-1" });
    box.open();
    await Promise.all([first, second]);

    expect(s.getConfig()).toMatchObject({ controlChannelId: "chan-1", loggingChannelId: "log-1" });
    const fresh = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await fresh.load();
    expect(fresh.getConfig()).toMatchObject({
      controlChannelId: "chan-1",
      loggingChannelId: "log-1",
    });
  });

  it("refuses every secret change when the box is unavailable at load, leaving memory as it was in the same turn", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: unavailableBox() });
    await s.load();

    const pairing = s.upsertServer(makeServer("srv-a"));
    expect(s.getServer("srv-a")).toBeUndefined();
    await expect(pairing).rejects.toBeInstanceOf(SecureStorageUnavailableError);

    const pushover = s.setConfig({ ...s.getConfig(), pushover: PUSHOVER });
    expect(s.getConfig().pushover).toBeUndefined();
    await expect(pushover).rejects.toBeInstanceOf(SecureStorageUnavailableError);

    const signIn = s.setCredentials(makeCreds());
    expect(await s.getCredentials()).toBeUndefined();
    await expect(signIn).rejects.toBeInstanceOf(SecureStorageUnavailableError);

    // Non-secret changes still save, and nothing secret reaches the disk.
    await s.addPersistentIds(["push-1"]);
    const stateText = await fs.readFile(path.join(dir, "state.json"), "utf8");
    expect(stateText).toContain("push-1");
    expect(stateText).not.toMatch(/PLAYER_TOKEN_SECRET|PUSHOVER_|DISCORD_BOT_TOKEN_SECRET/);
    expect(await fs.readdir(dir)).not.toContain("credentials.bin");
  });

  it("refuses a secret change when the box went away after load, changing no file", async () => {
    await seedSavedData(dir);
    const box = new FakeSecretBox();
    const s = new PersistentStateStore({ dataDir: dir, secretBox: box });
    await s.load();
    const before = await readBack(s);
    const filesBefore = await filesIn(dir);

    box.available = false;
    await expect(s.setCredentials(otherCreds())).rejects.toBeInstanceOf(
      SecureStorageUnavailableError,
    );

    expect(await readBack(s)).toEqual(before);
    expect(await filesIn(dir)).toEqual(filesBefore);

    // A non-secret write still saves.
    await s.addPersistentIds(["push-2"]);
    expect(await s.getPersistentIds()).toEqual(["push-1", "push-2"]);

    // The store now knows: the next secret change is refused before it shows.
    const pairing = s.upsertServer(makeServer("srv-b"));
    expect(s.getServer("srv-b")).toBeUndefined();
    await expect(pairing).rejects.toBeInstanceOf(SecureStorageUnavailableError);
    expect((await readSecrets(dir)).credentials).toEqual(makeCreds());
  });

  it("refuses a change that only removes a secret when the box went away after load, changing no file", async () => {
    await seedSavedData(dir);
    const box = new FakeSecretBox();
    const s = new PersistentStateStore({ dataDir: dir, secretBox: box });
    await s.load();
    await s.setConfig({ ...s.getConfig(), pushover: PUSHOVER });
    const before = await readBack(s);
    const filesBefore = await filesIn(dir);

    box.available = false;
    await expect(s.removeServer("srv-a")).rejects.toBeInstanceOf(SecureStorageUnavailableError);
    expect(await readBack(s)).toEqual(before);
    expect(await filesIn(dir)).toEqual(filesBefore);

    // The store knows now, so this one is refused before it shows.
    const { pushover: _pushover, ...withoutPushover } = s.getConfig();
    const clearing = s.setConfig(withoutPushover);
    expect(s.getConfig().pushover).toEqual(PUSHOVER);
    await expect(clearing).rejects.toBeInstanceOf(SecureStorageUnavailableError);
    expect(await readBack(s)).toEqual(before);
    expect(await filesIn(dir)).toEqual(filesBefore);

    const fresh = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
    await fresh.load();
    expect(fresh.getServer("srv-a")?.playerToken).toBe("PLAYER_TOKEN_SECRET");
  });

  // An accepted gap (module header): until a save has found the box gone, a
  // non-secret write made beside a secret one is refused with it.
  it("refuses a non-secret write made in the same turn as a secret one after the box went away, leaving memory and files as they were", async () => {
    await seedSavedData(dir);
    const box = new FakeSecretBox();
    const s = new PersistentStateStore({ dataDir: dir, secretBox: box });
    await s.load();
    const before = await readBack(s);
    const filesBefore = await filesIn(dir);

    box.available = false;
    const signIn = s.setCredentials(otherCreds());
    const pushId = s.addPersistentIds(["push-2"]);
    await expect(signIn).rejects.toBeInstanceOf(SecureStorageUnavailableError);
    await expect(pushId).rejects.toBeInstanceOf(SecureStorageUnavailableError);

    expect(await readBack(s)).toEqual(before);
    expect(await filesIn(dir)).toEqual(filesBefore);

    // Once the store knows, the same non-secret write saves.
    await s.addPersistentIds(["push-2"]);
    expect(await s.getPersistentIds()).toEqual(["push-1", "push-2"]);
  });

  it("saves a secret again once the box is back", async () => {
    const box = unavailableBox();
    const s = new PersistentStateStore({ dataDir: dir, secretBox: box });
    await s.load();
    await expect(s.setCredentials(makeCreds())).rejects.toBeInstanceOf(
      SecureStorageUnavailableError,
    );

    box.available = true;
    // Any save asks the box again.
    await s.addPersistentIds(["push-1"]);
    await s.setCredentials(makeCreds());

    expect(await s.getCredentials()).toEqual(makeCreds());
    expect((await readSecrets(dir)).credentials).toEqual(makeCreds());
  });

  it("a refused secret change asks the box again, so the next try saves once it is back", async () => {
    const box = unavailableBox();
    const s = new PersistentStateStore({ dataDir: dir, secretBox: box });
    await s.load();

    box.available = true;
    // Decided from the answer the load had: refused, and the box is asked again.
    await expect(s.setCredentials(makeCreds())).rejects.toBeInstanceOf(
      SecureStorageUnavailableError,
    );
    await s.setCredentials(makeCreds());

    expect((await readSecrets(dir)).credentials).toEqual(makeCreds());
  });

  it("fails the load, changing no file, when the box cannot say whether it is available", async () => {
    await seedSavedData(dir);
    const before = await filesIn(dir);
    const box = new FakeSecretBox();
    box.isAvailable = async () => {
      throw new Error("the encryptor did not start");
    };
    const s = new PersistentStateStore({ dataDir: dir, secretBox: box });

    await expect(s.load()).rejects.toBeInstanceOf(SecureStorageUnavailableError);
    expect(await filesIn(dir)).toEqual(before);
  });

  it("refuses a secret written before load() on an unavailable box, and writes no credentials.bin", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: unavailableBox() });

    await expect(s.setCredentials(makeCreds())).rejects.toBeInstanceOf(
      SecureStorageUnavailableError,
    );

    expect(await s.getCredentials()).toBeUndefined();
    expect(await fs.readdir(dir)).not.toContain("credentials.bin");
  });

  it("saves a secret written before load() on an available box, encrypted", async () => {
    const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });

    await s.setCredentials(makeCreds());

    const bytes = (await fs.readFile(path.join(dir, "credentials.bin"))).toString("utf8");
    expect(bytes).not.toContain("STEAM_AUTH_TOKEN_SUPER_SECRET");
    expect((await readSecrets(dir)).credentials).toEqual(makeCreds());
  });
});

// safeStorage may ask for data to be encrypted again (a rotated key); the old
// bytes still decrypt, so the rewrite is best-effort and the next start retries.
describe(
  "PersistentStateStore: a key the box asks to encrypt again",
  { timeout: REAL_FS_TIMEOUT_MS },
  () => {
    let dir: string;

    beforeEach(async () => {
      dir = await tmpDir();
    });
    afterEach(async () => {
      await fs.rm(dir, { recursive: true, force: true });
    });

    /** {@link seedSavedData} plus Pushover keys. */
    async function seedWithPushover(): Promise<void> {
      await seedSavedData(dir);
      const s = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
      await s.load();
      await s.setConfig({ ...s.getConfig(), pushover: PUSHOVER });
    }

    it("encrypts credentials.bin again at load, touching nothing else", async () => {
      await seedWithPushover();
      const box = new CountingBox();
      box.reEncrypt = true;
      const { renamed, rename } = recordingRename();
      const { lines, logger } = recordingLogger();
      const s = new PersistentStateStore({ dataDir: dir, secretBox: box, rename, logger });

      await s.load();

      expect(renamed).toEqual(["credentials.bin"]);
      expect(box.encryptions).toBe(1);
      expect(lines).toContainEqual({
        level: "info",
        msg: "credentials.bin encrypted again under the current key",
      });
      const fresh = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
      await fresh.load();
      expect(await fresh.getCredentials()).toEqual(makeCreds());
      expect(fresh.getServer("srv-a")?.playerToken).toBe("PLAYER_TOKEN_SECRET");
      expect(fresh.getConfig().pushover).toEqual(PUSHOVER);
    });

    it("writes nothing on an ordinary load", async () => {
      await seedWithPushover();
      const before = await filesIn(dir);
      const box = new CountingBox();
      const { renamed, rename } = recordingRename();
      const s = new PersistentStateStore({ dataDir: dir, secretBox: box, rename });

      await s.load();

      expect(renamed).toEqual([]);
      expect(box.encryptions).toBe(0);
      expect(await filesIn(dir)).toEqual(before);
    });

    it("a rewrite that fails does not fail the load, and the next load tries again", async () => {
      await seedWithPushover();
      const before = await filesIn(dir);
      const faulty = faultyRename();
      const { renamed, rename } = recordingRename(faulty.rename);
      const { lines, logger } = recordingLogger();
      const box = new FakeSecretBox();
      box.reEncrypt = true;
      const s = new PersistentStateStore({ dataDir: dir, secretBox: box, rename, logger });

      faulty.failNext();
      await s.load();

      expect(await s.getCredentials()).toEqual(makeCreds());
      expect(s.getServer("srv-a")?.playerToken).toBe("PLAYER_TOKEN_SECRET");
      expect(await filesIn(dir)).toEqual(before);
      expect(lines.some((line) => line.level === "warn")).toBe(true);
      // Later writes are accepted.
      await s.addPersistentIds(["push-2"]);
      expect(await s.getPersistentIds()).toEqual(["push-1", "push-2"]);

      // Healed: the next load encrypts it again.
      renamed.length = 0;
      await s.load();
      expect(renamed).toEqual(["credentials.bin"]);
    });

    it("skips the rewrite, writing nothing, when the box is gone by the time it runs", async () => {
      await seedWithPushover();
      const before = await filesIn(dir);
      const box = new CountingBox();
      box.reEncrypt = true;
      let asked = 0;
      // Available for the load's own question only.
      box.isAvailable = async () => ++asked === 1;
      const { renamed, rename } = recordingRename();
      const s = new PersistentStateStore({ dataDir: dir, secretBox: box, rename });

      await s.load();

      expect(asked).toBe(2);
      expect(box.encryptions).toBe(0);
      expect(renamed).toEqual([]);
      expect(await filesIn(dir)).toEqual(before);
      expect(await s.getCredentials()).toEqual(makeCreds());
    });

    it("skips the rewrite when a write changed memory after the load asked for it", async () => {
      await seedWithPushover();
      const box = new CountingBox();
      const { renamed, rename } = recordingRename();
      const s = new PersistentStateStore({ dataDir: dir, secretBox: box, rename });
      await s.load();

      // Hold the next save at its question to the box, before it writes any
      // file, so the rewrite the next load asks for queues behind it.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let asked = 0;
      box.isAvailable = async () => {
        if (++asked === 1) await gate;
        return true;
      };
      box.reEncrypt = true;
      const held = s.addPersistentIds(["push-2"]);
      const loading = s.load();
      // The load replaced memory with the files (which lack push-2) and, in the
      // same turn, queued its rewrite.
      await vi.waitFor(async () => expect(await s.getPersistentIds()).toEqual(["push-1"]));
      const later = s.addPersistentIds(["push-3"]);
      release();
      await Promise.all([held, loading, later]);

      expect(box.encryptions).toBe(0);
      expect(renamed).not.toContain("credentials.bin");
      const fresh = new PersistentStateStore({ dataDir: dir, secretBox: new FakeSecretBox() });
      await fresh.load();
      expect(await fresh.getPersistentIds()).toEqual(["push-1", "push-3"]);
      expect(await fresh.getCredentials()).toEqual(makeCreds());
      expect(fresh.getConfig().pushover).toEqual(PUSHOVER);
    });

    it("does not encrypt again after a load that failed", async () => {
      await seedWithPushover();
      await fs.writeFile(path.join(dir, "state.json"), "{ not json");
      const before = await filesIn(dir);
      const box = new FakeSecretBox();
      box.reEncrypt = true;
      const s = new PersistentStateStore({ dataDir: dir, secretBox: box });

      await expect(s.load()).rejects.toBeInstanceOf(StateFileUnreadableError);
      expect(await filesIn(dir)).toEqual(before);
    });
  },
);
