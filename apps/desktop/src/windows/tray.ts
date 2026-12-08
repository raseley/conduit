/**
 * Tray + tray-icon recoloring.
 *
 * The tray icon is the Conduit mark with its ring and bar in the worst
 * current state's color, so the system tray itself is a status badge:
 * `status-online` (green) when all-healthy, `status-idle` (amber) when
 * reconnecting, `status-down` (red) when any connection is lost — the colors of
 * the Discord panels and the tray rows, the red lightened for contrast on navy.
 * The navy tile keeps the colored ring legible on light taskbars.
 *
 * The bitmaps are drawn at runtime by the electron-free `conduit-mark.ts`, at
 * 16px and 32px (scale factors 1 and 2) so high-DPI trays stay crisp; no
 * per-state asset is shipped. Clicking the tray toggles the read-only status
 * window. The tooltip names the worst row ("Conduit — Push notifications:
 * can't reach Google"), from the coordinator's snapshot. A test instance on its
 * own data folder reads "Conduit (test)" there instead (`instanceName` in
 * `data-dir.ts`), so two tray icons can be told apart.
 */

import {
  Tray,
  Menu,
  nativeImage,
  type MenuItemConstructorOptions,
  type NativeImage,
} from "electron";

import { rasterizeMark, statusVariant, toBgra, type MarkLevel } from "../conduit-mark.js";
import { APP_NAME } from "../constants.js";
import type { StatusSnapshot, SteamSlotAction } from "../ipc-contract.js";

/** The three status levels. */
export type TrayLevel = MarkLevel;

/** One representation of the tray icon, in the BGRA order Electron expects. */
function trayBitmap(level: TrayLevel, size: number): Buffer {
  const bgra = toBgra(rasterizeMark(statusVariant(level), size));
  return Buffer.from(bgra.buffer, bgra.byteOffset, bgra.byteLength);
}

/** Build the tray icon for a status level: 16px, plus 32px for 2× displays. */
export function buildTrayIcon(level: TrayLevel): NativeImage {
  const image = nativeImage.createFromBuffer(trayBitmap(level, 16), {
    width: 16,
    height: 16,
    scaleFactor: 1,
  });
  image.addRepresentation({
    scaleFactor: 2,
    width: 32,
    height: 32,
    buffer: trayBitmap(level, 32),
  });
  return image;
}

/** What the tray menu offers, from the coordinator's state. */
export interface TrayMenuState {
  /** Show "Retry push notifications now": push is rejected, fixed by re-registering. */
  offerRetry: boolean;
  /**
   * "Sign in with Steam again…" can run. False while the saved data could not
   * be loaded: the item stays in the menu, greyed out, since a sign-in would
   * be saved over the files that could not be read.
   */
  signInAvailable: boolean;
  /**
   * The stored start-on-login preference, which the "Start on login" checkbox
   * shows. Undefined hides the item: the saved data could not be loaded (the
   * preference was never read), or this is a test instance, which leaves the
   * Windows login item, one entry for the whole account, alone.
   */
  startOnLogin: boolean | undefined;
}

/** What the tray menu's items do. */
export interface TrayMenuActions {
  onShowStatus: () => void;
  onSignInAgain: (action: SteamSlotAction) => void;
  /** "Start on login" was clicked: `enabled` is the value the checkbox now shows. */
  onStartOnLogin: (enabled: boolean) => void;
  onQuit: () => void;
}

/**
 * What the tray menu offers for `snap`. `startFailed`: the saved data could
 * not be loaded; `testInstance`: run on its own data folder (`CONDUIT_DATA_DIR`).
 */
export function trayMenuState(
  snap: StatusSnapshot,
  opts: { startFailed: boolean; testInstance: boolean },
): TrayMenuState {
  return {
    offerRetry: snap.pushAction === "retry",
    // Greyed out, not hidden, while the saved data could not be loaded: a
    // sign-in would be saved over the files that could not be read.
    signInAvailable: !opts.startFailed,
    startOnLogin: opts.startFailed || opts.testInstance ? undefined : snap.startOnLogin,
  };
}

/**
 * The "Start on login" checkbox's value: the stored preference, unticked while
 * Windows marks the entry Disabled in Task Manager, so the tick says whether
 * Conduit will start with Windows. Undefined (hidden) stays undefined. Pure.
 */
export function shownStartOnLogin(
  stored: boolean | undefined,
  disabledInWindows: boolean,
): boolean | undefined {
  return stored === true && disabledInWindows ? false : stored;
}

/** The tray's context menu for `state`. Pure, so the items' states are unit-tested. */
export function trayMenuTemplate(
  state: TrayMenuState,
  actions: TrayMenuActions,
): MenuItemConstructorOptions[] {
  return [
    { label: "Status…", click: () => actions.onShowStatus() },
    {
      label: "Sign in with Steam again…",
      enabled: state.signInAvailable,
      click: () => actions.onSignInAgain("signIn"),
    },
    {
      label: "Retry push notifications now",
      visible: state.offerRetry,
      click: () => actions.onSignInAgain("retry"),
    },
    {
      label: "Start on login",
      type: "checkbox",
      checked: state.startOnLogin === true,
      visible: state.startOnLogin !== undefined,
      // Electron has flipped `checked` by the time it calls this. Ticking it
      // while Task Manager has the entry disabled saves the same preference and
      // turns the entry back on there.
      click: (item) => actions.onStartOnLogin(item.checked),
    },
    { type: "separator" },
    { label: `Quit ${APP_NAME}`, click: () => actions.onQuit() },
  ];
}

/** Controls the tray icon + context menu and surfaces a "show status" action. */
export class ConduitTray {
  private tray?: Tray;
  private level: TrayLevel = "down";
  /** What the menu offers (see {@link TrayMenuState}). */
  private menu: TrayMenuState = {
    offerRetry: false,
    signInAvailable: true,
    startOnLogin: undefined,
  };

  constructor(
    private readonly onShowStatus: () => void,
    private readonly onQuit: () => void,
    /**
     * "Sign in with Steam again…" (`signIn`), to renew an expiring or expired
     * token, or "Retry push notifications now" (`retry`), to re-register rejected push
     * notifications; main decides what each runs (`steamSlotRun`).
     */
    private readonly onSignInAgain: (action: SteamSlotAction) => void,
    /** "Start on login" was clicked, with the value the checkbox now shows. */
    private readonly onStartOnLogin: (enabled: boolean) => void,
    /** The name the tooltip starts with: the app's, or a test instance's marked one. */
    private readonly tooltipName: string = APP_NAME,
    /**
     * Whether Windows marks Conduit's entry Disabled in Task Manager, read each
     * time the menu opens (`startOnLoginDisabledInWindows`).
     */
    private readonly disabledInWindows: () => boolean = () => false,
  ) {}

  /**
   * Create the tray (call once the app is ready). The menu is built each time
   * it opens, not set once: Task Manager can change the entry at any moment,
   * and Electron flips a checkbox as it is clicked, so a menu kept between
   * openings could show a tick that a failed save or Task Manager has undone.
   */
  create(): void {
    this.tray = new Tray(buildTrayIcon(this.level));
    this.tray.setToolTip(this.tooltipName);
    this.tray.on("click", () => this.onShowStatus());
    this.tray.on("right-click", () => this.popUpMenu());
  }

  /**
   * Recolor the icon and set the tooltip to the worst current state, named
   * (`caption`, the snapshot's overall caption), and set what the menu offers
   * (`menu`: "Retry push notifications now" while Google rejects the push
   * registration; "Sign in with Steam again…" greyed out while the saved data
   * could not be loaded; "Start on login" checked as stored, or hidden).
   */
  setStatus(level: TrayLevel, caption: string, menu: TrayMenuState): void {
    this.level = level;
    this.menu = { ...menu };
    if (!this.tray) return;
    this.tray.setImage(buildTrayIcon(level));
    this.tray.setToolTip(`${this.tooltipName} — ${caption}`);
  }

  /** Build the menu from the last state and Windows' entry as it is now, and show it. */
  private popUpMenu(): void {
    if (!this.tray) return;
    // Windows is read only when the tick could change: the preference is on.
    const stored = this.menu.startOnLogin;
    const state: TrayMenuState = {
      ...this.menu,
      startOnLogin: shownStartOnLogin(stored, stored === true && this.disabledInWindows()),
    };
    const menu = Menu.buildFromTemplate(
      trayMenuTemplate(state, {
        onShowStatus: () => this.onShowStatus(),
        onSignInAgain: (action) => this.onSignInAgain(action),
        onStartOnLogin: (enabled) => this.onStartOnLogin(enabled),
        onQuit: () => this.onQuit(),
      }),
    );
    this.tray.popUpContextMenu(menu);
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = undefined;
  }
}
