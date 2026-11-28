/**
 * Registration fixtures: the three calls push-receiver made, and the replies it was given.
 *
 * Generated once, while fcm still depended on push-receiver, by a one-off script
 * (`packages/fcm/scripts/capture-mcs-fixtures.mjs`, removed with the library). They
 * are now fixed reference bytes.
 *
 * They were made by running @liamcottle/push-receiver 0.0.4's own `AndroidFCM.register()`
 * against a local HTTP server (its `https.request` redirected there, `crypto.randomBytes`
 * fixed for the FID), which recorded the method, path, raw header list and body of each of
 * its three calls and answered with the replies listed here. `FORM_ENCODING` is the
 * `request` library's own form encoder (the one behind its `form:` option), run on sample
 * fields.
 *
 * Every id, token and payload is MADE UP; none belongs to a real device or account.
 */

export const REGISTRATION = {
  config: {
    apiKey: "made-up-api-key",
    projectId: "made-up-project",
    gcmSenderId: "000000000000",
    gmsAppId: "1:000000000000:android:0000000000000000",
    androidPackageName: "com.example.madeup",
    androidPackageCert: "0000000000000000000000000000000000000000",
  },
  fidRandomBytesHex: "fbefbeffffff00112233445566778899aa",
  fid: "e+++////ABEiM0RVZneImao",
  installationAuthToken: "made-up.installation_auth-token~",
  replies: {
    installation:
      '{"name":"projects/000000000000/installations/made-up-fid","fid":"made-up-fid","refreshToken":"made-up-refresh-token","authToken":{"token":"made-up.installation_auth-token~","expiresIn":"604800s"}}',
    checkin: "ordinary",
    register3: "token=made-up-fcm-token:APA91b_made-up-0000",
    register3Error: "Error=PHONE_REGISTRATION_ERROR",
  },
  installation: {
    method: "POST",
    path: "/v1/projects/made-up-project/installations",
    headers: [
      ["Accept", "application/json"],
      ["Content-Type", "application/json"],
      ["X-Android-Package", "com.example.madeup"],
      ["X-Android-Cert", "0000000000000000000000000000000000000000"],
      [
        "x-firebase-client",
        "android-min-sdk/23 fire-core/20.0.0 device-name/a21snnxx device-brand/samsung device-model/a21s android-installer/com.android.vending fire-android/30 fire-installations/17.0.0 fire-fcm/22.0.0 android-platform/ kotlin/1.9.23 android-target-sdk/34",
      ],
      ["x-firebase-client-log-type", "3"],
      ["x-goog-api-key", "made-up-api-key"],
      ["User-Agent", "Dalvik/2.1.0 (Linux; U; Android 11; SM-A217F Build/RP1A.200720.012)"],
      ["host", "firebaseinstallations.googleapis.com"],
      ["content-length", "130"],
      ["Connection", "keep-alive"],
    ],
    body: '{"fid":"e+++////ABEiM0RVZneImao","appId":"1:000000000000:android:0000000000000000","authVersion":"FIS_v2","sdkVersion":"a:17.0.0"}',
  },
  checkin: {
    method: "POST",
    path: "/checkin",
    headers: [
      ["Content-Type", "application/x-protobuf"],
      ["host", "android.clients.google.com"],
      ["content-length", "28"],
      ["Connection", "keep-alive"],
    ],
    bodyHex: "221560036a110802120b36332e302e333233342e3018017003b00100",
  },
  register3: {
    method: "POST",
    path: "/c2dm/register3",
    headers: [
      ["Authorization", "AidLogin 4123456789012345678:1234567890123456789"],
      ["Content-Type", "application/x-www-form-urlencoded"],
      ["host", "android.clients.google.com"],
      ["content-length", "714"],
      ["Connection", "keep-alive"],
    ],
    body: "device=4123456789012345678&app=com.example.madeup&cert=0000000000000000000000000000000000000000&app_ver=1&X-subtype=000000000000&X-app_ver=1&X-osv=29&X-cliv=fiid-21.1.1&X-gmsv=220217001&X-scope=%2A&X-Goog-Firebase-Installations-Auth=made-up.installation_auth-token~&X-gms_app_id=1%3A000000000000%3Aandroid%3A0000000000000000&X-Firebase-Client=android-min-sdk%2F23%20fire-core%2F20.0.0%20device-name%2Fa21snnxx%20device-brand%2Fsamsung%20device-model%2Fa21s%20android-installer%2Fcom.android.vending%20fire-android%2F30%20fire-installations%2F17.0.0%20fire-fcm%2F22.0.0%20android-platform%2F%20kotlin%2F1.9.23%20android-target-sdk%2F34&X-Firebase-Client-Log-Type=1&X-app_ver_name=1&target_ver=31&sender=000000000000",
  },
  result: {
    gcm: {
      androidId: "4123456789012345678",
      securityToken: "1234567890123456789",
    },
    fcm: {
      token: "made-up-fcm-token:APA91b_made-up-0000",
    },
  },
} as const;

export const REGISTER3_ALWAYS_ERROR = {
  reply: "Error=PHONE_REGISTRATION_ERROR",
  register3Tries: 6,
  error: "GCM register has failed",
} as const;

export const FORM_ENCODING = {
  fields: {
    "printable ASCII":
      " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~",
    "non-ASCII": "é € 😀",
    "a key with spaces & = signs": "v",
  },
  encoded:
    "printable%20ASCII=%20%21%22%23%24%25%26%27%28%29%2A%2B%2C-.%2F0123456789%3A%3B%3C%3D%3E%3F%40ABCDEFGHIJKLMNOPQRSTUVWXYZ%5B%5C%5D%5E_%60abcdefghijklmnopqrstuvwxyz%7B%7C%7D~&non-ASCII=%C3%A9%20%E2%82%AC%20%F0%9F%98%80&a%20key%20with%20spaces%20%26%20%3D%20signs=v",
} as const;
