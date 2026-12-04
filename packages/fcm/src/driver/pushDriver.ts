/**
 * The push driver seam: the two things `FcmService` needs from Google's push
 * service, in a stable shape, so the service and its tests depend only on the
 * {@link PushDriver} interface.
 *
 *  - `register(config)` → opaque {@link FcmRawCredentials}, by fcm's own
 *    registration code (`push/register.ts`): a Firebase installation, a GCM
 *    check-in and a `register3` call, with deadlines, bounded retries and typed
 *    errors.
 *  - `listen(creds, persistentIds, onPush, onStatus)` → a {@link PushConnection}
 *    handle over fcm's own MCS connection client (`push/mcs-client.ts`).
 *  - `testLogin(creds)` → one check-in, connect and login with a device, then
 *    close: whether Google accepts it, before anything depends on it.
 *
 * The real implementation is {@link createMcsDriver}; tests inject a fake.
 *
 * ## The `listen()` contract
 * `listen()` settles without awaiting any network I/O. It resolves once the
 * stored device ids pass a local check and the connection loop is armed, and
 * rejects with a {@link ConnectionError} (failure `credentials`) only when the
 * ids are missing or malformed, in which case nothing is running. No `onPush`
 * or `onStatus` call happens before it settles or after `destroy()`. Whether
 * Google can be reached is reported only through `onStatus`, so an offline
 * start never blocks the caller.
 */

import { ConnectionError, FcmError } from "../errors.js";
import { nodeHttpsRequest, type HttpsRequest } from "../push/http.js";
import type { PushIdentity } from "../push/identity.js";
import {
  checkDeviceCredentials,
  McsClient,
  tlsConnect,
  type McsConnect,
} from "../push/mcs-client.js";
import type { DeviceCredentials } from "../push/messages.js";
import { registerDevice } from "../push/register.js";
import type { TimerProvider } from "../push/timers.js";
import type { PushConnection, PushFailure, PushStatus, RawPush } from "../push/types.js";
import { noopLogger, type Logger } from "../redact.js";
import type { FcmRawCredentials } from "../types.js";

// The seam's contract types live beside the connection client that produces
// them; they are re-exported here, where the seam is defined.
export type { PushConnection, PushFailure, PushStatus, RawPush } from "../push/types.js";

/**
 * Firebase/GCM app identity used at registration. The Rust+ values live in
 * `constants.ts`; tests inject a fake driver and never need real ones.
 */
export interface AndroidFcmConfig {
  apiKey: string;
  projectId: string;
  gcmSenderId: string;
  gmsAppId: string;
  androidPackageName: string;
  androidPackageCert: string;
}

/**
 * The driver's status callback receives everything but the generation, which
 * `FcmService` stamps (it knows which `listen()` call the status belongs to).
 */
export type DriverStatus = Omit<PushStatus, "generation">;

/**
 * Stable seam over Google's push service. fcm's service depends only on this;
 * tests provide a fake, and {@link createMcsDriver} is the real one.
 */
export interface PushDriver {
  /** Register a virtual device with Firebase/FCM and return opaque credentials. */
  register(config: AndroidFcmConfig): Promise<FcmRawCredentials>;

  /**
   * Arm the persistent push connection: `onPush` for each push, `onStatus` for
   * each change in how the connection is doing. `persistentIds` are the ids of
   * pushes already handled, sent at login so Google does not deliver them
   * again. See the module comment for the settle-at-once contract.
   */
  listen(
    credentials: FcmRawCredentials,
    persistentIds: string[],
    onPush: (push: RawPush) => void,
    onStatus: (status: DriverStatus) => void,
  ): Promise<PushConnection>;

  /**
   * Check in, connect and log in once with `credentials`, then close. Resolves
   * when Google accepts the login; rejects with a {@link ConnectionError}
   * carrying the failure kind (`network`, `refused` or `credentials`) when the
   * attempt fails, and with failure `credentials` at once for ids that fail the
   * local check. Never delivers a push, never retries, and leaves nothing
   * running once settled. Separate from `listen()`: a running listener is not
   * touched.
   */
  testLogin(credentials: FcmRawCredentials): Promise<void>;
}

/** The real driver's seams; each defaults to the production one. */
export interface McsDriverOptions {
  /** HTTPS to Google (registration and check-in); defaults to `node:https`. */
  httpsRequest?: HttpsRequest;
  /** Opens the push socket; defaults to TLS to `mtalk.google.com`. */
  connect?: McsConnect;
  /** Timers for every deadline, retry wait and heartbeat; defaults to the global timers. */
  timers?: TimerProvider;
  /** Clock, ms since the epoch; defaults to `Date.now`. */
  now?: () => number;
  /** Random source in [0, 1) for the backoff spread; defaults to `Math.random`. */
  random?: () => number;
  /** Random bytes for the Firebase installation id; defaults to `node:crypto`. */
  randomBytes?: (size: number) => Uint8Array;
  /** Defaults to the no-op logger. */
  log?: Logger;
  /**
   * Who to present as to Google at registration, check-in and login; defaults
   * to `DEFAULT_IDENTITY`. Tests pass another to prove it is used.
   */
  identity?: PushIdentity;
}

/**
 * Read the stored device ids out of the opaque `gcm` blob. The snake_case
 * spelling is accepted as the push-receiver-era driver accepted it, so no
 * stored credentials stop working.
 */
export function readDeviceIds(gcm: unknown): { androidId: unknown; securityToken: unknown } {
  const g = gcm !== null && typeof gcm === "object" ? (gcm as Record<string, unknown>) : {};
  return {
    androidId: g.androidId ?? g.android_id,
    securityToken: g.securityToken ?? g.security_token,
  };
}

/**
 * The local check of stored credentials that `listen()` makes: the device ids
 * read out of the `gcm` blob must be non-zero unsigned 64-bit decimal strings.
 * Throws {@link ConnectionError} (failure `credentials`) otherwise. Exported so
 * `FcmService` can make the same check before it replaces a working listener,
 * with one set of rules.
 */
export function checkListenCredentials(credentials: FcmRawCredentials): DeviceCredentials {
  const { androidId, securityToken } = readDeviceIds(credentials.gcm);
  return checkDeviceCredentials(androidId, securityToken);
}

/**
 * Whether two credential sets name the same push device: the same `androidId`
 * and `securityToken`, the two ids a login authenticates with. The rest of a
 * bundle (the FCM token, the keys, the Expo token) can change while the device
 * Google knows stays the same. Exported so the host (bot-core) judges a device
 * change by the same rule as the service.
 */
export function samePushDevice(a: { gcm: unknown }, b: { gcm: unknown }): boolean {
  const x = readDeviceIds(a.gcm);
  const y = readDeviceIds(b.gcm);
  return x.androidId === y.androidId && x.securityToken === y.securityToken;
}

/** Build the real driver: registration and listening both on fcm's own code. */
export function createMcsDriver(options: McsDriverOptions = {}): PushDriver {
  const httpsRequest = options.httpsRequest ?? nodeHttpsRequest;
  const log = options.log ?? noopLogger;

  return {
    async register(config) {
      try {
        // `{ gcm: { androidId, securityToken }, fcm: { token } }`, decimal
        // strings: the shape push-receiver returned, so the credentials the
        // rest of the app stores (and those already stored) are unchanged.
        return await registerDevice({
          httpsRequest,
          config,
          identity: options.identity,
          timers: options.timers,
          randomBytes: options.randomBytes,
          logger: log,
        });
      } catch (cause) {
        // Typed errors carry what the caller needs (failure kind, register3
        // code); anything else is wrapped so callers only see fcm errors.
        if (cause instanceof FcmError) throw cause;
        throw new ConnectionError("FCM/GCM device registration failed", { cause });
      }
    },

    async listen(credentials, persistentIds, onPush, onStatus) {
      // The local check: the one way listen() fails. Throws ConnectionError
      // (failure "credentials") before anything is opened.
      const device = checkListenCredentials(credentials);

      const client = new McsClient({
        credentials: device,
        persistentIds,
        onPush,
        onStatus,
        httpsRequest,
        connect: options.connect ?? tlsConnect,
        timers: options.timers,
        now: options.now,
        random: options.random,
        log,
        identity: options.identity,
      });
      log.info({ persistentIds: persistentIds.length }, "fcm: arming the push connection");
      // start() only arms a timer: the first attempt runs after this promise
      // has settled, so no callback can precede it.
      client.start();
      return client;
    },

    testLogin(credentials) {
      // The same local check as listen(): ids that cannot work are refused
      // before anything is opened.
      let device: DeviceCredentials;
      try {
        device = checkListenCredentials(credentials);
      } catch (err) {
        return Promise.reject(err);
      }
      log.info({}, "fcm: testing a push login");
      return new Promise<void>((resolve, reject) => {
        let settled = false;
        // One attempt of the ordinary connection client, read through its
        // status: the first "connected" is a good login, and the first
        // reported failure ends the test with that failure's kind. Destroying
        // the client there stops it before its retry, so it never makes a
        // second attempt.
        const settle = (failure?: PushFailure): void => {
          if (settled) return;
          settled = true;
          // Set by then: start() only arms a timer, so no status precedes it.
          client.destroy();
          if (failure === undefined) {
            log.info({}, "fcm: push login test passed");
            resolve();
            return;
          }
          log.info({ failure }, "fcm: push login test failed");
          reject(new ConnectionError(`The push login test failed (${failure})`, { failure }));
        };
        const client = new McsClient({
          credentials: device,
          // Nothing to acknowledge: this login only proves the device.
          persistentIds: [],
          // Never delivered: the client is destroyed at the login, before it
          // reads any frame after it.
          onPush: () => {},
          onStatus: (status) => {
            if (status.state === "connected") settle();
            else if (status.consecutiveFailures > 0) settle(status.lastFailure ?? "refused");
          },
          httpsRequest,
          connect: options.connect ?? tlsConnect,
          timers: options.timers,
          now: options.now,
          random: options.random,
          log,
          identity: options.identity,
        });
        client.start();
      });
    },
  };
}
