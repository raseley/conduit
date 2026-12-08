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
import type { SteamSlotAction } from "../ipc-contract.js";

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
}

/** What the tray menu's items do. */
export interface TrayMenuActions {
  onShowStatus: () => void;
  onSignInAgain: (action: SteamSlotAction) => void;
  onQuit: () => void;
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
    { type: "separator" },
    { label: `Quit ${APP_NAME}`, click: () => actions.onQuit() },
  ];
}

/** Controls the tray icon + context menu and surfaces a "show status" action. */
export class ConduitTray {
  private tray?: Tray;
  private level: TrayLevel = "down";
  /** What the menu offers (see {@link TrayMenuState}). */
  private menu: TrayMenuState = { offerRetry: false, signInAvailable: true };

  constructor(
    private readonly onShowStatus: () => void,
    private readonly onQuit: () => void,
    /**
     * "Sign in with Steam again…" (`signIn`), to renew an expiring or expired
     * token, or "Retry push notifications now" (`retry`), to re-register rejected push
     * notifications; main decides what each runs (`steamSlotRun`).
     */
    private readonly onSignInAgain: (action: SteamSlotAction) => void,
    /** The name the tooltip starts with: the app's, or a test instance's marked one. */
    private readonly tooltipName: string = APP_NAME,
  ) {}

  /** Create the tray (call once the app is ready). */
  create(): void {
    this.tray = new Tray(buildTrayIcon(this.level));
    this.tray.setToolTip(this.tooltipName);
    this.tray.on("click", () => this.onShowStatus());
    this.rebuildMenu();
  }

  /**
   * Recolor the icon and set the tooltip to the worst current state, named
   * (`caption`, the snapshot's overall caption), and set what the menu offers
   * (`menu`: "Retry push notifications now" while Google rejects the push
   * registration; "Sign in with Steam again…" greyed out while the saved data
   * could not be loaded).
   */
  setStatus(level: TrayLevel, caption: string, menu: TrayMenuState): void {
    this.level = level;
    const menuChanged =
      menu.offerRetry !== this.menu.offerRetry ||
      menu.signInAvailable !== this.menu.signInAvailable;
    this.menu = { ...menu };
    if (!this.tray) return;
    this.tray.setImage(buildTrayIcon(level));
    this.tray.setToolTip(`${this.tooltipName} — ${caption}`);
    if (menuChanged) this.rebuildMenu();
  }

  private rebuildMenu(): void {
    if (!this.tray) return;
    const menu = Menu.buildFromTemplate(
      trayMenuTemplate(this.menu, {
        onShowStatus: () => this.onShowStatus(),
        onSignInAgain: (action) => this.onSignInAgain(action),
        onQuit: () => this.onQuit(),
      }),
    );
    this.tray.setContextMenu(menu);
  }

  destroy(): void {
    this.tray?.destroy();
    this.tray = undefined;
  }
}
