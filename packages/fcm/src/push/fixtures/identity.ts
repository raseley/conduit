/**
 * The identity push-receiver presented to Google, for the fixture tests only.
 *
 * The byte fixtures beside this file (`checkin.ts`, `mcs.ts`, `register.ts`)
 * were made by running @liamcottle/push-receiver 0.0.4's own code, so they
 * carry these values: Chrome 63 on a Mac at check-in and login, and the Rust+
 * app on a Samsung Galaxy A21s (Android 11) at registration. The encoders take
 * the identity as a parameter; tests that compare against those fixtures pass
 * this one, so they stay valid whatever `../identity.ts` ships.
 *
 * Derived from @liamcottle/push-receiver (MIT License, Copyright (c) 2017
 * Matthieu Lemoine; https://github.com/liamcottle/push-receiver). Production
 * code never imports this module.
 */
import type { PushIdentity } from "../identity.js";

export const PUSH_RECEIVER_IDENTITY: PushIdentity = Object.freeze({
  checkin: Object.freeze({
    // DEVICE_CHROME_BROWSER, PLATFORM_MAC, CHANNEL_STABLE (android_checkin.proto).
    deviceType: 3,
    chromePlatform: 2,
    // A 2017 build, which push-receiver never updated.
    chromeVersion: "63.0.3234.0",
    chromeChannel: 1,
  }),
  login: Object.freeze({
    id: "chrome-63.0.3234.0",
    networkType: 1,
  }),
  registration: Object.freeze({
    userAgent: "Dalvik/2.1.0 (Linux; U; Android 11; SM-A217F Build/RP1A.200720.012)",
    firebaseClient:
      "android-min-sdk/23 fire-core/20.0.0 device-name/a21snnxx device-brand/samsung device-model/a21s android-installer/com.android.vending fire-android/30 fire-installations/17.0.0 fire-fcm/22.0.0 android-platform/ kotlin/1.9.23 android-target-sdk/34",
    // push-receiver sent 3 on the installation call and 1 on register3.
    installationLogType: "3",
    register3LogType: "1",
    installationsSdkVersion: "a:17.0.0",
    // Standard base64 without padding: 23 characters that may hold `+` and `/`.
    fidEncoding: "base64",
    register3: Object.freeze({
      appVersion: "1",
      appVersionName: "1",
      // API level 29 (Android 10) beside a User-Agent that says Android 11:
      // a mismatch push-receiver always sent.
      osVersion: "29",
      clientLibrary: "fiid-21.1.1",
      gmsVersion: "220217001",
      targetSdk: "31",
    }),
  }),
});
