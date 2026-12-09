# Protocol notes

For contributors. Conduit depends on three services it does not control, none of which
documents how it behaves: Google's push service, Facepunch's Rust+ companion service and the
Rust game server. This page records what they were **seen to do** from a real install, so the
reasons behind some of the code's choices outlive the work that found them. It is a dated
record, not a specification: any of it may have changed since.

## The live check

Between 1 and 7 December 2026, Conduit was run against one self-hosted Rust server, with one
Steam account and a phone running the Rust+ app on the same account. For the first three days
every push frame, check-in reply and connection event was captured; the rest comes from
Conduit's own log. Comments and tests that say "seen live" or "the live check" mean these
runs. The raw captures held secrets and were deleted; the sanitised push payloads live on as
the fixtures at the top of `packages/fcm/src/index.test.ts`.

Unless a line says otherwise, it was seen more than once. "Seen once" and "not verified" mean
exactly that.

## Google's push service

- **A push waits for one hour at most.** Every Rust+ push carried a lifetime of 3,600 s (`ttl`,
  field 17 of the `DataMessageStanza`). With Conduit closed, a push sent about 11 minutes
  before the next login was delivered at that login, with its original `sent` time. After
  1 h 53 min closed, nothing was delivered.
- **Only the newest held push is delivered.** Every Rust+ push carried the same collapse key
  (the stanza's `token`, field 6, holding the app's package name, which is FCM's default for a
  notification message), and Google keeps one waiting push per key: each new push replaces
  the one before it. So a pairing request made while Conduit is closed is lost if any other
  push follows it or an hour passes, and has to be made again in game.
- **`queued` never appeared** (field 19), not even on pushes Google had held for 37 seconds
  and for 11 minutes. A held push can be told from a fresh one only by its `sent` time against
  its arrival.
- **Fields 29, 30 and 31** appear on live stanzas and are not in the `mcs.proto` the codec
  follows. They are skipped.
- **A wrong security token is refused at check-in** (3 December 2026): HTTP 401 with the
  header `checkin-error: bad security token` and a small HTML body, so the client never
  reaches the login. Three refusals in a row did not invalidate the device: the next start
  with the right token logged in as the same device. A 400, which the client reads the same
  way, was never seen, and neither was a device refused at login.
- **Port 5228 always connected in the logs we have,** so the fallback to 443 has not been
  seen running against Google. One connection held for 21 h 45 min, with every 5-minute
  heartbeat acknowledged.

## Facepunch's companion service

- **A push goes to every device registered for the Steam account** (3 December 2026). A newly
  registered device, which had paired nothing in game, received the next push for an alarm
  paired earlier from another device. So a Conduit that registers a new device needs nothing
  paired again. The phone received every push Conduit did.
- **No pruning or cap was seen.** With six devices on the account, the five that were checked
  (the phone and four registrations up to two days old) each got the same alarm, as separate
  sends. No call that unregisters a device is known (none was looked for), so every
  registration leaves one more device with Facepunch. That is why bot-core rations automatic
  re-registration (`push-health.ts`).
- **Pushes outlive the Steam token** (3 December 2026, seen once). An install that had not run
  for two weeks, its Steam token two days past its expiry, received an alarm push as soon as
  it was listening again, before any new sign-in.
- **A push needs neither the device paired in Conduit nor Conduit's game server connection.**
  With Conduit's route to the companion socket blocked, alarm pushes still arrived, also for
  an alarm that had been removed from Conduit.
- **The game server's pushes pass through `companion-rust.facepunch.com`,** the companion
  socket's host. Seen once, and an inference: blocking that host for the whole PC, which also
  ran the game server, stopped every push, to the phone too.
- **A refused Steam token gets HTTP 403 at every handshake,** whether the token had expired
  or been altered. A 401, which the client reads the same way, was never seen. Facepunch's
  registration call was not tried with a bad token, so how it refuses one
  (`packages/fcm/src/net/companion.ts` expects 401 or 403) is not verified.
- **When the game server restarts,** the companion socket closes with code 1000 and the
  reason "closing", and handshakes are answered 502 until the server is back (113 s for a
  plain restart, about 6 minutes for a restart with a map wipe). After the reconnect and a
  new `getEntityInfo` for each device, broadcasts resume. The socket was never seen to stay
  open across a restart with the broadcasts silently gone.
- **The socket also drops while the game server is up.** In one night: eight drops, seven
  reconnected within 2 s and one after 68 s, its handshakes answered 525 (seen once; the
  client has no reading of its own for 525 and retries it like any other refusal). In another
  7.5 hours: five drops, each back within the 60 s grace.
- **An open socket says nothing about the game server** (4 December 2026, seen once). With
  the game server's process suspended for 60 s, the socket stayed open and silent, with no
  close; once the client dropped it, a new handshake completed in 0.3 s although the game
  server could answer nothing. Whether a WebSocket ping is answered in that state was not
  tried.

## The Rust game server

- **A push follows its broadcast.** For one alarm firing, the push reached Conduit 110 to
  290 ms after the broadcast arrived on the game server connection.
- **Death pushes are not sent for every death.** None came for a death by the player's own
  grenade or by an animal, on the phone either. Whether only a kill by another player sends
  one was not tested. No death or team-login push was ever captured, so the death decoder
  has no real payload behind it.
- **A map wipe keeps the server's identity** (seen twice, once forced by a game update). The
  server id was the same and the stored player token still worked; every device from before
  the wipe answered `not_found`.
- **`wipeTime` changes at a map wipe, and not at a restart without one.** `AppInfo.wipeTime`
  is the time of the last wipe: it held steady across restarts, reconnects and removing the
  server and pairing it again, and moved to a new value when the map was wiped.
- **A player with no team is still sent as a team of one, with no leader** (9 December 2026,
  seen once, through the Server message's team list). With the account in no team,
  `getTeamInfo` listed that player as the only member, and the leader it named was not the
  player: no 👑 was shown. Creating a team alone made the player its leader (👑), and
  disbanding it took the crown away again. The raw leader value was not logged; the panel
  tests assume `0`. So the panel shows a player outside any team as a team of one, marked
  🔗 only.

## Electron's safeStorage on Windows

Not one of the three services, but also undocumented where Conduit depends on it. Seen once,
on 8 December 2026, with Electron 45.5.0 on Windows 11, run from source on a test data folder:

- **The async methods read what the synchronous ones wrote.** A `credentials.bin` written by
  `encryptString` (a build from before the switch) loaded with `decryptStringAsync`: the
  paired server, its player token and the Steam sign-in all worked, with no migration.
- **`shouldReEncrypt` was not reported** for that file, so the store's one-time rewrite did
  not run. A file the async methods then wrote loaded again after a restart.
- **The async methods print no deprecation warning**, at launch or on a save that encrypts.
- **The synchronous methods read what the async ones wrote.** The build from before the switch,
  started again on the same folder, loaded the file the new build had written, so going back
  to an older Conduit did not need a reset.

## Recorded beside the code

These came from the same runs and sit where the code relies on them:

- `sent` is in milliseconds, not the seconds `mcs.proto` documents: `plausibleSentAt` in
  `packages/fcm/src/push/mcs-client.ts`.
- The shape of pairing and alarm pushes, their changing key order and the missing `ip`/`port`:
  `packages/fcm/src/decode.ts`.
- The PC clock against Google's, and what counts as a late push: `packages/bot-core/src/alarms.ts`.
- Why a held alarm push needs no matching to a broadcast: "alarm pushes and alarm watching" in
  `packages/bot-core/src/bot-core.ts`.
- The 60 s offline grace: `SERVER_OFFLINE_GRACE_MS` in `packages/bot-core/src/bot-core.ts`.
- Refused handshakes and the retries before a token counts as refused: `handshakeError` and
  `AUTH_RETRY_DELAYS_MS` in `packages/rustplus-client/src/client.ts`.
- The identity presented to Google, with each value's source and what is still unverified:
  `packages/fcm/src/push/identity.ts`.
