/**
 * A start that could not load the saved data, and a start that failed
 * altogether: what each shows and says (electron-free).
 *
 * **The saved data could not be read.** `credentials.bin` cannot be decrypted
 * (its key is gone), or `state.json` is not valid JSON. The store never takes
 * such a file for an empty one (`state-store.ts`), so bot-core's start fails.
 * The {@link Coordinator} survives that: it starts nothing, writes nothing, and
 * shows one red "Saved data" row ({@link startFailureRow}) in place of every
 * other row, which would only mislead ("no servers paired yet"). The files stay
 * as they are until the operator resets from the status window, which is the
 * way out: nothing is removed on a guess. Until then the wizard does not open
 * ({@link launchSurface}) and a Steam sign-in is refused
 * ({@link StartFailedError}), since both would save over the unread files.
 *
 * **Anything else thrown while starting** is reported in an error box
 * ({@link startErrorMessage}) and Conduit quits: a process that holds the
 * single-instance lock with no tray icon can be neither seen nor started again.
 *
 * `main.ts` supplies the windows and the dialog; everything decided here is
 * covered by `start-failure.test.ts`.
 */

import { APP_NAME } from "./constants.js";
import type { StatusRow, SteamRenewalResult } from "./ipc-contract.js";

/**
 * Why the saved data could not be loaded at start:
 * - `cannotDecrypt`: `credentials.bin` is there, and Windows will not decrypt it;
 * - `credentialsDamaged`: it decrypted, but not to what Conduit wrote;
 * - `credentialsLocked`: it could not be opened (another program holds it, no access);
 * - `stateDamaged`: `state.json` is not the JSON Conduit writes;
 * - `stateLocked`: `state.json` could not be opened;
 * - `secureStorage`: there are saved sign-ins, and no secure storage to decrypt them with;
 * - `unknown`: anything else bot-core's start threw.
 */
export type StartFailureCause =
  | "cannotDecrypt"
  | "credentialsDamaged"
  | "credentialsLocked"
  | "stateDamaged"
  | "stateLocked"
  | "secureStorage"
  | "unknown";

/**
 * The cause of a failed start, from what bot-core's start threw. Matches on
 * `err.name` and the store errors' `reason`, as the adapters do, so the
 * coordinator needs no import of the store behind its `StateStore` seam.
 */
export function startFailureCause(err: unknown): StartFailureCause {
  const name = err instanceof Error ? err.name : undefined;
  const reason = (err as { reason?: unknown } | undefined)?.reason;
  switch (name) {
    case "CredentialsUnreadableError":
      if (reason === "decrypt") return "cannotDecrypt";
      return reason === "read" ? "credentialsLocked" : "credentialsDamaged";
    case "StateFileUnreadableError":
      return reason === "read" ? "stateLocked" : "stateDamaged";
    case "SecureStorageUnavailableError":
      return "secureStorage";
    default:
      return "unknown";
  }
}

/** The label of the one row shown while the saved data could not be loaded. */
export const SAVED_DATA_ROW_LABEL = "Saved data";

/**
 * The tray row for a start that could not load the saved data: red, naming
 * the cause and the fix. "Reset configuration" is the status window's button.
 * A file that could not be opened may only be held for a moment, so a restart
 * comes first there; a file that is damaged or cannot be decrypted stays so.
 */
export function startFailureRow(cause: StartFailureCause): StatusRow {
  return { id: "savedData", level: "down", label: SAVED_DATA_ROW_LABEL, caption: caption(cause) };
}

function caption(cause: StartFailureCause): string {
  switch (cause) {
    case "cannotDecrypt":
      return "can't decrypt the saved sign-ins · Reset configuration to set up again";
    case "credentialsDamaged":
      return "can't read the saved sign-ins · Reset configuration to set up again";
    case "credentialsLocked":
      return "can't open credentials.bin · restart Conduit, or Reset configuration";
    case "stateDamaged":
      return "can't read state.json · Reset configuration to set up again";
    case "stateLocked":
      return "can't open state.json · restart Conduit, or Reset configuration";
    case "secureStorage":
      return "Windows secure storage is unavailable · restart Conduit";
    case "unknown":
      return "couldn't be loaded · restart Conduit, or Reset configuration";
  }
}

/** What a refused action tells the operator while the saved data is unread. */
export const START_FAILED_MESSAGE =
  "Conduit couldn't read its saved data when it started, so nothing was changed. " +
  "The Saved data row in the Status window says what to do.";

/**
 * Thrown for anything that would save (a Steam sign-in, a push re-registration,
 * a wizard step) while the saved data could not be loaded: it would write over
 * the files that could not be read.
 */
export class StartFailedError extends Error {
  constructor(options?: { cause?: unknown }) {
    super(START_FAILED_MESSAGE, options);
    this.name = "StartFailedError";
  }
}

/** The status window's line for a Steam sign-in or push retry refused for that. */
export function startFailedRenewalResult(): SteamRenewalResult {
  return { ok: false, message: START_FAILED_MESSAGE };
}

/** What a launch of Conduit brings up: nothing but the tray, the wizard, or the status window. */
export type LaunchSurface = "none" | "wizard" | "status";

/** What {@link launchSurface} decides from. */
export interface LaunchInput {
  /** Conduit was already running: this is a second launch reaching the first. */
  again: boolean;
  /** A login-item launch (`--hidden`): straight into the tray. */
  hidden: boolean;
  /** The saved data could not be loaded (`Coordinator.startFailed`). */
  startFailed: boolean;
  /** Setup is complete (`Coordinator.isBootstrapped`). */
  bootstrapped: boolean;
  /** A wizard window is open. */
  wizardOpen: boolean;
}

/**
 * Which window a launch opens.
 * - A login-item launch opens none: the tray icon (red when something is
 *   wrong) is all it shows.
 * - While the saved data could not be loaded, the status window, so the cause
 *   is seen at once. Never the wizard: an unread store looks like an
 *   unfinished setup, and a wizard run would save over the files.
 * - An unfinished setup opens the wizard.
 * - Otherwise a first launch opens nothing (Conduit lives in the tray), and
 *   launching Conduit again shows the status window.
 */
export function launchSurface(input: LaunchInput): LaunchSurface {
  if (input.hidden) return "none";
  if (input.startFailed) return "status";
  if (input.wizardOpen || !input.bootstrapped) return "wizard";
  return input.again ? "status" : "none";
}

/**
 * The detail of the "Reset configuration" confirmation. While the saved data
 * could not be loaded no Discord bot is running, so the reset cannot delete
 * the panels, and says so: the bot removes them itself once Conduit is set up
 * again with the same bot and control channel (the adapter sweeps the panels
 * it no longer tracks from that channel when it connects).
 */
export function resetDialogDetail(startFailed: boolean): string {
  if (!startFailed) {
    return (
      "This deletes all Conduit panels from your Discord server and erases " +
      "every saved setting — your Steam/Discord login, paired servers, and " +
      "devices. You'll go back through the setup wizard. This can't be undone."
    );
  }
  return (
    "Conduit can't read its saved data, so this erases all of it — your " +
    "Steam/Discord login, paired servers, and devices — and takes you back " +
    "through the setup wizard. The Conduit panels in your Discord server stay " +
    "for now: Conduit removes them once it is set up again with the same bot " +
    "and channel. This can't be undone."
  );
}

/** The title of the error box for a start that failed altogether. */
export const START_ERROR_TITLE = `${APP_NAME} did not start`;

/**
 * The error box for anything else thrown while starting. With a log to point
 * at (`logFile`), it names the file; without one (the failure came before the
 * log existed) the box is the whole report, so it carries the error's own line.
 */
export function startErrorMessage(err: unknown, logFile: string | undefined): string {
  const opening =
    `${APP_NAME} ran into a problem while starting and has to close.\n\n` +
    `Start ${APP_NAME} again. If this keeps happening, please report it`;
  if (logFile !== undefined) return `${opening} and include the log file:\n${logFile}`;
  const what = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
  return `${opening} with this detail:\n${what}`;
}
