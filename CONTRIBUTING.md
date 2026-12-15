# Contributing to Conduit

This is the developer guide: how Conduit is built, how to build and test it, and how to run
it from source. If you just want to use Conduit, see the [README](README.md).

**Conduit** is an unofficial client for the **Rust+** companion API (the protocol behind
Facepunch's Rust+ mobile app for the game [Rust](https://rust.facepunch.com/)) together
with a **Discord bot** that lets a user control and monitor their Rust server's smart
devices. The whole thing ships as a **single, double-clickable Windows application** that
walks a non-technical user through everything — from account pairing/registration to a live
control interface — with **Discord as the primary control and configuration surface**.

[`CLAUDE.md`](CLAUDE.md) holds the fuller, module-by-module reference to the architecture
and conventions summarized here. Its "Product priorities" section settles the judgment calls
no rule covers: read it before changing what Conduit alerts, shows or removes.

[`docs/protocol-notes.md`](docs/protocol-notes.md) records how Google's push service,
Facepunch's companion service and the game server were seen to behave, with dates: the
facts behind several timing values that the code alone cannot show.

## How it works under the hood

- **Control smart devices from Discord** — toggle smart switches, read smart-alarm and
  sensor state, and monitor your server through native Discord interactions.
- **Components V2 panels** — one live-edited Discord message per server and device type, with buttons, native
  channel/role selects, and modals; no slash-command spam.
- **Role-based permissions** — per-click permission checks so only authorized roles can
  flip switches or change configuration.
- **Guided onboarding** — a one-time in-app bootstrap wizard handles Steam login, Rust+
  registration/pairing, and the Discord bot token. No config files or command-line secrets.
- **Resilient connection** — one authenticated WebSocket per paired server with
  request/response correlation, server-enforced token-bucket rate limiting, and
  auto-reconnect (backoff + jitter) that re-subscribes tracked entities.
- **Headless tray runtime** — after setup the app lives in the system tray; the only visible
  surfaces are the wizard, a read-only status window, and the Steam login window.
- **Secrets encrypted at rest** — credentials are stored via Electron `safeStorage`.

## Architecture

Conduit is a pnpm monorepo organized as **strict, one-directional dependency tiers**. Each
package may only import from the packages below it in the chain; these boundaries are the
core invariant of the codebase.

```
rustplus-proto  ←  rustplus-client  ←  bot-core  ←  discord
                        fcm          ←
                                     all  ←  apps/desktop (Electron composition root)
```

| Package                    | Path                       | Responsibility                                                                                                                                                                                                                         |
| -------------------------- | -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@conduit/rustplus-proto`  | `packages/rustplus-proto`  | Generated protobuf types + a thin encode/decode codec. The only package that touches protobufjs / `Long`.                                                                                                                              |
| `@conduit/rustplus-client` | `packages/rustplus-client` | One authenticated WebSocket connection to **one** Rust server: request/response correlation, typed broadcast events, token-bucket rate limiting, and auto-reconnect with entity re-subscription. Imports only `rustplus-proto` + `ws`. |
| `@conduit/fcm`             | `packages/fcm`             | Google push delivery + Rust+ pairing/registration, on its own push client (no third-party push library) behind a driver interface; network calls are injectable seams.                                                                 |
| `@conduit/bot-core`        | `packages/bot-core`        | The coordinator core and single bridge between Discord and the Rust server. Owns one client per paired server and fans pairings + broadcasts into domain events. Imports only `rustplus-client` + `fcm` — **no Discord, no Electron**. |
| `@conduit/discord`         | `packages/discord`         | The primary user surface: discord.js Components V2 panels, buttons, selects, modals, bootstrap slash commands, permission checks, and the switch state-lock machine. Never reaches past `bot-core`.                                    |
| `@conduit/desktop`         | `apps/desktop`             | Electron shell (the shipped `.exe`): a thin glue layer over electron-free logic — a headless `Coordinator` that composes the state store, FCM service, bot-core, and Discord adapter.                                                  |

The boundaries are enforced: `pnpm lint` fails on a cross-tier import.

### Design conventions

- **Injectable seams everywhere** — client factories, drivers, `fetch` functions, loggers,
  and time sources are taken via constructor options so tests run with fakes and no real IO.
- **ESM throughout** — every package is `"type": "module"`; relative imports use `.js`
  extensions (NodeNext resolution).
- **JSON-serializable persisted state** — no class instances, no `Long`, no protobuf, so any
  `StateStore` backend round-trips losslessly.
- **TypeScript `strict`** across the workspace, built with project references (`tsc -b`).

## Prerequisites

- **Node.js** ≥ 22.13 (pnpm 11 requires it)
- **pnpm** 11 (the repo pins `pnpm@11.29.0` via `packageManager`). Node 22–24 bundle
  Corepack, so `corepack enable` is enough. Node 25+ does not: run
  `npm install -g corepack` first, or install pnpm directly (pnpm 9 refuses to run here;
  10 and 11 switch to the pinned version by themselves). If `pnpm` fails with
  `Cannot find matching keyid`, Corepack is older than 0.31 and cannot download any current
  pnpm: update Node (22.13 bundles 0.30, 22.14 bundles 0.31). A newer Corepack installed
  through npm does not help on Windows, where the Node folder usually comes first on PATH.
  If `pnpm` fails with
  `Cannot find module ...\corepack\dist\pnpm.js` after a Node upgrade, the Node folder
  still holds the old Corepack shims — delete its `pnpm*`/`pnpx*`/`yarn*` files (elevated
  prompt), then set Corepack up again. Any command here also works as
  `npx pnpm@11.29.0 <command>` in the meantime.
- **Windows** for running/packaging the desktop app (Electron + electron-builder)

## Getting started

```bash
# 1. Install all workspaces
pnpm install

# 2. Generate the protobuf code (REQUIRED before the first build — output is gitignored)
pnpm gen:proto

# 3. Build every package (topological tsc -b)
pnpm build
```

Codegen uses **protobufjs static-module** (`pbjs` / `pbts`), not ts-proto or `protoc` —
`protoc` is deliberately avoided so no native toolchain is needed.

### Running the app from source (Windows / PowerShell)

```powershell
scripts/setup-and-launch.ps1
```

This script handles the whole fresh-checkout → running-Electron path: prerequisites,
dependencies, the Electron binary, `gen:proto`, build, and launch. It checks that `pnpm`
really runs, at the version the repo pins, and otherwise uses that version through `npx`.
Secrets (Steam, Discord bot token, server pairing) are entered in the in-app wizard — never
on the command line.

### Packaging a distributable `.exe`

```bash
pnpm --filter @conduit/desktop dist
```

Builds the desktop app and runs **electron-builder** (`apps/desktop/electron-builder.yml`).
It produces the NSIS installer `Conduit-<version>-setup.exe` and the portable
`Conduit-<version>-portable.exe` in `apps/desktop/release/`. Official releases are built by
the CI workflow (`.github/workflows/ci.yml`) on a `v*` tag push, not on a developer's
machine.

Versions are calendar-based, `YYYY.M.PATCH` (e.g. `2026.11.0`, then `2026.11.1` for a fix in
the same month). Every `package.json` in the workspace carries the same version, and a
release tag is that version with a `v` in front (`v2026.11.0`); CI fails a tag that does not
match `apps/desktop`'s version.

## Development

Run from the repo root unless noted.

| Command             | Description                                                      |
| ------------------- | ---------------------------------------------------------------- |
| `pnpm install`      | Install all workspaces                                           |
| `pnpm gen:proto`    | Regenerate `@conduit/rustplus-proto` from `proto/rustplus.proto` |
| `pnpm build`        | Build every package (`tsc -b`, topological)                      |
| `pnpm typecheck`    | `tsc -b` across all packages                                     |
| `pnpm test`         | Run vitest across all packages                                   |
| `pnpm lint`         | `eslint .`                                                       |
| `pnpm format`       | `prettier --write .`                                             |
| `pnpm format:check` | `prettier --check .` (the CI gate)                               |
| `pnpm clean`        | Remove `dist/`, `*.tsbuildinfo`, and coverage                    |

### Per-package scripts

```bash
pnpm --filter @conduit/<name> <script>
# e.g.
pnpm --filter @conduit/bot-core test
```

### Running a single test file or test

```bash
pnpm --filter @conduit/bot-core exec vitest run src/index.test.ts
pnpm --filter @conduit/bot-core exec vitest run -t "name of test"
```

Tests use **vitest**. Each package has its own `vitest.config.ts`, which limits discovery to
`src/` (the build also compiles tests into `dist/`); the root `vitest.config.ts` lists the
packages as `projects` for running everything from the root.

### Code style

Prettier: 100 columns, 2-space indent, double quotes, semicolons, trailing commas. ESLint is
pragmatic (`no-explicit-any` off; unused vars warn, with `^_` ignored).

## Testing by hand against a real Rust server

The unit tests run on fakes. A change to pairing, push delivery, the game server connection
or the panels also deserves a run against a real server before it merges. This is the setup
that keeps such a run away from the Conduit you actually use.

### What you need

- A Rust server you can pair with, the game, and a Steam account. A phone with Rust+ on the
  same account helps: it shows which pushes Facepunch sent, and when.
- **A second Discord bot application, invited to a Discord server kept for testing.** Never
  use your real bot or your real server. Two Conduits signed in as one bot both answer every
  click, and a Conduit that starts on a fresh data folder deletes the panels its bot wrote
  in the control channel that it does not track itself: the other Conduit's.
- **A separate data folder** (below), so the test has its own settings, credentials and log.

### Stop every other Conduit first

Quit your normal Conduit from the tray icon's menu (start-on-login may have launched it),
then check that nothing is left:

```powershell
Get-CimInstance Win32_Process |
  Where-Object { $_.Name -in 'Conduit.exe', 'electron.exe' } |
  Where-Object { $_.CommandLine -notmatch '--type=' } |
  Select-Object ProcessId, ExecutablePath, CommandLine |
  Format-List
```

`--type=` marks Electron's helper processes, so each line left is one running app. An
`electron.exe` is a Conduit run from source when its command line ends in a checkout's
`apps\desktop`. Two reasons to stop them:

- Facepunch sends each push to every device registered for the Steam account. A normal
  Conduit left running would pair the test server and its devices too. One that is closed
  can still receive the newest push when it next starts, if that is within the hour Google
  holds it.
- Conduit allows one instance per data folder. A second launch on the same folder starts
  nothing and only brings the first one's window forward, so you would be looking at the
  old build.

A test instance on its own data folder (below) does start beside another Conduit, because
the single-instance lock goes with the folder. Stop the others all the same: the first
reason holds whichever folders they use.

### A separate data folder

Set `CONDUIT_DATA_DIR` to a full folder path in the PowerShell window you launch from. The
app inherits it, and creates the folder if it is missing:

```powershell
$env:CONDUIT_DATA_DIR = Join-Path $env:LOCALAPPDATA "ConduitTest"
.\scripts\setup-and-launch.ps1 -SkipPackage
```

Conduit reads it only when it runs from source; the packaged app ignores it. With it set,
Conduit keeps its settings, credentials, log and single-instance lock in that folder, and
leaves the Windows start-on-login entry alone. Without that, a test instance would apply its
own preference at startup (off, in a fresh folder) and remove your normal Conduit's entry.
For the same reason the test instance's tray menu has no Start on login item.

- The value must be a full path with its drive (or a network share). A relative path,
  `C:folder`, `\folder`, a value of only spaces, or a folder Conduit cannot create stops it
  with an error box before anything starts. It never falls back to the normal data folder
  while the variable is set.
- The test instance's tray tooltip starts with "Conduit (test)", each start writes a "data
  folder overridden" line to its log, and its Copy diagnostics says "data folder:
  overridden".
- The variable lasts as long as that PowerShell window. A launch without it uses the default
  data folder, which is your normal Conduit's (`%APPDATA%\@conduit\desktop`).
- Start from an empty folder and run the wizard, and copy nothing over from the normal data
  folder. `credentials.bin` is encrypted with a key kept in the same folder's `Local State`
  file: copied alone it cannot be decrypted (Conduit then starts with a red tray icon and a
  single "Saved data" row, and changes nothing until **Reset configuration**), and copied
  with `Local State` it can, so the test instance would sign in with your normal Conduit's
  Steam token and push registration.
- `-SkipPackage` leaves out building the installers. `-SkipInstall -SkipBuild` relaunches a
  build that has not changed.
- Complete the wizard with the test bot, then pair the test server in game.
- The log is `logs\conduit.log` in the data folder, one JSON object per line:

  ```powershell
  Get-Content (Join-Path $env:CONDUIT_DATA_DIR "logs\conduit.log") -Tail 20 -Wait
  ```

### Taking the game server connection down

To see what Conduit does when it cannot reach the game server, block its route to Facepunch's
companion host with a Windows Firewall rule that names the test instance's own `electron.exe`.
Never use the hosts file: it blocks the host for every program on the PC, and a game server
running there sends its pushes through the same host, so no push would reach Conduit or the
phone.

In an elevated PowerShell, with the Rust game client closed:

```powershell
Set-Location <repo>
$electron = Join-Path (Get-Item .\apps\desktop\node_modules\electron).Target "dist\electron.exe"
$addresses = (Resolve-DnsName companion-rust.facepunch.com -DnsOnly |
  Where-Object { $_.IPAddress }).IPAddress
New-NetFirewallRule -DisplayName "Conduit test: block companion" -Direction Outbound `
  -Action Block -Program $electron -RemoteAddress $addresses
```

`$electron` is the path the setup script prints as "Electron runtime ready". Remove the rule
the same way, again with the game client closed:

```powershell
Remove-NetFirewallRule -DisplayName "Conduit test: block companion"
```

- **Close the Rust game client before adding or removing a rule.** While it runs, its
  anti-cheat driver makes Windows refuse firewall changes (error `0x2` or `0x8032000A`). A
  rule that already exists stays enforced while you play. The lock can outlast the client
  for a while after it closes: wait and try again. Do not reboot or reset the firewall for
  it.
- The rule covers every Conduit run from this checkout's Electron, and nothing else: not the
  game server, and not an installed Conduit.
- Adding the rule closes Conduit's open connection at once, and every reconnect then fails.
  After the 60-second grace Conduit reports the server offline. Removing the rule lets the
  next retry through.
- So the rule tests a connection that closes, not a server that goes silent. Suspending the
  dedicated server's process for a minute is a way to try that: Facepunch's relay keeps
  accepting connections for a frozen server.
- The addresses are looked up when the rule is made. If Conduit still connects, make the
  rule again.

### Afterwards

- Remove the firewall rule, quit the test instance from its tray icon, and start your normal
  Conduit again.
- Delete the test data folder when you are done with it. It holds the test bot's token and
  your Steam sign-in (encrypted for your Windows account) and the log.
- Each fresh data folder registers one more device with Facepunch for your Steam account,
  and no way to unregister one is known. Reuse one test folder across runs.
- The test bot's panels stay in the test Discord server until a Conduit signed in as that
  bot starts on a fresh folder and clears them.

## Project structure

```
conduit/
├── apps/
│   └── desktop/            # Electron shell — the shipped .exe (headless tray coordinator + wizard)
├── packages/
│   ├── rustplus-proto/     # Generated protobuf types + thin codec
│   ├── rustplus-client/    # Authenticated WebSocket connection to one Rust server
│   ├── fcm/                # Google push delivery + Rust+ pairing/registration
│   ├── bot-core/           # Coordinator core; bridge between Discord and the Rust server
│   └── discord/            # discord.js Components V2 user surface
├── proto/                  # rustplus.proto source for codegen
├── scripts/                # gen-proto, setup-and-launch, etc.
└── pnpm-workspace.yaml
```

## Pull requests

Contributions are welcome. When adding functionality, follow the existing conventions:
respect the layered dependency tiers documented above, take dependencies via injectable
seams (constructor options), keep persisted shapes JSON-serializable, and run
`pnpm typecheck`, `pnpm lint`, `pnpm format:check`, and `pnpm test` before opening a pull
request.

Please report security problems privately, as described in [SECURITY.md](SECURITY.md), not
in a public issue or pull request.
