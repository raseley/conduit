import { describe, expect, it } from "vitest";

import {
  DEFAULT_IDENTITY,
  LEGACY_IDENTITY,
  MODERN_IDENTITY,
  type PushIdentity,
} from "./identity.js";
import { encodeCheckinRequest, encodeLoginRequest } from "./messages.js";
import { generateFid } from "./register.js";
import { Reader } from "./wire.js";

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

/** Every value of an object, deeply, keyed by its path: the profile's structure and values. */
function leaves(value: unknown, prefix = ""): [string, unknown][] {
  if (value === null || typeof value !== "object") return [[prefix, value]];
  return Object.entries(value).flatMap(([key, child]) =>
    leaves(child, prefix ? `${prefix}.${key}` : key),
  );
}

const keyPaths = (value: unknown): string[] =>
  leaves(value)
    .map(([path]) => path)
    .sort();

interface CheckinFields {
  deviceType?: number;
  platform?: number;
  version?: string;
  channel?: number;
}

/** The identity fields a check-in request carries: `checkin.type` and its `ChromeBuildProto`. */
function readCheckin(bytes: Uint8Array): CheckinFields {
  const out: CheckinFields = {};
  const request = new Reader(bytes);
  while (!request.done) {
    const { field, wireType } = request.tag();
    if (field !== 4) {
      request.skip(wireType);
      continue;
    }
    const checkin = new Reader(request.bytes());
    while (!checkin.done) {
      const tag = checkin.tag();
      if (tag.field === 12) {
        out.deviceType = checkin.int32();
      } else if (tag.field === 13) {
        const build = new Reader(checkin.bytes());
        while (!build.done) {
          const b = build.tag();
          if (b.field === 1) out.platform = build.int32();
          else if (b.field === 2) out.version = build.string();
          else if (b.field === 3) out.channel = build.int32();
          else build.skip(b.wireType);
        }
      } else {
        checkin.skip(tag.wireType);
      }
    }
  }
  return out;
}

/** `LoginRequest.id` (field 1) and `network_type` (field 17). */
function readLogin(bytes: Uint8Array): { id?: string; networkType?: number } {
  const out: { id?: string; networkType?: number } = {};
  const r = new Reader(bytes);
  while (!r.done) {
    const { field, wireType } = r.tag();
    if (field === 1) out.id = r.string();
    else if (field === 17) out.networkType = r.int32();
    else r.skip(wireType);
  }
  return out;
}

/** The `name/version` parts of a profile's Firebase heartbeat string. */
function firebaseParts(identity: PushIdentity): Map<string, string> {
  const parts = new Map<string, string>();
  for (const part of identity.registration.firebaseClient.split(" ")) {
    const slash = part.indexOf("/");
    parts.set(part.slice(0, slash), part.slice(slash + 1));
  }
  return parts;
}

describe("the modern identity profile, for the identity experiment", () => {
  it("has exactly the legacy profile's structure", () => {
    expect(keyPaths(MODERN_IDENTITY)).toEqual(keyPaths(LEGACY_IDENTITY));
  });

  it("is current Chrome on a Mac, and Rust+ 0.0.38 on a Galaxy A57 on Android 17", () => {
    expect(MODERN_IDENTITY).toEqual({
      name: "modern",
      checkin: {
        deviceType: 3,
        chromePlatform: 2,
        chromeVersion: "158.0.8127.89",
        chromeChannel: 1,
      },
      login: { id: "chrome-158.0.8127.89", networkType: 1 },
      registration: {
        userAgent: "Dalvik/2.1.0 (Linux; U; Android 17; SM-A576B Build/CP2A.260605.016)",
        firebaseClient:
          "android-min-sdk/24 fire-core/23.0.0 device-name/a57xnsxx device-brand/samsung device-model/a57x android-installer/com.android.vending fire-android/37 fire-installations/20.0.0 fire-fcm/26.0.2 android-platform/ kotlin/2.1.21 android-target-sdk/36",
        installationLogType: "3",
        register3LogType: "1",
        installationsSdkVersion: "a:20.0.0",
        fidEncoding: "base64url",
        register3: {
          appVersion: "1",
          appVersionName: "0.0.38",
          osVersion: "37",
          clientLibrary: "fcm-26.0.2",
          gmsVersion: "264632035",
          targetSdk: "36",
        },
      },
    });
  });

  it("is well-formed: every value a non-empty string or a non-negative integer", () => {
    for (const [path, value] of leaves(MODERN_IDENTITY)) {
      if (typeof value === "number") {
        expect(Number.isInteger(value) && value >= 0, path).toBe(true);
      } else {
        expect(typeof value, path).toBe("string");
        expect((value as string).length, path).toBeGreaterThan(0);
      }
    }
  });

  it("keeps the login id in step with the check-in's Chrome version", () => {
    expect(MODERN_IDENTITY.checkin.chromeVersion).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(MODERN_IDENTITY.login.id).toBe(`chrome-${MODERN_IDENTITY.checkin.chromeVersion}`);
  });

  it("agrees with itself across the registration values, unlike legacy", () => {
    const { registration } = MODERN_IDENTITY;
    const parts = firebaseParts(MODERN_IDENTITY);
    // The Firebase SDK reports Build.VERSION.SDK_INT as fire-android, FCM as X-osv.
    expect(parts.get("fire-android")).toBe(registration.register3.osVersion);
    expect(parts.get("android-target-sdk")).toBe(registration.register3.targetSdk);
    expect(`a:${parts.get("fire-installations")}`).toBe(registration.installationsSdkVersion);
    expect(`fcm-${parts.get("fire-fcm")}`).toBe(registration.register3.clientLibrary);
    // Android 17 is API level 37.
    expect(registration.userAgent).toContain("Android 17;");
    expect(registration.register3.osVersion).toBe("37");
    expect(registration.register3.gmsVersion).toMatch(/^\d+$/);
  });

  it("is frozen, so no caller can change what is sent to Google", () => {
    expect(Object.isFrozen(MODERN_IDENTITY)).toBe(true);
    expect(Object.isFrozen(MODERN_IDENTITY.checkin)).toBe(true);
    expect(Object.isFrozen(MODERN_IDENTITY.login)).toBe(true);
    expect(Object.isFrozen(MODERN_IDENTITY.registration)).toBe(true);
    expect(Object.isFrozen(MODERN_IDENTITY.registration.register3)).toBe(true);
  });

  it("is accepted by the check-in encoder, with and without device ids", () => {
    for (const credentials of [
      undefined,
      { androidId: "1234567890", securityToken: "987654321" },
    ]) {
      expect(readCheckin(encodeCheckinRequest(MODERN_IDENTITY, credentials))).toEqual({
        deviceType: MODERN_IDENTITY.checkin.deviceType,
        platform: MODERN_IDENTITY.checkin.chromePlatform,
        version: MODERN_IDENTITY.checkin.chromeVersion,
        channel: MODERN_IDENTITY.checkin.chromeChannel,
      });
    }
  });

  it("is accepted by the login encoder", () => {
    const login = encodeLoginRequest(MODERN_IDENTITY, {
      androidId: "1234567890",
      securityToken: "987654321",
      persistentIds: ["0:1"],
    });
    expect(readLogin(login)).toEqual({
      id: MODERN_IDENTITY.login.id,
      networkType: MODERN_IDENTITY.login.networkType,
    });
  });

  it("is accepted by the FID generator, which writes 22 characters of base64url", () => {
    const fid = generateFid(() => new Uint8Array(17).fill(0xff), MODERN_IDENTITY.registration);
    expect(fid).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("is not the default: legacy is sent unless a caller asks for modern", () => {
    expect(DEFAULT_IDENTITY).not.toBe(MODERN_IDENTITY);
  });
});
