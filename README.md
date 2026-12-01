# Proxy

A WARP lane for OpenCode on Windows. The lane starts with OpenCode, carries
OpenCode's own traffic through Cloudflare WARP, and is gone when OpenCode
exits. Provider traffic never enters the lane unless the user turns on `strict`,
which is off by default.

`proxy.exe` is the only extra program. It establishes the session (journal,
WARP, proxy environment) and launches OpenCode. The lane itself is a plugin
inside OpenCode: a server module that binds the two loopback ports and speaks
for the process that makes the requests, and a desktop panel that shows and
controls it.

## Status

The plugin builds and both bundles load with the shapes OpenCode's loader
expects. The lane has been run on a live OpenCode session on Windows; WARP
rotation and recovery still depend on the installed WARP client.

## What it changes on the machine

- One folder: `%LOCALAPPDATA%\Proxy\`. It holds the launcher, the control token,
  `state.json`, `settings.json`, `journal.json`, `changes.md` (an append-only log
  of every change with its before value, after value and undo), `launcher.pid`,
  and `logs\` with `launcher.log` and `lane.log`, each rotated hourly with at
  most 24 files.
- One plugin folder: `%USERPROFILE%\.config\opencode\plugin\proxy\`, containing
  `server.js` and `gui-experimental.cjs`. OpenCode's directory scan loads the
  server half; the GUI half needs the one entry the installer adds to
  `opencode.json`.
- Two loopback ports while the lane runs: `127.0.0.1:41987` (proxy) and
  `127.0.0.1:41988` (control). Both are bound by the plugin inside
  `opencode-cli.exe` and released when that process exits. No external
  interface, no adapter, no route, no DNS change.
- WARP connect and disconnect. If the daemon answers and reports
  `Disconnected`, the launcher runs one `warp-cli connect` and verifies it by
  status readback. At session end it runs `warp-cli disconnect` and waits for
  `Disconnected`. A journaled rotation may disconnect and connect in between.
  Connecting is machine-wide, so every application uses WARP while the session
  runs.
- Proxy environment variables in the launcher's process tree only:
  `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` and their lowercase forms. They are
  not written to a file, the registry, a profile or system settings, so ending
  the tree removes them.
- Two `proxy.exe` processes while the session runs: the launcher and an idle
  reaper. If the launcher is killed, the reaper disconnects WARP and finalises
  the journal within 20 s, then exits.

## What it never changes

- No firewall rule, no registry key, no PATH entry, no scheduled task, no
  service, no driver, no `hosts` edit, no system proxy setting.
- The WARP service is never installed, started or stopped by this product.
  Starting `CloudflareWARP` once is a user action, because its service
  permissions do not allow an unelevated start. Its start type is `Automatic`,
  so that one start survives reboots.
- No elevation. Everything is user scope and never asks for UAC.
- No other application's configuration, and no OpenCode drafts or history.

## How to install

Build both halves first:

```
cd launcher;  go build -o ..\app\proxy.exe .\cmd\proxy
cd plugin;    npm install; npm run build
```

Then `powershell -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1`.
It copies the launcher into `%LOCALAPPDATA%\Proxy\` and the two bundles into
`%USERPROFILE%\.config\opencode\plugin\proxy\`, then adds one entry to the global
`opencode.json`. `-DryRun` prints the plan and changes nothing.

## How to start it

Start `proxy.exe`, or start OpenCode normally. Both work.

Through the launcher, the session is journaled: WARP is connected when it is
needed and disconnected at session end, and the reaper covers a killed launcher.

Without the launcher there is no journal, so WARP is left exactly as it was and
the panel says the session is unjournaled. The lane, the panel and the traffic
path are identical.

## When WARP fails

The lane fails open. The server module asserts the proxy environment only after
`127.0.0.1:41987` binds, and clears all six variables if it cannot bind, if
start throws, at unload, and on process exit. A failure never leaves a live
proxy environment pointing at a closed port. Provider hosts are in `NO_PROXY`,
so a lane failure cannot touch provider traffic.

Recovery is a journaled rotation, and the panel offers the same ladder as a
button. If the WARP daemon does not answer, the lane stays off and traffic stays
direct; the panel offers `Launch WARP`.

`strict` is the one opt-in exception to the direct provider route. While it is
on, provider hosts are removed from `NO_PROXY`, so provider traffic reaches the
listener, and the listener refuses it with `503` until WARP reports `connected`.
Turning it off restores the direct route at once.

## How to reset

`reset.md` explains the manual path and the panic commands. `reset.ps1` does the
same work: stop the launcher and the reaper, remove the installed plugin folder,
stop any recorded OpenCode daemon whose PID, image and start time still match,
disconnect WARP only when the last session did not end cleanly, compare the
config files with the stored hashes, repair the old `service.json` proxy keys if
present, move `changes.md` to `%LOCALAPPDATA%\Proxy-history\`, and delete
`%LOCALAPPDATA%\Proxy\`.

It is safe to run at any time, including twice, needs no elevation, and a second
copy running at the same time prints `reset already running` and exits `3`
without touching anything. Nothing in it needs a reboot.

## Requirements

Windows 10 or 11, Cloudflare WARP (`warp-cli.exe`), and OpenCode Desktop 2.x. No
Python, no Tor, no relay, and no always-on service or scheduled task.

## Licence

MIT. See `LICENSE`.
