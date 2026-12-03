/**
 * The shapes the push connection hands its owner: a received push, the
 * connection handle, and the connection's status. They are the driver seam's
 * contract (the driver re-exports them), defined here so the connection client
 * in `mcs-client.ts` and the driver share one definition.
 */

import type { PushFailure } from "../errors.js";

export type { PushFailure };

/** A raw push as the connection delivers it; opaque to fcm until decoded. */
export interface RawPush {
  /** Google's id for the push, used to drop replays across reconnects. */
  persistentId?: string;
  /** The notification envelope, `{ data: { body, … } }`; decoded downstream. */
  notification: unknown;
  /**
   * When the sender sent it (the stanza's `sent`), ms since the epoch, only
   * when present and plausible; unknown otherwise, never guessed.
   */
  sentAt?: number;
  /** How long Google held the push before this flush (the stanza's `queued`), in ms. */
  queuedMs?: number;
  /** Conduit's clock when the frame carrying the push was read, ms since the epoch. */
  receivedAt: number;
}

/** Handle to a live persistent push connection. */
export interface PushConnection {
  /** Tear the connection down. Idempotent; no callback runs after it returns. */
  destroy(): void;
  /**
   * Drop the connection and connect again at once, skipping any backoff wait
   * (but not a `Retry-After` Google asked for). A session or an attempt in
   * flight is replaced only when it began at least a short minimum age ago
   * (10 s in the real client); a younger one is kept, so a burst of calls
   * churns nothing fresh. An attempt that is replaced is abandoned whole
   * (never two sockets) and not counted as a failure. A no-op when destroyed.
   */
  reconnectNow(): void;
}

/** The push connection's status, as the owner of a `listen()` call sees it. */
export interface PushStatus {
  /** Which `listen()` call this belongs to; stamped by `FcmService`, not the driver. */
  generation: number;
  state: "connecting" | "connected" | "stopped";
  /** Failed attempts in a row; reset when a login has held for 10 s. */
  consecutiveFailures: number;
  /** Credential rejections in a row; reset on a good login. */
  consecutiveRejections: number;
  /** The kind of the latest failure in the current run of failures. */
  lastFailure?: PushFailure;
  /** When `state` became "connected", ms since the epoch. */
  connectedAt?: number;
  /** The port the connection uses, while connected. */
  port?: 5228 | 443;
}

/** A status as the connection client reports it: everything but the generation. */
export type McsStatus = Omit<PushStatus, "generation">;
