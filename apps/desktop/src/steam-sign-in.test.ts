import { PushRecoveryStoppedError } from "@conduit/bot-core";
import { describe, it, expect } from "vitest";

import {
  SteamSignInError,
  classifySteamConnectError,
  refuseWrongSteamAccount,
  steamFailureCopy,
  steamFailureEvent,
  pushRecoveryResult,
  steamRenewalResult,
  steamSlotRun,
  type SteamSignInFailure,
} from "./steam-sign-in.js";

describe("steamRenewalResult (sign in again from the tray)", () => {
  it("success says it is reconnecting", () => {
    expect(steamRenewalResult(undefined)).toEqual({
      ok: true,
      message: "Signed in again. Conduit is reconnecting to your servers.",
    });
  });

  it("cancelling changes nothing and says so", () => {
    expect(steamRenewalResult({ kind: "cancelled" })).toEqual({
      ok: false,
      message: "Sign-in was cancelled. Nothing was changed.",
    });
  });

  it("other failures reuse the wizard's copy", () => {
    const failure: SteamSignInFailure = { kind: "registration-failed" };
    expect(steamRenewalResult(failure)).toEqual({
      ok: false,
      message: steamFailureCopy(failure).message,
    });
  });
});

/** fcm wraps whatever `onSteamLogin` rejects with in an AuthError, as `cause`. */
class FakeAuthError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "AuthError";
  }
}

const ALL_FAILURES: SteamSignInFailure[] = [
  { kind: "cancelled" },
  { kind: "refused", reason: "cancelled" },
  { kind: "flow-changed", reason: "/app answered HTTP 200 instead of the sign-in redirect" },
  { kind: "registration-failed" },
  { kind: "unreachable" },
  { kind: "wrong-account" },
];

describe("pushRecoveryResult (re-registering rejected push from the tray)", () => {
  const recoveryError = (failure: string) =>
    Object.assign(new Error("push recovery failed"), { name: "PushRecoveryError", failure });

  it("success says pairings sent meanwhile need pairing again", () => {
    const result = pushRecoveryResult(undefined);
    expect(result.ok).toBe(true);
    expect(result.message).toContain("Push notifications are back");
    expect(result.message).toContain("Pair again");
  });

  it.each([
    ["steam", "Sign in with Steam again"],
    ["google", "Conduit tries again daily"],
    ["ourBug", "Check for a Conduit update"],
    ["wrongAccount", "different Steam account"],
  ])("a %s failure says what to do", (failure, says) => {
    const result = pushRecoveryResult(recoveryError(failure));
    expect(result.ok).toBe(false);
    expect(result.message).toContain(says);
  });

  it("a cancelled Steam window is not an error", () => {
    expect(pushRecoveryResult(new SteamSignInError({ kind: "cancelled" }))).toEqual({
      ok: false,
      message: "Sign-in was cancelled. Nothing was changed.",
    });
  });

  it("push that is no longer rejected changes nothing", () => {
    const err = Object.assign(new Error("not rejected"), { name: "StateError" });
    expect(pushRecoveryResult(err).message).toContain("nothing was changed");
  });

  it("a stop or reset during the run says push is not fixed yet, not that it needs no fixing", () => {
    const result = pushRecoveryResult(new PushRecoveryStoppedError("stopped"));
    expect(result.ok).toBe(false);
    expect(result.message).toContain("stopped or reset before push notifications were fixed");
    expect(result.message).not.toContain("don't need fixing");
  });
});

describe("steamSlotRun (what the Steam sign-in slot's buttons run)", () => {
  const rejected = (cause: "steam" | "google" | "ourBug") =>
    ({ level: "rejected", since: 1, needsAction: { cause } }) as const;

  it("Retry push notifications now always re-registers push", () => {
    expect(steamSlotRun("retry", rejected("google"))).toBe("recoverPush");
    expect(steamSlotRun("retry", { level: "listening" })).toBe("recoverPush");
  });

  it("the Steam button re-registers push while its fix is a Steam sign-in", () => {
    expect(steamSlotRun("signIn", rejected("steam"))).toBe("recoverPush");
  });

  it.each(["google", "ourBug"] as const)(
    "the Steam button renews the Steam sign-in while push is rejected for %s, whose recovery never opens the Steam window",
    (cause) => {
      expect(steamSlotRun("signIn", rejected(cause))).toBe("renewSteam");
    },
  );

  it("the Steam button renews the Steam sign-in while push is not rejected", () => {
    expect(steamSlotRun("signIn", { level: "listening" })).toBe("renewSteam");
    expect(steamSlotRun("signIn", { level: "recovering", since: 1 })).toBe("renewSteam");
  });
});

describe("classifySteamConnectError", () => {
  it("finds the window's failure through fcm's AuthError wrapper", () => {
    const failure: SteamSignInFailure = { kind: "refused", reason: "cancelled" };
    const err = new FakeAuthError("Steam login was cancelled or failed", {
      cause: new SteamSignInError(failure),
    });
    expect(classifySteamConnectError(err, { tokenCaptured: false })).toEqual(failure);
  });

  it("reads a SteamSignInError thrown directly", () => {
    expect(
      classifySteamConnectError(new SteamSignInError({ kind: "cancelled" }), {
        tokenCaptured: false,
      }),
    ).toEqual({ kind: "cancelled" });
  });

  it("after the token was captured, any other failure is the registration", () => {
    const err = new FakeAuthError("Companion API rejected the Steam auth token (HTTP 401)");
    expect(classifySteamConnectError(err, { tokenCaptured: true })).toEqual({
      kind: "registration-failed",
    });
  });

  it("before the window reported anything, it is the setup (network)", () => {
    expect(classifySteamConnectError(new Error("ECONNRESET"), { tokenCaptured: false })).toEqual({
      kind: "unreachable",
    });
    expect(classifySteamConnectError("not an error", { tokenCaptured: false })).toEqual({
      kind: "unreachable",
    });
  });

  it("survives a cyclic cause chain", () => {
    const a = new Error("a");
    const b = new Error("b", { cause: a });
    (a as { cause?: unknown }).cause = b;
    expect(classifySteamConnectError(a, { tokenCaptured: false })).toEqual({ kind: "unreachable" });
  });
});

describe("steamFailureCopy", () => {
  it("gives every outcome its own message", () => {
    const messages = ALL_FAILURES.map((f) => steamFailureCopy(f).message);
    expect(new Set(messages).size).toBe(ALL_FAILURES.length);
  });

  it("cancelled reads as a choice, not an error", () => {
    const copy = steamFailureCopy({ kind: "cancelled" });
    expect(copy.message).toMatch(/^Sign-in was cancelled/);
    expect(copy.offerDiagnostics).toBe(false);
  });

  it("Facepunch refusing says to retry and names a plain reason", () => {
    const copy = steamFailureCopy({ kind: "refused", reason: "cancelled" });
    expect(copy.message).toMatch(/try again/i);
    expect(copy.message).toContain("cancelled");
    expect(copy.offerDiagnostics).toBe(false);
  });

  it("never shows an odd-looking refusal reason", () => {
    const copy = steamFailureCopy({ kind: "refused", reason: "x?token=SECRET&a=b" });
    expect(copy.message).not.toContain("SECRET");
    expect(copy.message).not.toContain("?");
  });

  it("a changed flow says retrying won't help and points to Copy diagnostics", () => {
    const copy = steamFailureCopy({
      kind: "flow-changed",
      reason: "window closed after /app redirected to https://companion-rust.facepunch.com/x",
    });
    expect(copy.message).toMatch(/won't help/);
    expect(copy.message).toMatch(/Copy diagnostics/);
    expect(copy.message).not.toContain("https://");
    expect(copy.offerDiagnostics).toBe(true);
  });

  it("a failed registration points to Copy diagnostics", () => {
    const copy = steamFailureCopy({ kind: "registration-failed" });
    expect(copy.message).toMatch(/Copy diagnostics/);
    expect(copy.offerDiagnostics).toBe(true);
  });

  it("an unreachable service says to check the connection", () => {
    expect(steamFailureCopy({ kind: "unreachable" }).message).toMatch(/internet connection/);
  });
});

describe("refuseWrongSteamAccount (before a renewal's token reaches fcm)", () => {
  const PAIRED = "76561198000000000";

  /** A logger that records each line's level and message. */
  function recordingLog() {
    const lines: { level: "info" | "warn"; msg?: string; obj: unknown }[] = [];
    return {
      lines,
      info: (obj: unknown, msg?: string) => lines.push({ level: "info", msg, obj }),
      warn: (obj: unknown, msg?: string) => lines.push({ level: "warn", msg, obj }),
    };
  }

  it("refuses a sign-in with a different account from the paired servers'", () => {
    const log = recordingLog();
    const refusal = refuseWrongSteamAccount(
      { token: "T", steamId: "76561198999999999" },
      [PAIRED, PAIRED],
      log,
    );

    expect(refusal).toBeInstanceOf(SteamSignInError);
    expect(refusal?.failure).toEqual({ kind: "wrong-account" });
    // Never the ids or the token, only the outcome.
    expect(JSON.stringify(log.lines)).not.toMatch(/7656|"T"/);
    expect(log.lines).toEqual([
      {
        level: "warn",
        msg: "steam sign-in refused: a different account from the paired servers'",
        obj: { servers: 2 },
      },
    ]);
  });

  it("the refusal reaches the status window as the wrong-account copy, through fcm's wrapper", () => {
    const refusal = refuseWrongSteamAccount({ token: "T", steamId: "1" }, [PAIRED], recordingLog());
    const err = new FakeAuthError("Steam login was cancelled or failed", { cause: refusal });
    const failure = classifySteamConnectError(err, { tokenCaptured: true });

    expect(failure).toEqual({ kind: "wrong-account" });
    expect(steamRenewalResult(failure)).toEqual({
      ok: false,
      message:
        "You signed in with a different Steam account from the one your servers are paired with. " +
        "Sign in with the account you use in Rust.",
    });
  });

  it("lets the paired account through", () => {
    const log = recordingLog();
    expect(refuseWrongSteamAccount({ token: "T", steamId: PAIRED }, [PAIRED], log)).toBeUndefined();
    expect(log.lines.map((l) => l.level)).toEqual(["info"]);
  });

  it("compares nothing when no server is paired", () => {
    const log = recordingLog();
    expect(refuseWrongSteamAccount({ token: "T", steamId: "1" }, [], log)).toBeUndefined();
    expect(refuseWrongSteamAccount({ token: "T" }, [], log)).toBeUndefined();
    expect(log.lines).toEqual([]);
  });

  it("skips the check, and logs that it did, when the redirect carried no Steam id", () => {
    const log = recordingLog();
    expect(refuseWrongSteamAccount({ token: "T" }, [PAIRED], log)).toBeUndefined();
    expect(log.lines).toEqual([
      {
        level: "warn",
        msg: "steam sign-in: account check skipped, the redirect carried no Steam id",
        obj: { servers: 1 },
      },
    ]);
  });
});

describe("steamFailureEvent", () => {
  it("cancelled → steam.cancelled (not an error)", () => {
    expect(steamFailureEvent({ kind: "cancelled" })).toEqual({
      type: "steam.cancelled",
      message: steamFailureCopy({ kind: "cancelled" }).message,
    });
  });

  it("everything else → steam.error with the diagnostics hint", () => {
    expect(steamFailureEvent({ kind: "registration-failed" })).toEqual({
      type: "steam.error",
      message: steamFailureCopy({ kind: "registration-failed" }).message,
      offerDiagnostics: true,
    });
    expect(steamFailureEvent({ kind: "refused", reason: "x" })).toMatchObject({
      type: "steam.error",
      offerDiagnostics: false,
    });
  });
});
