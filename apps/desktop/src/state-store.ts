/**
 * {@link PersistentStateStore} — the desktop app's on-disk {@link StateStore}.
 *
 * Implements bot-core's {@link StateStore} contract backed by files under the
 * app data directory (`%APPDATA%\@conduit\desktop` at runtime; an injected base dir in
 * tests). State is held in memory and mirrored to disk on every mutation, so the
 * synchronous reads bot-core expects (`getConfig`, `listServers`, …) are served
 * from memory while writes durably persist.
 *
 * ## SQLite vs. JSON — we use JSON.
 * Either is allowed. For a single-operator app the data
 * is tiny (one config object, a handful of paired servers/entities, a set of FCM
 * persistent ids) and there are no relational queries or concurrent writers — so
 * SQLite buys nothing here and costs a fragile native dependency
 * that may be missing in some environments. Keeping it to
 * plain JSON files means module load never touches a native binary and the store
 * is trivially unit-testable.
 *
 * ## Secret encryption.
 * Non-secret state (config, servers, entities, persistent ids) lives in
 * `state.json` as readable JSON. Secrets are NEVER written in plaintext:
 * {@link StoredCredentials}, each paired server's `playerToken` and the Pushover
 * keys (`config.pushover`) are stripped from `state.json` and kept in one
 * {@link SecretsDocument} that goes through the injected {@link SecretBox} (real
 * impl = Electron `safeStorage`/DPAPI); the ciphertext bytes are written to
 * `credentials.bin`. On load the secrets are merged back, so bot-core sees the
 * same `PairedServer`/`AppConfig` shapes as before. The store does not know or
 * care whether the box is the real safeStorage or a fake — that seam is what
 * makes this unit-testable.
 *
 * Saves write `credentials.bin` before `state.json`, holding the union of the
 * old and new secrets until `state.json` is written, so a crash between the two
 * never leaves `state.json` naming a server whose token `credentials.bin` lacks.
 * When the box is unavailable, a change to any secret is refused (memory left
 * as it was) and never falls back to plaintext; changes to non-secret state
 * still save.
 *
 * The box is asked whether it is available at load, at the start of every save
 * and after a refused change. A write decides from that last answer, because it
 * must change memory at once. If the box went away since, the save refuses
 * before it writes anything (a secret added, changed or removed alike), and
 * memory goes back as for any failed save. In that window a non-secret write
 * made while the refused secret change's save is pending is refused with it
 * (its save carries the secret) and goes back too; Electron does not take the
 * box away on Windows once the app is ready, so that gap is accepted. When
 * decrypting at load says the key rotated (`shouldReEncrypt`), `credentials.bin`
 * is encrypted again once, at the end of that load. This is best-effort: the old
 * file still decrypts, a failure is logged, and the next start tries again. Data
 * the old synchronous `safeStorage` wrote needs no migration.
 *
 * ## A write that fails to save is taken back.
 * A write changes memory at once (reads show it while its save is pending,
 * which bot-core's read-change-write setters rely on) and then saves. When the
 * save fails and no other write was made meanwhile, memory goes back to what
 * was last saved, so nothing reads a value the files lack and no later save
 * writes it unasked. When another write was made while the failing save was
 * pending, the refused change stays: that write's save carries it, and taking
 * it out would lose that write. That gap is accepted: it needs a second write
 * within the failing save's moment, and that write's save to succeed (if it
 * fails too, memory goes back to the last save). A save that fails after it
 * wrote `state.json` (only the last `credentials.bin` write, which drops the
 * secrets no longer used, failed) goes back only as far as the files did:
 * memory then holds what a fresh load would read, the change with any secret
 * it removed back in place. Only the store goes back: what the caller did
 * beside the write (bot-core drops a server's client before removing the
 * server) is not undone.
 *
 * ## A file that cannot be read is never taken for an empty one.
 * `load()` treats only a missing file as "nothing saved yet". A `credentials.bin`
 * that cannot be opened or decrypted, or a `state.json` that cannot be opened or
 * is not the JSON this store writes, fails the load with a typed error
 * ({@link CredentialsUnreadableError}, {@link StateFileUnreadableError}) and
 * leaves both files as they are: the file may hold paired servers and sign-ins
 * that are only out of reach for now (a lost decryption key, a file another
 * program holds). After a failed load every write is refused with that same
 * error, since a save from the empty document in memory would overwrite them.
 * Only `clear()` (the operator's confirmed reset) or a later `load()` that
 * succeeds ends that.
 */

import { promises as fs } from "node:fs";
import * as path from "node:path";

import type {
  AppConfig,
  Logger,
  PairedEntity,
  PairedServer,
  PushoverConfig,
  StateStore,
  StoredCredentials,
} from "@conduit/bot-core";
import { capPersistentIds, defaultAppConfig } from "@conduit/bot-core";

import type { DecryptedSecret, SecretBox } from "./secret-box.js";

/** The in-memory document: everything bot-core reads, secrets included. */
interface StateDocument {
  version: 1;
  config: AppConfig;
  servers: PairedServer[];
  entities: PairedEntity[];
  persistentIds: string[];
}

/** What `state.json` holds: the {@link StateDocument} with its secrets stripped. */
interface StateFile {
  version: 1;
  config: Omit<AppConfig, "pushover">;
  servers: Omit<PairedServer, "playerToken">[];
  entities: PairedEntity[];
  persistentIds: string[];
}

/** The decrypted payload of `credentials.bin`: every secret the store holds. */
interface SecretsDocument {
  version: 1;
  credentials?: StoredCredentials;
  /** Paired server id → its Rust+ player token. */
  serverSecrets: Record<string, { playerToken: string }>;
  pushover?: PushoverConfig;
}

/**
 * Raised when a secret must be persisted, or the saved ones read, but the OS
 * secure storage is unavailable.
 */
export class SecureStorageUnavailableError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("Cannot read or persist secrets: OS secure storage is unavailable.", options);
    this.name = "SecureStorageUnavailableError";
  }
}

/**
 * Raised by `load()` when `credentials.bin` exists but its secrets cannot be
 * had. `reason` says which step failed:
 * - `read`: the file could not be opened (held by another program, no access);
 * - `decrypt`: the {@link SecretBox} refused it (its key is gone or is another
 *   one: the file came from another Windows account, PC or data folder);
 * - `format`: it decrypted, but not to the document this store writes.
 *
 * A `format` failure carries no `cause`: a JSON `SyntaxError` quotes the text
 * it failed on, and here that text is decrypted secrets.
 */
export class CredentialsUnreadableError extends Error {
  readonly reason: "read" | "decrypt" | "format";

  constructor(reason: "read" | "decrypt" | "format", options?: { cause?: unknown }) {
    super(
      {
        read: "The saved sign-ins (credentials.bin) could not be opened",
        decrypt: "The saved sign-ins (credentials.bin) could not be decrypted",
        format: "The saved sign-ins (credentials.bin) decrypted to something Conduit did not write",
      }[reason],
      options,
    );
    this.name = "CredentialsUnreadableError";
    this.reason = reason;
  }
}

/**
 * Raised by `load()` when `state.json` exists but cannot be used. `reason`:
 * `read` when the file could not be opened, `format` when it is not the JSON
 * this store writes (cut short, edited by hand, another program's file). A
 * `format` failure carries no `cause`: a JSON `SyntaxError` quotes the text it
 * failed on (server names, ids), and the error is logged.
 */
export class StateFileUnreadableError extends Error {
  readonly reason: "read" | "format";

  constructor(reason: "read" | "format", options?: { cause?: unknown }) {
    super(
      {
        read: "The saved settings (state.json) could not be opened",
        format: "The saved settings (state.json) are not valid Conduit data",
      }[reason],
      options,
    );
    this.name = "StateFileUnreadableError";
    this.reason = reason;
  }
}

const STATE_FILE = "state.json";
const CREDENTIALS_FILE = "credentials.bin";

function entityKey(serverId: string, entityId: number): string {
  return `${serverId}:${entityId}`;
}

/** Build a {@link SecretsDocument} with a fixed key order, so equal secrets serialize equally. */
function secretsDocument(
  credentials: StoredCredentials | undefined,
  serverSecrets: Record<string, { playerToken: string }>,
  pushover: PushoverConfig | undefined,
): SecretsDocument {
  return { version: 1, credentials, serverSecrets, pushover };
}

/** The secrets of `doc` plus `credentials`. */
function secretsOf(doc: StateDocument, credentials?: StoredCredentials): SecretsDocument {
  const serverSecrets: Record<string, { playerToken: string }> = {};
  for (const server of doc.servers) serverSecrets[server.id] = { playerToken: server.playerToken };
  return secretsDocument(credentials, serverSecrets, doc.config.pushover);
}

/** Every secret in either document; `next` wins where both hold one. */
function unionSecrets(previous: SecretsDocument, next: SecretsDocument): SecretsDocument {
  return secretsDocument(
    next.credentials ?? previous.credentials,
    { ...previous.serverSecrets, ...next.serverSecrets },
    next.pushover ?? previous.pushover,
  );
}

/** `doc` without its secrets: what goes to `state.json`. */
function stateFileOf(doc: StateDocument): StateFile {
  const { pushover: _pushover, ...config } = doc.config;
  return {
    ...doc,
    config,
    servers: doc.servers.map(({ playerToken: _playerToken, ...server }) => server),
  };
}

function emptySecrets(): SecretsDocument {
  return secretsDocument(undefined, {}, undefined);
}

/** A JSON object: not `null`, not an array, not a bare value. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `value` is absent, or an array whose every element passes `each`. */
function isOptionalArrayOf(value: unknown, each: (element: unknown) => boolean): boolean {
  return value === undefined || (Array.isArray(value) && value.every(each));
}

/**
 * Whether parsed JSON has the outline of a {@link StateFile}: an object whose
 * `config`, `servers`, `entities` and `persistentIds`, where present, are the
 * kind of value the load merges. Anything else (`null`, a list, a number, a
 * file of another program) is unreadable, never an empty document.
 */
function isStateFileShape(value: unknown): value is Partial<StateFile> {
  return (
    isRecord(value) &&
    (value.config === undefined || isRecord(value.config)) &&
    isOptionalArrayOf(value.servers, isRecord) &&
    isOptionalArrayOf(value.entities, isRecord) &&
    isOptionalArrayOf(value.persistentIds, (id) => typeof id === "string")
  );
}

/** Whether parsed JSON has the outline of a {@link SecretsDocument}. */
function isSecretsShape(value: unknown): value is Partial<SecretsDocument> {
  return (
    isRecord(value) &&
    (value.credentials === undefined || isRecord(value.credentials)) &&
    (value.serverSecrets === undefined ||
      (isRecord(value.serverSecrets) && Object.values(value.serverSecrets).every(isRecord))) &&
    (value.pushover === undefined || isRecord(value.pushover))
  );
}

function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

function emptyDocument(): StateDocument {
  return {
    version: 1,
    config: defaultAppConfig(),
    servers: [],
    entities: [],
    persistentIds: [],
  };
}

/** The in-memory document for what `state.json` held, its secrets merged back in. */
function documentOf(state: Partial<StateFile>, secrets: SecretsDocument): StateDocument {
  // Secrets come from credentials.bin only.
  const { pushover: _pushover, ...config } = (state.config ?? {}) as Partial<AppConfig>;
  return {
    ...emptyDocument(),
    ...state,
    // Merge config so a future field added to defaultAppConfig is present.
    config: {
      ...defaultAppConfig(),
      ...config,
      ...(secrets.pushover ? { pushover: secrets.pushover } : {}),
    },
    servers: (state.servers ?? []).map((server) => ({
      ...server,
      playerToken: secrets.serverSecrets[server.id]?.playerToken ?? "",
    })),
    entities: state.entities ?? [],
    persistentIds: state.persistentIds ?? [],
    version: 1,
  };
}

/** Construction options for {@link PersistentStateStore}. */
export interface PersistentStateStoreOptions {
  /** App data directory (runtime: `app.getPath('userData')`; tests: a tmp dir). */
  dataDir: string;
  /** Encryption seam for credentials at rest (real = safeStorage; tests = fake). */
  secretBox: SecretBox;
  /** Rename seam for the atomic write (tests inject failures). Defaults to `fs.rename`. */
  rename?: (from: string, to: string) => Promise<void>;
  /** Where the store logs what it does on its own (a key-rotation rewrite). Defaults to silent. */
  logger?: Logger;
}

const noopLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * File-backed {@link StateStore}. Non-secret state in `state.json`; credentials,
 * player tokens and Pushover keys encrypted via {@link SecretBox} into
 * `credentials.bin`.
 */
export class PersistentStateStore implements StateStore {
  private readonly dataDir: string;
  private readonly secretBox: SecretBox;
  private readonly statePath: string;
  private readonly credentialsPath: string;

  private doc: StateDocument = emptyDocument();
  /** In-memory mirror of the decrypted credentials (never written to state.json). */
  private credentials?: StoredCredentials;
  private loaded = false;
  /**
   * What the last `load()` failed with, until a `clear()` or a load that
   * succeeds. While set, every write is refused with it: the files hold what
   * could not be read, and memory holds an empty document.
   */
  private loadFailure?: unknown;
  private readonly rename: (from: string, to: string) => Promise<void>;
  /** The last save queued; saves run one at a time. */
  private saving: Promise<void> = Promise.resolve();
  /** The secrets `credentials.bin` holds, as last written or read (JSON). */
  private persistedSecrets = JSON.stringify(emptySecrets());
  /** The `state.json` content as last written; `undefined` = not written by this instance. */
  private persistedState?: string;
  /**
   * The document and credentials as the files read back (last saved or
   * loaded): where a write whose save failed puts memory back. Never mutated;
   * copied on the way back.
   */
  private saved: { doc: StateDocument; credentials?: StoredCredentials } = { doc: emptyDocument() };
  /**
   * Counts every change to memory (each write, `clear`, `load`). A failed save
   * puts memory back only if nothing changed it since its own write.
   */
  private revision = 0;
  /**
   * The box's last answer to `isAvailable()`: asked at load, at the start of
   * every save and after a refused change; `undefined` until first asked.
   * `commit()` reads it because a write must show in memory at once (the
   * `StateStore` contract), so it cannot wait for the box.
   */
  private secureStorage?: boolean;
  private readonly log: Logger;

  constructor(opts: PersistentStateStoreOptions) {
    this.dataDir = opts.dataDir;
    this.secretBox = opts.secretBox;
    this.log = opts.logger ?? noopLogger;
    this.rename = opts.rename ?? ((from, to) => fs.rename(from, to));
    this.statePath = path.join(this.dataDir, STATE_FILE);
    this.credentialsPath = path.join(this.dataDir, CREDENTIALS_FILE);
  }

  // ── lifecycle ─────────────────────────────────────────────────────────────

  /**
   * Read both files into memory. A missing file is "nothing saved yet"; one
   * that exists and cannot be read fails the load (see the module header) with
   * {@link CredentialsUnreadableError}, {@link StateFileUnreadableError} or,
   * when there are saved secrets and no secure storage to decrypt them with,
   * {@link SecureStorageUnavailableError}. Both files are read before anything
   * in memory changes, and a failed load writes and removes nothing, not even
   * the temp files an earlier run left behind. A load whose decrypt says the key
   * rotated then encrypts `credentials.bin` again, best-effort (module header).
   */
  async load(): Promise<void> {
    /** Set when the box asked for `credentials.bin` to be encrypted again: this load's revision. */
    let reEncryptAt: number | undefined;
    try {
      await fs.mkdir(this.dataDir, { recursive: true });
      const available = await this.refreshAvailability();
      const { secrets, shouldReEncrypt } = await this.readSecrets(available);
      const state = await this.readState();
      // Only once both files were read: a load that fails removes nothing.
      await this.removeStaleTempFiles();
      this.loadFailure = undefined;
      this.revision += 1;
      if (shouldReEncrypt) reEncryptAt = this.revision;
      this.credentials = secrets.credentials;
      this.persistedSecrets = JSON.stringify(secrets);
      this.persistedState = undefined;
      this.doc = state ? documentOf(state, secrets) : emptyDocument();
      this.saved = { doc: structuredClone(this.doc), credentials: this.credentials };
      if (!state) await this.save();
    } catch (err) {
      this.loadFailure = err;
      throw err;
    }
    this.loaded = true;
    if (reEncryptAt !== undefined) {
      const loadRevision = reEncryptAt;
      await this.enqueue(() => this.reEncryptSecrets(loadRevision)).catch((err: unknown) =>
        this.log.warn(
          { err: (err as Error | undefined)?.name },
          "credentials.bin could not be encrypted again under the new key; the next start tries again",
        ),
      );
    }
  }

  /**
   * The secrets in `credentials.bin`, and whether the box asked for them to be
   * encrypted again; none when there is no such file.
   */
  private async readSecrets(
    available: boolean,
  ): Promise<{ secrets: SecretsDocument; shouldReEncrypt: boolean }> {
    let cipher: Buffer;
    try {
      cipher = await fs.readFile(this.credentialsPath);
    } catch (err) {
      if (isNotFound(err)) return { secrets: emptySecrets(), shouldReEncrypt: false };
      throw new CredentialsUnreadableError("read", { cause: err });
    }
    // Said apart from a failed decrypt: the file may be fine, and a reset
    // would not help (nothing could be saved afterwards either).
    if (!available) throw new SecureStorageUnavailableError();
    let decrypted: DecryptedSecret;
    try {
      decrypted = await this.secretBox.decrypt(cipher);
    } catch (err) {
      throw new CredentialsUnreadableError("decrypt", { cause: err });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(decrypted.plaintext);
    } catch {
      // No cause: the SyntaxError's message quotes the decrypted text.
      throw new CredentialsUnreadableError("format");
    }
    if (!isSecretsShape(parsed)) throw new CredentialsUnreadableError("format");
    return {
      secrets: secretsDocument(parsed.credentials, parsed.serverSecrets ?? {}, parsed.pushover),
      shouldReEncrypt: decrypted.shouldReEncrypt,
    };
  }

  /** What `state.json` holds; `undefined` when there is no such file. */
  private async readState(): Promise<Partial<StateFile> | undefined> {
    let raw: string;
    try {
      raw = await fs.readFile(this.statePath, "utf8");
    } catch (err) {
      if (isNotFound(err)) return undefined;
      throw new StateFileUnreadableError("read", { cause: err });
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      // No cause: the SyntaxError's message quotes the file's text.
      throw new StateFileUnreadableError("format");
    }
    if (!isStateFileShape(parsed)) throw new StateFileUnreadableError("format");
    return parsed;
  }

  /**
   * Wipe everything back to a vanilla state: reset the in-memory document and
   * credentials, then delete both backing files so a subsequent `load` (or a
   * fresh process) finds nothing and re-creates an empty document. `force: true`
   * makes a missing file a no-op. This is also the way out of a failed `load()`:
   * the files that could not be read are deleted, by the operator's word, and
   * writes are accepted again once both are gone.
   */
  async clear(): Promise<void> {
    // A write whose save fails after this must not put its old document back.
    this.revision += 1;
    this.doc = emptyDocument();
    this.credentials = undefined;
    // A save still in flight would otherwise land after the delete and bring
    // the old state back.
    await this.saving.catch(() => {});
    await fs.rm(this.statePath, { force: true });
    await fs.rm(this.credentialsPath, { force: true });
    this.persistedSecrets = JSON.stringify(emptySecrets());
    this.persistedState = undefined;
    this.saved = { doc: emptyDocument() };
    this.loadFailure = undefined;
  }

  // ── config ────────────────────────────────────────────────────────────────

  getConfig(): AppConfig {
    return structuredClone(this.doc.config);
  }

  async setConfig(config: AppConfig): Promise<void> {
    await this.commit(() => {
      this.doc.config = structuredClone(config);
    });
  }

  // ── servers ───────────────────────────────────────────────────────────────

  listServers(): PairedServer[] {
    return this.doc.servers.map((s) => structuredClone(s));
  }

  getServer(serverId: string): PairedServer | undefined {
    const s = this.doc.servers.find((x) => x.id === serverId);
    return s ? structuredClone(s) : undefined;
  }

  async upsertServer(server: PairedServer): Promise<void> {
    await this.commit(() => {
      const idx = this.doc.servers.findIndex((x) => x.id === server.id);
      const copy = structuredClone(server);
      if (idx >= 0) this.doc.servers[idx] = copy;
      else this.doc.servers.push(copy);
    });
  }

  async removeServer(serverId: string): Promise<void> {
    await this.commit(() => {
      this.doc.servers = this.doc.servers.filter((x) => x.id !== serverId);
      this.doc.entities = this.doc.entities.filter((e) => e.serverId !== serverId);
    });
  }

  // ── entities ──────────────────────────────────────────────────────────────

  listEntities(serverId: string): PairedEntity[] {
    return this.doc.entities.filter((e) => e.serverId === serverId).map((e) => structuredClone(e));
  }

  getEntity(serverId: string, entityId: number): PairedEntity | undefined {
    const e = this.doc.entities.find((x) => x.serverId === serverId && x.entityId === entityId);
    return e ? structuredClone(e) : undefined;
  }

  async upsertEntity(entity: PairedEntity): Promise<void> {
    await this.commit(() => {
      const key = entityKey(entity.serverId, entity.entityId);
      const idx = this.doc.entities.findIndex((x) => entityKey(x.serverId, x.entityId) === key);
      const copy = structuredClone(entity);
      if (idx >= 0) this.doc.entities[idx] = copy;
      else this.doc.entities.push(copy);
    });
  }

  async removeEntity(serverId: string, entityId: number): Promise<void> {
    await this.commit(() => {
      const key = entityKey(serverId, entityId);
      this.doc.entities = this.doc.entities.filter(
        (x) => entityKey(x.serverId, x.entityId) !== key,
      );
    });
  }

  // ── credentials (encrypted at rest) ─────────────────────────────────────────

  async getCredentials(): Promise<StoredCredentials | undefined> {
    return this.credentials ? structuredClone(this.credentials) : undefined;
  }

  async setCredentials(credentials: StoredCredentials): Promise<void> {
    await this.commit(() => {
      this.credentials = structuredClone(credentials);
    });
  }

  // ── fcm persistent ids ──────────────────────────────────────────────────────

  async getPersistentIds(): Promise<string[]> {
    return [...this.doc.persistentIds];
  }

  async addPersistentIds(ids: string[]): Promise<void> {
    await this.commit(() => {
      this.doc.persistentIds = capPersistentIds(this.doc.persistentIds, ids);
    });
  }

  async clearPersistentIds(): Promise<void> {
    await this.commit(() => {
      this.doc.persistentIds = [];
    });
  }

  // ── internals ───────────────────────────────────────────────────────────────

  /**
   * Refuse a change while the last `load()` stands failed, before memory is
   * touched: throws what the load threw. See the module header.
   */
  private refuseAfterFailedLoad(): void {
    if (this.loadFailure !== undefined) throw this.loadFailure;
  }

  /**
   * Apply `change` to the in-memory state, then save: the one way every write
   * takes. Nothing is awaited before the change is applied, so the write shows
   * in reads at once (the `StateStore` contract). A change that touches a secret
   * while the {@link SecretBox} was last found unavailable is undone, in the
   * same turn, and refused with {@link SecureStorageUnavailableError}, leaving
   * memory as it was: secrets are never written in plaintext. When the box has
   * not been asked yet (a write before `load()`) or said yes, the save decides:
   * it asks again and, if the box is gone and the secrets would change at all,
   * refuses before writing anything. A save that fails puts
   * memory back to what was last saved, unless another change (a write,
   * `clear`, `load`) was made since this one; see the module header.
   */
  private async commit(change: () => void): Promise<void> {
    this.refuseAfterFailedLoad();
    if (this.secureStorage === false) {
      // Only a known "no" can refuse a change here, so only then is a copy kept.
      const before = { doc: structuredClone(this.doc), credentials: this.credentials };
      const secretsBefore = JSON.stringify(secretsOf(this.doc, this.credentials));
      change();
      if (JSON.stringify(secretsOf(this.doc, this.credentials)) !== secretsBefore) {
        // Memory goes back in the same turn: nothing reads the refused change.
        this.doc = before.doc;
        this.credentials = before.credentials;
        // Ask again, so a try after the box came back can save.
        await this.refreshAvailability();
        throw new SecureStorageUnavailableError();
      }
    } else {
      change();
    }
    const mine = ++this.revision;
    try {
      await this.save();
    } catch (err) {
      if (this.revision === mine) {
        this.doc = structuredClone(this.saved.doc);
        this.credentials = this.saved.credentials;
      }
      throw err;
    }
  }

  /**
   * Save both files, after any save already in flight. Two saves at once (a
   * pairing push persists its id and the new device in the same moment) used
   * to race their renames, and on Windows the second failed with EPERM (seen
   * live, 2026-11-16). The state is read when the save starts, so a save queued
   * behind another carries every change made in between. Nothing is saved
   * while the last `load()` stands failed: this is the one way to the files, so
   * no caller can overwrite what could not be read.
   */
  private save(): Promise<void> {
    if (this.loadFailure !== undefined) return Promise.reject(this.loadFailure);
    return this.enqueue(() => this.writeFiles());
  }

  /** Run `task` after every file write already queued; file writes run one at a time. */
  private enqueue(task: () => Promise<void>): Promise<void> {
    const next = this.saving
      .catch(() => {
        // The earlier save's failure was reported to its own caller.
      })
      .then(task);
    this.saving = next;
    return next;
  }

  /** Ask the box whether it is available, and keep the answer for `commit()`. Fails closed. */
  private async refreshAvailability(): Promise<boolean> {
    const available = await this.secretBox.isAvailable().catch(() => false);
    this.secureStorage = available;
    return available;
  }

  /**
   * Encrypt again what `credentials.bin` already holds (the box asked for it at
   * load). Touches no memory, no revision, no `saved` and not `state.json`.
   * Skipped if anything changed memory since that load (a write, `clear()` or
   * another load: what was read may no longer be what should be on disk); the
   * next start tries again. Never writes plaintext: skipped while the box is
   * unavailable.
   */
  private async reEncryptSecrets(loadRevision: number): Promise<void> {
    if (this.revision !== loadRevision) return;
    if (!(await this.refreshAvailability())) return;
    // persistedSecrets changes only after a write succeeds: it is what the file holds.
    const cipher = await this.secretBox.encrypt(this.persistedSecrets);
    await atomicWrite(this.credentialsPath, cipher, this.rename);
    this.log.info({}, "credentials.bin encrypted again under the current key");
  }

  /**
   * Write `credentials.bin` holding every secret either the old or the new
   * `state.json` refers to, then `state.json`, then `credentials.bin` with only
   * the current secrets. Adding a secret takes the first write, removing one the
   * last, so a crash in between never leaves `state.json` naming a server whose
   * player token is lost. A file whose content is unchanged is not rewritten.
   * The box is asked first whether it is available; the answer is kept for the
   * next `commit()`, and when it is no and the secrets would change at all
   * (added, changed or removed), the save is refused before any file is written.
   */
  private async writeFiles(): Promise<void> {
    if (!this.loaded) {
      // Allow writes before an explicit load (load() is normally called first),
      // but ensure the directory exists.
      await fs.mkdir(this.dataDir, { recursive: true });
    }
    const available = await this.refreshAvailability();
    // Read after the last await: the save carries every change made before it starts.
    const doc = structuredClone(this.doc);
    const credentials = this.credentials;
    const secrets = secretsOf(doc, credentials);
    const previous = JSON.parse(this.persistedSecrets) as SecretsDocument;
    const union = unionSecrets(previous, secrets);
    // Refuse before any file is written if either credentials.bin write below
    // would need the box: a change that only removes a secret leaves the union
    // as it was, and would otherwise reach state.json before the last write
    // refuses it.
    const secretsChange =
      JSON.stringify(union) !== this.persistedSecrets ||
      JSON.stringify(secrets) !== this.persistedSecrets;
    if (!available && secretsChange) throw new SecureStorageUnavailableError();
    await this.writeSecrets(union, available);
    const stateFile = stateFileOf(doc);
    const state = JSON.stringify(stateFile, null, 2);
    if (state !== this.persistedState) {
      await atomicWrite(this.statePath, state, this.rename);
      this.persistedState = state;
    }
    // From here the files read back as this document with the union's secrets:
    // if the last write fails, memory goes back only as far as the files did
    // (a server removed stays removed; Pushover keys removed come back).
    this.saved = { doc: documentOf(stateFile, union), credentials: union.credentials };
    await this.writeSecrets(secrets, available);
    this.saved = { doc, credentials };
  }

  /** Write `secrets` to `credentials.bin` unless it already holds them. Never in plaintext. */
  private async writeSecrets(secrets: SecretsDocument, available: boolean): Promise<void> {
    const json = JSON.stringify(secrets);
    if (json === this.persistedSecrets) return;
    if (!available) throw new SecureStorageUnavailableError();
    await atomicWrite(this.credentialsPath, await this.secretBox.encrypt(json), this.rename);
    this.persistedSecrets = json;
  }

  /** Remove temp files a crash or a failed rename left behind. */
  private async removeStaleTempFiles(): Promise<void> {
    const names = await fs.readdir(this.dataDir).catch(() => [] as string[]);
    const stale = names.filter((name) =>
      [STATE_FILE, CREDENTIALS_FILE].some(
        (file) => name.startsWith(`${file}.`) && name.endsWith(".tmp"),
      ),
    );
    await Promise.all(stale.map((name) => fs.rm(path.join(this.dataDir, name), { force: true })));
  }
}

/** Distinguishes temp files of writes started in the same millisecond. */
let tempSequence = 0;

/** Rename errors Windows raises while another process briefly holds the file. */
const TRANSIENT_RENAME_ERRORS = new Set(["EPERM", "EBUSY", "EACCES"]);
const RENAME_ATTEMPTS = 5;

/**
 * Write atomically: write to a temp file then rename, so a crash mid-write can
 * never leave a half-written `state.json`/`credentials.bin`. A rename refused
 * because the file is briefly held (antivirus, the search indexer) is retried
 * with backoff; on giving up, the temp file is removed.
 */
async function atomicWrite(
  target: string,
  data: string | Buffer,
  rename: (from: string, to: string) => Promise<void>,
): Promise<void> {
  const tmp = `${target}.${process.pid}.${Date.now()}.${++tempSequence}.tmp`;
  await fs.writeFile(tmp, data);
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(tmp, target);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (attempt >= RENAME_ATTEMPTS || !TRANSIENT_RENAME_ERRORS.has(code)) {
        await fs.rm(tmp, { force: true });
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 20 * 2 ** attempt));
    }
  }
}
