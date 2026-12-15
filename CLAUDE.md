# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

**Conduit** is an unofficial client for the **Rust+** companion API (the protocol behind
Facepunch's Rust+ mobile app) plus a **Discord bot** that lets a user control and monitor
their Rust server's smart devices. It ships as a **single double-clickable Windows
Electron app** that walks a non-technical user through pairing/registration to a live
control interface, with Discord as the primary control surface.

## Product priorities

These settle the judgment calls that no rule further down covers. The first two are ranked:
the account comes first, because losing it loses every alarm, and raid alarms come second.
The rest are not ranked.

1. **Be an ordinary client to Google and Facepunch.** Conduit uses their undocumented
   services with the user's own Steam account and push registration, and either can refuse
   them; a refused account delivers no alarm at all. Before adding a request, a header, a
   faster retry or a poll, ask whether Chrome's push client or the Rust+ app would send it:
   send what they send and nothing more (fcm's `push/http.ts` avoids `fetch` for that),
   honour `Retry-After` and the server's rate costs, and back off. A faster alarm is never
   worth a risk to the account.
2. **Raid alarms matter most, and they arrive at once.** An alert that comes late is as good
   as missed, so nothing may sit between the server reporting an alarm and its Discord line
   and Pushover call: no debounce, no batching, no waiting behind slower work. Within the
   first priority, a trade-off that touches alarm delivery is settled in its favour.

- **Fail safe: when in doubt, show it.** A duplicate or unnamed alert costs a glance; a
  hidden one can cost a base. What Conduit cannot judge (an unknown server, a time it has no
  record of) is shown, and something is hidden only by a rule plain enough to tell the user
  ("the game connection was up, so it already alerted you"), never behind logic nobody can
  explain. This is about what to show once input is decoded; malformed input still fails
  closed (Conventions).
- **Each alarm alert stands alone.** Alarm alerts are never grouped, throttled, summarised
  or matched to one another: a raid alarm pulses once per explosion, so every firing is
  news. An alarm that stays on is an edge case; do not design for it.
- **One source per status, shown the same way everywhere.** A status is worked out in one
  place (server connection and push health in bot-core, Discord's in the discord adapter),
  and the tray, the panels and `#conduit-log` only render it. A surface that keeps its own
  copy or its own rule will sooner or later contradict the others.
- **Nothing is removed on a guess.** A server or device that stops answering may be raided,
  wiped or only offline, and one that vanishes unexplained reads as a Conduit fault. So a
  pairing never removes anything, silence never expires anything, and removal is the
  operator's confirmed act. Automatic clean-up needs the server's own word that the thing
  no longer exists, at a moment a raid cannot explain, and every removal gets a
  `#conduit-log` line naming what went.
- **Add a label only when it tells things apart.** With one server paired, its name on every
  heading and line is noise, so it appears only while two or more are held. Whatever a
  second server needs must leave the one-server case reading as it did.
- **Plain words.** Every message, button and tray line says in plain words what happened
  and whether anyone needs to do anything, and names the cause when it knows it.
- **Prefer the rule that needs no machinery.** Every timer, persisted field, retry loop and
  dependency has to be tested, explained and kept working as Discord, Rust+ and Google
  change. A simple rule with a rare, documented gap (an alert posted twice just after a
  reconnect) beats a mechanism that closes it.

## Commands

pnpm workspace (pnpm 11, Node ≥22.13). Run from repo root unless noted. Node 25+ no longer
bundles Corepack; if `pnpm` is missing, broken or too old, every command below also works as
`npx pnpm@11.29.0 <command>` (the setup script falls back to that by itself). pnpm's settings
are in `pnpm-workspace.yaml`. pnpm 9 reads none of them but the package list, so
`engines.pnpm` makes it refuse to run; pnpm 10 and 11 switch to the version in
`packageManager` by themselves.

```bash
pnpm install              # install all workspaces
pnpm gen:proto            # regenerate @conduit/rustplus-proto from proto/rustplus.proto (REQUIRED before first build — output is gitignored)
pnpm build                # build every package (tsc -b, topological)
pnpm typecheck            # tsc -b across all packages
pnpm test                 # vitest run across all packages
pnpm lint                 # eslint .
pnpm format               # prettier --write .
pnpm format:check         # prettier --check . (CI gate)
pnpm clean                # remove dist/, *.tsbuildinfo, coverage
```

Per-package: `pnpm --filter @conduit/<name> <script>` (e.g. `pnpm --filter @conduit/bot-core test`).

Single test file / single test:

```bash
pnpm --filter @conduit/bot-core exec vitest run src/index.test.ts
pnpm --filter @conduit/bot-core exec vitest run -t "name of test"
```

Run the app from source (Windows, PowerShell): `scripts/setup-and-launch.ps1` does the
whole fresh-checkout → running Electron path (prereqs, deps, electron binary, gen:proto,
build, launch). Secrets (Steam, Discord bot token, server pairing) are entered in the
in-app wizard, not on the command line. Package a real `.exe` with
`pnpm --filter @conduit/desktop dist` (electron-builder).

Testing by hand against a real Rust server is described in `CONTRIBUTING.md`, "Testing by
hand against a real Rust server": a second Discord bot in a test Discord server, a separate
data folder (`CONDUIT_DATA_DIR`, from source only), stopping every other Conduit first, and
a program-scoped firewall rule to take the game server connection down. Never test on the
operator's real bot, Discord server or data folder. What the live checks saw Google,
Facepunch and the game server do is recorded, with dates, in `docs/protocol-notes.md`.

`overrides` in `pnpm-workspace.yaml` lifts `minimatch` under `app-builder-lib` and
`@electron/universal` (electron-builder's packaging code, a dev dependency that is not in
the shipped app) to 11.0.8 or later, because the 10.x and 9.x ranges those two declare hold
only versions with open security advisories; remove both entries once electron-builder
declares a patched range itself.

Tests use **vitest**: each package has its own `vitest.config.ts` (it limits discovery to
`src/`, since the build also compiles tests into `dist/`), and the root `vitest.config.ts`
lists the packages as `projects` for running everything from the root. Codegen uses
**protobufjs static-module** (`pbjs`/`pbts`), NOT ts-proto or `protoc` — `protoc` is
deliberately avoided so no native toolchain is needed.

## Architecture: strict layered dependency tiers

The whole design is a one-directional dependency chain. Each package's allowed imports are
documented in its `src/index.ts` header and **enforced** by per-package
`@typescript-eslint/no-restricted-imports` rules (`files`-scoped in `eslint.config.js`) plus
each package's `dependencies` in `package.json` — respect these boundaries; they are the
core invariant of the codebase, and `pnpm lint` fails on a cross-tier import.

```
rustplus-proto  ← rustplus-client  ← bot-core  ← discord
                       fcm          ←
                                    all ← apps/desktop (Electron composition root)
```

- **`packages/rustplus-proto`** — generated protobuf types + a thin encode/decode codec.
  The only package that touches protobufjs/`Long`. Generated files live in
  `src/generated/` (gitignored; deterministic). 64-bit fields (`playerId`, steam ids,
  and entity ids, which are `uint64`) are `Long`s.
- **`packages/rustplus-client`** — one authenticated WebSocket connection to **one** Rust
  server. It connects through **Facepunch's companion socket**
  (`companion: { serverId, getAuthToken }` → `wss://companion-rust.facepunch.com/socket/{serverId}`,
  the Steam login token sent as a WebSocket subprotocol, never in the URL) or **directly**
  to `ip:port`. The route is chosen at every (re)connect: companion when a token is
  available, otherwise direct if the server has an address. It handles request/response
  correlation, server broadcasts as typed events, **token-bucket rate limiting** with the
  server's own costs (`rate-limiter.ts`), auto-reconnect with backoff+jitter (a `connect()`
  that fails rejects at once and then keeps retrying the same way, so a host started before
  the game server connects once it is up; a refused auth token is retried after
  `AUTH_RETRY_DELAYS_MS`, 5/10/15 s, then reported as `authRejected` and the client stops), and
  re-subscription of tracked entities on reconnect (the server only broadcasts entity
  changes after a prior `getEntityInfo`; `resubscribeOnReconnect: false` hands that to the
  host). Every socket it opens (first connect, backoff retry, `reconnectNow`; both routes)
  gets `handshakeTimeoutMs` (default 15 s, the push client's connect limit) to finish its
  WebSocket handshake, on the client's own timer since `ws` sets no limit: a socket that
  has not opened by then is terminated and handled as any failed connect (a
  `ConnectionError`, `disconnected` with reason `handshake timeout`, a pending `connect()`
  rejected, the usual backoff; it ends a run of auth refusals), without counting as an
  auth refusal or a heartbeat kill.
  So a server that accepts the connection and never answers cannot hang `connect()`.
  A connection check (`heartbeat: { idleMs, timeoutMs } | false`, default 20 s / 10 s,
  both routes) catches a line that dies without a close: the line is dead when a request
  was written and no data frame of any kind came back within `timeoutMs`. After `idleMs`
  of silence something must be awaiting an answer: a request still awaiting its reply is
  the probe (the deadline is armed then), otherwise it sends one `getTime`, unless a
  request is queued in the bucket (its write arms the deadline). So a dead line is noticed
  in about 30 s whatever the traffic. A real request, not a WebSocket ping: through the
  relay a ping proves only the relay. A dead line is terminated and redialled at once;
  repeat kills back off, counted until a data frame arrives (`killsSinceLastFrame`).
  `reconnectNow(reason)` drops the socket (or cancels a backoff or auth-retry wait, or
  restarts a handshake) and dials at once; it does nothing for a client disconnected on
  purpose, given up or never connected, and `connected` is false from the terminate on.
  `frameReceived` fires for every data frame, even one that fails to decode, before
  dispatch. The server answers both a bad `playerToken` and an unreachable entity with
  `not_found`; the client tells them apart with a `getTime` probe (`AuthError` vs
  `EntityNotFoundError`). Entity ids are JS numbers, converted at the wire by
  `entityIdToWire`/`entityIdFromWire`. Imports only `rustplus-proto` and `ws`.
  Publishable; no Discord/Electron/FCM.
- **`packages/fcm`** — Google push delivery + Rust+ pairing/registration, on its **own push
  client** (`src/push/`: hand-rolled protobuf codec, GCM check-in, device registration and
  the MCS connection, `mcs-client.ts`); **no third-party push library**, and no protobufjs
  or `Long` (lint forbids both). The service reaches Google only through the `PushDriver`
  seam (`driver/pushDriver.ts`; `createMcsDriver` is the real one). `startListening`
  **settles at once**: it resolves once the connection loop is armed, without waiting for
  Google, and rejects only for unusable stored device ids; connectivity flows through the
  `pushStatusChanged` event (`pushStatus` getter; `stopListening` emits "stopped" itself;
  a generation number drops status from a replaced connection). A same-device
  `startListening` while listening only merges persistent ids; `reconnectNow()` skips
  any backoff wait (never a check-in `Retry-After`). Decoded pushes carry `receivedAt` and, when plausible, `sentAt`.
  Network calls (`net/expo.ts`, `net/companion.ts`) are injectable seams. Emits typed
  events, including `pushHandled` (the id to persist so a restart does not replay it).
  Current pairing pushes carry **no `ip`/`port`**; a payload that fails to decode is
  logged with its `payloadShape` (field names and value shapes, never values). An alarm
  push is `type: "alarm"` in its `body` (which names the server, never the alarm), with its
  `title`/`message` beside `body` in the push's data, in no fixed key order; a push on the
  alarm channel without that type is a plugin's alert, logged and dropped (`ignored`).
  `register()` is first-run setup, in three steps also offered apart (`prepareDevice()`:
  Google and Expo; `testDevice()`: one push login on the new device, `PushDriver.testLogin`;
  `completeRegistration()`: Facepunch); `refresh()` renews the Steam token; `renew()` signs
  in with Steam again on the existing device registration. No Discord/Electron/Rust+ client.
- **`packages/bot-core`** — **the coordinator core and the single bridge** between Discord
  and the Rust server. Owns one `RustPlusClient` per paired server and routes **every**
  server through the companion socket (falling back to a direct address once the client
  reports the auth token refused, `authRejected`; a single refused handshake changes
  nothing), maps high-level operations + config onto client calls and persisted
  state, and fans fcm pairings + client broadcasts into a small set of domain events
  (`BotCoreEventMap`, e.g. `entityChanged`, `entityRefreshed` after a reconnect,
  `authRenewalNeeded` when the operator must sign in with Steam again) the discord adapter
  subscribes to. **Alarm alerts come from the game server connection** (`entityChanged`:
  each firing, named, at that alarm's level, with Pushover); an alarm push (fcm `alarm`)
  names the server but never the alarm, so it is only a backup (`alarms.ts`), shown as
  `alarmPushShown` (it replaced `alarmTriggered`) only while that connection could not
  have alerted the firing: when the server is not **watched**. Watched (`isAlarmWatched`)
  means its client's socket is connected (the live socket, never the 60 s status), the
  re-subscription pass since that socket opened has finished, and at least one of its paired
  alarms answered `getEntityInfo` on it (the server broadcasts only after one). A push for
  no paired server is shown at Normal level. A push is hidden only if its server was
  already watched when it was sent, by a 30 s margin (`ALARM_FRAME_WINDOW_MS`: the PC clock
  is not synced with Google's), since an alarm that fired while the line was down lost its
  broadcast, and its push can arrive after the line is back. A late push (sent over 2 min
  before it arrived) is shown, silent, unless a watched interval of the server's in-memory
  frame record began 30 s or more before it was sent and has a frame within 30 s after; a
  fresh push is shown at once, at the loudest level among the server's alarms, unless the
  server is watched and its current watched stretch began 30 s or more before
  `min(sentAt ?? receivedAt, receivedAt)`; then it is held until the next frame (hidden:
  on its one ordered stream the server broadcasts before it pushes, so no matching is
  needed), a drop (shown) or 60 s (shown). A watched stretch (a frame-record interval)
  starts when the re-subscription pass completes with an alarm live; an alarm within 30 s
  after a re-watch can be posted twice, accepted as fail safe. bot-core sends the
  Pushover for a shown fresh push. **Alarm watch notices** (`alarmWatch`): an **alarm
  server** (one with a paired alarm) going `offline`, start-up included, or coming back,
  and a wake while one exists, each emit one notice (its `serverStatusChanged` carries
  `alarmServer`, and the adapter writes no plain line for it; servers without alarms keep
  the plain lines). Every line is true when posted and never edited, worded from the push
  connection's state when it is built. The ⚠️ offline line is **owed** (in memory, one per
  outage: pairing a first alarm on a server already offline owes none) until a post is
  recorded (`recordAlarmWatchPosted`), the server is back or removed, a pinging push
  "offline" notice names it, or bot-core stops or resets; `getDueAlarmWatchNotices()` builds
  each owed line from the state at the call (only while its server is still offline). Per
  offline alarm server one in-memory flag says a line already told that no alarm alert can
  reach Discord (set by `recordAlarmWatchPosted` or a recorded push "offline" notice,
  cleared by a "back"). A
  push "offline" notice names the unflagged offline alarm servers (past the 15-minute
  limit; its `ping` is true only when no such pinging line went out in the last 15
  minutes, in memory, so a push connection flapping while a server stays offline pings
  the admins once, not every cycle) and a push "back" notice the flagged ones. It re-subscribes its entities itself on every reconnect (re-arming
  auto-revert timers); a pass still running when a new socket opens starts over, since the
  server broadcasts an entity only on the socket that asked for it. A dropped server is `reconnecting` for a 60 s grace before it is
  `offline`. **Start-up counts as a fresh drop**: a server bot-core begins connecting (at
  start-up, or a new pairing) is `reconnecting` with the same grace and `connectingSince`,
  so one that connects in time shows no red and writes no line, and one that does not goes
  `offline` once ("since Conduit started at 09:14", or for a server paired mid-session,
  `connectingAfterPairing`, "since it was paired at 14:32"); there is no start-up "online" line; after the client dropped a silent line it stays `reconnecting` until the new
  socket's first frame (an open socket proves nothing then; with no entity to re-request it
  asks the time, so a server that is back has something to answer at once), so a server
  that accepts the socket and never answers goes offline once instead of flapping. On wake
  from sleep (`resumeFromSleep`, synchronous) it reconnects every server's client at once
  (`reconnectNow("resume")`) and the push listener (`fcm.reconnectNow()`, only while it
  holds the listener armed), each guarded so one failure costs nothing else, restarts each
  pending grace from the wake, then emits `systemResumed`; a grace timer that fires long
  after it was due by the wall clock (the PC slept through it) restarts instead of going
  offline, so the order of events at wake does not matter. A wake only reconnects what is
  live and creates nothing, so it is safe at any moment: `stop()` tells every client to
  disconnect and forgets them all before it waits for any close, and a client disconnected
  on purpose ignores `reconnectNow`. A `stop()` also bumps a stop epoch: a `connectServer`
  or the reconnect after a credential write that was in flight builds no client after it
  (`StateError`). Imports only `rustplus-client` + `fcm` — **NO Discord, NO Electron**.
  Re-exports the domain types adapters render so `discord` consumes a single
  dependency surface. Persistence is via the injectable `StateStore` interface
  (in-memory impl ships here for tests). **bot-core owns the push listener**: the runtime
  arms it only through `startPushListener()`, the wizard's `beginPairing()` arms it only if
  it is not armed yet, and once armed only `stop()` or `reset()` disarms it; nothing outside
  bot-core calls `fcm.startListening`/`stopListening`. Opens (an arm, or the re-open on a
  new device) share one slot that a stop waits for, and an arm that arrives during a stop
  waits for the stop. A failed re-open (fcm rejects only unusable device ids, and then
  leaves the old device's connection running) keeps the listener owned but not open, and the next
  `startPushListener()`/`beginPairing()` opens it again (no retry timer). **Push health
  lives in bot-core** (`push-health.ts`; `getPushHealth()`, `pushHealthChanged`), mapped
  from fcm's `pushStatusChanged` with the same 60 s grace as a server: `connecting` (amber)
  for 60 s after a drop or an arm, then `unreachable` or `googleErrors` (red) by the last
  failure; a login counts as `listening` only once it has held 10 s; three credential
  rejections in a row are `rejected` (red, `needsAction.cause`: `steam`, `google`, `ourBug`)
  or `recovering` (amber); `stopped` when not armed. `since` is when the drop was detected.
  The tray, the panels and `#conduit-log` all read this one status; nothing downstream
  keeps its own copy. bot-core also decides the `#conduit-log` push notices
  (`getDuePushNotice()`, `pushNoticeDue`: an offline/back pair at most once per 15 min, a
  rejected notice and its recovered line); the adapter records each post with
  `recordPushNoticePosted` only after it went out, persisted in `AppConfig.pushRecovery` so
  a restart closes a dangling one. **Recovery**: rejected device credentials are fixed only
  by a new device registration, so after a 10-minute dwell with no good login, at most once
  per 24 h (persisted, and written before any network call, since a swap cannot be undone
  and loses the pushes Google still holds for the old device), unless the Steam token is
  known bad, another credential job runs or the wizard holds the listener, bot-core
  prepares a device with Google and Expo, tests its login (a new device rejected too stops
  there, nothing sent to Facepunch), registers it with Facepunch on the stored Steam token,
  saves the bundle in one write on the credential queue (clearing the handled push ids only
  when `androidId`/`securityToken` changed) and restarts the listener on it
  (`pushRecovered`). A failure leaves the stored credentials unchanged and asks for action.
  `recoverPush(opts)` runs the same flow by hand (the tray's "Retry push notifications
  now", or "Sign in with Steam again" while the fix is a Steam sign-in), reusing a device a
  failed run kept in this rejection (dropped when it ends); its
  `onSteamLogin` returns the Steam window's token straight to the registration, after the
  account check. **bot-core is the
  single writer of the stored credentials**: refresh, renewal, the wizard's first
  registration (`registerCredentials`), the Discord bot token save (`saveDiscordBotToken`)
  and the reset all go through one **credential queue**. Each job runs through
  `runCredentialJob`, counted from start to end (`credentialJobRunning`, its Steam window
  and network steps included); it does those steps (the Steam window, Facepunch, Google)
  first, off the queue, then on the queue re-reads the stored bundle and writes only the
  fields it produced (a refresh whose starting token was replaced meanwhile is dropped), so
  the queue is never held while a person signs in. A job that started before a `reset()` is
  refused its write with a `StateError` (a reset epoch). A write that changes the device
  also clears the handled push ids (`StateStore.clearPersistentIds`, right after the
  credentials are saved): an id belongs to the device that received it. After a write, off the queue,
  game servers reconnect only when the Steam token changed or had been refused, an armed
  listener is re-opened when the device changed, and then `credentialsChanged`
  (`{ steamTokenChanged, deviceChanged }`, no secrets) is emitted; a throwing listener is
  logged, never fails the job. fcm's own `credentialsRefreshed` is not persisted by anyone.
  Switch groups (`PairedServer.switchGroups`:
  `{ id, name, entityIds }`, a switch in at most one) are kept here with typed operations
  (`createSwitchGroup`, `renameSwitchGroup`, `setSwitchGroupMembers`, `deleteSwitchGroup`);
  removing a device takes it out of its group, and an emptied group is deleted.
  It holds **several servers**, and a pairing never removes one: `removeServer` (the
  operator's word, from Discord) drops its client, timers and devices and emits
  `serverRemoved` with a snapshot; `serverPaired` says whether the server was already held
  (`{ repaired }`). Replacing the old server on a new pairing, or expiring one that has gone
  quiet, would silently stop alarms someone still relies on: a group that moves servers
  keeps both for a day or two, undecided whether to defend the old base, so removal is only
  ever the operator's act. Devices the server says no longer exist are removed by the **device
  check**, at two moments only: after a re-pair (`deviceCheckPending`), or at a connect that
  sees the server's wipe date (`wipeTime`) changed. It runs after each re-subscription pass,
  never removes on a plain reconnect (a device lost in a raid also answers not found), skips
  cameras, stores a new wipe date only once a check completed, and ends in one
  `devicesCleared` (each `entityRemoved` carries the `cause`).
- **`packages/discord`** — Tier 1, the primary user surface. The complete discord.js
  interaction model: the persistent **Conduit Panel**, buttons, native channel/role selects,
  modals, two bootstrap slash commands, per-click role-based permission checks, and the
  switch **state-lock** machine. While no admin or user role is chosen, it adopts the
  server's roles named "Conduit Admin" and "Conduit" (`adoptNamedRoles` in `permissions.ts`;
  never an integration role) when it is ready and when the Setup hub opens. Each server's Conduit Panel is a fixed group of **Components
  V2** messages, one per device type (Server, Switches, Alarms, Storage, Cameras; a type only
  once the server has such a device), laid out by the pure `layoutServer` (`panels.ts`), which
  counts components and characters against Discord's limits (40 / 4,000), trims, and pages
  ("Switches 1/2"). Every device is one row with one grey button; each type message ends with a
  "Manage a …" select that opens that device's settings ephemerally. A switch group is
  one Switches row of the same cost (its grouped switches have no row of their own): its state
  is aggregated from its members' locks (`switchGroupState`, confirmed values only), its button
  actuates each member through its own lock in turn, and its ephemeral panel (chosen in
  "Manage a switch…") shows each member and stays live while its token lasts. The group is posted once
  and then only edited, through the `EditPipeline` (`edit-pipeline.ts`: skip-identical,
  debounce; on 30046 the adapter rebuilds every panel, at most once an hour, else the panel
  backs off); it is reposted, in order, only when the layout needs a message it
  has no id for (a new type or page), and a type's message is deleted when its last device
  goes. Its message ids persist on `PairedServer.panelMessageIds`. Every operation that posts,
  deletes or reposts panels runs through one `PanelQueue` per control channel
  (`panel-queue.ts`); only Discord's 10008 Unknown Message counts as a panel being gone, and
  `reconstructPanels` migrates old per-device panels and sweeps untracked Conduit panels from
  the channel. Push status: the Server message carries one `-#` ⚠️ line while push is red
  (`pushPanelLine`, read from bot-core's `getPushHealth()` at render time, kept at every fit
  level and counted in the limits), the Setup hub and the zero-servers status line show it
  (`pushStatusText`), and an alarm reads "state unknown" while its server is not connected.
  The panels of a server that is not connected are redrawn at each gateway ready after a
  drop, and on the 60 s status tick when one of their edits failed (the pipeline skips an
  unchanged payload, so this is free when nothing was lost); connected servers get no extra
  edits. Due notices are posted by one flush on one chain (`flushNotices`): the ⚠️ lines
  bot-core still owes first (`getDueAlarmWatchNotices`, read inside the chain task, so two
  triggers post a line once), then bot-core's push notices, one at a time, stopping at the
  first failed post so a push notice never overtakes a ⚠️ line. It runs on the ⚠️
  `alarmWatch`, `pushNoticeDue`, every `ShardReady`/`ShardResume` and the 60 s status tick
  (no timer of its own); ⚠️ lines need only a client, push notices also a connected gateway.
  `sendText` reports whether a line went out, and a notice is recorded with bot-core only
  once posted (a closing line goes where its opener went; a rejected notice whose fix is
  the Steam sign-in already asked for folds into that notice). Alarm lines (`audit-log.ts`
  builders): a shown alarm push at bot-core's level (`alarmMentionPrefix`, no Pushover of
  its own), late ones silent; an alarm server's ⚠️ offline line pings the admin roles
  (logging channel, else the control channel, as the Steam sign-in notice) and is reported
  with `recordAlarmWatchPosted` once posted; one that failed stays owed and goes out at the
  next ready or tick while the server is still offline (what is due is asked again before
  each post, so one whose server came back meanwhile is not posted), stamped with the time it is posted
  ("offline since" keeps the outage's start), worded from push as it is then, and still
  pinging. A known, accepted gap: after a network outage Discord often reconnects a few
  seconds before the game server, so a late ⚠️ line can post (and ping) just before the ✅
  back line. The ✅ back line is silent; ⚠️ and ✅ lines run on the push notices' one chain,
  so a push notice read after them sees the flag. Push notices naming alarm servers: "offline" pings
  the admin roles when its `ping` says so (else the same line, silent), "back" is silent.
  Every other line (✅, 💤, plain 🔴/🟢, and every alarm firing line) is posted once: a
  failed one is dropped, not retried. **Discord health** (`health.ts`,
  `DiscordHealth`, `onHealthChanged`, a required option, so a host that does not wire it
  does not build): the adapter is the one source of the tray's Discord row, reported only
  when it changes: the gateway (`connecting` until its first ready, `reconnecting`, amber,
  for `DISCORD_GATEWAY_GRACE_MS` (60 s) after a drop, then `unreachable`, red; `closed`,
  red, when Discord closed it with a code discord.js does not reconnect after, its
  `ShardDisconnect`: 4004 says to set the bot up again, 4014 to turn the intent on), the
  configured control and logging channels refusing posts (50013, 50001, 10003, or resolved
  but not a text channel; per channel, until a write to that channel succeeds; a channel no
  longer configured does not count), a passing send failure (until any write succeeds or
  the next gateway ready; a channel discord.js resolves to nothing, as it does while the
  channel's server is not loaded yet, counts as one), and panel edits paused by a 30046 (from the edit pipeline, until the
  pause ends; a rebuild is only logged). Successes and failures of every post, panel write,
  channel fetch and the Steam notice fold feed it, told outside the send's `try`, and a
  throwing hook is logged, so a posted line never reads as unposted. The 💤 line waits
  for the next `ShardReady`/`ShardResume` after the wake (or `ASLEEP_LINE_WAIT_MS` with
  the gateway still connected), and late alarm push lines arriving meanwhile post after it.
  Several servers: a pairing never removes one. A server is removed only from its Server
  message's ⚙ Settings → **Remove this server** (admin-only, with the Setup hub's
  Administrator bypass, confirmed ephemerally); on `serverRemoved` its panels are deleted in
  the panel queue (others are not reposted) and one line is written. A new server's
  "paired" `#conduit-log` line, while others are held, names them (the first few) and points
  there; a re-pair's or a first server's line is the plain one. Server names appear on the device-type headings and the
  per-device `#conduit-log` lines only while two or more servers are held; with one, nothing
  changes. Allowed to import `discord.js`; **never reaches past `bot-core`**.
- **`apps/desktop`** — Electron shell (the shipped `.exe`). At runtime a **headless
  coordinator** in the tray; the only visible surfaces are the one-time bootstrap wizard,
  the read-only tray status window, and the Steam login `BrowserWindow`.

## Desktop app: thin Electron glue over electron-free logic

`apps/desktop/src/main.ts` is **intentionally thin Electron glue** (windows, tray, IPC,
`safeStorage`, `app.getPath`). Run from source, `runApp()` first applies a test instance's
data folder (`CONDUIT_DATA_DIR`, see `data-dir.ts` below), before the single-instance lock
and with no `await` before it, and shows an error box and quits when the variable cannot be
used. All real logic lives in **electron-free modules** that unit-test without an Electron
binary:

- **`Coordinator`** (`coordinator.ts`) — the headless runtime that composes `StateStore` +
  `BotCore` + `DiscordAdapter`, owns the lifecycle (`start()` has bot-core arm the push
  listener, connects paired servers and starts the adapter, but only when setup is complete
  (`isBootstrapped()`), else it stays idle for the wizard; `bringOnline` runs once at a
  time and is a no-op once online, on one queue with `stop()` and `resetAll()`; a quit uses
  `stopForQuit()`, which waits for that queue only for a short grace), schedules the
  credential-refresh check (bot-core saves the result; the coordinator never writes
  credentials, and clears its Steam row after a successful refresh or renewal, or on
  bot-core's `credentialsChanged` with a new Steam token), mirrors the start-on-login preference into the OS (at startup,
  on bot-core's `startOnLoginChanged`, and on reset — through the injected
  `applyStartOnLogin` seam, with `approve: true` only on `startOnLoginChanged`, so the
  re-apply at startup and on reset keeps a Task Manager "Disabled"; the tray's checkbox sets
  it with `setStartOnLogin(enabled)`, the new value, never a toggle, and the snapshot's
  `startOnLogin` is the stored preference, undefined while `startFailed`), tracks per-source health for the tray snapshot (game servers
  and push read from bot-core alone: `getServerStatus`, `getPushHealth`; the Discord row is
  the running adapter's `DiscordHealth`, level and caption as given, through the
  `onHealthChanged` the coordinator hands each adapter it creates (`createDiscordAdapter`'s
  second argument; a report from an adapter it has let go of is dropped, and one made during
  `start()` survives it), with only what the adapter cannot know added (a failed start's
  "can't reach Discord · retrying", "Discord refused the bot token · set up the bot again",
  "not running"; a stop or reset clears it); it keeps no copy of send errors; the overall
  caption and the tray tooltip name the worst row; a rejected push offers its fix as
  `pushAction`, which `recoverPush()` runs), retries a Discord start that failed (5 s,
  doubling, capped at 5 min, ±30%; not for a refused token), surfaces
  bot-core's `authRenewalNeeded` as a "Steam sign-in" row plus `renewSteamSignIn()`, and
  follows the PC's sleep (`onSuspend` records when, on its injected clock; `onResume` has
  bot-core reconnect every server and the push listener). `onResume` acts at once and is
  **not** a turn on the lifecycle queue: a `bringOnline` in flight may be waiting on a
  socket the sleep killed, and the wake is what restarts it; it is safe beside the queue
  because bot-core's wake only reconnects what is live. `main.ts` only forwards Electron's
  `powerMonitor` `suspend`/`resume` to those two (`relaySleep`), wired before the
  coordinator starts.
  A `start()` whose saved data cannot be loaded (bot-core's start rejects with the store's
  error) does not throw: the coordinator logs it at `error`, starts nothing (no refresh
  scheduler, no start-on-login reflect, nothing online) and is `startFailed`. Its
  `snapshot()` is then one red "Saved data" row naming the cause and the fix, in place of
  every other row and without asking bot-core; `renewSteamSignIn()`, `recoverPush()` and
  `setStartOnLogin()` reject with `StartFailedError` before anything opens, `bringOnline` and `onResume` do
  nothing, and `isBootstrapped()` is false. The way out is `resetAll()`: it deletes the
  files that could not be read (the operator's confirmed act), then starts bot-core on the
  empty store and wires its events, so the wizard has a runtime to set up.
  Imports no electron/discord.js/fcm IO directly beyond the workspace packages; all deps
  are injected.
- **`start-failure.ts`** — what a failed start shows and says: the cause, from the name
  and `reason` of what bot-core's start threw (`startFailureCause`); the "Saved data" row;
  which window a launch opens (`launchSurface`: while the saved data is unread the status
  window, never the wizard, which would save over the unread files; nothing on a `--hidden`
  launch, where the red tray icon is all there is); the reset dialog's copy (no bot runs
  then, so the panels stay until the next setup's adapter sweeps them from its control
  channel); and the error box for anything else thrown from `init()` or `start()`, after
  which `runApp` quits. A Conduit process never runs without its tray icon: it would hold
  the single-instance lock, unseen, and a second launch would do nothing.
- **`wizard-machine.ts`** — pure reducer for the bootstrap wizard (Create bot → Enable
  intents → Invite bot → Connect Steam → Pair server → Finish). The pair step's caption
  follows bot-core's push health (`pairCaption`: connecting to Google's push service until
  listening); `beginPairing` resolving `{ paired: false }` after 5 minutes offers Try again,
  and a rejection sends the user back to the Steam step.
- **`pairing-wait.ts`** — `PairingWait`, the pair step's wait on bot-core: one wait at a
  time, each answering only for itself (one a reset ended changes nothing when it settles
  later), and a timed-out wait still listens, so a pairing that arrives late moves the
  wizard on.
- **`discord-probe.ts`** — the wizard's Discord REST calls (`/applications/@me` checks
  the bot token and yields the Application ID, bot user id and intent flags;
  `/users/@me/guilds` finds the invited server and the bot's permissions there;
  `ensureConduitChannels` lists and creates the private Conduit category with `#conduit`
  and `#conduit-log`, reusing existing ones), with an injectable `fetch`, boundary
  validation and typed errors (a 403 is `DiscordForbiddenError`).
- **`steam-sign-in.ts`** — the typed Steam sign-in failure (cancelled, refused, flow
  changed, registration failed, unreachable, wrong account) and its user-facing copy, for
  the wizard and for "Sign in with Steam again" from the tray; and
  `refuseWrongSteamAccount`, which refuses a renewal signed in with another Steam account
  than the paired servers' `playerId` before its token reaches fcm (no servers: no check;
  no Steam id in the redirect: the check is skipped and logged).
- **`refresh-scheduler.ts`** (also asks bot-core whether a renewal is needed after each
  check, and wakes at each of bot-core's sign-in reminder milestones as well as hourly),
  **`state-store.ts`** (`PersistentStateStore`: plain JSON files; credentials, player
  tokens and Pushover keys encrypted; only a missing file means nothing is saved: a
  `credentials.bin` that cannot be opened or decrypted, or a `state.json` that cannot be
  opened or is not valid JSON, fails `load()` with `CredentialsUnreadableError` or
  `StateFileUnreadableError`, both files stay as they are, and every write is refused
  until `clear()`, since a save from the empty document would overwrite them; every write
  shows in memory at once, and one whose save fails is rolled back in memory, as far as the
  files went, unless another write landed while it was pending, which then saves it: the
  `StateStore` contract; the box's availability is asked at load and at each save, never
  awaited before a write applies, so every write still shows in memory at once; a load
  whose decrypt reports a rotated key encrypts `credentials.bin` again, best-effort),
  **`secret-box.ts`** (the `SecretBox` encryption seam +
  `FakeSecretBox`), **`panel-store-bridge.ts`** (`BotCorePanelStore`: persists Discord panel
  message ids through bot-core), **`diagnostics.ts`** (the secret-free "Copy diagnostics"
  blob, with push health, the last failure kind, last connect time and port that
  `PushStatusMemory` keeps from fcm's statuses).
- **`pushover.ts`** — the concrete `PushoverNotifier` injected into `BotCore`: one
  form-encoded POST with an injectable `fetch` seam (mirrors fcm's `net/` pattern); throws
  `PushoverError`.
- **`logger.ts`** — pino logger writing to `<dataDir>/logs/conduit.log` plus an in-memory
  `LogRing` for the diagnostics tail. Its `redact.paths` safety net is **derived** from
  `@conduit/fcm`'s `SENSITIVE_KEYS`, never hand-listed.
- **`constants.ts`** — app name, the Facepunch login host allow-list, fixed window sizes.
- **`data-dir.ts`** — the data folder override for a test instance.
  `dataDirOverride(env, isPackaged, pathApi)` reads `CONDUIT_DATA_DIR` only when run from
  source (the packaged app ignores it, whatever it holds) and accepts only a full path,
  returned normalised: a relative one, Windows' `C:folder` and driveless `\folder`, and a
  value of only spaces are `invalid`. `prepareDataDir(host)` creates the folder and then
  points Electron's `userData` at it (the single-instance lock follows `userData`, and
  Electron refuses a missing folder); it is synchronous because `userData` must be set
  before Electron is ready. It **fails closed**: an invalid value, or a folder that cannot
  be created, is `refused` with the error box's copy, and Conduit never falls back to the
  normal folder. While overridden, the coordinator gets `leaveStartOnLoginAlone` (a log
  line only) in place of the real `applyStartOnLogin`, since the login item is one entry
  per Windows account, and the tray menu hides its Start on login checkbox; the tray tooltip reads "Conduit (test)" (`instanceName`), start-up
  logs one line, and the diagnostics carry a flag, never the folder's path.
- **`conduit-mark.ts`** — the Conduit mark rasterized in code (a port of
  `assets/icon/render.mjs`, the generator of the shipped icon files; keep their geometry in
  step) for the status-colored tray icon. **`asset-paths.ts`** — where the shipped icon files
  (window icon, Discord bot avatar) sit in `dist/assets/icon/`; the build copies them there.
- The renderer↔main boundary is the **typed IPC contract** in `ipc-contract.ts`.

Besides `main.ts`, the modules that import `electron` are deliberately thin glue:

- **`windows/app-windows.ts`** — factories for the two renderer windows (bootstrap wizard,
  tray status), which share one HTML bundle + preload and differ by URL hash.
- **`windows/steam-window.ts`** — the isolated Steam login `BrowserWindow` (no Conduit
  preload, in-memory session partition). It opens Facepunch's login with the
  `returnUrl=/app?returnUrl=rust-plus://rust-auth-session` chain, sends a Linux User-Agent
  on the `/app` step only (Facepunch blocks Windows there), and captures the token and the
  `steamId` (which account signed in) from the `rust-plus://` redirect. Its pure helpers (`parseAuthRedirect`, `judgeFacepunchResponse`,
  `isAppStep`, `loginFailedReason`, `withAppStepHeaders`, `appStepUserAgent`,
  `redirectTargetForLog`) are unit-tested in `steam-window.test.ts`.
- **`windows/tray.ts`** — the tray icon (the Conduit mark, its ring and bar in the worst
  current status's color on the navy tile, drawn at 16 and 32px by `conduit-mark.ts`), its
  tooltip (the snapshot's overall caption) and its menu (Status…, Sign in with Steam
  again…, greyed out while the saved data could not be loaded, Retry push notifications now
  while push is rejected, the Start on login checkbox, Quit; built by the pure
  `trayMenuTemplate`). The menu is built at each right-click (`popUpContextMenu`), never
  set once, so a tick Electron flipped on a failed save does not survive, and Task Manager is
  read afresh. The checkbox is ticked while the stored preference is on and Windows has not
  disabled the entry in Task Manager (`shownStartOnLogin`), and is hidden while the saved
  data could not be loaded and on a test instance (`CONDUIT_DATA_DIR`). "Retry push notifications now" runs push recovery,
  and so does "Sign in with Steam again" while push is rejected for want of a Steam
  sign-in; otherwise it renews the Steam sign-in (`steamSlotRun` in `steam-sign-in.ts`),
  all through `main.ts`'s one single-flight slot.
- **`preload.mts`** — the `contextBridge` exposing the typed `window.conduit` bridge. It must
  stay `.mts` (emitted as `.mjs`): Electron picks ESM vs CJS for a preload by extension
  alone.
- **`safe-storage-box.ts`** — `SafeStorageSecretBox`, the only module that calls
  `safeStorage` (DPAPI on Windows), through the async API (`isAsyncEncryptionAvailable`/
  `encryptStringAsync`/`decryptStringAsync`; lint refuses the deprecated synchronous
  methods), used only after app ready; the production `SecretBox`.
- **`start-on-login.ts`** — guarded wrapper around `app.setLoginItemSettings`; `main.ts`
  injects it into the `Coordinator` as its `applyStartOnLogin` seam. The pure
  `loginItemOptions()` builds the same `path`/`args` for setting and reading the item
  (run from source it must name the app directory, or the item launches bare Electron; run
  from the portable exe it must name that exe, `PORTABLE_EXECUTABLE_FILE`, not the temporary
  copy the wrapper unpacks and deletes), and `--hidden` (`isHiddenLaunch`) starts straight
  into the tray. Windows' second switch, Task Manager's Startup apps Enabled/Disabled, is the
  user's: `applyStartOnLogin(enabled, { approve })` always passes Electron's `enabled`
  (which defaults to true and would re-enable the entry), keeping what Windows has unless
  `approve`; `startOnLoginDisabledInWindows()` reads it for the tray's tick (pure helpers
  `isDisabledInWindows`, `approvalToWrite`).

**`renderer/`** holds both windows' HTML, CSS and `app.js` (plain ESM JS, copied verbatim into
the build), plus `view.ts`, which `tsc` compiles to the `view.js` that `app.js` imports. What
changes with a snapshot (every caption, label and "is this shown" rule) is decided in `view.ts`,
typed, DOM-free and tested in `view.test.ts` (which also runs `app.js` on a small fake page);
`app.js` only looks elements up, wires events and applies the result. The renderer has no Node
or Electron access and talks only to `window.conduit`, so `view.ts` imports types only.

ESM throughout: package is `"type": "module"`, `tsc` emits ESM, Electron 28+ runs the ESM
main entry directly. Note `.js` extensions on relative imports (NodeNext resolution).

## Conventions

- Every package's logic is built around **injectable seams** (client factories, drivers,
  `fetch` functions, loggers, time sources) so tests run with fakes and no real IO. When
  adding functionality, follow this — take dependencies via constructor options.
- **Respect the layer boundaries.** Never add a cross-tier import: the allowed import set
  per package is the chain in the Architecture section (e.g. `rustplus-client` imports only
  `rustplus-proto` + `ws`; `bot-core` never imports `discord` or electron; `discord` never
  reaches past `bot-core`). `pnpm lint` enforces this and fails on a violation.
- **Throw typed errors, never bare `Error`, in domain logic.** Each package exposes a base
  error class (`RustPlusError` in `rustplus-client/errors.ts`, `FcmError` in
  `fcm/errors.ts`, `BotCoreError` in `bot-core/errors.ts`) with discriminated subclasses
  (e.g. `AuthError`, `RateLimitError`, `ConnectionError`, `ProtocolError`, `StateError`,
  `ValidationError`).
  Subclasses carry a stable `name` and accept `{ cause }` for chaining. The discord adapter
  converts any thrown error to user-facing copy via `friendlyError(err)` (matches on
  `err.name`) and never leaks stack traces to end users.
- **Acknowledge every Discord interaction exactly once, and report failures ack-safely.**
  A handler that can fail after acknowledging must report through the adapter's
  `replyFailure` (components), never a bare second `reply`; the failure send itself is
  guarded and logged, not thrown. Modal submits follow one shape (`handleModalSubmit`):
  validate and answer bad input at once, then `deferReply` **before** any bot-core or
  Discord REST work (Discord drops an interaction not acknowledged within 3 seconds),
  then `editReply` the outcome; a failure edits the pending reply, or follows up if the
  outcome was already shown. Routing switches end in a `default` that acknowledges, since
  a parseable custom ID can name a domain/action this build does not handle (stale panels).
- **Never present unconfirmed device state.** The switch state-lock only ever holds what
  the server reported (`seed`/`confirm`); a switch it has not heard about is _unknown_
  (`value: undefined`, rendered "Unknown"), and a timeout or failed actuation restores the
  prior confirmed value rather than the requested one.
- **Validate at the trust boundary; trust typed data past it.** All external input — FCM
  push payloads, WebSocket frames, Discord interactions, custom IDs — is validated or
  narrowed in its boundary module and **fails closed**: malformed input throws a typed error
  that the listener catches (so the connection survives, e.g. `fcm/decode.ts`'s
  `reqStr`/`reqEntityId` → `PairingError`), or returns `undefined` to be ignored (e.g.
  `discord/customId.ts#parseCustomId`). Narrow Discord interactions with the `isButton()` /
  `isModalSubmit()` type guards before dispatch. No schema library — hand-rolled guards
  scoped to the decode layer; code past the boundary relies on the typed shape.
- Logger is a minimal structural interface (`debug/info/warn/error`), defaulting to a no-op;
  the host app injects the real logger. **Never log secrets and never use `console.*` in
  source** — route objects through `redact()` (`fcm/redact.ts`) at the call site to mask
  sensitive keys (`token`, `secret`, `playerToken`, `steamAuthToken`, `expoPushToken`,
  `fcm`, `gcm`, …); the desktop logger adds a pino `redact.paths` net as defense-in-depth.
  The key list has **one source of truth**: `SENSITIVE_KEYS` in `fcm/redact.ts`. `redact()`,
  the pino paths (`desktop/logger.ts`), and the diagnostics scrubber
  (`desktop/diagnostics.ts`) all derive from it — add a new secret's key there, never in a
  second list. Log successes as well as failures: lifecycle events (connect with its route,
  disconnect, reconnect attempt, re-subscription count, pairings, handled interactions and
  their outcome) at `info`, per-broadcast detail at `debug`, with ids, never values a user
  typed.
- **A line that repeats on every retry is logged once per outage for each distinct cause**,
  at its normal level, and its repeats at `debug` (which the app does not write), so one
  unreachable server cannot push everything else out of the log. bot-core's `logInOutage`
  does this; a new line on the retry path goes through it. An outage ends at bot-core's
  `markConnected`, never when the socket opens, or a server that accepts the connection and
  never answers would start a new one on every cycle. Two failures are logged every time: a
  device not found on a re-subscribe (`EntityNotFoundError`) and a refused auth token. An
  expected connection failure is logged by name, message and code, without its stack: pass a
  caught error that may be one as `err: errorForLog(err)` (bot-core's `log-error.ts`), which
  returns anything unexpected unchanged, stack and all. Where the caller itself knows a
  failure is expected, `failureForLog` gives the same format.
- Persisted shapes (`bot-core/types.ts`) must stay JSON-serializable — no class instances,
  no `Long`, no protobuf — so any `StateStore` backend round-trips them losslessly. Entity
  ids are 64-bit on the server but stored as JS numbers (exact up to 2^53); the boundaries
  (`rustplus-client` mappers, fcm's `reqEntityId`) reject anything a number cannot hold.
- **Tests**: vitest, one project per package; tests are co-located as `*.test.ts`, and a package's behavior
  is exercised through its `index.test.ts` against the public surface. The core
  orchestrators additionally have focused suites named after their module
  (`bot-core.test.ts`, `client.test.ts`, `adapter.test.ts`, `state-lock.test.ts`) — put
  precise edge-case and regression tests there. Inject **hand-rolled
  fakes** via constructor seams (no mocking library) — fakes that emit are tiny
  `EventEmitter` subclasses; the Electron seam is `apps/desktop/test/electron-stub.ts`. Use
  **fixture factories** with overrides (`makeServer(id)`, `baseInput(overrides)`). Make time
  **deterministic** with `vi.useFakeTimers()` + `advanceTimersByTime` or an injected
  `TimerProvider` for timeouts/backoff/reconnect — never real sleeps. Assert events by
  subscribing with `.on()` and checking the handler fired, not by spying on emitter
  internals.
- **Don't cite issue or PR numbers in code, tests or config; explain the reason inline.**
  Write why in a sentence (e.g. "Discord caps edits to messages older than an hour"), not a
  `#<n>` reference, and give test names no number suffix; the commit or PR is where the link
  belongs. Another project's reference is spelled out as `owner/repo#<n>` or a full URL. CI's
  "No issue or PR numbers in tracked files" step (`ci.yml`) fails on a reference.
- **Take a dependency version only once it has been published for at least seven days.**
  This holds whether Dependabot or a person brings it in: a hijacked or mistaken release is
  usually caught within days, and a poisoned build dependency would reach the shipped `.exe`.
  For npm packages pnpm enforces it (`minimumReleaseAge` in `pnpm-workspace.yaml`): an install
  refuses a younger release, direct or transitive, both when it resolves a version and when
  the version is already in `pnpm-lock.yaml`, so CI's frozen install fails on one too.
  Dependabot's `cooldown` in `.github/dependabot.yml` holds its version updates (npm and
  GitHub Actions) for the same seven days. pnpm does not check GitHub Actions, or its own
  version in `packageManager`. For those, check the publish date by hand: for an action, its
  release's date on GitHub
  (`gh api repos/<owner>/<repo>/releases/tags/<tag> --jq .published_at`); for pnpm,
  `pnpm view pnpm time`. The exception: a security fix may be taken younger when its change has
  been read, and the pull request that takes it says so and says what was read. pnpm refuses
  it until its exact version (`<package>@<version>`; the bare name would exempt every later
  release too) is listed under `minimumReleaseAgeExclude` in `pnpm-workspace.yaml`; remove the
  entry once the release is seven days old. At a terminal pnpm offers to add the entry itself:
  say no unless this exception applies. That goes for a security update Dependabot opens too.
  Going by Dependabot's source code (no such run has been seen here), it applies no waiting
  period to those, so when the release is younger than seven days CI's install fails until
  whoever merges it has read the change, added the entry and written that in the pull request.
- **Judge a dependency update by what it does here, not by its label or its age alone.** How
  urgent a security alert is depends on whether the flaw can be reached in Conduit (is the
  package in the shipped app or only in the build, and does the vulnerable call ever get
  untrusted input), not on its severity label. That decides whether the fix is taken now,
  under the exception above, or after the seven days; dismissing an alert stays the owner's
  decision. Before picking a version by hand (a security fix, an override, a lockfile
  refresh), read the release notes of every later release, and never take a version that a
  later one corrects: an alert's "first patched version" may itself have been fixed since. A
  new major version gets a packaging run before it merges, whatever its age
  (`pnpm --filter @conduit/desktop dist`, or the CI workflow started by hand on the branch):
  CI builds the `.exe` only on a release tag or a manual run, so a major that breaks
  packaging would otherwise be found at release time.
- TypeScript `strict` is on across the workspace (`tsconfig.base.json`); packages use
  project references (`composite: true`, build with `tsc -b`).
- Prettier: 100 col, 2-space, double quotes, semicolons, trailing commas, LF line endings
  (`.gitattributes` checks every text file out as LF on all platforms, so
  `prettier --check .` is meaningful on Windows too). eslint is pragmatic
  (`no-explicit-any` off, unused vars warn with `^_` ignore).
