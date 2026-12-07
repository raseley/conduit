# @conduit/fcm

Google push (FCM) delivery and Rust+ pairing/registration for [Conduit](../../README.md).

This package owns everything to do with **push delivery and Rust+
pairing/registration**: registering a virtual device with Google, exchanging
tokens with Expo and Facepunch's Companion API, keeping the persistent push
connection to Google open, and decoding incoming pairing, alarm and death pushes
into typed events.

The push protocol is fcm's **own code** (`src/push/`); there is no third-party
push library. It replaces `@liamcottle/push-receiver`, from which parts are derived
(see [THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md)).

## Role in the monorepo

Conduit is a layered, one-directional dependency chain. `@conduit/fcm` sits near
the bottom:

```
rustplus-proto  ←  rustplus-client  ←  bot-core  ←  discord
                          fcm        ←
                                     all  ←  apps/desktop
```

`bot-core` consumes the typed events fcm emits and fans them into its domain
events; `apps/desktop` persists the credentials fcm produces (encrypted) and hosts
the Steam login browser. fcm uses `node:https` and `node:tls` to reach Google and an
injectable `fetch` for Expo and Facepunch, and has no package dependencies: **no
Discord, no Electron, no Rust+ client, no protobufjs**.

## What it does

1. **Registration**: device registration with Google → Expo push-token exchange →
   Steam login (UI hosted by the caller) → Companion API push registration.
   Returns the full credential bundle for the caller to persist encrypted.
   Each request to Google has a 15 s deadline and bounded retries (3 attempts
   for a request that gets no response or an HTTP 429 or 503, waiting at least
   that reply's `Retry-After`, up to 30 s; a longer ask, or any other refusal,
   fails at once). The Expo and Companion calls have a 15 s deadline too.
2. **Listening**: keeps one persistent connection to Google's push server (MCS),
   with heartbeats, a port fallback and two-speed reconnect backoff; dedupes
   replayed pushes; decodes each push and emits the matching typed event, with
   the time it was received (and sent, when known). Its health is reported
   through `pushStatusChanged`. A smart alarm's title and message sit beside
   the push's `body`, not in it; a server plugin's alert on the alarm channel
   (no `type: "alarm"` in its body) is logged with its field shapes and dropped.
3. **Credential lifecycle**: exposes credentials for encrypted persistence,
   refreshes the ~2-week Steam auth token via the Companion API, and renews the
   Steam sign-in on the existing device.

## The protocol, in short

Google's push service for Android and Chrome is undocumented. fcm speaks it the
way Chrome's GCM client and push-receiver do; the module comments in `src/push/`
give the detail and the reasons for each value.

- **Firebase installation** (`push/register.ts`, first run only): creates an
  installation id for the Rust+ app with Firebase and gets an installation auth
  token.
- **Check-in** (`push/checkin.ts`): a protobuf POST to
  `android.clients.google.com/checkin`. On first run it mints the device, an
  `androidId` and a `securityToken`; afterwards it runs, with those ids, before
  every connection.
- **`register3`** (`push/register.ts`, first run only): registers the Rust+ app
  on that device and returns the FCM token Rust+ pushes are addressed to. The
  Expo exchange and the Companion registration build on that token.
- **The MCS connection** (`push/mcs-client.ts`): TLS to `mtalk.google.com`, port
  5228, falling back to 443 when 5228 does not connect. The client writes the
  version byte and a `LoginRequest` and waits for the `LoginResponse`; from then
  on Google sends each push as a `DataMessageStanza` frame (`push/framer.ts`,
  `push/messages.ts`) the moment it has it.
- **Heartbeats**: a ping every 5 minutes (a server-suggested interval between 1
  and 5 minutes is followed), answered within a minute by any frame at all, or
  the connection is rebuilt. Google's own pings are answered at once. So a
  silent failure (a router dropping the connection, sleep) is noticed within
  about 6 minutes.
- **Persistent ids**: each push carries an id. The first login sends the ids the
  host has already handled, so Google does not deliver them again; later logins
  send the ids received since the last login (a session that collects 500
  reconnects on purpose, so the list stays short). The service also drops any id
  it has seen, and reports each new one as `pushHandled` for the host to persist.
  It remembers the newest 500 ids (the host's persisted list keeps 500 too), and
  forgets them when the device changes, since ids belong to one device. The
  host's list has no device and is passed back whole at each start, so a host
  that registers a new device should clear it, or the new device's first login
  after a restart carries the old device's ids. A push
  that does not decode is skipped, its id still acknowledged when it can be
  read, so one bad push cannot hold back the ones behind it; a heartbeat that
  does not decode is skipped the same way.
- **Reconnects**: immediate after a dropped connection that had held; otherwise
  fast (1 s to 30 s) when Google never answered and slow (5 s to 10 minutes) when
  it answered but refused, forever, with a ±30% spread. Each speed keeps its own
  step, and both start afresh only when a connection that held for 10 s ends, so
  on a flaky network that alternates between the two kinds of failure the slow
  speed still climbs to its 10-minute cap. A check-in `Retry-After` is a minimum
  wait, which even `reconnectNow()` keeps. At the fast cap, one line says the
  retries go quiet; the rest of the outage is logged at `debug`.

### Known weak spots

- **The identity.** At check-in and login Conduit presents as Chrome stable on a
  Mac, while registration presents as the Rust+ Android app on a current Samsung
  phone. push-receiver sent the same split with 2017 versions (Chrome 63); the
  versions are now current, and devices registered under the old values keep
  working. Google could start rejecting the mismatch at any time, and the
  versions age, so they need refreshing now and then. Every value sent lives in
  `push/identity.ts`, each with its source.
- **An undocumented protocol.** Google publishes nothing about MCS or check-in;
  the behaviour comes from Chromium's source and from push-receiver. A change on
  Google's side shows up as `refused` or `credentials` failures in the push
  status.
- **Expo, best effort.** The Expo token exchange uses Expo's public endpoint as
  the Rust+ app does, with no contract behind it.
- **Held pushes.** Google keeps a Rust+ push for a device that is away for at
  most an hour, and only the newest one: every Rust+ push has the same collapse
  key, so each new push replaces the one waiting. A pairing request made while
  the listener is away can be lost for good (the operator pairs again in game),
  and a late push (`sentAt` well before `receivedAt`) is at most about an hour
  old.

What Google, Facepunch and the game server were seen to do in practice (how long
a push waits, how a bad credential is refused, which devices receive a push) is
recorded, with dates, in [docs/protocol-notes.md](../../docs/protocol-notes.md).

## Public API

Everything below is exported from the package root (`@conduit/fcm`).

| Export                                                                                                                            | Kind               | Purpose                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `FcmService`                                                                                                                      | class              | The public face of the package; orchestrates registration, listening, and credential refresh.                     |
| `FcmServiceDeps`                                                                                                                  | type               | Injectable dependencies for `FcmService` (driver, fetch seams, logger, ids). All default to real implementations. |
| `FcmEventMap`                                                                                                                     | type               | The typed events `FcmService` emits.                                                                              |
| `FcmCredentials`, `FcmRawCredentials`                                                                                             | type               | The credential shapes fcm produces and consumes (JSON-serializable; persisted encrypted by the host).             |
| `FcmRegisterOptions`                                                                                                              | type               | Options for `register()` (the `onSteamLogin` callback).                                                           |
| `PairingNotification`, `AlarmNotification`, `DeathNotification`, `PushTiming`                                                     | type               | Decoded push payloads carried on the events, each with `receivedAt` and, when known, `sentAt`.                    |
| `createMcsDriver`, `McsDriverOptions`, `PushDriver`, `DriverStatus`, `PushConnection`, `PushStatus`, `RawPush`                    | fn + types         | The push driver seam and its real implementation.                                                                 |
| `createExpoExchange`, `exchangeExpoPushToken`, `ExpoExchangeFn`                                                                   | fn + type          | Expo push-token exchange network seam.                                                                            |
| `createCompanionRegister`, `registerWithCompanionApi`, `CompanionRegisterFn`, `CompanionRegisterInput`, `CompanionRegisterResult` | fn + types         | Companion API registration/refresh network seam.                                                                  |
| `NET_REQUEST_TIMEOUT_MS`, `FetchFn`, `NetDeps`                                                                                    | const + types      | The `fetch` seam and 15 s deadline of the Expo and Companion calls.                                               |
| `decodePush`, `DecodedPush`                                                                                                       | fn + type          | Pure push decoder (exported so it can be unit-tested / reused).                                                   |
| `FcmError`, `AuthError`, `PairingError`, `ConnectionError`, `ProtocolError`, `PushFailure`                                        | classes + type     | Typed error categories, and the push failure kinds.                                                               |
| `redact`, `noopLogger`, `REDACTED`, `SENSITIVE_KEYS`, `Logger`                                                                    | fn + values + type | Redaction helper, its key list, and the structural logger seam.                                                   |

### `FcmService`

```ts
class FcmService extends EventEmitter {
  constructor(deps?: FcmServiceDeps);

  register(opts: FcmRegisterOptions): Promise<FcmCredentials>;
  submitSteamToken(steamAuthToken: string): void;

  startListening(credentials: FcmCredentials, persistentIds?: string[]): Promise<void>;
  stopListening(): Promise<void>;
  reconnectNow(): void;
  readonly pushStatus: PushStatus | undefined;

  refresh(credentials: FcmCredentials): Promise<FcmCredentials>;
  renew(credentials: FcmCredentials, opts: FcmRegisterOptions): Promise<FcmCredentials>;
}
```

`startListening` **settles at once**: it resolves when the connection loop is
armed, without waiting for Google, and rejects only when the stored device ids are
unusable. Whether Google can be reached is reported only through
`pushStatusChanged`, so an offline start never blocks the caller. Called again for
the same device (same `androidId` and `securityToken`) it only merges the
persistent ids; with different ids it replaces the connection. A generation number
on every `PushStatus` tells which start it belongs to, and status from a replaced
connection is dropped (pushes are not: a push is a real event whichever
connection carried it). Ids that fail the local check are rejected before a
working listener is touched. `reconnectNow()` drops the connection and connects
again at once, skipping any backoff wait (for example after the PC wakes). One
age rule applies in every state: a session, or an attempt still checking in,
connecting or logging in, is replaced only if it began at least 10 s ago (across
a sleep the clock jumps, so a pre-sleep one always qualifies); a younger one is
kept, so a burst of calls churns nothing. Replacing an attempt is not a failure.

### Events (`FcmEventMap`)

| Event                  | Payload               | Emitted when                                                                                      |
| ---------------------- | --------------------- | ------------------------------------------------------------------------------------------------- |
| `serverPairing`        | `PairingNotification` | A server pairing push arrives.                                                                    |
| `entityPairing`        | `PairingNotification` | An entity (smart device) pairing push arrives.                                                    |
| `alarm`                | `AlarmNotification`   | A smart-alarm firing is relayed through the push channel (it never names which alarm).            |
| `death`                | `DeathNotification`   | The operator's player died.                                                                       |
| `pushHandled`          | `string`              | A push was routed (decoded or not); the host persists the id so a restart does not replay it.     |
| `pushStatusChanged`    | `PushStatus`          | The connection's status changed: connecting, connected (with its port), or stopped.               |
| `credentialsRefreshed` | `FcmCredentials`      | `refresh()` or `renew()` produced a new Steam auth token.                                         |
| `error`                | `Error`               | A non-fatal listener error (e.g. a malformed payload that was skipped — the connection survives). |

`PushStatus` carries `state`, `consecutiveFailures` (reset by a login that holds
for 10 s), `consecutiveRejections` (credential rejections in a row, reset on a good
login), `lastFailure` (`network`: Google never answered; `refused`: it answered,
but not usefully; `credentials`: it rejected the device), and `connectedAt` and
`port` while connected.

## Usage

`FcmService` stays UI-free: the host owns the Steam login browser and hands the
captured token back via `submitSteamToken`.

```ts
import { FcmService, type FcmCredentials } from "@conduit/fcm";

const fcm = new FcmService({ logger }); // the real driver and fetch seams

// 1. First-run registration.
const credentials: FcmCredentials = await fcm.register({
  // The host drives the browser (Electron BrowserWindow, or print the URL).
  onSteamLogin: async (url) => {
    const steamAuthToken = await openBrowserAndCaptureToken(url);
    fcm.submitSteamToken(steamAuthToken);
  },
});
// Persist `credentials` encrypted (the desktop app uses Electron safeStorage).

// 2. Listen for pushes. Pass the ids already handled to suppress replays.
fcm.on("serverPairing", (p) => logger.info({ serverId: p.id }, "paired server"));
fcm.on("alarm", (a) => logger.info({ serverId: a.serverId }, "alarm"));
fcm.on("pushHandled", (id) => persistHandledId(id));
fcm.on("pushStatusChanged", (s) => logger.info({ state: s.state }, "push status"));
fcm.on("error", (err) => logger.warn({ error: err.message }, "skipped a bad push"));

await fcm.startListening(credentials, handledIds); // settles at once

// 3. Later, refresh the ~2-week Steam token before it expires.
fcm.on("credentialsRefreshed", (next) => persistEncrypted(next));
const refreshed = await fcm.refresh(credentials);
```

> The Steam token round-trips back into `register()` out of band. You may call
> `submitSteamToken` from inside `onSteamLogin` (as above) **or** resolve
> `onSteamLogin` first and call `submitSteamToken` afterward — `register` waits
> for whichever arrives.

## Architecture

### The `PushDriver` seam

`FcmService` reaches Google only through the `PushDriver` interface
(`src/driver/pushDriver.ts`), so its tests run against a fake:

```ts
interface PushDriver {
  register(config: AndroidFcmConfig): Promise<FcmRawCredentials>;
  listen(
    credentials: FcmRawCredentials,
    persistentIds: string[],
    onPush: (push: RawPush) => void,
    onStatus: (status: DriverStatus) => void,
  ): Promise<PushConnection>; // { destroy(); reconnectNow() }
}
```

`createMcsDriver` is the real one: `register` runs `push/register.ts`, and
`listen` checks the stored ids locally, arms a `McsClient` and returns it. No
`onPush` or `onStatus` call happens before `listen()` settles or after
`destroy()`.

### Injectable seams

Every network-touching dependency is an injectable seam, so the service is fully
testable with fakes and no real I/O. `FcmServiceDeps` accepts:

| Dependency                                  | Default                                           |
| ------------------------------------------- | ------------------------------------------------- |
| `driver` (`PushDriver`)                     | `createMcsDriver({ log: logger })`                |
| `expoExchange` (`ExpoExchangeFn`)           | `createExpoExchange({ fetch })`                   |
| `companionRegister` (`CompanionRegisterFn`) | `createCompanionRegister({ fetch })`              |
| `fetch` (`FetchFn`)                         | the global `fetch`, for the two calls above       |
| `logger` (`Logger`)                         | `noopLogger` (silent unless injected)             |
| `senderId`, `fcmConfig`                     | Rust+ production values (override only for tests) |

`createMcsDriver` in turn takes the HTTPS request function, the socket `connect`
function, timers, the clock, the random source, the logger and the identity
profile, each defaulting to the production one.

### Redaction and logging

fcm handles the most sensitive material in the app (the device's `androidId` and
`securityToken`, the FCM token, the Steam auth token, the Expo token, and
per-player `playerToken`s). The `Logger` is a minimal structural interface
(`debug` / `info` / `warn` / `error`) so the host can inject its own logger (e.g.
`pino`) without fcm taking that dependency. `redact()` deep-clones any payload and
masks sensitive fields by key name (`SENSITIVE_KEYS`) before it reaches a log
sink — always run credentials/pairing payloads through it. The push client logs
ids, states, ports and the key names of a push, never values.

### Typed errors

Failures surface as subclasses of `FcmError` (catch any with
`instanceof FcmError`, or branch on `.category`):

- `AuthError` (`auth`): Steam/Companion authentication failed or expired.
- `PairingError` (`pairing`): a received push payload could not be decoded.
- `ConnectionError` (`connection`): registration or the push transport failed;
  `failure` gives the kind, and `code` a `register3` error code.
- `ProtocolError` (`protocol`): a malformed frame or message from Google; the
  connection is rebuilt (a push that does not decode is skipped instead).

## Testing

Tests use [vitest](https://vitest.dev). Because every seam is injectable, the
suite runs entirely with fakes and no real network. The codec tests compare
against reference bytes captured from push-receiver (`src/push/fixtures/`), and
`push/mcs-client.server.test.ts` runs the client against a local TCP server.

```bash
pnpm --filter @conduit/fcm test         # run the package's tests
pnpm --filter @conduit/fcm typecheck    # tsc -b
pnpm --filter @conduit/fcm build        # tsc -b
```

## License / contributing

Part of the Conduit monorepo. See [CONTRIBUTING.md](../../CONTRIBUTING.md) for setup,
the overall architecture, and contribution guidelines, and
[THIRD_PARTY_NOTICES.md](../../THIRD_PARTY_NOTICES.md) for the works fcm's push client
derives from.
