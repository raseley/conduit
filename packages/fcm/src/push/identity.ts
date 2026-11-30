/**
 * What the push client tells Google it is: at device registration, at check-in
 * and at the MCS login.
 *
 * Portions derived from @liamcottle/push-receiver (MIT License, Copyright (c)
 * 2017 Matthieu Lemoine; https://github.com/liamcottle/push-receiver), whose
 * values these are, and from Chromium's GCM client and protocol definitions
 * (BSD 3-Clause License, Copyright 2013 The Chromium Authors;
 * https://chromium.googlesource.com/chromium/src/+/main/LICENSE).
 *
 * Every identity value sent to Google lives here, so changing who Conduit
 * claims to be is a change to one file. The encoders in `messages.ts` take a
 * {@link PushIdentity} as a parameter rather than reading this module, so the
 * byte-for-byte fixture tests pin their own copy of the legacy values and stay
 * valid whichever profile ships.
 *
 * Known fragility, kept on purpose: at check-in and login Conduit presents as
 * **Chrome 63 on a Mac**, while device registration (Firebase installation and
 * `register3`) presents as the **Rust+ Android app on an Android phone**. That
 * is exactly what push-receiver has always sent, so existing installs keep
 * working with the credentials minted under it. It works today, but Google
 * could start rejecting the mismatch or the old version at any time.
 */

/** The identity values the check-in and login encoders write. */
export interface PushIdentity {
  /** Profile name, for logs. */
  readonly name: string;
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
   * `/`), as push-receiver writes it. The real Firebase SDK writes base64url
   * and keeps the first 22 characters; that is the candidate for a `modern`
   * profile.
   */
  readonly fidEncoding: "base64";
  /** `register3` fields that describe the app build and the phone. */
  readonly register3: {
    /** `app_ver`, `X-app_ver`: the app's version code. */
    readonly appVersion: string;
    /** `X-app_ver_name`: the app's version name. */
    readonly appVersionName: string;
    /** `X-osv`: the Android API level. */
    readonly osVersion: string;
    /** `X-cliv`: the Firebase Instance ID client library. */
    readonly clientLibrary: string;
    /** `X-gmsv`: the Google Play services version. */
    readonly gmsVersion: string;
    /** `target_ver`: the app's target SDK level. */
    readonly targetSdk: string;
  };
}

/**
 * The `legacy` profile: byte for byte what push-receiver sends.
 */
export const LEGACY_IDENTITY: PushIdentity = Object.freeze({
  name: "legacy",
  checkin: Object.freeze({
    // DEVICE_CHROME_BROWSER (android_checkin.proto): a desktop Chrome browser,
    // not Chrome OS and not an Android device.
    deviceType: 3,
    // PLATFORM_MAC (ChromeBuildProto.Platform). push-receiver has always said
    // Mac, whatever the real host is.
    chromePlatform: 2,
    // Chrome 63, a 2017 build: push-receiver's value, never updated since. A
    // current Chrome version is the candidate for a `modern` profile.
    chromeVersion: "63.0.3234.0",
    // CHANNEL_STABLE (ChromeBuildProto.Channel).
    chromeChannel: 1,
  }),
  login: Object.freeze({
    // Chrome's GCM client sends "chrome-" followed by its version, so this must
    // move with `checkin.chromeVersion`.
    id: "chrome-63.0.3234.0",
    // CONNECTION_ETHERNET in Chromium's net::NetworkChangeNotifier::ConnectionType,
    // as push-receiver sends regardless of the real link.
    networkType: 1,
  }),
  // push-receiver's `AndroidFCM` values: the Rust+ app on a Samsung Galaxy A21s
  // running Android 11, with the Firebase SDK versions of its era.
  registration: Object.freeze({
    // The Dalvik VM's default User-Agent on that phone (model SM-A217F, build
    // RP1A.200720.012, Android 11).
    userAgent: "Dalvik/2.1.0 (Linux; U; Android 11; SM-A217F Build/RP1A.200720.012)",
    // The heartbeat string the Firebase Android SDK builds from its components;
    // `device-name/a21snnxx` and `device-model/a21s` are the same phone.
    firebaseClient:
      "android-min-sdk/23 fire-core/20.0.0 device-name/a21snnxx device-brand/samsung device-model/a21s android-installer/com.android.vending fire-android/30 fire-installations/17.0.0 fire-fcm/22.0.0 android-platform/ kotlin/1.9.23 android-target-sdk/34",
    // push-receiver sends 3 on the installation call and 1 on register3; kept
    // as sent, though why they differ is not documented.
    installationLogType: "3",
    register3LogType: "1",
    // Firebase Installations SDK 17.0.0, matching `fire-installations/17.0.0`.
    installationsSdkVersion: "a:17.0.0",
    fidEncoding: "base64",
    register3: Object.freeze({
      appVersion: "1",
      appVersionName: "1",
      // API level 29 is Android 10, while the User-Agent says Android 11: a
      // mismatch push-receiver has always sent, kept so nothing changes.
      osVersion: "29",
      clientLibrary: "fiid-21.1.1",
      gmsVersion: "220217001",
      targetSdk: "31",
    }),
  }),
});

/**
 * The profile the push client uses. Only `legacy` exists until the identity
 * experiment decides whether a current Chrome version can replace it.
 */
export const DEFAULT_IDENTITY: PushIdentity = LEGACY_IDENTITY;
