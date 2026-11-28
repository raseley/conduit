/**
 * @conduit/fcm — public entry point.
 *
 * Everything to do with Google push delivery and Rust+ pairing, on fcm's own
 * code: no third-party push library. The push protocol (registration and the
 * MCS connection, `push/`) sits behind the {@link PushDriver} seam in
 * `driver/pushDriver.ts`; the service depends only on that interface. Uses
 * `node:https` and `node:tls` to reach Google, and an injectable `fetch` for
 * Expo and Facepunch, and emits typed events. No Discord, Electron, or Rust+
 * client.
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
  PushTiming,
} from "./types.js";

// The push driver seam + its real implementation.
export {
  createMcsDriver,
  type McsDriverOptions,
  type PushDriver,
  type DriverStatus,
  type PushConnection,
  type PushStatus,
  type RawPush,
} from "./driver/pushDriver.js";

// Who the push client presents as to Google, for `McsDriverOptions.identity`.
// Two profiles only while the identity experiment runs; the default is legacy.
export {
  DEFAULT_IDENTITY,
  LEGACY_IDENTITY,
  MODERN_IDENTITY,
  type PushIdentity,
} from "./push/identity.js";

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
