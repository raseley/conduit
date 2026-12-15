import type { EventEmitter } from "node:events";

import { beforeEach, describe, it, expect } from "vitest";

// The test alias points this at test/electron-stub.ts.
import { Tray, type MenuItem, type MenuItemConstructorOptions } from "electron";

import { MARK_COLORS } from "../conduit-mark.js";
import type { StatusSnapshot, SteamSlotAction } from "../ipc-contract.js";
import {
  buildTrayIcon,
  ConduitTray,
  shownStartOnLogin,
  trayMenuState,
  trayMenuTemplate,
  type TrayLevel,
  type TrayMenuState,
} from "./tray.js";

/** The menu for `overrides`, with every action recorded in `calls`. */
function menuFor(overrides: Partial<TrayMenuState> = {}) {
  const calls: string[] = [];
  const items = trayMenuTemplate(
    { offerRetry: false, signInAvailable: true, startOnLogin: false, ...overrides },
    {
      onShowStatus: () => void calls.push("status"),
      onSignInAgain: (action: SteamSlotAction) => void calls.push(`signInAgain:${action}`),
      onStartOnLogin: (enabled: boolean) => void calls.push(`startOnLogin:${enabled}`),
      onQuit: () => void calls.push("quit"),
    },
  );
  const item = (label: string) => {
    const found = items.find((i) => i.label === label);
    if (!found) throw new Error(`no menu item "${label}"`);
    return found;
  };
  return { items, item, calls };
}

describe("trayMenuTemplate", () => {
  it("offers Steam sign-in, enabled, while the saved data was loaded", () => {
    const { item, calls } = menuFor();
    const signIn = item("Sign in with Steam again…");

    expect(signIn.enabled).toBe(true);
    expect(signIn.visible).not.toBe(false);
    (signIn.click as () => void)();
    expect(calls).toEqual(["signInAgain:signIn"]);
  });

  it("greys out Steam sign-in, keeping it in the menu, while the saved data could not be loaded", () => {
    const { item } = menuFor({ signInAvailable: false });
    const signIn = item("Sign in with Steam again…");

    expect(signIn.enabled).toBe(false);
    expect(signIn.visible).not.toBe(false);
  });

  it("keeps Status… and Quit usable while the saved data could not be loaded", () => {
    const { item } = menuFor({ signInAvailable: false });

    expect(item("Status…").enabled).not.toBe(false);
    expect(item("Quit Conduit").enabled).not.toBe(false);
  });

  it("shows Retry push notifications now only while push is rejected", () => {
    expect(menuFor().item("Retry push notifications now").visible).toBe(false);

    const { item, calls } = menuFor({ offerRetry: true });
    const retry = item("Retry push notifications now");
    expect(retry.visible).toBe(true);
    (retry.click as () => void)();
    expect(calls).toEqual(["signInAgain:retry"]);
  });
});

/** Click a checkbox as Electron does: `checked` is already flipped when `click` runs. */
function clickCheckbox(item: { checked?: boolean; click?: unknown }): void {
  const flipped = { checked: !item.checked } as MenuItem;
  (item.click as (menuItem: MenuItem) => void)(flipped);
}

describe("trayMenuTemplate: Start on login", () => {
  it("is a checkbox, checked while the preference is on", () => {
    const item = menuFor({ startOnLogin: true }).item("Start on login");

    expect(item.type).toBe("checkbox");
    expect(item.checked).toBe(true);
    expect(item.visible).toBe(true);
  });

  it("is unchecked while the preference is off", () => {
    const item = menuFor({ startOnLogin: false }).item("Start on login");

    expect(item.checked).toBe(false);
    expect(item.visible).toBe(true);
  });

  it("is hidden while the preference is unknown", () => {
    expect(menuFor({ startOnLogin: undefined }).item("Start on login").visible).toBe(false);
  });

  it.each([
    [false, true],
    [true, false],
  ])("passes the value the checkbox now shows (stored %s, clicked to %s)", (stored, next) => {
    const { item, calls } = menuFor({ startOnLogin: stored });

    clickCheckbox(item("Start on login"));

    expect(calls).toEqual([`startOnLogin:${next}`]);
  });

  it("sits after the Steam and retry items, before Quit", () => {
    const labels = menuFor().items.map((i) => i.label ?? i.type);

    expect(labels).toEqual([
      "Status…",
      "Sign in with Steam again…",
      "Retry push notifications now",
      "Start on login",
      "separator",
      "Quit Conduit",
    ]);
  });
});

/** A healthy coordinator snapshot, with `overrides`. */
const snap = (overrides: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
  overall: "online",
  overallCaption: "all systems go",
  rows: [],
  tokenCaption: "",
  startOnLogin: true,
  ...overrides,
});

describe("trayMenuState", () => {
  it("carries the stored preference and offers retry only while push asks for it", () => {
    expect(trayMenuState(snap(), { startFailed: false, testInstance: false })).toEqual({
      offerRetry: false,
      signInAvailable: true,
      startOnLogin: true,
    });
    expect(
      trayMenuState(snap({ pushAction: "retry", startOnLogin: false }), {
        startFailed: false,
        testInstance: false,
      }),
    ).toEqual({ offerRetry: true, signInAvailable: true, startOnLogin: false });
  });

  it("hides Start on login and greys out the sign-in while the saved data could not be loaded", () => {
    expect(trayMenuState(snap(), { startFailed: true, testInstance: false })).toEqual({
      offerRetry: false,
      signInAvailable: false,
      startOnLogin: undefined,
    });
  });

  it("hides Start on login on a test instance", () => {
    expect(
      trayMenuState(snap(), { startFailed: false, testInstance: true }).startOnLogin,
    ).toBeUndefined();
  });
});

describe("shownStartOnLogin", () => {
  it("unticks the checkbox while Task Manager has the entry disabled", () => {
    expect(shownStartOnLogin(true, true)).toBe(false);
  });

  it("shows the stored preference while Windows has not disabled the entry", () => {
    expect(shownStartOnLogin(true, false)).toBe(true);
    expect(shownStartOnLogin(false, false)).toBe(false);
  });

  it("leaves an unticked or hidden checkbox as it is", () => {
    expect(shownStartOnLogin(false, true)).toBe(false);
    expect(shownStartOnLogin(undefined, true)).toBeUndefined();
  });
});

/** What the stub's image recorded (test/electron-stub.ts). */
interface RecordedImage {
  representations: { scaleFactor: number; width: number; height: number; buffer: Buffer }[];
}

/** What the stub's tray icon recorded (test/electron-stub.ts). */
interface RecordedTray extends EventEmitter {
  image: RecordedImage;
  toolTip: string;
  poppedUp: { template: MenuItemConstructorOptions[] }[];
  destroyed: boolean;
}

const createdTrays = (Tray as unknown as { created: RecordedTray[] }).created;

const RETRY = "Retry push notifications now";
const START_ON_LOGIN = "Start on login";

const menuState = (overrides: Partial<TrayMenuState> = {}): TrayMenuState => ({
  offerRetry: false,
  signInAvailable: true,
  startOnLogin: true,
  ...overrides,
});

/** A `ConduitTray`, not created yet, with every callback recorded in `calls`. */
function makeTray(opts: { tooltipName?: string; disabledInWindows?: () => boolean } = {}) {
  const calls: string[] = [];
  const tray = new ConduitTray(
    () => void calls.push("status"),
    () => void calls.push("quit"),
    (action) => void calls.push(`signInAgain:${action}`),
    (enabled) => void calls.push(`startOnLogin:${enabled}`),
    opts.tooltipName,
    opts.disabledInWindows,
  );
  return { tray, calls };
}

/** The one tray icon on screen. */
function shownIcon(): RecordedTray {
  expect(createdTrays).toHaveLength(1);
  return createdTrays[0]!;
}

/** Right-click the tray icon and return the item `label` of the menu that opened. */
function openMenu(label: string): MenuItemConstructorOptions {
  const icon = shownIcon();
  const before = icon.poppedUp.length;
  icon.emit("right-click");
  expect(icon.poppedUp).toHaveLength(before + 1);
  const found = icon.poppedUp[before]!.template.find((i) => i.label === label);
  if (!found) throw new Error(`no menu item "${label}"`);
  return found;
}

/** The bitmaps `buildTrayIcon` draws for `level`. */
const iconFor = (level: TrayLevel) =>
  (buildTrayIcon(level) as unknown as RecordedImage).representations;

/** How many pixels of a BGRA bitmap are exactly the opaque `color`. */
function pixelsOf(bitmap: Buffer, [r, g, b]: readonly [number, number, number]): number {
  let count = 0;
  for (let i = 0; i < bitmap.length; i += 4) {
    if (bitmap.readUInt32BE(i) === Buffer.from([b, g, r, 255]).readUInt32BE(0)) count++;
  }
  return count;
}

describe("ConduitTray", () => {
  beforeEach(() => {
    createdTrays.length = 0;
  });

  describe("icon and tooltip", () => {
    it("starts red, with only the app's name as tooltip", () => {
      makeTray().tray.create();

      expect(shownIcon().toolTip).toBe("Conduit");
      expect(shownIcon().image.representations).toEqual(iconFor("down"));
    });

    it("names the current caption in the tooltip", () => {
      const { tray } = makeTray();
      tray.create();

      tray.setStatus("down", "Push notifications: can't reach Google", menuState());
      expect(shownIcon().toolTip).toBe("Conduit — Push notifications: can't reach Google");

      tray.setStatus("online", "all systems go", menuState());
      expect(shownIcon().toolTip).toBe("Conduit — all systems go");
    });

    it("starts the tooltip with the test instance's name when one was given", () => {
      const { tray } = makeTray({ tooltipName: "Conduit (test)" });
      tray.create();
      expect(shownIcon().toolTip).toBe("Conduit (test)");

      tray.setStatus("online", "all systems go", menuState());
      expect(shownIcon().toolTip).toBe("Conduit (test) — all systems go");
    });

    it.each(["online", "idle", "down"] as const)("shows the %s icon, at 16px and 32px", (level) => {
      const { tray } = makeTray();
      tray.create();
      // From another level, so "down" is a change back and not the icon it started with.
      tray.setStatus(level === "online" ? "idle" : "online", "before", menuState());

      tray.setStatus(level, "now", menuState());

      const shown = shownIcon().image.representations;
      expect(shown).toEqual(iconFor(level));
      expect(shown.map(({ scaleFactor, width, height }) => [scaleFactor, width, height])).toEqual([
        [1, 16, 16],
        [2, 32, 32],
      ]);
      for (const { width, height, buffer } of shown) {
        expect(buffer).toHaveLength(width * height * 4);
        for (const other of ["online", "idle", "down"] as const) {
          const count = pixelsOf(buffer, MARK_COLORS[other]);
          if (other === level) expect(count).toBeGreaterThan(0);
          else expect(count).toBe(0);
        }
      }
    });

    it("draws a different icon for each level, at both sizes", () => {
      const levels = [iconFor("online"), iconFor("idle"), iconFor("down")];

      for (const size of [0, 1]) {
        const bitmaps = levels.map((icon) => icon[size]!.buffer.toString("hex"));
        expect(new Set(bitmaps).size).toBe(3);
      }
    });
  });

  describe("menu", () => {
    it("offers the Steam sign-in, and no retry or Start on login, before the first status", () => {
      makeTray().tray.create();

      expect(openMenu("Sign in with Steam again…").enabled).toBe(true);
      expect(openMenu(RETRY).visible).toBe(false);
      expect(openMenu(START_ON_LOGIN).visible).toBe(false);
    });

    it("shows the retry item only while the last status offers it", () => {
      const { tray } = makeTray();
      tray.create();
      expect(openMenu(RETRY).visible).toBe(false);

      tray.setStatus("down", "push rejected", menuState({ offerRetry: true }));
      expect(openMenu(RETRY).visible).toBe(true);

      tray.setStatus("online", "all systems go", menuState({ offerRetry: false }));
      expect(openMenu(RETRY).visible).toBe(false);
    });

    it.each([
      ["retry", true],
      ["steam", false],
      [undefined, false],
    ] as const)("with the snapshot's pushAction %s, shows the retry item: %s", (action, shown) => {
      const { tray } = makeTray();
      tray.create();
      const status = snap({ overall: "down", pushAction: action });

      tray.setStatus(
        status.overall,
        status.overallCaption,
        trayMenuState(status, { startFailed: false, testInstance: false }),
      );

      expect(openMenu(RETRY).visible).toBe(shown);
    });

    it("reads Task Manager's switch afresh at each opening", () => {
      let disabled = false;
      let reads = 0;
      const { tray } = makeTray({
        disabledInWindows: () => {
          reads++;
          return disabled;
        },
      });
      tray.create();
      tray.setStatus("online", "all systems go", menuState({ startOnLogin: true }));
      expect(reads).toBe(0);

      expect(openMenu(START_ON_LOGIN).checked).toBe(true);
      disabled = true;
      expect(openMenu(START_ON_LOGIN).checked).toBe(false);
      disabled = false;
      expect(openMenu(START_ON_LOGIN).checked).toBe(true);
      expect(reads).toBe(3);
    });

    it.each([false, undefined])(
      "does not read Task Manager's switch while the preference is %s",
      (startOnLogin) => {
        let reads = 0;
        const { tray } = makeTray({
          disabledInWindows: () => {
            reads++;
            return true;
          },
        });
        tray.create();
        tray.setStatus("online", "all systems go", menuState({ startOnLogin }));

        const item = openMenu(START_ON_LOGIN);

        expect(item.checked).toBe(false);
        expect(item.visible).toBe(startOnLogin !== undefined);
        expect(reads).toBe(0);
      },
    );

    it("shows the stored preference again after a click whose save failed", () => {
      const { tray } = makeTray();
      tray.create();
      tray.setStatus("online", "all systems go", menuState({ startOnLogin: true }));

      // Electron flips the clicked item itself; no setStatus follows a failed save.
      const clicked = openMenu(START_ON_LOGIN);
      clicked.checked = false;

      expect(openMenu(START_ON_LOGIN).checked).toBe(true);
    });
  });

  describe("clicks", () => {
    it("shows the status window on a left click, without opening the menu", () => {
      const { tray, calls } = makeTray();
      tray.create();

      shownIcon().emit("click");

      expect(calls).toEqual(["status"]);
      expect(shownIcon().poppedUp).toEqual([]);
    });

    it("opens the menu on a right click, without showing the status window", () => {
      const { tray, calls } = makeTray();
      tray.create();

      shownIcon().emit("right-click");

      expect(shownIcon().poppedUp).toHaveLength(1);
      expect(calls).toEqual([]);
    });

    it.each([
      ["Status…", "status"],
      ["Sign in with Steam again…", "signInAgain:signIn"],
      [RETRY, "signInAgain:retry"],
      [START_ON_LOGIN, "startOnLogin:false"],
      ["Quit Conduit", "quit"],
    ])("%s reaches its callback", (label, call) => {
      const { tray, calls } = makeTray();
      tray.create();
      tray.setStatus("down", "push rejected", menuState({ offerRetry: true }));

      // Only the checkbox reads the item it is given.
      clickCheckbox(openMenu(label));

      expect(calls).toEqual([call]);
    });
  });

  describe("before create() and after destroy()", () => {
    it("keeps a status set before create() for the icon and the menu", () => {
      const { tray } = makeTray();

      tray.setStatus("idle", "connecting", menuState({ offerRetry: true, startOnLogin: true }));
      expect(createdTrays).toEqual([]);
      tray.create();

      expect(shownIcon().image.representations).toEqual(iconFor("idle"));
      expect(openMenu(RETRY).visible).toBe(true);
      expect(openMenu(START_ON_LOGIN).checked).toBe(true);
    });

    it("pops up nothing and changes nothing once destroyed", () => {
      const { tray } = makeTray();
      tray.create();
      const icon = shownIcon();
      const { image, toolTip } = icon;

      tray.destroy();
      expect(icon.destroyed).toBe(true);
      icon.emit("right-click");
      tray.setStatus("online", "all systems go", menuState());

      expect(icon.poppedUp).toEqual([]);
      expect(icon.image).toBe(image);
      expect(icon.toolTip).toBe(toolTip);
    });

    it("can be destroyed before it was created", () => {
      expect(() => makeTray().tray.destroy()).not.toThrow();
    });
  });
});
