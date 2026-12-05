/**
 * Public types for @conduit/fcm.
 *
 * These are the shapes the desktop app persists (encrypted) and that bot-core
 * consumes. They carry no protocol types: the push protocol stays behind the
 * {@link PushDriver} seam (`driver/pushDriver.ts`).
 */

/**
 * Raw FCM/GCM credential blobs as registration produces them: decimal strings,
 * the same shape the earlier push library returned, so stored credentials
 * carry over unchanged.
 */
export interface FcmRawCredentials {
  /** FCM subscription result (`{ token, … }`) plus the local ECDH keys. */
  fcm: unknown;
  /**
   * GCM subscription. Critically holds `androidId` + `securityToken`, the two
   * values the persistent `listen()` connection authenticates with. Treated as
   * opaque by everything except the push driver.
   */
  gcm: unknown;
}

/**
 * The full credential bundle fcm owns. The desktop app persists this encrypted
 * (`StoredCredentials.fcm`) and hands it back to `startListening` /
 * `refresh`.
 */
export interface FcmCredentials {
  /** FCM subscription result + local keys (opaque outside the driver). */
  fcm: unknown;
  /** GCM subscription holding `androidId`/`securityToken` (opaque). */
  gcm: unknown;
  /** Expo push token (`ExponentPushToken[…]`) layered on top of FCM. */
  expoPushToken: string;
  /** Facepunch/Steam auth token; refreshed by the Companion API (~2-week life). */
  steamAuthToken: string;
  /** ISO-8601 timestamp at which {@link steamAuthToken} expires. */
  steamTokenExpiresAt: string;
}

/**
 * A new push device not yet registered with Facepunch: what
 * `FcmService.prepareDevice` returns, the first half of a registration. Held in
 * memory only, never persisted, until `completeRegistration` turns it into
 * {@link FcmCredentials}. Every field is secret: log it through `redact()`.
 */
export interface DeviceCandidate {
  /** FCM subscription result + local keys (opaque outside the driver). */
  fcm: unknown;
  /** GCM subscription holding `androidId`/`securityToken` (opaque). */
  gcm: unknown;
  /** Expo push token (`ExponentPushToken[…]`) for the new device. */
  expoPushToken: string;
}

/**
 * When a push was sent and received. Every decoded push carries it, copied from
 * the raw push the connection delivered.
 */
export interface PushTiming {
  /** Conduit's clock when the frame carrying the push was read, ms since the epoch. */
  receivedAt: number;
  /**
   * When the sender sent the push, ms since the epoch: Google's stanza time,
   * only when present and plausible. Unknown otherwise, never guessed.
   */
  sentAt?: number;
}

/** A decoded server/entity pairing push. */
export interface PairingNotification extends PushTiming {
  type: "server" | "entity";
  /**
   * Server address for a direct connection. Absent on current servers: since
   * Facepunch's move to its companion socket, pairing pushes carry no ip/port,
   * and clients connect by {@link id} instead.
   */
  ip?: string;
  /** Rust+ companion port (`app.port`) for a direct connection; absent with {@link ip}. */
  port?: number;
  name: string;
  desc: string;
  id: string;
  playerId: string;
  playerToken: string;
  /** Present only when `type === "entity"`. */
  entityId?: number;
  /** Present only when `type === "entity"`. */
  entityType?: number;
}

/**
 * A decoded alarm push — a smart-alarm firing relayed through the Companion
 * push channel. Its `title`/`message` are the alarm's own, read from beside the
 * push's JSON `body`; the body names the server, never which alarm fired.
 */
export interface AlarmNotification extends PushTiming {
  title: string;
  message: string;
  /** Companion server id this alarm belongs to (the payload `id`/`serverId`). */
  serverId?: string;
  /** Operator SteamID, when the payload includes it. */
  playerId?: string;
}

/**
 * A decoded death push — relayed by the Companion backend when the operator's
 * player dies. Carries the victim's name/SteamID, an optional human-readable
 * cause, and a server reference. Derived from the same push envelope
 * (`type === "death"`) and decoded defensively, since the payload fields vary.
 */
export interface DeathNotification extends PushTiming {
  /** Name of the player who died (payload `targetName`), or a generic fallback. */
  name: string;
  /** SteamID of the player who died, when present (payload `targetId`). */
  targetId?: string;
  /** Human-readable death message/cause, when the payload carries one. */
  message?: string;
  /** Companion server id this death belongs to (the payload `id`/`serverId`). */
  serverId?: string;
}

/** Options for {@link FcmService.register}. */
export interface FcmRegisterOptions {
  /**
   * Called with the Facepunch login URL once FCM registration + the Expo
   * exchange have produced a device token. The host (desktop = Electron
   * `BrowserWindow`, headless = print URL) drives the browser; fcm stays
   * UI-free.
   *
   * The Steam token round-trips back into fcm out of band via
   * {@link FcmService.submitSteamToken}. This callback resolves once the host
   * has handed the captured token over (or it may resolve immediately after
   * calling `submitSteamToken` itself — both orderings are supported; see the
   * `register` docs).
   */
  onSteamLogin: (url: string) => Promise<void>;
}
