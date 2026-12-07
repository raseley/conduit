/**
 * The MCS connection client: the one long-lived connection to Google's push
 * server (`mtalk.google.com`) that delivers Rust+ pushes.
 *
 * Portions derived from @liamcottle/push-receiver's `client.js` (MIT License,
 * Copyright (c) 2017 Matthieu Lemoine; https://github.com/liamcottle/push-receiver):
 * the host, the login and the folding of `app_data`. The heartbeat, the
 * reconnect rules and the port fallback follow Chromium's GCM client
 * (`google_apis/gcm/engine/`; BSD 3-Clause License, Copyright 2013 The
 * Chromium Authors; https://chromium.googlesource.com/chromium/src/+/main/LICENSE),
 * with the differences noted where they are made.
 *
 * States: `idle → checking-in → connecting → logging-in → online`. A failed
 * attempt goes to `backoff` and then back to `checking-in`; a connection that
 * ends goes straight back to `checking-in` (or to `backoff`, see the flap
 * guard); `destroyed` is terminal from every state.
 *
 * One attempt: a GCM check-in with the stored ids (`checkin.ts`), a socket to
 * port 5228 (443 if that fails), the version byte and a `LoginRequest`, and a
 * `LoginResponse` within 30 s. The client retries forever, on two backoff
 * speeds that each keep their own step (see {@link DEFAULT_MCS_TIMING}); it
 * reports how it is doing only through `onStatus`.
 */

import type { Duplex } from "node:stream";
import { connect as tlsSocketConnect, TLSSocket } from "node:tls";
import { ConnectionError, FcmError, ProtocolError, type PushFailure } from "../errors.js";
import { noopLogger, type Logger } from "../redact.js";
import { checkIn, MAX_RETRY_AFTER_MS } from "./checkin.js";
import { createFramer, encodeFrame, type Frame, type Framer } from "./framer.js";
import type { HttpsRequest } from "./http.js";
import { DEFAULT_IDENTITY, type PushIdentity } from "./identity.js";
import {
  decodeClose,
  decodeDataMessageStanza,
  decodeHeartbeatAck,
  decodeHeartbeatPing,
  decodeLoginResponse,
  decodeStreamErrorStanza,
  encodeHeartbeatAck,
  encodeHeartbeatPing,
  encodeLoginRequest,
  MCS_VERSION,
  McsTag,
  salvagePersistentId,
  type DataMessageStanza,
  type DeviceCredentials,
} from "./messages.js";
import { defaultTimers, type TimerProvider } from "./timers.js";
import type { McsStatus, PushConnection, RawPush } from "./types.js";
import { parseUint64Decimal } from "./wire.js";

/** Google's MCS host, the same one Chrome and push-receiver use. */
export const MCS_HOST = "mtalk.google.com";

/**
 * The ports tried, in order, on every attempt. Google's MCS server answers on
 * both. 5228 is its own port; some networks (workplaces, schools, hotels,
 * strict routers, antivirus firewalls) let only the web port through, so, as
 * Chromium does, the client falls back to 443 when 5228 does not connect. The
 * next attempt starts at 5228 again, so a passing hiccup does not pin Conduit
 * to the fallback.
 */
export const MCS_PORTS = [5228, 443] as const;

export type McsPort = (typeof MCS_PORTS)[number];

/** What the connect seam is asked to open. */
export interface McsConnectOptions {
  host: string;
  port: McsPort;
  /** The TLS server name (SNI) and the name the certificate must match. */
  servername: string;
  /**
   * The deadline the client allows for this connect. The client enforces it
   * itself (with its timers); the seam need not, but may use it to bound its
   * own work.
   */
  timeoutMs: number;
}

/**
 * Opens the socket to Google. Production uses {@link tlsConnect}; tests pass a
 * plain `net.connect` to a local server, or a fake stream.
 *
 * The returned stream reports readiness with `secureConnect` when it is a
 * `TLSSocket` (after the handshake), and with `connect` otherwise. It reports
 * failure with `error` and its end with `close`. Throwing counts as a failed
 * connect.
 */
export type McsConnect = (options: McsConnectOptions) => Duplex;

/**
 * The production seam: TLS to Google with Node's default certificate and
 * hostname verification, never turned off. TCP keep-alive is on, as
 * push-receiver had it.
 */
export const tlsConnect: McsConnect = ({ host, port, servername }) => {
  const socket = tlsSocketConnect({ host, port, servername });
  socket.setKeepAlive(true);
  return socket;
};

/** Every timing value the client uses. Each is explained at {@link DEFAULT_MCS_TIMING}. */
export interface McsTiming {
  primaryConnectTimeoutMs: number;
  fallbackConnectTimeoutMs: number;
  loginTimeoutMs: number;
  heartbeatIntervalMs: number;
  minServerHeartbeatMs: number;
  heartbeatAckTimeoutMs: number;
  stableLoginMs: number;
  reconnectMinAgeMs: number;
  fastBackoffInitialMs: number;
  fastBackoffMaxMs: number;
  slowBackoffInitialMs: number;
  slowBackoffMaxMs: number;
}

export const DEFAULT_MCS_TIMING: Readonly<McsTiming> = Object.freeze({
  /**
   * How long port 5228 gets to connect (TCP and TLS) before the client tries
   * 443: shorter than the normal connect timeout, so a network that silently
   * drops 5228 costs 10 s rather than 15 s per attempt.
   */
  primaryConnectTimeoutMs: 10_000,
  /** The normal connect timeout (TCP and TLS), used on 443. */
  fallbackConnectTimeoutMs: 15_000,
  /** How long Google gets to answer the login; Chromium's `kReadTimeoutMs`. */
  loginTimeoutMs: 30_000,
  /**
   * The ping interval: 5 minutes. On a working connection Google sends a push
   * the moment it has it, whatever the interval; the heartbeat only bounds how
   * long a SILENT failure (a router dropping the connection, an outage, sleep)
   * goes unnoticed. Google holds the pushes and sends them at the next login,
   * so they arrive late, not lost. At 5 minutes a silent failure is noticed
   * within about 6 minutes (interval plus ack timeout) without pinging more
   * often than Chrome-like clients do (Chromium pings every 15 to 28 minutes),
   * which could get Conduit flagged.
   */
  heartbeatIntervalMs: 5 * 60_000,
  /**
   * The shortest server-suggested interval honoured. Google's
   * `heartbeat_config.interval_ms` is followed only when it is between this
   * and {@link heartbeatIntervalMs}: shorter than our own interval means
   * Google wants to hear from us more often, which is safe to follow; longer
   * would make a silent failure go unnoticed for longer, and very short (or
   * zero or negative) values look like a mistake, so both are ignored.
   */
  minServerHeartbeatMs: 60_000,
  /**
   * After our ping, how long without ANY incoming frame before the connection
   * counts as dead and is rebuilt; Chromium's `kHeartbeatAckDefaultMs`. Any
   * frame at all (an ack, a push, anything) proves the connection is alive,
   * as in Chromium, which treats every message as a heartbeat ack.
   */
  heartbeatAckTimeoutMs: 60_000,
  /**
   * The flap guard, Chromium's 10 s rule: a connection that ends after at
   * least this long logged in was healthy, so the client reconnects at once
   * and starts its backoff afresh; one that ends sooner counts as a failure
   * and waits. Without it, a server that closes right after every login (two
   * copies of Conduit sharing one device, say) would cause an endless
   * zero-delay loop.
   */
  stableLoginMs: 10_000,
  /**
   * How old an attempt or a session must be before `reconnectNow()` replaces
   * it. Its main caller is the wake from sleep: an attempt or a session begun
   * before the sleep is dead, and the wall clock jumps across the sleep, so it
   * always reads as older than this; one begun after the wake reads as young
   * and is kept. So a resume that fires twice, or a burst of calls, never
   * churns a fresh attempt or a healthy new session, and a backwards clock
   * step reads as young too, which only keeps what is there.
   */
  reconnectMinAgeMs: 10_000,
  /**
   * Fast backoff, when Google never answered (no network, DNS, a check-in
   * with no response): 1 s, doubling, capped at 30 s. Google sees none of
   * these attempts, so retrying briskly costs nothing and gets alarms flowing
   * again soon after the network returns. The same steps as rustplus-client.
   *
   * Each speed keeps its own step: a failure advances only its own speed's,
   * and neither resets when the kind of failure changes; both reset only when
   * a session that held for {@link stableLoginMs} ends. On a flaky network
   * whose failures alternate between the two kinds, resetting on every switch
   * would keep the waits at 1 s and 5 s forever, so Google would see a refused
   * check-in or login every few seconds and the 10-minute cap would never
   * apply. A long local outage still advances only the fast step, so the first
   * failure Google sees starts the slow speed at 5 s.
   */
  fastBackoffInitialMs: 1_000,
  fastBackoffMaxMs: 30_000,
  /**
   * Slow backoff, when Google answered but not usefully (a refused or
   * rejected check-in, a failed connect after a good check-in, a login
   * timeout or error, a drop soon after login): 5 s, doubling, capped at
   * 10 minutes, Chromium's cap, so a long run of failures reaches Google at
   * Chrome's own rate (about 6 an hour).
   */
  slowBackoffInitialMs: 5_000,
  slowBackoffMaxMs: 10 * 60_000,
});

/** The random spread on every backoff wait, ±30%, as rustplus-client's `computeBackoff`. */
const BACKOFF_JITTER = 0.3;

/**
 * Retries at the fast cap logged at `info` before the rest go to `debug`, so a
 * weekend without internet does not flood the log with one line every 30 s.
 */
const FAST_CAP_INFO_RETRIES = 5;

/**
 * The most persistent ids one session collects before the client reconnects on
 * purpose to acknowledge them. Ids are acknowledged only at the next login
 * (Chromium also acks within a session with `StreamAck`, which this client
 * leaves out), so a healthy connection that stays up for weeks on a busy
 * server would otherwise send an ever longer `LoginRequest`, whose size limit
 * at Google is undocumented. 500 matches the persisted list's cap in bot-core.
 */
export const MAX_SESSION_PERSISTENT_IDS = 500;

/** A `sent` time further ahead of Conduit's clock than this is implausible, and dropped. */
const MAX_SENT_AHEAD_MS = 24 * 60 * 60 * 1000;

/**
 * A `sent` time further behind than this is implausible, and dropped: 28 days,
 * the longest FCM keeps an undelivered message.
 */
const MAX_SENT_BEHIND_MS = 28 * 24 * 60 * 60 * 1000;

/** The client's states; see the module comment. */
export type McsClientState =
  "idle" | "checking-in" | "connecting" | "logging-in" | "online" | "backoff" | "destroyed";

/** Which backoff a failure uses: fast when Google never answered, slow when it did. */
type BackoffSpeed = "fast" | "slow";

export interface McsClientOptions {
  /** The device's ids, as stored (decimal strings). Checked by the constructor. */
  credentials: DeviceCredentials;
  /** Persistent ids of pushes already handled, sent at the first login. */
  persistentIds: readonly string[];
  /** Called for each push. Never before `start()` returns or after `destroy()`. */
  onPush: (push: RawPush) => void;
  /** Called when the reported status changes. Same guarantees as `onPush`. */
  onStatus: (status: McsStatus) => void;
  /** HTTPS to Google, for the check-in. */
  httpsRequest: HttpsRequest;
  /** Opens the socket; defaults to {@link tlsConnect}. */
  connect?: McsConnect;
  /** Timers for every deadline, wait and heartbeat; defaults to the global timers. */
  timers?: TimerProvider;
  /** Clock, ms since the epoch; defaults to `Date.now`. */
  now?: () => number;
  /** Random source in [0, 1) for the backoff spread; defaults to `Math.random`. */
  random?: () => number;
  /** Defaults to the no-op logger. */
  log?: Logger;
  /** Who to present as at check-in and login; defaults to the shipped identity. */
  identity?: PushIdentity;
  /** Overrides for the timing values; for tests (the mock-server test shortens them). */
  timing?: Partial<McsTiming>;
}

/**
 * Check the stored ids locally: both must be non-zero unsigned 64-bit decimal
 * strings. Throws {@link ConnectionError} with failure `credentials` otherwise.
 */
export function checkDeviceCredentials(
  androidId: unknown,
  securityToken: unknown,
): DeviceCredentials {
  for (const [what, value] of [
    ["androidId", androidId],
    ["securityToken", securityToken],
  ] as const) {
    if (typeof value !== "string") {
      throw new ConnectionError(`Push credentials have no usable ${what}`, {
        failure: "credentials",
      });
    }
    let parsed: bigint;
    try {
      parsed = parseUint64Decimal(value, what);
    } catch (cause) {
      throw new ConnectionError(`Push credentials have a malformed ${what}`, {
        failure: "credentials",
        cause,
      });
    }
    if (parsed === 0n) {
      throw new ConnectionError(`Push credentials have a zero ${what}`, {
        failure: "credentials",
      });
    }
  }
  return { androidId: androidId as string, securityToken: securityToken as string };
}

/** One socket: from the connect through the login to its end. */
interface Session {
  readonly socket: Duplex;
  readonly port: McsPort;
  readonly framer: Framer;
  /** Frames received on this socket; the login response is 1. */
  frameCount: number;
  /** When the login succeeded; undefined while logging in. */
  loggedInAt?: number;
  /**
   * Set when the login has held for {@link McsTiming.stableLoginMs}, by the
   * stable timer: the flap guard trusts it over the wall clock, which can step
   * backwards during a long session.
   */
  stable: boolean;
  /** The ping interval chosen at login. */
  heartbeatMs: number;
  /** Our listeners, so teardown removes exactly these. */
  readonly listeners: { event: string; fn: (...args: any[]) => void }[];
}

/** A pushed stanza is encrypted when it carries `raw_data` or a `crypto-key` entry. */
function isEncrypted(stanza: DataMessageStanza): boolean {
  return stanza.hasRawData || stanza.appData.some((entry) => entry.key === "crypto-key");
}

/**
 * The stanza's `sent`, when plausible: dropped if absent, zero or negative,
 * more than a day ahead of `receivedAt`, or more than 28 days behind it. A
 * dropped time is unknown, never guessed.
 *
 * Google sends `sent` in milliseconds since the epoch, although mcs.proto
 * documents seconds: every push captured from the live service carried a
 * 13-digit value within a second of the time it was received.
 */
export function plausibleSentAt(sent: string | undefined, receivedAt: number): number | undefined {
  if (sent === undefined) return undefined;
  const ms = Number(sent);
  if (!Number.isFinite(ms) || ms <= 0) return undefined;
  if (ms > receivedAt + MAX_SENT_AHEAD_MS) return undefined;
  if (ms < receivedAt - MAX_SENT_BEHIND_MS) return undefined;
  return ms;
}

/** Name and message of a thrown value, for a log line. */
function describe(err: unknown): { name: string; message?: string } {
  if (err instanceof Error) return { name: err.name, message: err.message };
  return { name: typeof err };
}

/** Swallows a socket's late `error` after teardown, so it never goes unhandled. */
function ignoreError(): void {}

const EMPTY_CHUNK = new Uint8Array(0);

/**
 * One persistent MCS connection, rebuilt as needed until destroyed.
 *
 * Construct (which checks the credentials, and opens nothing), then
 * `start()`. No callback runs synchronously inside `start()`: the first
 * attempt begins on a timer, so a caller that resolves a promise right after
 * `start()` settles it before any callback.
 */
export class McsClient implements PushConnection {
  private readonly credentials: DeviceCredentials;
  private readonly onPush: (push: RawPush) => void;
  private readonly onStatus: (status: McsStatus) => void;
  private readonly httpsRequest: HttpsRequest;
  private readonly connectSeam: McsConnect;
  private readonly timers: TimerProvider;
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly log: Logger;
  private readonly identity: PushIdentity;
  private readonly timing: McsTiming;

  private currentState: McsClientState = "idle";
  /** Bumped whenever an attempt or session is abandoned; stale callbacks compare it. */
  private epoch = 0;
  /** Attempts made since `start()`, for the log. */
  private attempt = 0;

  /**
   * The persistent ids the next login sends: at first those passed in, then
   * those received since the last good login. A login that fails before its
   * response leaves the list as it was.
   */
  private persistentIds: string[];
  /** Ids received since the last good login, to drop a replay within the session. */
  private seenIds = new Set<string>();
  /** Unknown tags already logged, so each is logged once. */
  private readonly loggedUnknownTags = new Set<number>();

  private consecutiveFailures = 0;
  private consecutiveRejections = 0;
  private lastFailure: PushFailure | undefined;
  /**
   * Steps taken on each backoff speed. A failure advances only its own
   * speed's; both reset only when a session that held ends (see the fast
   * backoff at {@link DEFAULT_MCS_TIMING} for why not on a change of speed).
   */
  private readonly backoffSteps: Record<BackoffSpeed, number> = { fast: 0, slow: 0 };
  /** Retries scheduled at the fast cap since the steps last reset. */
  private fastCapRetries = 0;
  /** Whether the retry just scheduled was logged at `debug`, for its attempt's line. */
  private quietRetry = false;
  /** When the current attempt began (ms epoch), for `reconnectNow()`'s age rule. */
  private attemptStartedAt = 0;
  /**
   * When the wait Google asked for with `Retry-After` ends (ms epoch), while a
   * backoff honours one; `reconnectNow()` never retries before it.
   */
  private retryAfterUntil: number | undefined;

  private session: Session | undefined;
  private checkinAbort: AbortController | undefined;
  private lastStatus: McsStatus | undefined;

  private startTimer: unknown;
  private backoffTimer: unknown;
  private connectTimer: unknown;
  private loginTimer: unknown;
  private stableTimer: unknown;
  private pingTimer: unknown;
  private ackTimer: unknown;

  constructor(options: McsClientOptions) {
    this.credentials = checkDeviceCredentials(
      options.credentials.androidId,
      options.credentials.securityToken,
    );
    this.persistentIds = [...options.persistentIds];
    this.onPush = options.onPush;
    this.onStatus = options.onStatus;
    this.httpsRequest = options.httpsRequest;
    this.connectSeam = options.connect ?? tlsConnect;
    this.timers = options.timers ?? defaultTimers;
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.log = options.log ?? noopLogger;
    this.identity = options.identity ?? DEFAULT_IDENTITY;
    this.timing = { ...DEFAULT_MCS_TIMING, ...options.timing };
  }

  /** The current state, for logs and tests. */
  get state(): McsClientState {
    return this.currentState;
  }

  /** Arm the connection loop. Only the first call does anything. */
  start(): void {
    if (this.currentState !== "idle" || this.startTimer !== undefined) return;
    this.startTimer = this.timers.setTimer(() => {
      this.startTimer = undefined;
      this.beginAttempt();
    }, 0);
  }

  /**
   * Drop the connection and connect again at once, skipping backoff. One age
   * rule, {@link McsTiming.reconnectMinAgeMs}, applies in every state, so a
   * burst of calls (a resume that fires twice) never churns what is fresh:
   *
   * - online: a session that logged in at least that long ago is closed and a
   *   fresh attempt starts (not counted as a failure); a younger one is kept.
   * - checking in, connecting or logging in: an attempt that began at least
   *   that long ago is taken over: its check-in is aborted, its socket closed,
   *   and a fresh attempt starts at once, with no failure counted and the
   *   backoff steps untouched. A younger attempt is kept. Never two sockets.
   * - backoff: the wait is cancelled, except that a `Retry-After` from Google
   *   is still waited out (the wait is cut to where it ends).
   * - before the first attempt and after `destroy()`: a no-op.
   *
   * The main caller is the wake from sleep: what began before the sleep is
   * dead, and the wall clock jumps across the sleep, so it reads as old.
   */
  reconnectNow(): void {
    const minAgeMs = this.timing.reconnectMinAgeMs;
    switch (this.currentState) {
      case "online": {
        const session = this.session;
        const heldMs = session?.loggedInAt === undefined ? 0 : this.now() - session.loggedInAt;
        if (heldMs < minAgeMs) {
          this.log.debug(
            { heldMs, minAgeMs },
            "fcm: push connection logged in moments ago; keeping it",
          );
          return;
        }
        this.log.info({ port: session?.port, heldMs }, "fcm: reconnecting the push connection now");
        this.endSession("reconnect requested", { immediate: true });
        return;
      }
      case "backoff": {
        const now = this.now();
        const until = this.retryAfterUntil;
        if (until !== undefined && until > now) {
          // Google's `Retry-After` is honoured as a minimum wait, even here: a
          // wake from sleep during it must not check in again at once.
          this.log.info(
            { waitMs: until - now },
            "fcm: Google asked the push connection to wait; retrying when that wait ends",
          );
          this.scheduleRetry(until - now);
          return;
        }
        this.log.info({}, "fcm: retrying the push connection now, skipping the backoff wait");
        this.beginAttempt();
        return;
      }
      case "checking-in":
      case "connecting":
      case "logging-in": {
        const ageMs = this.now() - this.attemptStartedAt;
        if (ageMs < minAgeMs) {
          this.log.debug(
            { state: this.currentState, ageMs, minAgeMs },
            "fcm: push connection attempt already under way; keeping it",
          );
          return;
        }
        this.log.info(
          { state: this.currentState, ageMs, attempt: this.attempt },
          "fcm: push connection attempt is stale; starting a fresh one now",
        );
        // Not a failure: the counters and the backoff steps are untouched.
        // `beginAttempt` bumps the epoch, so a late reply from the abandoned
        // check-in or socket is ignored.
        this.abortCheckin();
        this.clearTimer("loginTimer");
        this.closeSocket();
        this.beginAttempt();
        return;
      }
      default:
        return;
    }
  }

  /**
   * Stop for good: cancel every timer, abort a check-in in flight, close the
   * socket. Idempotent; no callback runs after it returns.
   */
  destroy(): void {
    if (this.currentState === "destroyed") return;
    const wasStarted = this.currentState !== "idle";
    this.currentState = "destroyed";
    this.epoch++;
    this.clearTimer("startTimer");
    this.clearTimer("backoffTimer");
    this.abortCheckin();
    this.closeSocket();
    this.resetBackoff();
    if (wasStarted) this.log.info({}, "fcm: push connection closed");
  }

  // ── One attempt ────────────────────────────────────────────────────────────

  private beginAttempt(): void {
    if (this.currentState === "destroyed") return;
    this.clearTimer("backoffTimer");
    const epoch = ++this.epoch;
    this.attempt++;
    this.attemptStartedAt = this.now();
    this.currentState = "checking-in";
    // Quiet when the retry that led here was, so a long outage writes no
    // line per attempt.
    const quiet = this.quietRetry;
    this.quietRetry = false;
    this.log[quiet ? "debug" : "info"]({ attempt: this.attempt }, "fcm: push connection attempt");
    this.report();
    if (this.isStale(epoch)) return;

    // A check-in before every connect, as push-receiver did. Chromium checks
    // in only periodically and logs in on its stored ids in between, so this
    // is the largest remaining difference from how Chrome behaves. Kept: it is
    // what Google has always seen from these devices, and it is where a
    // rejected device shows (a bad security token is refused here, with a 401,
    // before any login). Dropping or spacing out the check-in changes how
    // Conduit looks to Google, so it is a decision of its own, not a tidy-up.
    const controller = new AbortController();
    this.checkinAbort = controller;
    checkIn({
      httpsRequest: this.httpsRequest,
      signal: controller.signal,
      androidId: this.credentials.androidId,
      securityToken: this.credentials.securityToken,
      identity: this.identity,
      now: this.now,
      timers: this.timers,
    })
      .then(
        () => {
          if (this.isStale(epoch)) return;
          this.checkinAbort = undefined;
          this.openSocket(epoch, 0);
        },
        (err: unknown) => {
          if (this.isStale(epoch)) return;
          this.checkinAbort = undefined;
          // A check-in that got no HTTP response is `network` (the fast speed);
          // anything Google answered carries its own kind. An error without a
          // kind never reached Google either.
          const failure =
            err instanceof ConnectionError && err.failure ? err.failure : ("network" as const);
          const retryAfterMs = err instanceof ConnectionError ? err.retryAfterMs : undefined;
          this.failAttempt(failure, "check-in failed", { error: describe(err), retryAfterMs });
        },
      )
      .catch((err: unknown) => {
        // A bug in the steps above: logged rather than left unhandled, and
        // retried on the slow speed so the loop never stalls.
        this.log.error({ error: describe(err) }, "fcm: push connection attempt crashed");
        if (!this.isStale(epoch)) this.failAttempt("refused", "attempt crashed");
      });
  }

  /** Connect on `MCS_PORTS[portIndex]`, falling back to the next port on failure. */
  private openSocket(epoch: number, portIndex: number): void {
    const port = MCS_PORTS[portIndex] as McsPort;
    const timeoutMs =
      portIndex === 0 ? this.timing.primaryConnectTimeoutMs : this.timing.fallbackConnectTimeoutMs;
    this.currentState = "connecting";
    this.log.debug({ port, timeoutMs }, "fcm: opening the push socket");

    const connectFailed = (reason: string, error?: unknown): void => {
      if (this.isStale(epoch)) return;
      this.closeSocket();
      const next = MCS_PORTS[portIndex + 1];
      if (next !== undefined) {
        this.log.info(
          { port, next, reason, error: error === undefined ? undefined : describe(error) },
          `fcm: push socket could not connect on port ${port}; trying ${next}`,
        );
        this.openSocket(epoch, portIndex + 1);
        return;
      }
      // The check-in got an answer, so Google is reachable: a connect that
      // fails after it is a refusal (slow speed), not a network outage.
      this.failAttempt("refused", `connect failed: ${reason}`, {
        port,
        error: error === undefined ? undefined : describe(error),
      });
    };

    let socket: Duplex;
    try {
      socket = this.connectSeam({ host: MCS_HOST, port, servername: MCS_HOST, timeoutMs });
    } catch (err) {
      connectFailed("connect threw", err);
      return;
    }
    const session: Session = {
      socket,
      port,
      framer: createFramer(),
      frameCount: 0,
      stable: false,
      heartbeatMs: this.timing.heartbeatIntervalMs,
      listeners: [],
    };
    this.session = session;
    const listen = (event: string, fn: (...args: any[]) => void): void => {
      session.listeners.push({ event, fn });
      socket.on(event, fn);
    };
    const live = (): boolean => !this.isStale(epoch) && this.session === session;

    let connected = false;
    listen(socket instanceof TLSSocket ? "secureConnect" : "connect", () => {
      if (!live() || connected) return;
      connected = true;
      this.clearTimer("connectTimer");
      this.onSocketReady(epoch, session);
    });
    listen("data", (chunk: Uint8Array) => {
      if (live()) this.onData(epoch, session, chunk);
    });
    listen("error", (err: unknown) => {
      if (!live()) return;
      if (!connected) connectFailed("socket error", err);
      else this.onSocketEnd(session, "socket error", err);
    });
    listen("close", () => {
      if (!live()) return;
      if (!connected) connectFailed("socket closed");
      else this.onSocketEnd(session, "socket closed");
    });
    this.connectTimer = this.timers.setTimer(() => {
      this.connectTimer = undefined;
      if (live() && !connected) connectFailed(`no connection within ${timeoutMs} ms`);
    }, timeoutMs);
  }

  private onSocketReady(epoch: number, session: Session): void {
    this.currentState = "logging-in";
    this.log.info(
      { port: session.port, attempt: this.attempt },
      `fcm: push socket connected on port ${session.port}; logging in`,
    );
    let login: Uint8Array;
    try {
      login = encodeFrame(
        McsTag.LoginRequest,
        encodeLoginRequest(this.identity, {
          androidId: this.credentials.androidId,
          securityToken: this.credentials.securityToken,
          persistentIds: this.persistentIds,
        }),
        { version: MCS_VERSION },
      );
    } catch (err) {
      // Unreachable for credentials the constructor accepted; fail safe anyway.
      this.failAttempt("credentials", "login request could not be encoded", {
        error: describe(err),
      });
      return;
    }
    this.write(session, login);
    if (this.isStale(epoch)) return;
    this.loginTimer = this.timers.setTimer(() => {
      this.loginTimer = undefined;
      if (this.isStale(epoch) || this.session !== session) return;
      this.failAttempt("refused", `no login response within ${this.timing.loginTimeoutMs} ms`, {
        port: session.port,
      });
    }, this.timing.loginTimeoutMs);
  }

  // ── Frames ─────────────────────────────────────────────────────────────────

  private onData(epoch: number, session: Session, chunk: Uint8Array): void {
    const receivedAt = this.now();
    let frames: Frame[];
    try {
      frames = session.framer.push(chunk);
    } catch (err) {
      this.onStreamFault(session, err);
      return;
    }
    for (const frame of frames) {
      if (this.isStale(epoch) || this.session !== session) return;
      this.onFrame(session, frame, receivedAt);
    }
    if (this.isStale(epoch) || this.session !== session) return;
    // The framer returns the good frames of a chunk before a bad one and holds
    // the error for its next call; an empty push surfaces it now.
    try {
      session.framer.push(EMPTY_CHUNK);
    } catch (err) {
      this.onStreamFault(session, err);
    }
  }

  private onFrame(session: Session, frame: Frame, receivedAt: number): void {
    session.frameCount++;
    this.log.debug(
      { tag: frame.tag, bytes: frame.payload.byteLength, frame: session.frameCount },
      "fcm: push frame",
    );
    try {
      if (session.loggedInAt === undefined) {
        this.onFrameBeforeLogin(session, frame);
      } else {
        this.onFrameOnline(session, frame, receivedAt);
      }
    } catch (err) {
      if (this.session === session) this.onStreamFault(session, err);
    }
  }

  private onFrameBeforeLogin(session: Session, frame: Frame): void {
    switch (frame.tag) {
      case McsTag.LoginResponse:
        this.onLoginResponse(session, frame.payload);
        return;
      case McsTag.Close:
        decodeClose(frame.payload);
        this.failAttempt("refused", "Google closed the stream before the login response", {
          port: session.port,
        });
        return;
      case McsTag.StreamErrorStanza: {
        const stanza = decodeStreamErrorStanza(frame.payload);
        this.failAttempt("refused", "Google reported a stream error before the login response", {
          port: session.port,
          type: stanza.type,
          text: stanza.text,
        });
        return;
      }
      default:
        this.log.debug({ tag: frame.tag }, "fcm: ignoring a frame before the login response");
    }
  }

  private onLoginResponse(session: Session, payload: Uint8Array): void {
    const response = decodeLoginResponse(payload);
    this.clearTimer("loginTimer");
    if (response.error !== undefined && (response.error.code ?? 0) !== 0) {
      // Google rejected the device: a credential failure, retried on the slow
      // speed like any other answer from Google, never given up on (stopping
      // would silently end alarms on an unattended PC after a brief glitch).
      // Only a non-zero code is a rejection, as in Chromium's MCS client
      // (`has_error() && error().code() != 0`): an error with code 0 (or none)
      // is a successful login, and push-receiver never read the error at all.
      this.failAttempt("credentials", "Google rejected the login", {
        port: session.port,
        code: response.error.code,
        type: response.error.type,
      });
      return;
    }
    if (response.error !== undefined) {
      this.log.debug(
        { code: response.error.code ?? null, type: response.error.type },
        "fcm: login response carries an error with code 0; treating it as a success",
      );
    }

    const serverMs = response.heartbeatIntervalMs;
    session.heartbeatMs =
      serverMs !== undefined &&
      serverMs >= this.timing.minServerHeartbeatMs &&
      serverMs <= this.timing.heartbeatIntervalMs
        ? serverMs
        : this.timing.heartbeatIntervalMs;
    session.loggedInAt = this.now();
    this.currentState = "online";
    this.consecutiveRejections = 0;
    // The ids just sent are acknowledged; from now on the list holds only ids
    // received in this session, for the next login.
    this.persistentIds = [];
    this.seenIds = new Set();
    this.log.info(
      {
        port: session.port,
        attempt: this.attempt,
        serverHeartbeatMs: serverMs ?? null,
        heartbeatMs: session.heartbeatMs,
      },
      "fcm: push connection online",
    );
    this.armHeartbeat(session);
    this.armStableTimer(session);
    this.report();
  }

  private onFrameOnline(session: Session, frame: Frame, receivedAt: number): void {
    // Any frame proves the connection is alive.
    this.armHeartbeat(session);
    switch (frame.tag) {
      case McsTag.HeartbeatPing:
        // Answered even when it does not decode: it is still a ping, and our
        // ack carries only our own count.
        this.decodeHeartbeat(frame, decodeHeartbeatPing);
        this.write(
          session,
          encodeFrame(
            McsTag.HeartbeatAck,
            encodeHeartbeatAck({ lastStreamIdReceived: session.frameCount }),
          ),
        );
        this.log.debug({ lastStreamIdReceived: session.frameCount }, "fcm: answered Google's ping");
        return;
      case McsTag.HeartbeatAck:
        this.decodeHeartbeat(frame, decodeHeartbeatAck);
        return;
      case McsTag.DataMessageStanza: {
        let stanza: DataMessageStanza;
        try {
          stanza = decodeDataMessageStanza(frame.payload);
        } catch (err) {
          this.onBadDataMessage(frame, err);
          this.rollOverIfFull();
          return;
        }
        this.onDataMessage(stanza, receivedAt);
        this.rollOverIfFull();
        return;
      }
      case McsTag.Close:
        decodeClose(frame.payload);
        this.log.info({ port: session.port }, "fcm: Google closed the push stream");
        this.endSession("Google closed the stream");
        return;
      case McsTag.StreamErrorStanza: {
        const stanza = decodeStreamErrorStanza(frame.payload);
        this.log.warn(
          { port: session.port, type: stanza.type, text: stanza.text },
          "fcm: Google reported a push stream error",
        );
        this.endSession("stream error");
        return;
      }
      case McsTag.IqStanza:
      case McsTag.LoginResponse:
        return;
      default:
        if (!this.loggedUnknownTags.has(frame.tag)) {
          this.loggedUnknownTags.add(frame.tag);
          // Skipped, not fatal, so a new message type from Google does not
          // break push delivery until a release.
          this.log.info({ tag: frame.tag }, "fcm: ignoring an unknown push frame type");
        }
    }
  }

  /**
   * A complete `DataMessageStanza` that does not decode is skipped, and the
   * session kept. The framer has already cut it out cleanly, so the stream is
   * still in step. Rebuilding would not help: Google sends every stanza not yet
   * acknowledged again right after the next login, so one bad stanza would end
   * every session and hold back every push queued behind it. Its persistent
   * id, when it can still be read, is acknowledged at the next login like any
   * other, so Google stops sending it.
   */
  private onBadDataMessage(frame: Frame, err: unknown): void {
    const persistentId = salvagePersistentId(frame.payload);
    if (persistentId !== undefined && !this.seenIds.has(persistentId)) {
      this.seenIds.add(persistentId);
      this.persistentIds.push(persistentId);
    }
    this.log.warn(
      {
        tag: frame.tag,
        bytes: frame.payload.byteLength,
        persistentId: persistentId ?? null,
        error: describe(err),
      },
      "fcm: skipping a push that could not be decoded",
    );
  }

  /**
   * Decode a heartbeat frame, skipping one that does not decode, as a bad data
   * stanza is skipped. Nothing in it is used (Google's stream ids only matter
   * to Chromium's StreamAck, which this client leaves out), and it has already
   * counted as a frame and as proof of life. Rebuilding instead would end a
   * healthy session with no backoff, so a change in Google's format would
   * loop every ping.
   */
  private decodeHeartbeat(frame: Frame, decode: (payload: Uint8Array) => unknown): void {
    try {
      decode(frame.payload);
    } catch (err) {
      // The tag and size only: never the payload.
      this.log.warn(
        { tag: frame.tag, bytes: frame.payload.byteLength, error: describe(err).name },
        "fcm: skipping a heartbeat frame that could not be decoded",
      );
    }
  }

  /**
   * Reconnect on purpose once a session has collected
   * {@link MAX_SESSION_PERSISTENT_IDS} ids, so the next login acknowledges
   * them and the list starts afresh. Not a failure: no backoff, no counter.
   */
  private rollOverIfFull(): void {
    if (this.persistentIds.length < MAX_SESSION_PERSISTENT_IDS) return;
    this.log.info(
      { persistentIds: this.persistentIds.length, port: this.session?.port },
      "fcm: reconnecting the push connection to acknowledge the pushes received",
    );
    this.endSession("persistent id list full", { immediate: true });
  }

  private onDataMessage(stanza: DataMessageStanza, receivedAt: number): void {
    const { persistentId } = stanza;
    if (persistentId !== undefined) {
      // A second net behind the service's own dedupe.
      if (this.seenIds.has(persistentId)) {
        this.log.debug({ persistentId }, "fcm: dropping a push already received this session");
        return;
      }
      this.seenIds.add(persistentId);
      this.persistentIds.push(persistentId);
    }

    // Folded into the `{ data: { body, … } }` envelope `decode.ts` parses; a
    // repeated key keeps its last value.
    const data: Record<string, string> = {};
    for (const entry of stanza.appData) data[entry.key] = entry.value;
    // Key names only: the values carry the pairing payload, player token included.
    const appDataKeys = Object.keys(data);
    if (isEncrypted(stanza)) {
      // Never decrypted: Rust+ pushes are plain, and `decode.ts` rejects one
      // that is not.
      this.log.info(
        { persistentId, appDataKeys, hasRawData: stanza.hasRawData },
        "fcm: encrypted push received; passing it on undecrypted",
      );
    } else {
      this.log.info({ persistentId, appDataKeys }, "fcm: raw push received");
    }

    const push: RawPush = { notification: { data }, receivedAt };
    if (persistentId !== undefined) push.persistentId = persistentId;
    const sentAt = plausibleSentAt(stanza.sent, receivedAt);
    if (sentAt !== undefined) push.sentAt = sentAt;
    if (stanza.queued !== undefined && stanza.queued >= 0) push.queuedMs = stanza.queued * 1000;
    try {
      this.onPush(push);
    } catch (err) {
      this.log.error({ error: describe(err) }, "fcm: push handler threw");
    }
  }

  // ── Heartbeat ──────────────────────────────────────────────────────────────

  /** (Re)start the ping interval; called at login and on every frame. */
  private armHeartbeat(session: Session): void {
    this.clearTimer("ackTimer");
    this.clearTimer("pingTimer");
    const epoch = this.epoch;
    this.pingTimer = this.timers.setTimer(() => {
      this.pingTimer = undefined;
      if (this.isStale(epoch) || this.session !== session) return;
      this.sendPing(epoch, session);
    }, session.heartbeatMs);
  }

  /**
   * Once a login has held for {@link McsTiming.stableLoginMs}, the session is
   * marked stable and the run of failures before it is over: the status's
   * failure count and last failure are cleared and reported. The backoff
   * steps are reset when the connection ends (the flap guard in
   * {@link endSession}, which reads the mark).
   */
  private armStableTimer(session: Session): void {
    this.clearTimer("stableTimer");
    const epoch = this.epoch;
    this.stableTimer = this.timers.setTimer(() => {
      this.stableTimer = undefined;
      if (this.isStale(epoch) || this.session !== session) return;
      session.stable = true;
      if (this.consecutiveFailures === 0 && this.lastFailure === undefined) return;
      this.log.info(
        { port: session.port, consecutiveFailures: this.consecutiveFailures },
        "fcm: push connection has held; clearing the failure count",
      );
      this.consecutiveFailures = 0;
      this.lastFailure = undefined;
      this.report();
    }, this.timing.stableLoginMs);
  }

  private sendPing(epoch: number, session: Session): void {
    this.write(
      session,
      encodeFrame(
        McsTag.HeartbeatPing,
        encodeHeartbeatPing({ lastStreamIdReceived: session.frameCount }),
      ),
    );
    if (this.isStale(epoch) || this.session !== session) return;
    this.log.debug({ lastStreamIdReceived: session.frameCount }, "fcm: sent a heartbeat ping");
    this.ackTimer = this.timers.setTimer(() => {
      this.ackTimer = undefined;
      if (this.isStale(epoch) || this.session !== session) return;
      this.log.info(
        { port: session.port, timeoutMs: this.timing.heartbeatAckTimeoutMs },
        "fcm: heartbeat timeout; rebuilding the push connection",
      );
      this.endSession("heartbeat timeout");
    }, this.timing.heartbeatAckTimeoutMs);
  }

  // ── Endings ────────────────────────────────────────────────────────────────

  /** The stream from Google was malformed (a frame over the cap, a bad message). */
  private onStreamFault(session: Session, err: unknown): void {
    const reason =
      err instanceof ProtocolError
        ? "protocol error"
        : `frame handling failed (${describe(err).name})`;
    if (!(err instanceof FcmError)) {
      this.log.error({ error: describe(err) }, "fcm: unexpected error handling a push frame");
    }
    if (session.loggedInAt === undefined) {
      this.failAttempt("refused", `${reason} before the login response`, {
        port: session.port,
        error: describe(err),
      });
    } else {
      this.log.info({ port: session.port, error: describe(err) }, `fcm: push stream ${reason}`);
      this.endSession(reason);
    }
  }

  /** The socket errored or closed after it connected. */
  private onSocketEnd(session: Session, reason: string, err?: unknown): void {
    const error = err === undefined ? undefined : describe(err);
    if (session.loggedInAt === undefined) {
      this.failAttempt("refused", `${reason} before the login response`, {
        port: session.port,
        error,
      });
    } else {
      this.endSession(reason, { error });
    }
  }

  /**
   * An online connection ended. The flap guard judges it: logged in for
   * {@link McsTiming.stableLoginMs} or more (marked by the stable timer, or
   * measured by the clock), it was healthy, so every counter and both backoff
   * steps reset and the client reconnects at once; a shorter session counts
   * as a slow-speed failure and waits. `immediate` (a requested reconnect)
   * always reconnects at once.
   */
  private endSession(
    reason: string,
    extra: { immediate?: boolean; error?: { name: string; message?: string } } = {},
  ): void {
    const session = this.session;
    const heldMs = session?.loggedInAt === undefined ? 0 : this.now() - session.loggedInAt;
    const port = session?.port;
    // The mark first: a wall clock stepped backwards during a long session
    // must not make it look like a flap.
    const stable = session?.stable === true || heldMs >= this.timing.stableLoginMs;
    this.closeSocket();
    if (stable) {
      this.consecutiveFailures = 0;
      this.lastFailure = undefined;
      this.resetBackoff();
    }
    if (stable || extra.immediate) {
      this.log.info(
        { port, reason, heldMs, error: extra.error },
        "fcm: push connection ended; reconnecting now",
      );
      this.beginAttempt();
      return;
    }
    this.failAttempt("refused", `${reason} within ${this.timing.stableLoginMs} ms of login`, {
      port,
      heldMs,
      error: extra.error,
    });
  }

  /**
   * An attempt failed (or a connection ended too soon): count it, report it,
   * and schedule the next attempt on the speed its kind selects.
   */
  private failAttempt(
    failure: PushFailure,
    reason: string,
    detail: Record<string, unknown> & { retryAfterMs?: number } = {},
  ): void {
    if (this.currentState === "destroyed") return;
    this.closeSocket();
    this.clearTimer("loginTimer");
    this.abortCheckin();
    this.epoch++;

    this.consecutiveFailures++;
    this.lastFailure = failure;
    if (failure === "credentials") this.consecutiveRejections++;

    // Only this speed's step advances; the other keeps its place (see the fast
    // backoff at DEFAULT_MCS_TIMING). So a long local outage never sends the
    // first failure Google sees straight to 10 minutes.
    const speed: BackoffSpeed = failure === "network" ? "fast" : "slow";
    const initial =
      speed === "fast" ? this.timing.fastBackoffInitialMs : this.timing.slowBackoffInitialMs;
    const cap = speed === "fast" ? this.timing.fastBackoffMaxMs : this.timing.slowBackoffMaxMs;
    const base = Math.min(cap, initial * 2 ** this.backoffSteps[speed]);
    // Bounded so the exponent can never overflow over a very long outage.
    if (base < cap) this.backoffSteps[speed]++;
    const spread = (this.random() * 2 - 1) * BACKOFF_JITTER;
    let delayMs = Math.max(0, Math.round(base * (1 + spread)));
    const { retryAfterMs, ...logDetail } = detail;
    // Google's `Retry-After` is a minimum wait, clamped to an hour.
    this.retryAfterUntil = undefined;
    if (retryAfterMs !== undefined) {
      const minimumMs = Math.min(retryAfterMs, MAX_RETRY_AFTER_MS);
      delayMs = Math.max(delayMs, minimumMs);
      this.retryAfterUntil = this.now() + minimumMs;
    }

    this.currentState = "backoff";
    this.scheduleRetry(delayMs);

    if (speed === "fast" && base >= cap) this.fastCapRetries++;
    // Past the first FAST_CAP_INFO_RETRIES at the fast cap, the per-attempt
    // lines (this retry and its attempt) go to `debug`, so a weekend without
    // internet does not write two lines every 30 s. Only fast-speed retries go
    // quiet: a slow one means Google answered, and it waits up to 10 minutes.
    const quiet = speed === "fast" && this.fastCapRetries > FAST_CAP_INFO_RETRIES;
    this.quietRetry = quiet;
    this.log[quiet ? "debug" : "info"](
      {
        ...logDetail,
        failure,
        attempt: this.attempt,
        nextAttempt: this.attempt + 1,
        delayMs,
        speed,
        retryAfterMs,
        consecutiveFailures: this.consecutiveFailures,
        consecutiveRejections: this.consecutiveRejections,
      },
      `fcm: push connection attempt failed (${reason}); retrying in ${delayMs} ms`,
    );
    if (speed === "fast" && this.fastCapRetries === FAST_CAP_INFO_RETRIES + 1) {
      // Once per quiet run (the count resets only when a session that held
      // ends), so the info log still says the outage goes on, and where the
      // rest of its lines went.
      this.log.info(
        { attempt: this.attempt, failure },
        `fcm: push connection still failing; retrying about every ${Math.round(cap / 1000)} s, further attempts logged at debug`,
      );
    }
    this.report();
  }

  // ── Plumbing ───────────────────────────────────────────────────────────────

  /** (Re)schedule the next attempt from `backoff`, replacing any wait already set. */
  private scheduleRetry(delayMs: number): void {
    this.clearTimer("backoffTimer");
    const epoch = this.epoch;
    this.backoffTimer = this.timers.setTimer(() => {
      this.backoffTimer = undefined;
      if (this.isStale(epoch)) return;
      this.beginAttempt();
    }, delayMs);
  }

  /** Both backoff speeds back to their first step, and the fast-cap count with them. */
  private resetBackoff(): void {
    this.backoffSteps.fast = 0;
    this.backoffSteps.slow = 0;
    this.fastCapRetries = 0;
    this.quietRetry = false;
  }

  private write(session: Session, bytes: Uint8Array): void {
    try {
      session.socket.write(bytes);
    } catch (err) {
      // A write to a socket that is going away; its `error`/`close` follows.
      this.log.debug({ error: describe(err) }, "fcm: push socket write failed");
    }
  }

  /** Remove our listeners and destroy the socket, with every per-socket timer. */
  private closeSocket(): void {
    this.clearTimer("connectTimer");
    this.clearTimer("loginTimer");
    this.clearTimer("stableTimer");
    this.clearTimer("pingTimer");
    this.clearTimer("ackTimer");
    const session = this.session;
    if (!session) return;
    this.session = undefined;
    for (const { event, fn } of session.listeners) session.socket.removeListener(event, fn);
    session.socket.on("error", ignoreError);
    session.socket.destroy();
  }

  private abortCheckin(): void {
    const controller = this.checkinAbort;
    this.checkinAbort = undefined;
    controller?.abort();
  }

  private clearTimer(
    name:
      | "startTimer"
      | "backoffTimer"
      | "connectTimer"
      | "loginTimer"
      | "stableTimer"
      | "pingTimer"
      | "ackTimer",
  ): void {
    const handle = this[name];
    if (handle !== undefined) {
      this.timers.clearTimer(handle);
      this[name] = undefined;
    }
  }

  private isStale(epoch: number): boolean {
    return this.currentState === "destroyed" || epoch !== this.epoch;
  }

  /** Emit the status when it differs from the last one emitted. */
  private report(): void {
    if (this.currentState === "destroyed") return;
    const online = this.currentState === "online" && this.session?.loggedInAt !== undefined;
    const status: McsStatus = {
      state: online ? "connected" : "connecting",
      consecutiveFailures: this.consecutiveFailures,
      consecutiveRejections: this.consecutiveRejections,
    };
    if (this.lastFailure !== undefined) status.lastFailure = this.lastFailure;
    if (online && this.session) {
      status.connectedAt = this.session.loggedInAt;
      status.port = this.session.port;
    }
    const last = this.lastStatus;
    if (
      last &&
      last.state === status.state &&
      last.consecutiveFailures === status.consecutiveFailures &&
      last.consecutiveRejections === status.consecutiveRejections &&
      last.lastFailure === status.lastFailure &&
      last.connectedAt === status.connectedAt &&
      last.port === status.port
    ) {
      return;
    }
    this.lastStatus = status;
    try {
      this.onStatus({ ...status });
    } catch (err) {
      this.log.error({ error: describe(err) }, "fcm: push status handler threw");
    }
  }
}
