import { describe, it, expect } from "vitest";

import type { MenuItem } from "electron";

import type { StatusSnapshot, SteamSlotAction } from "../ipc-contract.js";
import { shownStartOnLogin, trayMenuState, trayMenuTemplate, type TrayMenuState } from "./tray.js";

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

describe("trayMenuState", () => {
  const snap = (overrides: Partial<StatusSnapshot> = {}): StatusSnapshot => ({
    overall: "online",
    overallCaption: "all systems go",
    rows: [],
    tokenCaption: "",
    startOnLogin: true,
    ...overrides,
  });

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
