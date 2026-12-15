/**
 * Test-only stub for the `electron` module.
 *
 * Electron's binary is not installed in CI/sandbox (`pnpm install` no longer
 * downloads it), and importing `electron` outside an Electron process tries to
 * download it or fails. That breaks vitest's module collection for any
 * file that imports `electron` — even files whose electron use is confined to
 * functions we never call in a unit test (e.g. the pure `extractTokenFromUrl` in
 * `steam-window.ts`, or `main.ts`'s composition-root exports).
 *
 * This stub provides just enough inert surface that those modules *import* without
 * crashing; nothing here is a real Electron implementation. `Tray`, `Menu` and
 * `nativeImage` also record what they are given, so `tray.test.ts` can see what
 * `ConduitTray` shows: each record sits on the object itself, and the one shared
 * list, `Tray.created`, is emptied by the test that reads it. They draw and pop
 * up nothing. Wired via `vitest.config.ts`'s alias.
 */

import { EventEmitter } from "node:events";

const noop = (): void => {};

/**
 * A do-nothing safeStorage so `SafeStorageSecretBox` can be imported. Only the
 * async methods it calls are here: the synchronous ones are deprecated
 * (Electron 45), and leaving them out means no test can come to depend on them.
 */
export const safeStorage = {
  isAsyncEncryptionAvailable: async (): Promise<boolean> => false,
  encryptStringAsync: async (s: string): Promise<Buffer> => Buffer.from(s),
  decryptStringAsync: async (b: Buffer) => ({
    result: b.toString("utf8"),
    shouldReEncrypt: false,
  }),
};

export const app = {
  // Intentionally NOT a function shaped like Electron's, so main.ts's
  // `typeof app.whenReady === "function"` guard is false and runApp never boots.
  getPath: () => "",
  getVersion: () => "0.0.0-test",
  requestSingleInstanceLock: () => true,
  whenReady: undefined as unknown,
  on: noop,
  quit: noop,
  setLoginItemSettings: noop,
  getLoginItemSettings: () => ({ openAtLogin: false }),
};

export class BrowserWindow {}

/** An image that keeps the bitmap of each scale factor it was given. */
class StubImage {
  readonly representations: object[] = [];
  addRepresentation(representation: object): void {
    this.representations.push(representation);
  }
}
export const nativeImage = {
  createFromBuffer: (buffer: Buffer, options: object): StubImage => {
    const image = new StubImage();
    image.addRepresentation({ ...options, buffer });
    return image;
  },
};

/** A menu is only the template it was built from. */
export const Menu = { buildFromTemplate: (template: object[]) => ({ template }) };

/**
 * A tray icon that shows nothing and records what it was told. A test clicks it
 * with `emit("click")` / `emit("right-click")`, which still reaches the
 * handlers after `destroy()`, as a click already on its way could.
 */
export class Tray extends EventEmitter {
  /** Every tray constructed, oldest first; a test empties it before it starts. */
  static readonly created: Tray[] = [];

  toolTip = "";
  /** Every menu popped up, oldest first. */
  readonly poppedUp: object[] = [];
  destroyed = false;

  constructor(public image: object) {
    super();
    Tray.created.push(this);
  }

  setImage(image: object): void {
    this.image = image;
  }
  setToolTip(toolTip: string): void {
    this.toolTip = toolTip;
  }
  popUpContextMenu(menu: object): void {
    this.poppedUp.push(menu);
  }
  destroy(): void {
    this.destroyed = true;
  }
}

export const ipcMain = { handle: noop };
export const clipboard = { writeText: async (): Promise<void> => {} };
export const screen = {
  getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 0, height: 0 } }),
};
export const contextBridge = { exposeInMainWorld: noop };
export const powerMonitor = { on: noop };
export const ipcRenderer = { invoke: async () => undefined, on: noop, removeListener: noop };

export default {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  ipcMain,
  clipboard,
  screen,
  safeStorage,
  powerMonitor,
};
