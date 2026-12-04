/**
 * Why a "Connect Steam" attempt failed, and what the wizard says about it.
 * Pure and electron-free, so the mapping is unit-tested without Electron.
 *
 * The Steam window (`windows/steam-window.ts`) knows how a login ended. It
 * reports that as a typed {@link SteamSignInFailure}; `main.ts` rejects
 * `fcm.register`'s `onSteamLogin` with a {@link SteamSignInError} carrying it, so
 * the failure survives fcm wrapping it in an `AuthError` as the `cause`.
 * {@link classifySteamConnectError} digs it back out (or infers the stage from
 * how far the attempt got) and {@link steamFailureCopy} turns it into wizard copy.
 *
 * Reasons are token-free (they come from the window's pure helpers, which drop
 * every URL query). The copy never includes a reason except a short, plain-word
 * Facepunch Login Failed reason such as `cancelled`.
 */

import type { PushHealth } from "@conduit/bot-core";

import type { SteamRenewalResult, SteamSlotAction } from "./ipc-contract.js";
import type { WizardEvent } from "./wizard-machine.js";

/** How a Steam sign-in attempt failed. */
export type SteamSignInFailure =
  /** The user closed the sign-in window. Nothing went wrong. */
  | { kind: "cancelled" }
  /** Facepunch's Login Failed page, with its `reason` (e.g. `cancelled`). */
  | { kind: "refused"; reason: string }
  /**
   * Facepunch answered in a way Conduit doesn't recognise: `/app` served a page
   * instead of the redirect (its Windows block), a redirect without a token, or
   * the window was closed after `/app` redirected somewhere unexpected. The
   * reason is token-free and meant for the log.
   */
  | { kind: "flow-changed"; reason: string }
  /** Steam sign-in finished, but the Rust+ Companion API registration failed. */
  | { kind: "registration-failed" }
  /** Registration failed before the sign-in window opened (push service, network). */
  | { kind: "unreachable" }
  /**
   * A renewal's sign-in was made with a different Steam account from the one the
   * paired servers belong to: its token would quietly break every pairing, so it
   * is refused before it reaches Rust+.
   */
  | { kind: "wrong-account" };

/** What the Steam window hands back from a finished sign-in. */
export interface SteamSignIn {
  /** The captured Steam auth token. Never logged. */
  token: string;
  /**
   * Which account signed in (its SteamID64), from Facepunch's redirect; absent
   * when the redirect did not carry a readable one.
   */
  steamId?: string;
}

/** The failures the Steam window itself reports through `onFailed`. */
export type SteamWindowFailure = Extract<SteamSignInFailure, { kind: "refused" | "flow-changed" }>;

/** Carries a {@link SteamSignInFailure} out of the Steam window, through fcm, to the wizard. */
export class SteamSignInError extends Error {
  readonly failure: SteamSignInFailure;

  constructor(failure: SteamSignInFailure) {
    super(
      "reason" in failure
        ? `Steam sign-in ${failure.kind}: ${failure.reason}`
        : `Steam sign-in ${failure.kind}`,
    );
    this.name = "SteamSignInError";
    this.failure = failure;
  }
}

/** Maximum depth of `cause` chain to search (guards against cycles). */
const MAX_CAUSE_DEPTH = 8;

/**
 * Work out why a Connect Steam attempt failed. A {@link SteamSignInError}
 * anywhere in the `cause` chain wins; otherwise the stage decides: after the
 * Steam token was captured it was the registration, before it the setup.
 */
export function classifySteamConnectError(
  err: unknown,
  progress: { tokenCaptured: boolean },
): SteamSignInFailure {
  let current: unknown = err;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth++) {
    if (current instanceof SteamSignInError) return current.failure;
    current = current.cause;
  }
  return progress.tokenCaptured ? { kind: "registration-failed" } : { kind: "unreachable" };
}

/** What the wizard shows for a failure. */
export interface SteamFailureCopy {
  /** Inline message on the Steam step. Never contains a token or URL query. */
  message: string;
  /** Show a "Copy diagnostics" button: retrying likely won't help, so report it. */
  offerDiagnostics: boolean;
}

/** A Login Failed reason short and plain enough to show the user. */
const SHOWABLE_REASON = /^[A-Za-z0-9 _-]{1,40}$/;

/** Map a failure to distinct wizard copy that says whether to retry. */
export function steamFailureCopy(failure: SteamSignInFailure): SteamFailureCopy {
  switch (failure.kind) {
    case "cancelled":
      return {
        message: "Sign-in was cancelled. Click Connect Steam when you're ready to try again.",
        offerDiagnostics: false,
      };
    case "refused": {
      const said = SHOWABLE_REASON.test(failure.reason)
        ? ` (Facepunch said: ${failure.reason})`
        : "";
      return {
        message: `Facepunch's login didn't go through${said}. This is usually temporary, so please try again.`,
        offerDiagnostics: false,
      };
    }
    case "flow-changed":
      return {
        message:
          "Facepunch's sign-in didn't finish the way Conduit expects, so it may have changed. " +
          "Trying again probably won't help. Click Copy diagnostics and include it when you report this.",
        offerDiagnostics: true,
      };
    case "registration-failed":
      return {
        message:
          "You signed in to Steam, but Rust+ didn't accept the registration. Try again in a minute. " +
          "If it keeps failing, click Copy diagnostics and include it when you report this.",
        offerDiagnostics: true,
      };
    case "unreachable":
      return {
        message:
          "Couldn't reach the Rust+ services to start sign-in. Check your internet connection and try again.",
        offerDiagnostics: false,
      };
    case "wrong-account":
      return {
        message:
          "You signed in with a different Steam account from the one your servers are paired with. " +
          "Sign in with the account you use in Rust.",
        offerDiagnostics: false,
      };
  }
}

/** The logger {@link refuseWrongSteamAccount} reports through (the host's). */
export interface SteamAccountCheckLog {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
}

/**
 * Check, before a renewal's token is handed to fcm, that the account that just
 * signed in is the one the paired servers belong to (their `playerId`, the
 * SteamID64 each pairing carried). Returns the refusal to reject the sign-in
 * with, or `undefined` to go ahead. With no servers paired there is nothing to
 * compare; when the redirect carried no Steam id the check is skipped and the
 * skip is logged. Never logs an id, only the outcome.
 */
export function refuseWrongSteamAccount(
  signIn: SteamSignIn,
  pairedPlayerIds: readonly string[],
  log: SteamAccountCheckLog,
): SteamSignInError | undefined {
  const servers = pairedPlayerIds.length;
  if (servers === 0) return undefined;
  if (!signIn.steamId) {
    log.warn({ servers }, "steam sign-in: account check skipped, the redirect carried no Steam id");
    return undefined;
  }
  if (pairedPlayerIds.includes(signIn.steamId)) {
    log.info({ servers }, "steam sign-in: account matches the paired servers");
    return undefined;
  }
  log.warn({ servers }, "steam sign-in refused: a different account from the paired servers'");
  return new SteamSignInError({ kind: "wrong-account" });
}

/**
 * The wizard event for a failure. Cancelling is not an error: the step goes
 * back to idle with a neutral note. Everything else marks the step failed.
 */
export function steamFailureEvent(failure: SteamSignInFailure): WizardEvent {
  const { message, offerDiagnostics } = steamFailureCopy(failure);
  if (failure.kind === "cancelled") return { type: "steam.cancelled", message };
  return { type: "steam.error", message, offerDiagnostics };
}

/** Matches on `err.name`, as the adapters do, so a copy of the error class still matches. */
function errorName(err: unknown): string | undefined {
  return err instanceof Error ? err.name : undefined;
}

/**
 * What a click in the Steam sign-in slot runs (the tray's "Sign in with Steam
 * again…" and "Retry push notifications now", and the status window's button):
 * - `recoverPush`: re-register rejected push notifications. "Retry push notifications now"
 *   always; "Sign in with Steam again" while push is rejected for want of a
 *   Steam sign-in, since the recovery signs in itself and saves the new token
 *   with the new device (a renewal would keep the rejected device).
 * - `renewSteam`: sign in with Steam again. While push is rejected for another
 *   cause (Google refusing), the recovery would fail before it ever opened the
 *   Steam window, so an expired Steam sign-in could not be renewed and the game
 *   servers would stay cut off until Google relented.
 */
export function steamSlotRun(
  action: SteamSlotAction,
  push: PushHealth,
): "recoverPush" | "renewSteam" {
  if (action === "retry") return "recoverPush";
  return push.level === "rejected" && push.needsAction?.cause === "steam"
    ? "recoverPush"
    : "renewSteam";
}

/**
 * The status window's line after re-registering rejected push notifications
 * ("Retry push notifications now", or "Sign in with Steam again" while push is rejected):
 * success, or what to do about the failure. `err` is what bot-core's
 * `recoverPush` threw: a `PushRecoveryError` (its `failure` says why), the
 * Steam window's own failure (unchanged), a `PushRecoveryStoppedError` when a
 * stop or reset cut it short, or a `StateError` when push is no longer rejected. `progress.tokenCaptured`: the Steam window handed back a
 * token (a failure after it is the registration's).
 */
export function pushRecoveryResult(
  err: unknown,
  progress: { tokenCaptured: boolean } = { tokenCaptured: false },
): SteamRenewalResult {
  if (err === undefined) {
    return {
      ok: true,
      message:
        "Push notifications are back: Conduit registered with Google again. Pair again any server you tried to pair meanwhile.",
    };
  }
  switch (errorName(err)) {
    case "PushRecoveryError":
      switch ((err as { failure?: unknown }).failure) {
        case "steam":
          return {
            ok: false,
            message:
              "Facepunch didn't accept the Steam sign-in, so push notifications are still off. Click Sign in with Steam again to retry.",
          };
        case "wrongAccount":
          return { ok: false, message: steamFailureCopy({ kind: "wrong-account" }).message };
        case "ourBug":
          return {
            ok: false,
            message:
              "Google rejected Conduit's new push registration too. Check for a Conduit update, and click Copy diagnostics to include it when you report this.",
          };
        default:
          return {
            ok: false,
            message:
              "Google or Facepunch didn't take a new push registration right now. Conduit tries again daily; try again later, and check for a Conduit update.",
          };
      }
    case "PushRecoveryStoppedError":
      // A stop or reset cut it short; a device it saved is listened on only
      // once Conduit runs again.
      return {
        ok: false,
        message:
          "Conduit was stopped or reset before push notifications were fixed. Check the Push notifications row once Conduit is running again.",
      };
    case "StateError":
      return {
        ok: false,
        message: "Push notifications don't need fixing any more, so nothing was changed.",
      };
    default:
      return steamRenewalResult(classifySteamConnectError(err, progress));
  }
}

/**
 * The status window's line after "Sign in with Steam again" (outside the
 * wizard): success, or the failure's copy. Cancelling is not an error.
 */
export function steamRenewalResult(failure: SteamSignInFailure | undefined): SteamRenewalResult {
  if (!failure) {
    return { ok: true, message: "Signed in again. Conduit is reconnecting to your servers." };
  }
  if (failure.kind === "cancelled") {
    return { ok: false, message: "Sign-in was cancelled. Nothing was changed." };
  }
  return { ok: false, message: steamFailureCopy(failure).message };
}
