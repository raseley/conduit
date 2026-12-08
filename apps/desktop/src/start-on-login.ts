/**
 * Start-on-login wiring — guarded glue around
 * `app.setLoginItemSettings` / `app.getLoginItemSettings`.
 *
 * The preference lives in {@link AppConfig.startOnLogin} (set from the tray
 * menu's Start on login checkbox). The coordinator reflects it into the OS
 * login-item registration through this module — at startup, whenever bot-core reports the
 * preference changed, and after a reset — receiving {@link applyStartOnLogin}
 * as an injected seam so it stays electron-free. We guard the call so it is a
 * no-op on Linux and cannot throw if `app` is unavailable (e.g. tests). Electron's
 * `setLoginItemSettings` is fully supported on Windows + macOS and ignored on
 * Linux.
 *
 * ## Which command the login item runs
 * On Windows the login item is a `HKCU\…\Run\Conduit` value: an executable plus
 * arguments. Packaged, `process.execPath` *is* `Conduit.exe`, so `--hidden` is
 * the only argument. Run from source, `process.execPath` is the bare
 * `electron.exe` and the app directory must be passed as its first argument, or
 * the login item would open Electron's default window instead of Conduit.
 *
 * The portable exe is a wrapper: on every launch it unpacks the app into a
 * temporary folder, runs it from there, and deletes the folder on exit. There
 * `process.execPath` is that temporary copy, which is gone by the next sign-in,
 * so the login item must name the wrapper itself. The wrapper passes its path
 * in `PORTABLE_EXECUTABLE_FILE`, and hands its own arguments (`--hidden`) on to
 * the app.
 *
 * Electron only reports (`getLoginItemSettings`) an entry whose `path` and `args`
 * match the ones it is asked about, so reading and writing share one option
 * builder, {@link loginItemOptions}.
 *
 * ## Task Manager's switch
 * Windows keeps a second switch for each entry: Task Manager's Startup apps
 * (and Settings > Startup apps) mark it Enabled or Disabled, and a Disabled
 * entry does not run at sign-in. Conduit leaves that switch as the user set
 * it. The re-apply at start-up and on reset keeps it ({@link applyStartOnLogin}
 * with `approve: false`); only a change the user makes in Conduit's tray menu
 * turns it on (`approve: true`). The tray's checkbox is ticked only while the
 * preference is on and Windows has not disabled the entry
 * ({@link startOnLoginDisabledInWindows}), so it says whether Conduit will
 * start with Windows, whichever of the two places was changed last.
 */

import { app } from "electron";

import { APP_NAME } from "./constants.js";

/**
 * Command-line flag the login item launches with: start straight into the tray,
 * without opening any window (see {@link isHiddenLaunch}).
 */
export const HIDDEN_FLAG = "--hidden";

/** What {@link loginItemOptions} needs to know about the running app. */
export interface LoginItemContext {
  /** `app.isPackaged`: running from the built `.exe` rather than from source. */
  isPackaged: boolean;
  /** `process.execPath`: `Conduit.exe` packaged, `electron.exe` from source. */
  execPath: string;
  /** `app.getAppPath()`: the app directory Electron loads when run from source. */
  appPath: string;
  /**
   * `PORTABLE_EXECUTABLE_FILE`: the portable exe the user launched, set only
   * when the app runs from that wrapper.
   */
  portableExecutable?: string;
}

/** The `path`/`args` pair identifying Conduit's login item. */
export interface LoginItemOptions {
  /**
   * Executable to launch; omitted for the installed app (Electron defaults to
   * `process.execPath`).
   */
  path?: string;
  args: string[];
}

/**
 * Build the login item's `path` and `args`. Pure; used for both
 * `setLoginItemSettings` and `getLoginItemSettings` so the read matches the write.
 */
export function loginItemOptions(ctx: LoginItemContext): LoginItemOptions {
  // Electron writes the Run value as `path args…` joined with spaces, quoting
  // nothing, so a path with a space (C:\Users\Jane Doe\…) would split.
  if (ctx.isPackaged) {
    // The portable wrapper, not the temporary copy it unpacked and will delete.
    if (ctx.portableExecutable) {
      return { path: quoted(ctx.portableExecutable), args: [HIDDEN_FLAG] };
    }
    return hasSpace(ctx.execPath)
      ? { path: quoted(ctx.execPath), args: [HIDDEN_FLAG] }
      : { args: [HIDDEN_FLAG] };
  }
  return { path: quoted(ctx.execPath), args: [quoted(ctx.appPath), HIDDEN_FLAG] };
}

function hasSpace(value: string): boolean {
  return /\s/.test(value);
}

/** `value` in double quotes when it contains a space; unchanged otherwise. */
function quoted(value: string): string {
  return hasSpace(value) ? `"${value}"` : value;
}

/** Whether this process was launched by the login item (with {@link HIDDEN_FLAG}). */
export function isHiddenLaunch(argv: readonly string[]): boolean {
  return argv.includes(HIDDEN_FLAG);
}

/** The login-item options for the running app. */
function currentLoginItemOptions(): LoginItemOptions {
  return loginItemOptions({
    isPackaged: app.isPackaged,
    execPath: process.execPath,
    appPath: app.getAppPath(),
    portableExecutable: process.env.PORTABLE_EXECUTABLE_FILE || undefined,
  });
}

/** The part of a `getLoginItemSettings().launchItems` entry read here (Windows only). */
export interface LaunchItem {
  /** The Run value's name: Conduit's is {@link APP_NAME}. */
  name: string;
  /** False when Task Manager or Settings > Startup apps marks the entry Disabled. */
  enabled: boolean;
}

/**
 * Whether Windows marks Conduit's entry Disabled (Task Manager's Startup apps).
 * Pure. No entry, or no list at all (off Windows), is not disabled.
 */
export function isDisabledInWindows(items: readonly LaunchItem[] | undefined): boolean {
  return items?.some((item) => item.name === APP_NAME && !item.enabled) ?? false;
}

/**
 * The `enabled` to pass with an entry being written: true when `approve` (a
 * change the user made in Conduit), else what Windows has now, so a Disabled
 * entry stays Disabled. Pure.
 */
export function approvalToWrite(approve: boolean, disabledInWindows: boolean): boolean {
  return approve || !disabledInWindows;
}

/** Conduit's entries as Windows lists them; undefined off Windows. */
function currentLaunchItems(options: LoginItemOptions): LaunchItem[] | undefined {
  return app.getLoginItemSettings(options).launchItems;
}

/**
 * Apply the start-on-login preference. Safe to call anywhere: it only touches the
 * OS login item on Windows/macOS and swallows any platform error. `approve`
 * says whether to mark the entry Enabled in Task Manager as well; false keeps
 * what Windows has (see "Task Manager's switch" above). Electron's `enabled`
 * defaults to true, so it is always passed.
 */
export function applyStartOnLogin(enabled: boolean, opts: { approve: boolean }): void {
  if (process.platform === "linux") return; // unsupported; no-op
  try {
    const options = currentLoginItemOptions();
    const disabled = !opts.approve && isDisabledInWindows(currentLaunchItems(options));
    app.setLoginItemSettings({
      openAtLogin: enabled,
      name: APP_NAME,
      enabled: approvalToWrite(opts.approve, disabled),
      // Launch hidden to the tray (no flash of the wizard on boot).
      ...options,
    });
  } catch {
    // Non-fatal: the app still runs; the operator can toggle it again later.
  }
}

/**
 * Whether Windows marks Conduit's entry Disabled, read afresh (the user can
 * change it in Task Manager at any time). Best-effort: false off Windows and
 * on any error, so the checkbox then shows the stored preference alone.
 */
export function startOnLoginDisabledInWindows(): boolean {
  if (process.platform !== "win32") return false;
  try {
    return isDisabledInWindows(currentLaunchItems(currentLoginItemOptions()));
  } catch {
    return false;
  }
}
