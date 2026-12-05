/**
 * FcmService — the public face of @conduit/fcm.
 *
 * Orchestrates the three sub-responsibilities:
 *  1. Registration  — FCM/GCM device + Expo exchange + Steam login + Companion.
 *  2. Listening      — persistent push connection, dedupe, decode, typed events.
 *  3. Credential lifecycle — expose creds for encrypted persistence + refresh().
 *
 * Every network thing is behind an injectable seam (the push driver, the two
 * network functions and the `fetch` they use), so this class is fully testable
 * without real I/O.
 */

import { EventEmitter } from "node:events";

import { decodePush, type DecodedPush } from "./decode.js";
import { AuthError, PairingError } from "./errors.js";
import { FACEPUNCH_LOGIN_URL, RUSTPLUS_FCM_CONFIG, RUSTPLUS_FCM_SENDER_ID } from "./constants.js";
import {
  checkListenCredentials,
  createMcsDriver,
  type AndroidFcmConfig,
  type DriverStatus,
  type PushConnection,
  type PushDriver,
  type PushStatus,
  type RawPush,
} from "./driver/pushDriver.js";
import { createCompanionRegister, type CompanionRegisterFn } from "./net/companion.js";
import { createExpoExchange, type ExpoExchangeFn } from "./net/expo.js";
import type { FetchFn } from "./net/fetch.js";
import { MAX_SESSION_PERSISTENT_IDS } from "./push/mcs-client.js";
import type { DeviceCredentials } from "./push/messages.js";
import { noopLogger, redact, type Logger } from "./redact.js";
import type {
  AlarmNotification,
  DeathNotification,
  DeviceCandidate,
  FcmCredentials,
  FcmRegisterOptions,
  PairingNotification,
  PushTiming,
} from "./types.js";

/** Dependencies that may be injected (all default to real implementations). */
export interface FcmServiceDeps {
  /** The push driver seam; defaults to fcm's own MCS driver ({@link createMcsDriver}). */
  driver?: PushDriver;
  /** Expo push-token exchange. */
  expoExchange?: ExpoExchangeFn;
  /** Companion API push registration / refresh. */
  companionRegister?: CompanionRegisterFn;
  /**
   * The `fetch` the default Expo and Companion calls use (defaults to the
   * global). Ignored for a call whose function is injected above.
   */
  fetch?: FetchFn;
  /** Optional logger; defaults to a no-op (fcm is silent unless injected). */
  logger?: Logger;
  /** FCM sender id (override only for testing). */
  senderId?: string;
  /** Firebase/GCM app identity for registration (override only for testing). */
  fcmConfig?: AndroidFcmConfig;
}

/** Typed event map for documentation + the overloaded `on`. */
export interface FcmEventMap {
  serverPairing: [PairingNotification];
  entityPairing: [PairingNotification];
  alarm: [AlarmNotification];
  death: [DeathNotification];
  credentialsRefreshed: [FcmCredentials];
  /**
   * A push was handled: its `persistentId`, emitted once per new id after the
   * push is routed — whether it decoded or not, so an undecodable push is not
   * retried forever either. The host persists these and passes them back to
   * {@link FcmService.startListening} so a restart does not replay them.
   */
  pushHandled: [string];
  /**
   * The push connection's status changed: connecting, connected (with its
   * port), or stopped (emitted by {@link FcmService.stopListening} itself).
   * The one source of push status; {@link FcmService.pushStatus} holds the latest.
   */
  pushStatusChanged: [PushStatus];
  /** Non-fatal listener errors (e.g. a malformed payload that was skipped). */
  error: [Error];
}

/** The device ids a connection logs in with, compared to spot a credentials change. */
type DeviceKey = DeviceCredentials;

/**
 * The most persistent ids the service remembers, oldest dropped first. Every
 * one of them goes into the first login of a (re)start, so without a bound a
 * long run would grow both memory and that login without limit. 500 matches
 * the host's persisted list (bot-core's `MAX_PERSISTENT_IDS`, which also keeps
 * the newest 500, and which fcm cannot import: bot-core depends on fcm) and
 * the client's own per-session bound, so a first login is never longer than a
 * session's. Google stops redelivering a push within weeks and Rust+ sends a
 * handful a day, so the newest 500 cover every push that could be replayed.
 */
export const MAX_SEEN_PERSISTENT_IDS = MAX_SESSION_PERSISTENT_IDS;

/** The connection of one generation: still opening (`connection` unset), or open. */
interface ActiveListener {
  generation: number;
  device: DeviceKey;
  /** Settles when the driver's `listen()` has; shared by a same-device start meanwhile. */
  opening: Promise<void>;
  connection?: PushConnection;
}

/** Whether two credential sets name the same device: same androidId and securityToken. */
function sameDevice(a: DeviceKey, b: DeviceKey): boolean {
  return a.androidId === b.androidId && a.securityToken === b.securityToken;
}

export class FcmService extends EventEmitter {
  private readonly driver: PushDriver;
  private readonly expoExchange: ExpoExchangeFn;
  private readonly companionRegister: CompanionRegisterFn;
  private readonly log: Logger;
  private readonly senderId: string;
  private readonly fcmConfig: AndroidFcmConfig;

  /**
   * Which `startListening` call is current. Bumped by every start that opens
   * a connection and by every stop, so a start still awaiting the driver can
   * tell it was overtaken, and status from an older connection is dropped.
   */
  private generation = 0;
  /** The live connection (or the start still opening it), for the current generation. */
  private listener?: ActiveListener;
  /** The latest status of the push connection; undefined until one is known. */
  private status?: PushStatus;
  /**
   * Seen persistent ids, to suppress replays across reconnects: insertion
   * ordered, capped at {@link MAX_SEEN_PERSISTENT_IDS}. They belong to one
   * device, {@link seenIdsDevice}, and are forgotten when it changes, as
   * Chrome wipes its store on a new device: another device's ids mean
   * nothing to Google for this one.
   */
  private readonly seenIds = new Set<string>();
  /** The device {@link seenIds} belong to; undefined before the first start. */
  private seenIdsDevice?: DeviceKey;
  /** Resolver for the Steam token captured out of band during register(). */
  private steamTokenResolver?: (token: string) => void;

  constructor(deps: FcmServiceDeps = {}) {
    super();
    // `log` first: the default driver is handed the same logger so the push
    // socket lifecycle + raw-push arrivals are visible without extra wiring.
    this.log = deps.logger ?? noopLogger;
    this.driver = deps.driver ?? createMcsDriver({ log: this.log });
    this.expoExchange = deps.expoExchange ?? createExpoExchange({ fetch: deps.fetch });
    this.companionRegister =
      deps.companionRegister ?? createCompanionRegister({ fetch: deps.fetch });
    this.senderId = deps.senderId ?? RUSTPLUS_FCM_SENDER_ID;
    this.fcmConfig = deps.fcmConfig ?? RUSTPLUS_FCM_CONFIG;
  }

  // ── Registration ────────────────────────────────────────────────────────

  /**
   * First-run registration. Drives: FCM/GCM device registration →
   * Expo token exchange ({@link prepareDevice}) → Steam login (via
   * `onSteamLogin`, UI hosted by the desktop app) → Companion
   * `/api/push/register` ({@link completeRegistration}). Returns the full
   * {@link FcmCredentials} for the caller to persist encrypted.
   *
   * **Steam token round-trip.** fcm stays UI-free, so the host owns the browser
   * and must hand the captured Steam auth token back. There are two supported
   * orderings, and you can use whichever is cleaner for the host:
   *   1. Call {@link submitSteamToken} from inside `onSteamLogin` once captured,
   *      then resolve the callback; or
   *   2. resolve `onSteamLogin` first and call {@link submitSteamToken} after.
   * `register` waits for whichever arrives. This is the exact seam bot-core /
   * desktop integrate against.
   */
  async register(opts: FcmRegisterOptions): Promise<FcmCredentials> {
    // 1–2. A new device: FCM/GCM registration and the Expo exchange.
    const candidate = await this.prepareDevice();

    // 3. Steam login. Arm the round-trip resolver, then invoke the host's
    //    browser-hosting callback. Resolve when the token has been submitted.
    const steamAuthToken = await this.awaitSteamToken(opts.onSteamLogin);

    // 4. Companion API registration → refreshed Steam token (~2-week life).
    return this.completeRegistration(candidate, steamAuthToken);
  }

  /**
   * The first half of {@link register}: register a new device with Google's
   * push service (behind the driver), then exchange its FCM token for an Expo
   * push token. Touches Google and Expo only: nothing is sent to Facepunch, and
   * nothing is persisted, so a candidate that is never completed costs nothing
   * but the registration itself. Hand it to {@link testDevice} to check Google
   * accepts its login, and to {@link completeRegistration} to finish.
   */
  async prepareDevice(): Promise<DeviceCandidate> {
    this.log.info({ senderId: this.senderId }, "fcm: registering device");

    // 1. FCM/GCM device registration (behind the driver).
    const raw = await this.driver.register(this.fcmConfig);

    // 2. Expo push-token exchange — needs the raw FCM device token.
    const deviceToken = this.extractFcmToken(raw.fcm);
    const expoPushToken = await this.expoExchange(deviceToken);
    this.log.debug({ expoPushToken: "[set]" }, "fcm: obtained Expo push token");

    const candidate: DeviceCandidate = { fcm: raw.fcm, gcm: raw.gcm, expoPushToken };
    this.log.info({ candidate: redact(candidate) }, "fcm: device prepared");
    return candidate;
  }

  /**
   * Check that Google accepts a login from `candidate`: one check-in, connect
   * and login through the driver, then close. Rejects with a
   * {@link ConnectionError} carrying the failure kind; failure `credentials`
   * means Google rejected the device. Leaves the running listener alone.
   */
  async testDevice(candidate: DeviceCandidate): Promise<void> {
    this.log.info({ candidate: redact(candidate) }, "fcm: testing a device's push login");
    await this.driver.testLogin({ fcm: candidate.fcm, gcm: candidate.gcm });
  }

  /**
   * The second half of {@link register}: register `candidate`'s Expo token
   * with the Rust+ Companion API using `steamAuthToken`, and return the full
   * {@link FcmCredentials} for the caller to persist encrypted. Facepunch
   * refusing the Steam token rejects with an `AuthError`; no response, with a
   * `ConnectionError`.
   */
  async completeRegistration(
    candidate: DeviceCandidate,
    steamAuthToken: string,
  ): Promise<FcmCredentials> {
    const deviceId = this.extractDeviceId(candidate.gcm);
    const { steamAuthToken: refreshed, steamTokenExpiresAt } = await this.companionRegister({
      expoPushToken: candidate.expoPushToken,
      steamAuthToken,
      deviceId,
    });

    const credentials: FcmCredentials = {
      fcm: candidate.fcm,
      gcm: candidate.gcm,
      expoPushToken: candidate.expoPushToken,
      steamAuthToken: refreshed,
      steamTokenExpiresAt,
    };
    this.log.info({ credentials: redact(credentials) }, "fcm: registration complete");
    return credentials;
  }

  /**
   * Deliver the Steam auth token captured by the host's browser back into a
   * pending {@link register} call. Safe to call from inside `onSteamLogin` or
   * after it resolves. Throws if no registration is awaiting a token.
   */
  submitSteamToken(steamAuthToken: string): void {
    if (!steamAuthToken) {
      throw new AuthError("submitSteamToken called with an empty token");
    }
    if (!this.steamTokenResolver) {
      throw new AuthError("submitSteamToken called but no registration is awaiting a Steam token");
    }
    const resolve = this.steamTokenResolver;
    this.steamTokenResolver = undefined;
    resolve(steamAuthToken);
  }

  private async awaitSteamToken(onSteamLogin: (url: string) => Promise<void>): Promise<string> {
    const tokenPromise = new Promise<string>((resolve) => {
      this.steamTokenResolver = resolve;
    });
    try {
      await onSteamLogin(FACEPUNCH_LOGIN_URL);
    } catch (cause) {
      this.steamTokenResolver = undefined;
      throw new AuthError("Steam login was cancelled or failed", { cause });
    }
    return tokenPromise;
  }

  // ── Listening ─────────────────────────────────────────────────────────────

  /**
   * The push connection's latest status, or undefined until listening has
   * reported one. Changes are announced by `pushStatusChanged`.
   */
  get pushStatus(): PushStatus | undefined {
    return this.status === undefined ? undefined : { ...this.status };
  }

  /**
   * Arm the persistent push connection. Settles at once: it resolves when the
   * driver has armed its connection loop, without waiting for Google, and
   * rejects only when the stored device ids are unusable. How the connection
   * is doing is reported through `pushStatusChanged`.
   *
   * Pre-seeds dedupe state with `persistentIds` so old notifications are not
   * replayed, decodes each push, and emits the matching typed event. A
   * malformed payload raises a {@link PairingError} that is caught and emitted
   * as `error` — the listener survives. Every newly handled push then emits
   * `pushHandled` with its id, which the host persists and passes back here on
   * the next start.
   *
   * Called again for the same device (same `androidId` and `securityToken`)
   * while listening, or while a start is still arming, it only merges the
   * persistent ids: the connection is kept. Called with different device ids,
   * it closes the old connection and opens a new one, and forgets the ids
   * seen for the old device. Device ids that fail the driver's local check
   * are rejected before anything is touched, so a working listener and its
   * status stay as they were.
   */
  startListening(credentials: FcmCredentials, persistentIds: string[] = []): Promise<void> {
    let device: DeviceKey;
    try {
      // The driver's own check, made first: ids that cannot work must not
      // tear down a listener that does.
      device = checkListenCredentials(credentials);
    } catch (err) {
      this.log.warn(
        { error: (err as Error).message },
        "fcm: push listener could not start: unusable device ids",
      );
      return Promise.reject(err);
    }
    this.rememberIdsFor(device, persistentIds);
    const current = this.listener;
    if (current && sameDevice(current.device, device)) {
      this.log.debug(
        { persistentIds: persistentIds.length },
        "fcm: push listener already running for this device; persistent ids merged",
      );
      return current.opening;
    }

    // A new generation: status and a late-arming connection from any earlier
    // start are dropped from here on.
    const generation = ++this.generation;
    if (current) {
      this.log.info({ generation }, "fcm: push device changed; restarting the push listener");
      this.closeListener(current);
    }
    this.log.info(
      { persistentIds: persistentIds.length, generation },
      "fcm: starting push listener",
    );
    const listener: ActiveListener = { generation, device, opening: Promise.resolve() };
    this.listener = listener;
    listener.opening = this.openListener(listener, credentials);
    return listener.opening;
  }

  /**
   * Tear down the persistent connection, and a start still arming one. Emits
   * a "stopped" `pushStatusChanged`. Idempotent.
   */
  async stopListening(): Promise<void> {
    const current = this.listener;
    if (!current) return;
    // Bumped before anything else, so a start awaiting the driver sees it was
    // overtaken and closes the connection it gets.
    this.generation++;
    this.log.info({}, "fcm: stopping push listener");
    this.closeListener(current);
    this.reportStopped();
  }

  /**
   * Drop the push connection and connect again at once, skipping any backoff
   * wait (for example after the PC wakes from sleep). A session or an attempt
   * younger than the connection's minimum age (10 s) is kept, so a resume
   * that fires twice changes nothing; an older attempt still in flight is
   * abandoned and replaced. A no-op when not listening.
   */
  reconnectNow(): void {
    const connection = this.listener?.connection;
    if (!connection) {
      this.log.debug({}, "fcm: no push connection to reconnect");
      return;
    }
    connection.reconnectNow();
  }

  /** Ask the driver for a connection for `listener`, and keep it if still current. */
  private async openListener(listener: ActiveListener, credentials: FcmCredentials): Promise<void> {
    const { generation } = listener;
    let connection: PushConnection;
    try {
      connection = await this.driver.listen(
        { fcm: credentials.fcm, gcm: credentials.gcm },
        [...this.seenIds],
        // Pushes are not gated by generation, unlike status: a push is a real
        // event (an alarm, a pairing) whichever connection carried it, and the
        // driver's contract (no callback after destroy()) means the real one
        // never sends one from a replaced connection. A gate would only risk
        // dropping real alarms should the generation bookkeeping ever slip.
        // The device is passed so ids stay with the device they belong to.
        (push) => this.handlePush(push, listener.device),
        (status) => this.onDriverStatus(generation, status),
      );
    } catch (err) {
      if (this.listener === listener) {
        // Nothing is running: the driver opens nothing when it rejects.
        this.listener = undefined;
        this.log.warn(
          { error: (err as Error).message, generation },
          "fcm: push listener could not start",
        );
        if (this.status !== undefined) this.reportStopped();
      }
      throw err;
    }
    if (this.listener !== listener) {
      // A stop, or a start for another device, came while the driver was
      // arming: this connection is no longer wanted, and never two run.
      this.log.info({ generation }, "fcm: closing a push connection opened after it was replaced");
      connection.destroy();
      return;
    }
    listener.connection = connection;
  }

  private closeListener(listener: ActiveListener): void {
    if (this.listener === listener) this.listener = undefined;
    // Still arming: `openListener` closes the connection when it arrives.
    listener.connection?.destroy();
  }

  /** Stamp a driver status with its generation and publish it, unless it is stale. */
  private onDriverStatus(generation: number, status: DriverStatus): void {
    if (generation !== this.generation) {
      this.log.debug({ generation, state: status.state }, "fcm: dropping stale push status");
      return;
    }
    this.publishStatus({ ...status, generation });
  }

  /** Publish "stopped" for the current generation, once. */
  private reportStopped(): void {
    if (this.status?.state === "stopped" && this.status.generation === this.generation) return;
    this.publishStatus({
      generation: this.generation,
      state: "stopped",
      consecutiveFailures: 0,
      consecutiveRejections: 0,
    });
  }

  private publishStatus(status: PushStatus): void {
    const previous = this.status;
    this.status = status;
    // At `info` only when something a reader acts on changes; a status that
    // differs only in its failure count goes to `debug`, so a long outage
    // (a new status every retry) does not flood the log.
    const notable =
      previous === undefined ||
      previous.generation !== status.generation ||
      previous.state !== status.state ||
      previous.port !== status.port ||
      previous.lastFailure !== status.lastFailure ||
      previous.consecutiveRejections !== status.consecutiveRejections;
    this.log[notable ? "info" : "debug"](
      {
        generation: status.generation,
        state: status.state,
        port: status.port,
        consecutiveFailures: status.consecutiveFailures,
        consecutiveRejections: status.consecutiveRejections,
        lastFailure: status.lastFailure,
      },
      "fcm: push status changed",
    );
    this.emit("pushStatusChanged", { ...status });
  }

  /**
   * Remember `ids` as seen for `device`, first forgetting those of another
   * device: ids belong to the device whose login acknowledges them.
   *
   * This keeps ids per device only within one service. The host's persisted
   * list (every `pushHandled` id, newest 500) has no device, and is handed
   * back here whole for whichever device is current. So the host (bot-core)
   * clears that list when it saves a new device's credentials, which keeps ids
   * per device end to end: a new device's first login carries none of the old
   * device's ids, also after a restart.
   */
  private rememberIdsFor(device: DeviceKey, ids: readonly string[]): void {
    if (this.seenIdsDevice !== undefined && !sameDevice(this.seenIdsDevice, device)) {
      this.log.info(
        { forgotten: this.seenIds.size },
        "fcm: push device changed; forgetting the previous device's push ids",
      );
      this.seenIds.clear();
    }
    this.seenIdsDevice = device;
    for (const id of ids) this.rememberId(id);
  }

  /** Add one seen id, dropping the oldest past {@link MAX_SEEN_PERSISTENT_IDS}. */
  private rememberId(id: string): void {
    if (this.seenIds.has(id)) return;
    this.seenIds.add(id);
    if (this.seenIds.size > MAX_SEEN_PERSISTENT_IDS) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) this.seenIds.delete(oldest);
    }
  }

  /**
   * Decode + route a single push, deduping by persistentId against the ids of
   * the device whose connection carried it. A push from a replaced connection
   * for another device (which the real driver never sends) is still routed,
   * but its id is not added to the service's ids for the current device. It is
   * still reported as `pushHandled`, so the host's list, which has no device
   * and is cleared only when a new device's credentials are saved, keeps it
   * (see {@link rememberIdsFor}).
   */
  private handlePush(push: RawPush, device: DeviceKey) {
    const { persistentId, notification } = push;
    const ownDevice = this.seenIdsDevice !== undefined && sameDevice(device, this.seenIdsDevice);
    if (persistentId && ownDevice) {
      if (this.seenIds.has(persistentId)) {
        this.log.debug({ persistentId }, "fcm: dropping replayed push");
        return;
      }
      this.rememberId(persistentId);
    }

    // Copied onto every decoded push, so consumers can tell a fresh push from
    // one Google held while Conduit was away.
    const timing: PushTiming = { receivedAt: push.receivedAt };
    if (push.sentAt !== undefined) timing.sentAt = push.sentAt;

    try {
      const decoded = decodePush(notification);
      if (decoded.kind === "ignored") {
        // A server plugin's alert on the alarm channel: not the game's smart
        // alarm, and not malformed either. Its field shapes, never its values.
        this.log.info(
          { persistentId, reason: decoded.reason, payloadShape: decoded.payloadShape },
          "fcm: push ignored: a plugin's alert, not the game's own alarm",
        );
      } else {
        this.routeDecoded(decoded, persistentId, timing);
      }
    } catch (err) {
      // A bad payload must never kill the connection. Log redacted + emit.
      // payloadShape names the payload's fields and the shape of each value —
      // never a value — so a changed push format is diagnosable from the log.
      const payloadShape = err instanceof PairingError ? err.payloadShape : undefined;
      this.log.warn(
        { persistentId, error: (err as Error).message, payloadShape },
        "fcm: failed to decode push",
      );
      this.emit("error", err as Error);
    }

    // Reported after routing, decoded or not: the host persists the id so a
    // restart's startListening seeds it and the push is never processed again.
    if (persistentId) this.emit("pushHandled", persistentId);
  }

  /** Log a decoded push (its kind and ids) and emit its typed event, with its timing. */
  private routeDecoded(
    decoded: Exclude<DecodedPush, { kind: "ignored" }>,
    persistentId: string | undefined,
    timing: PushTiming,
  ): void {
    // The kind and ids only: a pairing also carries its playerToken.
    this.log.info(
      {
        persistentId,
        kind: decoded.kind,
        ...("pairing" in decoded
          ? { serverId: decoded.pairing.id, entityId: decoded.pairing.entityId }
          : {}),
        ...("alarm" in decoded ? { serverId: decoded.alarm.serverId } : {}),
      },
      "fcm: push decoded",
    );
    switch (decoded.kind) {
      case "serverPairing":
        this.emit("serverPairing", { ...decoded.pairing, ...timing });
        break;
      case "entityPairing":
        this.emit("entityPairing", { ...decoded.pairing, ...timing });
        break;
      case "alarm":
        this.emit("alarm", { ...decoded.alarm, ...timing });
        break;
      case "death":
        this.emit("death", { ...decoded.death, ...timing });
        break;
    }
  }

  // ── Credential lifecycle ───────────────────────────────────────────────────

  /**
   * Refresh the ~2-week Steam token. Re-registers the existing Expo
   * token with the Companion API and returns new {@link FcmCredentials}; the
   * caller (bot-core, the credentials' only writer) persists them and reconnects.
   * Also emits `credentialsRefreshed`, for information only: nothing persists
   * from the event.
   */
  async refresh(credentials: FcmCredentials): Promise<FcmCredentials> {
    this.log.info({}, "fcm: refreshing Steam token");
    const deviceId = this.extractDeviceId(credentials.gcm);
    const { steamAuthToken, steamTokenExpiresAt } = await this.companionRegister({
      expoPushToken: credentials.expoPushToken,
      steamAuthToken: credentials.steamAuthToken,
      deviceId,
    });

    const refreshed: FcmCredentials = {
      ...credentials,
      steamAuthToken,
      steamTokenExpiresAt,
    };
    this.emit("credentialsRefreshed", refreshed);
    return refreshed;
  }

  /**
   * Sign in with Steam again and re-register with the Companion API, keeping
   * this device's existing FCM/Expo registration (so the push listener and
   * every pairing carry on). Use it when {@link refresh} can no longer renew
   * the token: Facepunch refuses an expired one. The Steam token round-trips
   * exactly as in {@link register}: the host's `onSteamLogin` opens the login
   * page and hands the captured token to {@link submitSteamToken}.
   *
   * Returns the new credentials for the caller (bot-core) to persist, and emits
   * `credentialsRefreshed`, like {@link refresh}.
   */
  async renew(credentials: FcmCredentials, opts: FcmRegisterOptions): Promise<FcmCredentials> {
    this.log.info({}, "fcm: renewing the Steam sign-in");
    const deviceId = this.extractDeviceId(credentials.gcm);
    const steamAuthToken = await this.awaitSteamToken(opts.onSteamLogin);
    const registered = await this.companionRegister({
      expoPushToken: credentials.expoPushToken,
      steamAuthToken,
      deviceId,
    });
    const renewed: FcmCredentials = {
      ...credentials,
      steamAuthToken: registered.steamAuthToken,
      steamTokenExpiresAt: registered.steamTokenExpiresAt,
    };
    this.emit("credentialsRefreshed", renewed);
    return renewed;
  }

  // ── Internals ────────────────────────────────────────────────────────────

  /** Pull the FCM device token out of the opaque `fcm` blob. */
  private extractFcmToken(fcm: unknown): string {
    const f = (fcm ?? {}) as Record<string, unknown>;
    // Shape: `{ fcm: { token }, gcm, keys }` (whole register blob) or `{ token }`.
    const inner = (f.fcm ?? f) as Record<string, unknown>;
    const token = inner.token;
    if (typeof token === "string" && token.length > 0) return token;
    throw new AuthError("FCM registration did not yield a device token");
  }

  /** Derive a stable device id from the GCM subscription (androidId). */
  private extractDeviceId(gcm: unknown): string {
    const g = (gcm ?? {}) as Record<string, unknown>;
    const id = g.androidId ?? g.android_id;
    return id != null ? String(id) : "conduit-device";
  }
}
