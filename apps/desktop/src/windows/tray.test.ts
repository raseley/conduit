import { describe, it, expect } from "vitest";

import type { SteamSlotAction } from "../ipc-contract.js";
import { trayMenuTemplate, type TrayMenuState } from "./tray.js";

/** The menu for `overrides`, with every action recorded in `calls`. */
function menuFor(overrides: Partial<TrayMenuState> = {}) {
  const calls: string[] = [];
  const items = trayMenuTemplate(
    { offerRetry: false, signInAvailable: true, ...overrides },
    {
      onShowStatus: () => void calls.push("status"),
      onSignInAgain: (action: SteamSlotAction) => void calls.push(`signInAgain:${action}`),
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
