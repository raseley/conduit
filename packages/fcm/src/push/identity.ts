/**
 * What the push client tells Google it is: at device registration, at check-in
 * and at the MCS login.
 *
 * Portions derived from @liamcottle/push-receiver (MIT License, Copyright (c)
 * 2017 Matthieu Lemoine; https://github.com/liamcottle/push-receiver), whose
 * request structure this follows, and from Chromium's GCM client and protocol
 * definitions (BSD 3-Clause License, Copyright 2013 The Chromium Authors;
 * https://chromium.googlesource.com/chromium/src/+/main/LICENSE).
 *
 * Every identity value sent to Google lives here, so changing who Conduit
 * claims to be is a change to one file. The encoders in `messages.ts` and the
 * registration calls take a {@link PushIdentity} as a parameter rather than
 * reading this module, so the byte-for-byte fixture tests can pass
 * push-receiver's values (`fixtures/identity.ts`) and stay valid whatever this
 * file holds.
 *
 * Known fragility, kept on purpose: at check-in and login Conduit presents as
 * **Chrome stable on a Mac**, while device registration (Firebase installation
 * and `register3`) presents as the **Rust+ Android app on an Android phone**.
 * push-receiver always sent that same split, with 2017 versions (Chrome 63, a
 * Galaxy A21s on Android 11); {@link DEFAULT_IDENTITY} keeps the split and
 * carries current versions. Devices registered under push-receiver's values
 * keep working under these: the credentials do not depend on them. Google could
 * start rejecting the mismatch at any time, and the versions here age, so
 * refresh them now and then (the Chrome version above all).
 */

/** The identity values the check-in and login encoders write. */
export interface PushIdentity {
  /** `AndroidCheckinRequest.checkin` (`AndroidCheckinProto`). */
  readonly checkin: {
    /** `AndroidCheckinProto.type`, a `DeviceType`. */
    readonly deviceType: number;
    /** `ChromeBuildProto.platform`. */
    readonly chromePlatform: number;
    /** `ChromeBuildProto.chrome_version`. */
    readonly chromeVersion: string;
    /** `ChromeBuildProto.channel`. */
    readonly chromeChannel: number;
  };
  /** `LoginRequest` values that describe the client. */
  readonly login: {
    /** `LoginRequest.id`: Chrome sends "chrome-" and its version. */
    readonly id: string;
    /** `LoginRequest.network_type`, a Chromium `ConnectionType`. */
    readonly networkType: number;
  };
  /**
   * What device registration (Firebase installation and `c2dm/register3`)
   * says about the phone and the Firebase SDK on it. The Rust+ app's own
   * values (API key, project, sender id, package name and certificate) are not
   * here: they identify Rust+, not the device, and come from `constants.ts`.
   */
  readonly registration: RegistrationIdentity;
}

/** How the Firebase installation id is written; see {@link RegistrationIdentity.fidEncoding}. */
export type FidEncoding = "base64" | "base64url";

/** The device and SDK values sent at registration; see {@link PushIdentity.registration}. */
export interface RegistrationIdentity {
  /** `User-Agent` of the Firebase installation call: the phone's Dalvik VM. */
  readonly userAgent: string;
  /**
   * The Firebase SDK heartbeat string, sent as the installation call's
   * `x-firebase-client` header and as `register3`'s `X-Firebase-Client` field.
   */
  readonly firebaseClient: string;
  /** `x-firebase-client-log-type` header of the installation call. */
  readonly installationLogType: string;
  /** `X-Firebase-Client-Log-Type` field of `register3`. */
  readonly register3LogType: string;
  /** `sdkVersion` in the installation body: the Firebase Installations SDK. */
  readonly installationsSdkVersion: string;
  /**
   * How the Firebase installation id (FID) is written. `base64`: standard
   * base64 with the `=` padding removed (23 characters that may hold `+` and
   * `/`), as push-receiver writes it. `base64url`: URL-safe base64 cut to its
   * first 22 characters, as the real Firebase SDK writes it.
   */
  readonly fidEncoding: FidEncoding;
  /** `register3` fields that describe the app build and the phone. */
  readonly register3: {
    /** `app_ver`, `X-app_ver`: the app's version code. */
    readonly appVersion: string;
    /** `X-app_ver_name`: the app's version name. */
    readonly appVersionName: string;
    /** `X-osv`: the Android API level. */
    readonly osVersion: string;
    /**
     * `X-cliv`: the Firebase client library asking for the token (`fiid-` for
     * the old Instance ID library, `fcm-` for current FCM) and its version.
     */
    readonly clientLibrary: string;
    /** `X-gmsv`: the Google Play services version. */
    readonly gmsVersion: string;
    /** `target_ver`: the app's target SDK level. */
    readonly targetSdk: string;
  };
}

/**
 * The identity the push client presents: Chrome stable on a Mac at check-in
 * and login; the Rust+ Android app on a current Samsung Galaxy A-series phone
 * at registration. Each value names its public source and the date it was
 * read; "UNVERIFIED" marks a value no primary source confirms, to be read from
 * a real device or the Rust+ APK before relying on it. "Unchanged" and "as
 * push-receiver" compare a value with what push-receiver sent
 * (`fixtures/identity.ts`).
 *
 * Proven live before it shipped (2026-12): fresh registrations, pairing and
 * alarm pushes, a 21-hour connection, and logins by devices first registered
 * under push-receiver's values.
 *
 * Only the values differ from push-receiver's, not the requests' shape (apart
 * from the FID encoding). The current Firebase SDK also sends a gzipped
 * heartbeat JSON as the installation call's `x-firebase-client`, no
 * `x-firebase-client-log-type` there, and other `register3` extras
 * (`gmp_app_id`, `appid`, `firebase-app-name-hash`); none of that is copied.
 *
 * What identifies Rust+ (package name, signing certificate, Firebase project
 * values, sender id) lives in `constants.ts`, not here.
 *
 * Refreshing the values. Chrome: `checkin.chromeVersion` and `login.id` move
 * together. The version history API named at `chromeVersion` lists the
 * releases being served now, each with the `fraction` of the Mac stable
 * channel that gets it. Take the version with the largest fraction, once a new
 * milestone holds most of the channel and not while it is at a few percent.
 *
 * Rust+ and the phone (the UNVERIFIED values): read them from a phone with
 * Rust+ installed, over USB debugging, with Android's platform-tools (`adb`)
 * and build-tools (`aapt`):
 * - `adb shell dumpsys package com.facepunch.rust.companion` prints
 *   `versionCode`, `versionName` and `targetSdk` (`register3.appVersion`,
 *   `appVersionName`, `targetSdk`);
 * - `adb shell pm path com.facepunch.rust.companion` prints where the APK is;
 *   `adb pull` that `base.apk`, and `aapt dump badging` on it gives the same
 *   values from the APK itself;
 * - `adb shell dumpsys package com.google.android.gms` prints Google Play
 *   services' `versionCode` (`register3.gmsVersion`), for that phone's variant;
 * - `adb shell getprop ro.build.id` prints the build id in `userAgent`, which
 *   fits this identity only if the phone is the model named there.
 *
 * With each change, update the value's source comment and date, drop
 * UNVERIFIED where a source now confirms it, and update `identity.test.ts`,
 * which names the values. The byte-for-byte fixture tests use
 * `fixtures/identity.ts` and do not change. Then check a fresh registration, a
 * pairing and an alarm push against a real server (CONTRIBUTING.md, "Testing
 * by hand against a real Rust server"): only Google's answer shows whether the
 * new values are accepted.
 */
export const DEFAULT_IDENTITY: PushIdentity = Object.freeze({
  checkin: Object.freeze({
    // DEVICE_CHROME_BROWSER, unchanged: Chrome sets it on every platform but
    // Chrome OS. Source: android_checkin.proto,
    // https://chromium.googlesource.com/chromium/src/+/main/google_apis/gcm/protocol/android_checkin.proto,
    // and gcm/engine/checkin_request.cc (main, read 2026-11-27).
    deviceType: 3,
    // PLATFORM_MAC, unchanged. Source: android_checkin.proto (as above).
    chromePlatform: 2,
    // Chrome stable for Mac: "Stable channel has been updated to
    // 158.0.8127.88/.89 for Windows and Mac", and the version history API
    // serves 158.0.8127.89 to the whole Mac stable channel from 2026-11-23.
    // Sources: https://chromereleases.googleblog.com/2026/11/stable-channel-update-for-desktop_01734282054.html
    // and https://versionhistory.googleapis.com/v1/chrome/platforms/mac/channels/stable/versions/all/releases?filter=endtime=none
    // (2026-11-23). On 2026-12-03 the same API still served it to about half
    // of Mac stable, beside newer 158 builds, with M159 at about 0.5%. Refresh
    // this and `login.id` from the version history API when M159 or later is
    // the stable release.
    chromeVersion: "158.0.8127.89",
    // CHANNEL_STABLE, unchanged. Source: android_checkin.proto (as above).
    chromeChannel: 1,
  }),
  login: Object.freeze({
    // "chrome-" and the Chrome version (kLoginId + version in
    // https://chromium.googlesource.com/chromium/src/+/main/google_apis/gcm/base/mcs_util.cc,
    // main, read 2026-11-27); moves with `checkin.chromeVersion`.
    id: "chrome-158.0.8127.89",
    // Current Chromium hard-codes set_network_type(1), so real Chrome sends 1
    // too. Source: mcs_util.cc (as above, read 2026-11-27).
    networkType: 1,
  }),
  // The Rust+ app on a Samsung Galaxy A57 5G (SM-A576B) on Android 17. Samsung
  // lists firmware A576BXXS7BZK1, "Android 17", released 2026-11-26:
  // https://doc.samsungmobile.com/SM-A576B/037744260401/eng.html (2026-11-26).
  registration: Object.freeze({
    // Dalvik's default User-Agent: "Dalvik/" + java.vm.version (ART: 2.1.0) +
    // " (Linux; U; Android " + RELEASE + "; " + MODEL + " Build/" + ID + ")".
    // Format: https://android.googlesource.com/platform/frameworks/base/+/refs/heads/main/core/java/com/android/internal/os/RuntimeInit.java
    // and https://android.googlesource.com/platform/art/+/refs/heads/main/runtime/runtime.cc
    // (main, read 2026-11-27); RELEASE "17" from
    // https://source.android.com/docs/setup/reference/build-numbers (read 2026-11-27).
    // UNVERIFIED: the build id. CP2A.260605.016 is AOSP's Android 17 base
    // build (android-17.0.0_r1); Samsung does not publish the A57's
    // ro.build.id, which may differ. Read it from a real device
    // (`adb shell getprop ro.build.id`).
    userAgent: "Dalvik/2.1.0 (Linux; U; Android 17; SM-A576B Build/CP2A.260605.016)",
    // The Firebase SDK's "name/version" list, joined by spaces, in
    // push-receiver's order. Format: https://raw.githubusercontent.com/firebase/firebase-android-sdk/main/firebase-common/src/main/java/com/google/firebase/platforminfo/DefaultUserAgentPublisher.java
    // (read 2026-11-27). Its parts:
    // - android-min-sdk/24: Rust+ requires Android 7.0 on Play
    //   (https://play.google.com/store/apps/details?id=com.facepunch.rust.companion,
    //   2026-11-20), and the current Firebase SDKs require API 24
    //   (https://firebase.google.com/support/release-notes/android, 2026-10-07).
    // - fire-core/23.0.0, fire-installations/20.0.0, fire-fcm/26.0.2: the
    //   current firebase-common, firebase-installations and firebase-messaging
    //   (https://firebase.google.com/support/release-notes/android and the Google
    //   Maven metadata at https://dl.google.com/android/maven2/, BoM 35.2.0,
    //   2026-11-11).
    // - fire-android/37: Build.VERSION.SDK_INT, per
    //   https://raw.githubusercontent.com/firebase/firebase-android-sdk/main/firebase-common/src/main/java/com/google/firebase/FirebaseCommonRegistrar.java
    //   (read 2026-11-27); equals `register3.osVersion`.
    // - device-name/a57xnsxx, device-model/a57x: UNVERIFIED. Build.PRODUCT
    //   and Build.DEVICE (same source), extrapolated from Samsung's naming; no
    //   source gives the A57's values.
    // - device-brand/samsung, android-installer/com.android.vending,
    //   android-platform/ (empty: a phone): as push-receiver.
    // - kotlin/2.1.21: UNVERIFIED. The app's runtime Kotlin; firebase-common
    //   23.0.0 pulls kotlin-stdlib 2.1.21
    //   (https://dl.google.com/android/maven2/com/google/firebase/firebase-common/23.0.0/firebase-common-23.0.0.pom,
    //   2026-09-22), so that is the least an app on it carries. Rust+'s own
    //   version is unknown.
    // - android-target-sdk/36: as `register3.targetSdk`.
    firebaseClient:
      "android-min-sdk/24 fire-core/23.0.0 device-name/a57xnsxx device-brand/samsung device-model/a57x android-installer/com.android.vending fire-android/37 fire-installations/20.0.0 fire-fcm/26.0.2 android-platform/ kotlin/2.1.21 android-target-sdk/36",
    // The current Firebase Installations client sends no log-type header
    // (FirebaseInstallationServiceClient.java, read 2026-11-27);
    // push-receiver's header set is kept, so its value for this header is too.
    installationLogType: "3",
    // register3's log type is the heartbeat code, 1 as before. Source:
    // https://raw.githubusercontent.com/firebase/firebase-android-sdk/main/firebase-messaging/src/main/java/com/google/firebase/messaging/GmsRpc.java
    // (read 2026-11-27).
    register3LogType: "1",
    // "a:" + the Firebase Installations version, 20.0.0 (released 2026-10-07).
    // Source: https://raw.githubusercontent.com/firebase/firebase-android-sdk/main/firebase-installations/src/main/java/com/google/firebase/installations/remote/FirebaseInstallationServiceClient.java
    // (read 2026-11-27).
    installationsSdkVersion: "a:20.0.0",
    // URL-safe base64 of the 17 bytes, first 22 characters (FID_LENGTH).
    // Source: https://raw.githubusercontent.com/firebase/firebase-android-sdk/main/firebase-installations/src/main/java/com/google/firebase/installations/RandomFidGenerator.java
    // (read 2026-11-27).
    fidEncoding: "base64url",
    register3: Object.freeze({
      // UNVERIFIED: real FCM sends the app's integer versionCode (GmsRpc.java,
      // as above), which Play does not show and no reachable mirror lists for
      // 0.0.38. Kept at push-receiver's "1" until it is read from the APK
      // (`aapt dump badging`), since a made-up code is no better.
      appVersion: "1",
      // Rust+ for Android 0.0.38, "Updated on Nov 20, 2026"; FCM sends the
      // versionName here. Source:
      // https://play.google.com/store/apps/details?id=com.facepunch.rust.companion
      // (2026-11-20).
      appVersionName: "0.0.38",
      // Android 17 is API level 37
      // (https://source.android.com/docs/setup/reference/build-numbers,
      // read 2026-11-27); FCM sends Build.VERSION.SDK_INT. Matches the
      // User-Agent's Android version (push-receiver's did not).
      osVersion: "37",
      // Current FCM sends "fcm-" + its version (GmsRpc.java, as above, read
      // 2026-11-27); firebase-messaging 26.0.2, released 2026-11-11.
      clientLibrary: "fcm-26.0.2",
      // UNVERIFIED (a mirror, not Google): Google Play services 26.46.32, the
      // Android 15+ arm64 variant, versionCode 264632035, from
      // https://www.apkmirror.com/apk/google-inc/google-play-services/google-play-services-26-46-32-release/
      // (2026-11-19). Google's notes confirm only the v26.46 train
      // (https://support.google.com/product-documentation/answer/14343500,
      // 2026-11-23).
      gmsVersion: "264632035",
      // UNVERIFIED field label: 36 sits where the Play page data for 0.0.38
      // holds the target SDK
      // (https://play.google.com/store/apps/details?id=com.facepunch.rust.companion,
      // 2026-11-20), and Play requires API 36 or higher for updates from
      // 2026-08-31 (https://developer.android.com/google/play/requirements/target-sdk).
      // 37 cannot be ruled out without the APK. One value for both target_ver
      // and android-target-sdk (push-receiver sent 31 and 34).
      targetSdk: "36",
    }),
  }),
});
