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
  already be running; this product never installs or stops it. The panel may
  launch the WARP app when `warp-cli` is missing.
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

Stop `proxy.exe` first: a running launcher locks its own binary, so a real
install cannot replace it.

The installer copies three files (two with `-NoLauncher`), adds one plugin entry to the global
`opencode.json`, creates a `Proxy` shortcut on the desktop, and carries
`changes.md`, `logs`, `backup` and `baseline` over from the previous product
folder when one exists. The new plugin is installed and registered before the
old one is removed, so a failure leaves the previous install usable. It never
reformats the config: the entry is inserted as text after a parse check. JSONC
configs with comments and trailing commas are accepted, and the old change log
is kept as `changes-legacy.md` when `changes.md` already exists.

Flags: `-DryRun` prints every action and changes nothing; `-NoLauncher` installs
only the plugin; `-Source <path>` uses another repository root.

Installed layout:

| Path | Contents |
| --- | --- |
| `%LOCALAPPDATA%\Proxy\` | `proxy.exe`, `token`, `state.json`, `settings.json`, `journal.json`, `changes.md`, `launcher.pid`, `logs\`, `backup\`, `baseline\` |
| `%LOCALAPPDATA%\Proxy-history\` | `changes.md` archived by `reset.ps1` |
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
- The eight proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`,
  `https_proxy`, `http_proxy`, `all_proxy`, `NO_PROXY`, `no_proxy`) are set only
  in the OpenCode process tree. They are never written to a file, registry or
  system setting.
- Fail-open is the first rule: no live proxy environment may point at a closed
  port. The plugin clears the eight variables when it cannot bind, when it unloads
  and on process exit. A successful bind re-asserts them.
- Provider hosts, the OpenCode hosts, the egress-trace hosts and loopback are in
  `NO_PROXY`. `strict` removes the provider hosts from that list so the listener
  can refuse them with `503` until WARP reports `connected`. Turning `strict` off
  restores the direct route at once.
- WARP is disconnected only at a journaled session end, during a journaled
  rotation, during a journaled WARP repair, or by the reaper when it finalises a
  crashed session. Nothing disconnects it on a timer.

## Control API

All replies are JSON. Status codes: `200` done, `202` accepted and still
running, `400` bad request with no change, `401` unauthenticated, `404` unknown
path, `405` wrong method, `409` a conflicting action is in flight or the lane is
stopping, `500` internal error.

| Endpoint | Method | Purpose |
| --- | --- | --- |
| `/health` | GET | Lane state, settings, issues, counters. The only proof the lane is alive. The full field list is `Health` in `plugin/src/shared/contract.ts`. |
| `/warp` | GET | `{status, readback_at, detail}`: cached `warp-cli` status, when it was read, and why it is not `connected`. |
| `/log` | GET | `{ "log": "<text>" }`, the last 8 KiB of `lane.log`. |
| `/control` | POST | One action from the closed set below. |
| `/repair` | POST | Bounded repair ladder; same work as `repair_everything`. Returns `{done, failed, manual, rounds, elapsed_ms, health}`. |

`POST /control` body: `{ "action": "..." }`, with arguments as sibling fields.

| Action | Arguments |
| --- | --- |
| `stop_lane` | none; enters bypass but keeps `41987` answering; refused while `strict` is on |
| `resume_now` | none; refused during a rotation |
| `rotate_now` | none; manual rotation |
| `repair_everything` | none |
| `restart_lane` | none; rebinds both ports and drops open streams |
| `warp_launch` | none; starts the WARP app from the known install locations |
| `clear_blacklist` | none |
| `copy_diagnostics` | none; returns a JSON string |
| `apply_fix` | `fix: string` |
| `auto_resume` | `on: bool`; not exposed in the panel, default on |
| `auto_repair` | `on: bool`; not exposed in the panel, default on |
| `auto_rotate` | `on: bool`, `seconds: int` (60 to 86400, required when `on` is true) |
| `strict` | `on: bool` |
| `verbose_logs` | `on: bool` |

Fix ids: `restart_proxy`, `rebind_port`, `connect_warp`, `repair_warp`,
`reroll_edge`, `refresh_config`, `restart_lane`, `open_warp_app`.

The default rotation interval is 300 seconds. The panel accepts `5m`, `90s`,
`1h 30m`, `2:30` and `1.5m`; a `seconds` value outside 60 seconds to 24 hours is
rejected whenever it is present.

## Files and recovery

- `journal.json` is the recovery record, owned by the launcher and its reaper. A
  corrupt file is quarantined and replaced, never deleted. Only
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
  take the lane mutex, record the stop, disconnect WARP, verify, delete the
  token, rewrite the journal, exit. A new launcher that owns the lane first
  makes the reaper leave it alone.

## Verify

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\tools\verify.ps1
```

It runs the TypeScript typecheck and build, the GUI registration shape check,
`gofmt`, `go build`, `go vet`, builds `app\proxy.exe`, asserts the three build
outputs exist, and runs both installer and reset dry runs. A pass prints
`ALL CHECKS PASS`. Do not add a check that starts OpenCode, WARP or the lane.

## Reset

`reset.ps1` returns the machine to stock OpenCode plus stock WARP. It stops the
launcher, waits briefly for the reaper to finalise on its own, and only then
stops a reaper that is still running. It removes the installed plugin folders
and plugin entries, stops a recorded leaked OpenCode daemon only when PID, image
and start time still match, disconnects WARP only when the last session did not
end cleanly, repairs legacy `service.json` proxy keys after a backup, preserves
the change logs, and deletes the product folders. If the logs cannot be
preserved, or a plugin entry cannot be removed, it keeps the affected files and
exits 1 instead of deleting them.

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\reset.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\reset.ps1
```

Flags: `-DryRun`, `-Force` (run while OpenCode is open, stop leftover legacy
processes), `-KeepLogs`, `-RemoveLegacyFirewall`, `-RemoveLegacyTasks`.
