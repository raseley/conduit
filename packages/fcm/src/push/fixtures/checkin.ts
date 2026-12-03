/**
 * Check-in fixtures: requests as push-receiver sent them, and server replies.
 *
 * Generated once, while fcm still depended on push-receiver, by a one-off script
 * (`packages/fcm/scripts/capture-mcs-fixtures.mjs`, removed with the library). They
 * are now fixed reference bytes.
 *
 * They were made by running @liamcottle/push-receiver 0.0.4's own code and its bundled
 * protobufjs definitions (Chromium's mcs.proto, checkin.proto and android_checkin.proto):
 * check-in requests came from its `gcm.checkIn()` run against a local HTTP server, login
 * requests from its `Client#_loginBuffer()`, and the remaining messages from protobufjs
 * encoding the inputs listed next to each fixture. Hex strings are the exact bytes. Bytes
 * written as `Buffer`s in an input appear here as hex.
 *
 * Every id, token and payload is MADE UP; none belongs to a real device or account.
 */

export const CHECKIN_RESPONSES = {
  ordinary: {
    input: {
      statsOk: true,
      timeMsec: "1764000000000",
      androidId: "4123456789012345678",
      securityToken: "1234567890123456789",
      versionInfo: "made-up-version-info",
      settingsDiff: false,
      digest: "made-up-digest",
      setting: [
        {
          name: "6d6164652d75702d6e616d65",
          value: "6d6164652d75702d76616c7565",
        },
      ],
      marketOk: true,
    },
    hex: "08011880d0dfb4ab33220e6d6164652d75702d6469676573742a1d0a0c6d6164652d75702d6e616d65120d6d6164652d75702d76616c75653001394ef3c0431a763939411581e97df410221148005a146d6164652d75702d76657273696f6e2d696e666f",
  },
  high: {
    input: {
      statsOk: true,
      androidId: "9223372036854775808",
      securityToken: "18446744073709551615",
    },
    hex: "080139000000000000008041ffffffffffffffff",
  },
} as const;

export const CHECKIN_REQUESTS = {
  fresh: {
    androidId: null,
    securityToken: null,
    method: "POST",
    path: "/checkin",
    headers: [
      ["Content-Type", "application/x-protobuf"],
      ["host", "android.clients.google.com"],
      ["content-length", "28"],
      ["Connection", "keep-alive"],
    ],
    bodyHex: "221560036a110802120b36332e302e333233342e3018017003b00100",
    reply: "ordinary",
    decoded: {
      androidId: "4123456789012345678",
      securityToken: "1234567890123456789",
    },
  },
  existing: {
    androidId: "4123456789012345678",
    securityToken: "1234567890123456789",
    method: "POST",
    path: "/checkin",
    headers: [
      ["Content-Type", "application/x-protobuf"],
      ["host", "android.clients.google.com"],
      ["content-length", "47"],
      ["Connection", "keep-alive"],
    ],
    bodyHex:
      "10cee6839ea4c3dd9c39221560036a110802120b36332e302e333233342e301801691581e97df41022117003b00100",
    reply: "ordinary",
    decoded: {
      androidId: "4123456789012345678",
      securityToken: "1234567890123456789",
    },
  },
  highIds: {
    androidId: "9223372036854775808",
    securityToken: "18446744073709551615",
    method: "POST",
    path: "/checkin",
    headers: [
      ["Content-Type", "application/x-protobuf"],
      ["host", "android.clients.google.com"],
      ["content-length", "48"],
      ["Connection", "keep-alive"],
    ],
    bodyHex:
      "1080808080808080808001221560036a110802120b36332e302e333233342e30180169ffffffffffffffff7003b00100",
    reply: "high",
    decoded: {
      androidId: "9223372036854775808",
      securityToken: "18446744073709551615",
    },
  },
} as const;
