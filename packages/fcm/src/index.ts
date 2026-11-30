/**
 * @conduit/fcm — public entry point.
 *
 * Everything to do with Google push delivery and Rust+ pairing.
 * The one fragile dependency (`@liamcottle/push-receiver`) is quarantined
 * behind {@link PushReceiverDriver} in `driver/pushReceiverDriver.ts`; all other
 * code here depends only on that interface. Depends only on the push library
 * (+ HTTPS to Google via `node:https`, and to Expo and Facepunch via an
 * injectable `fetch`) and emits typed events. No Discord,
 * Electron, or Rust+ client.
 */

export { FcmService } from "./service.js";
export type { FcmServiceDeps, FcmEventMap } from "./service.js";

export type {
  FcmCredentials,
  FcmRawCredentials,
  FcmRegisterOptions,
  PairingNotification,
  AlarmNotification,
  DeathNotification,
} from "./types.js";

// The quarantine seam + its real adapter, for the desktop app to wire up.
export {
  createPushReceiverDriver,
  type PushReceiverDriver,
  type PushConnection,
  type RawPush,
} from "./driver/pushReceiverDriver.js";

// Network seams (injectable; exported so callers can swap mocks in tests).
export { createExpoExchange, exchangeExpoPushToken, type ExpoExchangeFn } from "./net/expo.js";
export {
  createCompanionRegister,
  registerWithCompanionApi,
  type CompanionRegisterFn,
  type CompanionRegisterInput,
  type CompanionRegisterResult,
} from "./net/companion.js";
export { NET_REQUEST_TIMEOUT_MS, type FetchFn, type NetDeps } from "./net/fetch.js";

// Steam login contract: the URL to open and the redirect that ends it.
export { FACEPUNCH_LOGIN_URL, RUST_PLUS_AUTH_REDIRECT } from "./constants.js";

// Decoding (exported so it can be unit-tested / reused).
export { decodePush, type DecodedPush } from "./decode.js";

// Typed errors.
export {
  FcmError,
  AuthError,
  PairingError,
  ConnectionError,
  ProtocolError,
  type FcmErrorCategory,
  type PushFailure,
} from "./errors.js";

// Redaction + logger seam.
export { redact, noopLogger, REDACTED, SENSITIVE_KEYS, type Logger } from "./redact.js";
