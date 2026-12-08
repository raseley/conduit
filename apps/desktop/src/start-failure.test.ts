import { describe, it, expect } from "vitest";

import {
  CredentialsUnreadableError,
  SecureStorageUnavailableError,
  StateFileUnreadableError,
} from "./state-store.js";
import {
  START_ERROR_TITLE,
  START_FAILED_MESSAGE,
  StartFailedError,
  launchSurface,
  resetDialogDetail,
  startErrorMessage,
  startFailedRenewalResult,
  startFailureCause,
  startFailureRow,
  type LaunchInput,
  type StartFailureCause,
} from "./start-failure.js";

describe("startFailureCause", () => {
  it.each<[string, unknown, StartFailureCause]>([
    [
      "credentials.bin that cannot be decrypted",
      new CredentialsUnreadableError("decrypt"),
      "cannotDecrypt",
    ],
    [
      "credentials.bin that decrypts to something else",
      new CredentialsUnreadableError("format"),
      "credentialsDamaged",
    ],
    [
      "credentials.bin that cannot be opened",
      new CredentialsUnreadableError("read"),
      "credentialsLocked",
    ],
    ["state.json that is not valid", new StateFileUnreadableError("format"), "stateDamaged"],
    ["state.json that cannot be opened", new StateFileUnreadableError("read"), "stateLocked"],
    ["no secure storage", new SecureStorageUnavailableError(), "secureStorage"],
    ["any other error", new Error("EACCES: permission denied, mkdir"), "unknown"],
    ["something that is not an error", "boom", "unknown"],
    ["nothing at all", undefined, "unknown"],
  ])("names %s", (_what, err, cause) => {
    expect(startFailureCause(err)).toBe(cause);
  });

  it("matches on the error's name, so a copy of the class still matches", () => {
    const copy = Object.assign(new Error("copy"), {
      name: "CredentialsUnreadableError",
      reason: "decrypt",
    });
    expect(startFailureCause(copy)).toBe("cannotDecrypt");
  });
});

describe("startFailureRow", () => {
  it.each<[StartFailureCause, string]>([
    ["cannotDecrypt", "can't decrypt the saved sign-ins · Reset configuration to set up again"],
    ["credentialsDamaged", "can't read the saved sign-ins · Reset configuration to set up again"],
    ["credentialsLocked", "can't open credentials.bin · restart Conduit, or Reset configuration"],
    ["stateDamaged", "can't read state.json · Reset configuration to set up again"],
    ["stateLocked", "can't open state.json · restart Conduit, or Reset configuration"],
    ["secureStorage", "Windows secure storage is unavailable · restart Conduit"],
    ["unknown", "couldn't be loaded · restart Conduit, or Reset configuration"],
  ])("%s is a red Saved data row naming the cause and the fix", (cause, caption) => {
    expect(startFailureRow(cause)).toEqual({
      id: "savedData",
      level: "down",
      label: "Saved data",
      caption,
    });
  });
});

describe("the refusal while the saved data is unread", () => {
  it("is a typed error with plain copy, and the same line for the status window", () => {
    const err = new StartFailedError();
    expect(err.name).toBe("StartFailedError");
    expect(err.message).toBe(START_FAILED_MESSAGE);
    expect(startFailedRenewalResult()).toEqual({ ok: false, message: START_FAILED_MESSAGE });
    expect(START_FAILED_MESSAGE).toBe(
      "Conduit couldn't read its saved data when it started, so nothing was changed. " +
        "The Saved data row in the Status window says what to do.",
    );
  });
});

describe("launchSurface", () => {
  const launch = (overrides: Partial<LaunchInput>): LaunchInput => ({
    again: false,
    hidden: false,
    startFailed: false,
    bootstrapped: true,
    wizardOpen: false,
    ...overrides,
  });

  it("a first launch of a finished setup opens nothing: Conduit lives in the tray", () => {
    expect(launchSurface(launch({}))).toBe("none");
  });

  it("an unfinished setup opens the wizard, at a first launch and at a second", () => {
    expect(launchSurface(launch({ bootstrapped: false }))).toBe("wizard");
    expect(launchSurface(launch({ bootstrapped: false, again: true }))).toBe("wizard");
  });

  it("launching Conduit again shows the status window, or the wizard while one is open", () => {
    expect(launchSurface(launch({ again: true }))).toBe("status");
    expect(launchSurface(launch({ again: true, wizardOpen: true }))).toBe("wizard");
  });

  // An unread store reports no credentials, which looks like an unfinished
  // setup; the wizard would save over the files that could not be read.
  it("saved data that could not be loaded shows the status window, never the wizard", () => {
    for (const again of [false, true]) {
      for (const bootstrapped of [false, true]) {
        for (const wizardOpen of [false, true]) {
          expect(
            launchSurface(launch({ startFailed: true, again, bootstrapped, wizardOpen })),
          ).toBe("status");
        }
      }
    }
  });

  it("a login-item launch opens nothing, whatever the state: the tray icon shows it", () => {
    for (const again of [false, true]) {
      for (const startFailed of [false, true]) {
        for (const bootstrapped of [false, true]) {
          expect(launchSurface(launch({ hidden: true, again, startFailed, bootstrapped }))).toBe(
            "none",
          );
        }
      }
    }
  });
});

describe("resetDialogDetail", () => {
  it("says the panels are deleted when a bot is there to delete them", () => {
    expect(resetDialogDetail(false)).toBe(
      "This deletes all Conduit panels from your Discord server and erases " +
        "every saved setting — your Steam/Discord login, paired servers, and " +
        "devices. You'll go back through the setup wizard. This can't be undone.",
    );
  });

  it("says the panels stay, and when they go, while the saved data could not be loaded", () => {
    const detail = resetDialogDetail(true);
    expect(detail).toBe(
      "Conduit can't read its saved data, so this erases all of it — your " +
        "Steam/Discord login, paired servers, and devices — and takes you back " +
        "through the setup wizard. The Conduit panels in your Discord server stay " +
        "for now: Conduit removes them once it is set up again with the same bot " +
        "and channel. This can't be undone.",
    );
    expect(detail).not.toContain("deletes all Conduit panels");
  });
});

describe("startErrorMessage", () => {
  it("points at the log file when the failure was logged", () => {
    const message = startErrorMessage(new Error("boom"), "C:\\data\\logs\\conduit.log");
    expect(START_ERROR_TITLE).toBe("Conduit did not start");
    expect(message).toBe(
      "Conduit ran into a problem while starting and has to close.\n\n" +
        "Start Conduit again. If this keeps happening, please report it and include the log file:\n" +
        "C:\\data\\logs\\conduit.log",
    );
    // The log holds the detail; the box does not repeat it.
    expect(message).not.toContain("boom");
  });

  it("carries the error's own line when there is no log yet", () => {
    expect(startErrorMessage(new TypeError("no such folder"), undefined)).toBe(
      "Conduit ran into a problem while starting and has to close.\n\n" +
        "Start Conduit again. If this keeps happening, please report it with this detail:\n" +
        "TypeError: no such folder",
    );
    expect(startErrorMessage("just a string", undefined)).toContain("just a string");
  });
});
