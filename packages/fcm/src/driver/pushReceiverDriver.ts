/**
 * THE QUARANTINE FILE.
 *
 * `@liamcottle/push-receiver` is the project's single fragile dependency: it
 * ships no TypeScript types and its small API surface has shifted across
 * versions. This is the ONLY file in the codebase allowed to
 * `import` (well, `require`) it. Everything else in fcm — and the whole app —
 * depends solely on the {@link PushReceiverDriver} interface defined here. If
 * the library breaks or its API moves, the blast radius is exactly this file.
 *
 * The driver's two operations, in a stable shape:
 *  - `register(config)` → opaque {@link FcmRawCredentials}, by fcm's own
 *    registration code (`push/register.ts`), which makes the same three calls
 *    push-receiver's `AndroidFCM.register` made, byte for byte, but with
 *    deadlines, bounded retries and typed errors;
 *  - `listen(creds, persistentIds, onPush)` → a {@link PushConnection} handle,
 *    still through push-receiver's `Client`.
 *
 * ## Which library API we use (and which we avoid)
 *  - **listen**: we construct a `Client` and subscribe to `ON_DATA_RECEIVED`,
 *    NOT the top-level `listen(...)` helper (which only forwards the never-fired
 *    `ON_NOTIFICATION_RECEIVED`). Rust+ pushes arrive unencrypted, so the data
 *    event is the one that carries them. The stanza's `app_data` key/value list
 *    is folded into a `{ data: { body, … } }` envelope — the exact shape
 *    `decode.ts` parses. Decoding still lives there, not here.
 */

import { createRequire } from "node:module";
import { ConnectionError, FcmError } from "../errors.js";
import { nodeHttpsRequest, type HttpsRequest } from "../push/http.js";
import { registerDevice } from "../push/register.js";
import type { TimerProvider } from "../push/timers.js";
import { noopLogger, type Logger } from "../redact.js";
import type { FcmRawCredentials } from "../types.js";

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

/** A raw push as the library delivers it; opaque to fcm until decoded. */
export interface RawPush {
  /** Library-assigned id used to dedupe replays across reconnects. */
  persistentId?: string;
  /** The notification envelope (`{ data, … }`); decoded downstream. */
  notification: unknown;
}

/** Handle to a live persistent push connection. */
export interface PushConnection {
  /** Tear the connection down. Idempotent. */
  destroy(): void;
}

/**
 * Stable seam over the push library. fcm depends only on this; tests provide a
 * fake, and the real implementation ({@link createPushReceiverDriver}) is the
 * sole adapter to the upstream package.
 */
export interface PushReceiverDriver {
  /** Register a virtual device with Firebase/FCM and return opaque credentials. */
  register(config: AndroidFcmConfig): Promise<FcmRawCredentials>;

  /**
   * Open the persistent connection and invoke `onPush` for each notification.
   * `persistentIds` are previously-seen ids the transport should not replay.
   */
  listen(
    credentials: FcmRawCredentials,
    persistentIds: string[],
    onPush: (push: RawPush) => void,
  ): Promise<PushConnection>;
}

/** Minimal structural view of the upstream module (it has no types). */
interface PushReceiverModule {
  /** Persistent MCS push client; emits `ON_DATA_RECEIVED` per notification. */
  Client: new (
    androidId: string | number,
    securityToken: string | number,
    persistentIds: string[],
  ) => PushReceiverClient;
}

/** The subset of the upstream `Client` we drive. */
interface PushReceiverClient {
  on(event: "ON_DATA_RECEIVED", cb: (stanza: unknown) => void): void;
  /** Socket lifecycle the upstream `Client` emits (used only for logging). */
  on(event: "connect" | "disconnect", cb: () => void): void;
  connect(): Promise<void> | void;
  destroy(): void;
}

/** One `app_data` entry from a decoded MCS DataMessageStanza. */
interface AppDataEntry {
  key?: unknown;
  value?: unknown;
}

/**
 * Fold a stanza's `app_data` key/value list into the `{ data: { body, … } }`
 * envelope `decode.ts` expects. `protobufjs` decodes the `repeated AppData`
 * field as an array; Rust+ carries its JSON payload under the `body` key.
 */
function stanzaToNotification(stanza: unknown): {
  persistentId?: string;
  notification: unknown;
} {
  const s = (stanza ?? {}) as Record<string, unknown>;
  const entries = Array.isArray(s.appData) ? (s.appData as AppDataEntry[]) : [];
  const data: Record<string, string> = {};
  for (const entry of entries) {
    if (typeof entry?.key === "string") {
      data[entry.key] = typeof entry.value === "string" ? entry.value : "";
    }
  }
  return {
    persistentId: typeof s.persistentId === "string" ? s.persistentId : undefined,
    notification: { data },
  };
}

/**
 * Read `androidId`/`securityToken` out of the library's GCM subscription blob.
 * Centralised here so the one place that knows the library's internal shape is
 * this adapter.
 */
function extractGcmAuth(gcm: unknown): {
  androidId: string;
  securityToken: string;
} {
  const g = (gcm ?? {}) as Record<string, unknown>;
  const androidId = g.androidId ?? g.android_id;
  const securityToken = g.securityToken ?? g.security_token;
  if (androidId == null || securityToken == null) {
    throw new ConnectionError(
      "push-receiver credentials missing androidId/securityToken; cannot open the push connection",
    );
  }
  return { androidId: String(androidId), securityToken: String(securityToken) };
}

/** Seams for the driver's registration; all default to the real ones. */
export interface DriverRegistrationDeps {
  /** HTTPS to Google; defaults to `node:https`. */
  httpsRequest?: HttpsRequest;
  /** Timers for deadlines and retry delays. */
  timers?: TimerProvider;
  /** Random source for the Firebase installation id. */
  randomBytes?: (size: number) => Uint8Array;
}

/**
 * Build the real driver. Listening is backed by `@liamcottle/push-receiver`,
 * loaded lazily via `createRequire` so the rest of fcm (and its tests) never
 * transitively pulls the untyped CommonJS library into the type graph;
 * registration is fcm's own.
 */
export function createPushReceiverDriver(
  loadModule: () => PushReceiverModule = defaultLoad,
  log: Logger = noopLogger,
  registration: DriverRegistrationDeps = {},
): PushReceiverDriver {
  return {
    async register(config) {
      try {
        // `{ gcm: { androidId, securityToken }, fcm: { token } }`, decimal
        // strings: the shape push-receiver returned, so the credentials the
        // rest of the app stores (and those already stored) are unchanged.
        return await registerDevice({
          httpsRequest: registration.httpsRequest ?? nodeHttpsRequest,
          config,
          timers: registration.timers,
          randomBytes: registration.randomBytes,
          logger: log,
        });
      } catch (cause) {
        // Typed errors carry what the caller needs (failure kind, register3
        // code); anything else is wrapped so callers only see fcm errors.
        if (cause instanceof FcmError) throw cause;
        throw new ConnectionError("FCM/GCM device registration failed", { cause });
      }
    },

    async listen(credentials, persistentIds, onPush) {
      const lib = loadModule();
      const { androidId, securityToken } = extractGcmAuth(credentials.gcm);
      const seen = new Set(persistentIds);
      try {
        const client = new lib.Client(androidId, securityToken, persistentIds);
        // Socket lifecycle — surfaced so a silently-retrying connection (the
        // upstream `Client` reconnects on its own) is visible in the logs. We
        // never log the credentials, only the connection state.
        client.on("connect", () => log.info({}, "fcm: push socket connected (MCS)"));
        client.on("disconnect", () =>
          log.warn({}, "fcm: push socket disconnected; library will retry"),
        );
        // Rust+ pushes are unencrypted, so they surface as `ON_DATA_RECEIVED`
        // (this fork never fires `ON_NOTIFICATION_RECEIVED`). Fold each stanza
        // into the envelope `decode.ts` parses.
        client.on("ON_DATA_RECEIVED", (stanza: unknown) => {
          const push = stanzaToNotification(stanza);
          // Only the app_data KEY names are safe to log — the `body` value
          // carries the pairing payload (incl. playerToken). Never log values.
          const data = (push.notification as { data?: Record<string, unknown> })?.data;
          const appDataKeys = data ? Object.keys(data) : [];
          if (push.persistentId && seen.has(push.persistentId)) {
            log.debug({ persistentId: push.persistentId }, "fcm: driver dropping replayed push");
            return;
          }
          if (push.persistentId) seen.add(push.persistentId);
          log.info({ persistentId: push.persistentId, appDataKeys }, "fcm: raw push received");
          onPush(push);
        });
        log.info({}, "fcm: opening push connection (MCS)");
        // connect() resolves once the socket + parser are wired; matching the
        // upstream helper, we do not block on the first message.
        await client.connect();
        log.info({}, "fcm: push connection established");
        return {
          destroy() {
            try {
              client.destroy();
            } catch {
              /* already torn down */
            }
          },
        };
      } catch (cause) {
        throw new ConnectionError("failed to open the FCM push connection", {
          cause,
        });
      }
    },
  };
}

/** Default loader: `require('@liamcottle/push-receiver')`. */
function defaultLoad(): PushReceiverModule {
  const require = createRequire(import.meta.url);
  return require("@liamcottle/push-receiver") as PushReceiverModule;
}
