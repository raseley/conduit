import { describe, expect, it } from "vitest";

import { DEFAULT_IDENTITY, LEGACY_IDENTITY } from "./identity.js";

describe("identity profiles", () => {
  it("legacy is exactly what push-receiver sends: Chrome 63 on a Mac, a Galaxy A21s at registration", () => {
    expect(LEGACY_IDENTITY).toEqual({
      name: "legacy",
      checkin: { deviceType: 3, chromePlatform: 2, chromeVersion: "63.0.3234.0", chromeChannel: 1 },
      login: { id: "chrome-63.0.3234.0", networkType: 1 },
      registration: {
        userAgent: "Dalvik/2.1.0 (Linux; U; Android 11; SM-A217F Build/RP1A.200720.012)",
        firebaseClient:
          "android-min-sdk/23 fire-core/20.0.0 device-name/a21snnxx device-brand/samsung device-model/a21s android-installer/com.android.vending fire-android/30 fire-installations/17.0.0 fire-fcm/22.0.0 android-platform/ kotlin/1.9.23 android-target-sdk/34",
        installationLogType: "3",
        register3LogType: "1",
        installationsSdkVersion: "a:17.0.0",
        fidEncoding: "base64",
        register3: {
          appVersion: "1",
          appVersionName: "1",
          osVersion: "29",
          clientLibrary: "fiid-21.1.1",
          gmsVersion: "220217001",
          targetSdk: "31",
        },
      },
    });
  });

  it("keeps the login id in step with the check-in's Chrome version", () => {
    expect(LEGACY_IDENTITY.login.id).toBe(`chrome-${LEGACY_IDENTITY.checkin.chromeVersion}`);
  });

  it("is frozen, so no caller can change what is sent to Google", () => {
    expect(Object.isFrozen(LEGACY_IDENTITY)).toBe(true);
    expect(Object.isFrozen(LEGACY_IDENTITY.checkin)).toBe(true);
    expect(Object.isFrozen(LEGACY_IDENTITY.login)).toBe(true);
    expect(Object.isFrozen(LEGACY_IDENTITY.registration)).toBe(true);
    expect(Object.isFrozen(LEGACY_IDENTITY.registration.register3)).toBe(true);
  });

  it("ships the legacy profile until the identity experiment picks one", () => {
    expect(DEFAULT_IDENTITY).toBe(LEGACY_IDENTITY);
  });
});
