/**
 * The data folder override for a test instance (electron-free).
 *
 * A Conduit run from source can be pointed at its own data folder with the
 * `CONDUIT_DATA_DIR` environment variable, so a test keeps its settings,
 * credentials, log and single-instance lock apart from the Conduit the tester
 * actually uses, and never touches the Windows start-on-login entry (one
 * registry value, shared by every Conduit of the Windows account).
 *
 * The packaged app ignores the variable entirely: a stray one must never show a
 * user a fresh wizard or switch off their start-on-login.
 *
 * It fails closed. A variable that is set but unusable stops Conduit with an
 * error instead of falling back to the normal data folder: the tester set it to
 * keep a test away from that folder.
 *
 * `main.ts` supplies the Electron and file-system calls ({@link DataDirHost});
 * everything decided here is covered by `data-dir.test.ts`.
 */

import * as path from "node:path";

import { APP_NAME } from "./constants.js";

/** The environment variable naming a test instance's data folder. */
export const DATA_DIR_ENV = "CONDUIT_DATA_DIR";

/** The title of the error box shown when the variable cannot be used. */
export const DATA_DIR_ERROR_TITLE = `${APP_NAME} did not start`;

/**
 * The part of `node:path` the override needs. A parameter so the tests can run
 * the Windows rules (`path.win32`) and the POSIX rules (`path.posix`) on any OS.
 */
export type DataDirPathApi = Pick<path.PlatformPath, "isAbsolute" | "parse" | "resolve" | "sep">;

/** Why a value of the variable was refused. */
export type DataDirProblem =
  /** Only spaces. */
  | "blank"
  /** Not a full path: relative (`data\test`) or relative to a drive's folder (`C:test`). */
  | "notAbsolute"
  /** Windows only: rooted without a drive (`\test`), which means "on the current drive". */
  | "noDrive";

/** What the environment says about the data folder. */
export type DataDirOverride =
  /** Use the normal data folder: packaged, or the variable is unset or empty. */
  | { kind: "none" }
  /** Use `dir`, a full, normalised path. */
  | { kind: "override"; dir: string }
  /** The variable is set, from source, to something that is not a full folder path. */
  | { kind: "invalid"; value: string; reason: DataDirProblem };

/**
 * Read the override from the environment. Only a full (absolute) path is
 * accepted, and it is returned normalised (`pathApi.resolve`: separators made
 * uniform, `..` and a trailing separator removed), which for a full path never
 * consults the working directory.
 *
 * Refused, never guessed at:
 * - a value of only spaces;
 * - a relative path, including Windows' drive-relative `C:test`;
 * - on Windows, a rooted path without a drive (`\test`). `path.win32` calls it
 *   absolute, but it names a folder on whichever drive Conduit was launched
 *   from, so the same value could mean two folders.
 *
 * A value is not trimmed: one with a leading space is not a full path and is
 * refused like any other.
 */
export function dataDirOverride(
  env: Readonly<Record<string, string | undefined>>,
  isPackaged: boolean,
  pathApi: DataDirPathApi = path,
): DataDirOverride {
  if (isPackaged) return { kind: "none" };
  const value = env[DATA_DIR_ENV];
  if (value === undefined || value === "") return { kind: "none" };
  if (value.trim() === "") return { kind: "invalid", value, reason: "blank" };
  if (!pathApi.isAbsolute(value)) return { kind: "invalid", value, reason: "notAbsolute" };
  // A Windows root with a drive or a network share is longer than one separator.
  if (pathApi.sep === "\\" && pathApi.parse(value).root.length === 1) {
    return { kind: "invalid", value, reason: "noDrive" };
  }
  return { kind: "override", dir: pathApi.resolve(value) };
}

/** What `main.ts` lends {@link prepareDataDir}: the environment and two calls. */
export interface DataDirHost {
  /** `process.env`. */
  env: Readonly<Record<string, string | undefined>>;
  /** `app.isPackaged`: running from the built `.exe` rather than from source. */
  isPackaged: boolean;
  /** Create the folder and any missing parents (`mkdirSync`, recursive). */
  mkdir: (dir: string) => void;
  /** `app.setPath("userData", dir)`; Electron throws for a folder that does not exist. */
  setUserData: (dir: string) => void;
  /** Defaults to the host's `node:path`. */
  pathApi?: DataDirPathApi;
}

/** The outcome of {@link prepareDataDir}. */
export type PreparedDataDir =
  /** Nothing was changed: Conduit uses its normal data folder. */
  | { kind: "default" }
  /** Electron's `userData` now points at `dir`, which exists. */
  | { kind: "overridden"; dir: string }
  /** The variable is set but cannot be used. Show `message` and quit. */
  | { kind: "refused"; message: string };

/**
 * Apply the override: create the folder, then point Electron's `userData` at
 * it, in that order because Electron refuses a folder that does not exist.
 *
 * Synchronous on purpose. `userData` has to be set before Electron is ready and
 * before the single-instance lock is taken (the lock follows `userData`), and
 * anything after an `await` in the main process may run after ready.
 *
 * A refusal changes nothing: neither call is made for an invalid value, and a
 * folder that cannot be created is never handed to Electron.
 */
export function prepareDataDir(host: DataDirHost): PreparedDataDir {
  const override = dataDirOverride(host.env, host.isPackaged, host.pathApi);
  if (override.kind === "none") return { kind: "default" };
  if (override.kind === "invalid") {
    return { kind: "refused", message: invalidDataDirMessage(override.value, override.reason) };
  }
  try {
    host.mkdir(override.dir);
    host.setUserData(override.dir);
  } catch (err) {
    return { kind: "refused", message: unusableDataDirMessage(override.dir, err) };
  }
  return { kind: "overridden", dir: override.dir };
}

/** Closes both messages: what Conduit did, and that the normal folder is safe. */
const DID_NOT_START = `${APP_NAME} did not start. It never falls back to the normal data folder while ${DATA_DIR_ENV} is set.`;

const HOW_TO_FIX =
  "Set it to a full folder path (on Windows, one that starts with a drive, such as " +
  "C:\\ConduitTest), or clear it to use the normal data folder.";

/**
 * The error box for a value that is not a full folder path. It shows the value:
 * it is the tester's own input, on the tester's own screen.
 */
export function invalidDataDirMessage(value: string, reason: DataDirProblem): string {
  const what: Record<DataDirProblem, string> = {
    blank: `${DATA_DIR_ENV} is set, but holds only spaces.`,
    notAbsolute: `${DATA_DIR_ENV} is set to "${value}", which is not a full folder path.`,
    noDrive: `${DATA_DIR_ENV} is set to "${value}", which names no drive.`,
  };
  return `${what[reason]}\n\n${HOW_TO_FIX}\n\n${DID_NOT_START}`;
}

/** The error box for a folder that could not be created or handed to Electron. */
export function unusableDataDirMessage(dir: string, err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  return (
    `${APP_NAME} could not use the folder that ${DATA_DIR_ENV} names, "${dir}".\n\n` +
    `${detail}\n\n${DID_NOT_START}`
  );
}

/** The start-up log line of an instance on an overridden data folder. */
export const DATA_DIR_OVERRIDDEN_LOG = `data folder overridden by ${DATA_DIR_ENV} (run from source): start-on-login is left alone`;

/**
 * The name the tray tooltip shows. A test instance is marked so two tray icons
 * can be told apart; with a short label, never the folder: Windows cuts a
 * tooltip off near 127 characters, and a path would show the account's name.
 */
export function instanceName(dataDirOverridden: boolean): string {
  return dataDirOverridden ? `${APP_NAME} (test)` : APP_NAME;
}

/**
 * The coordinator's start-on-login seam for an instance on an overridden data
 * folder: it leaves the Windows entry alone and says so in the log. The entry
 * is one value for the whole Windows account, so a test instance applying its
 * own preference (off, in a fresh folder) would remove the normal Conduit's.
 * The preference itself is still saved in the test folder.
 */
export function leaveStartOnLoginAlone(log: {
  info(obj: unknown, msg?: string): void;
}): (enabled: boolean) => void {
  return (enabled) => {
    log.info(
      { enabled },
      `start-on-login: Windows entry left alone, the data folder is overridden by ${DATA_DIR_ENV}`,
    );
  };
}
