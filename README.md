# Proxy

A WARP lane for OpenCode on Windows. OpenCode traffic reaches a loopback proxy
owned by the OpenCode service process, and that proxy dials through Cloudflare
WARP. Provider hosts stay outside the lane unless `strict` is on. The lane exists
only while OpenCode runs.

This file is the contract, the build guide and the operator notes. There is no
second document.

## Agent rules

- Do not start OpenCode, WARP, the launcher or the lane, and do not run the
  installer for real, unless the user explicitly says so. `tools/verify.ps1` only
  typechecks, builds, runs shape checks and performs installer/reset dry runs.
- Never print, copy or commit `token`, `proxy.json`, `yo.json`, `opencode.json`
  or any file that can contain API keys.
- The code carries `NEVER RUN OR TEST UNLESS EXPLICITLY SAID` headers. Treat that
  as a hard rule.
- Persisted text is plain prose. Comments state an invariant or the non-obvious
  reason a simple version fails; nothing else.
- The GitHub repository stays `CiValidator/cooly`. The Go module path is the
  repository URL and must not change with the product name.

## Prerequisites

- Windows 10 or 11, x64.
- Go 1.27 or newer.
- Node.js 22 or newer with `npm`.
- OpenCode Desktop 2.x.
- Cloudflare WARP installed, with `warp-cli.exe` available. The WARP service must
  already be running; this product never installs, starts or stops it.
- PowerShell 5.1. No elevation is needed.

## Build

```powershell
if (-not (Test-Path app)) { New-Item -ItemType Directory app | Out-Null }
cd launcher
go build -o ..\app\proxy.exe .\cmd\proxy

cd ..\plugin
npm install
npm run build
```

Outputs: `app\proxy.exe`, `plugin\dist\server.js`, `plugin\dist\gui.cjs`.
`plugin\dist\server.js` is the server half loaded by `opencode-cli.exe`.
`plugin\dist\gui.cjs` is the desktop bundle.

## Install

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1
```

The installer copies three files, adds one plugin entry to the global
`opencode.json`, creates a `Proxy` shortcut on the desktop, and carries
`changes.md`, `logs`, `backup` and `baseline` over from the previous product
folder when one exists. It never reformats the config: the entry is inserted as
text after a parse check.

Flags: `-DryRun` prints every action and changes nothing; `-NoLauncher` installs
only the plugin; `-Source <path>` uses another repository root.

Installed layout:

| Path | Contents |
| --- | --- |
| `%LOCALAPPDATA%\Proxy\` | `proxy.exe`, `token`, `state.json`, `settings.json`, `journal.json`, `changes.md`, `launcher.pid`, `logs\`, `backup\`, `baseline\` |
| `%USERPROFILE%\.config\opencode\plugin\proxy\` | `server.js`, `gui-experimental.cjs` |
| `%USERPROFILE%\.config\opencode\opencode.json` | one `plugins` entry naming the folder above |

The plugin folder deliberately has no `package.json`: its presence changes how
OpenCode resolves the GUI bundle.

## Run

Close OpenCode fully, then start `%LOCALAPPDATA%\Proxy\proxy.exe`. Starting
OpenCode alone also loads the plugin and lane, but without a journal: WARP is not
connected or disconnected, and the panel reports an unjournaled session.

The desktop app keeps its plugin bridge from the moment it starts. Restart
OpenCode after installing a plugin change, including one that only touches the
panel; a hot reload can leave the panel wired to the previous bridge.

## Runtime contract

- `127.0.0.1:41987` is the HTTP/CONNECT proxy. It is loopback-only and has no
  token. Any local process that finds it can use it.
- `127.0.0.1:41988` is the control API. Every request needs
  `Authorization: Bearer <64 lowercase hex>`, read from
  `%LOCALAPPDATA%\Proxy\token`. A missing, malformed or stale token is `401`
  before any work. The token is never logged, passed in argv or put in the
  environment.
- One lane per machine. A second OpenCode process that finds the ports taken
  stands down without writing state or changing the environment.
- The six proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `https_proxy`,
  `http_proxy`, `NO_PROXY`, `no_proxy`) are set only in the OpenCode process
  tree. They are never written to a file, registry or system setting.
- Fail-open is the first rule: no live proxy environment may point at a closed
  port. The plugin clears the six variables when it cannot bind, when it unloads
  and on process exit. A successful bind re-asserts them.
- Provider hosts, the OpenCode hosts, the egress-trace hosts and loopback are in
  `NO_PROXY`. `strict` removes the provider hosts from that list so the listener
  can refuse them with `503` until WARP reports `connected`. Turning `strict` off
  restores the direct route at once.
- WARP is disconnected only at a journaled session end or during a journaled
  rotation. Nothing disconnects it on a timer or as a background repair.

## Control API

All replies are JSON. Status codes: `200` done, `202` accepted and still
running, `400` bad request with no change, `401` unauthenticated, `404` unknown
path, `405` wrong method, `409` the same long action is already in flight.

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/health` | GET | Lane state, settings, issues, counters. The only proof the lane is alive. |
| `/warp` | GET | Cached `warp-cli` status: `connected`, `disconnected`, `not_running`, `unknown`. |
| `/log` | GET | Last 8 KiB of `lane.log`. |
| `/control` | POST | One action from the closed set below. |
| `/repair` | POST | Bounded repair ladder; same work as `repair_everything`. |

`POST /control` body: `{ "action": "..." }`, with arguments as sibling fields.

| Action | Arguments |
| --- | --- |
| `stop_lane` | none; enters bypass but keeps `41987` answering |
| `resume_now` | none; refused during a rotation |
| `rotate_now` | none; manual rotation |
| `repair_everything` | none |
| `restart_lane` | none; rebinds both ports and drops open streams |
| `warp_launch` | none; starts the WARP app by one fixed path |
| `clear_blacklist` | none |
| `copy_diagnostics` | none; returns a JSON string |
| `apply_fix` | `fix: string` |
| `auto_resume` | `on: bool`; always on in the panel |
| `auto_repair` | `on: bool`; always on in the panel |
| `auto_rotate` | `on: bool`, `seconds: int` (60 to 86400) |
| `strict` | `on: bool` |
| `verbose_logs` | `on: bool` |

Fix ids: `restart_proxy`, `rebind_port`, `connect_warp`, `repair_warp`,
`reroll_edge`, `refresh_config`, `restart_lane`, `open_warp_app`.

The default rotation interval is 300 seconds. The panel accepts `5m`, `90s`,
`1h 30m`, `2:30` and `1.5m`; anything outside 60 seconds to 24 hours is rejected.

## Files and recovery

- `journal.json` is the recovery record, owned only by the launcher. A corrupt
  file is quarantined and replaced, never deleted. Only
  `session_end: true` with `warp_left_connected: false` is clean; every other
  state, including unreadable, means a reset is due.
- `state.json` is a liveness hint, not proof. It is written atomically and may be
  stale; only `/health` proves the lane is alive.
- `settings.json` holds the persisted toggles and rotation interval.
- `changes.md` is the append-only audit trail, one JSON object per line with ten
  fields: `id`, `phase`, `time`, `actor`, `action`, `from`, `to`, `location`,
  `revert`, `result`. Writers share `changes.lock`. At 1 MB it rotates to
  `changes-<UTC>.md`; rotations are never deleted by the product.
- `lane.log` and `launcher.log` rotate hourly, at most 24 files each.
- A second `proxy.exe` runs as `--reaper <pid>` and finalises a killed launcher:
  disconnect WARP, verify, delete the token, rewrite the journal, exit.

## Verify

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\verify.ps1
```

It runs the TypeScript typecheck and build, the GUI registration shape check,
`gofmt`, `go build`, `go vet`, and both installer and reset dry runs. A pass
prints `ALL CHECKS PASS`. Do not add a check that starts OpenCode, WARP or the
lane.

## Reset

`reset.ps1` returns the machine to stock OpenCode plus stock WARP. It stops the
launcher and reaper, removes the installed plugin folders and plugin entries,
stops a recorded leaked OpenCode daemon only when PID, image and start time still
match, disconnects WARP only when the last session did not end cleanly, repairs
legacy `service.json` proxy keys after a backup, preserves the change logs, and
deletes the product folders.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\reset.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\reset.ps1
```

Flags: `-DryRun`, `-Force` (run while OpenCode is open, stop leftover legacy
processes), `-KeepLogs`, `-RemoveLegacyFirewall`, `-RemoveLegacyTasks`.
