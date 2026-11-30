# openunltd

A WARP lane for OpenCode Desktop on Windows. The lane starts when OpenCode
starts, carries OpenCode's own traffic through Cloudflare WARP, and is gone when
OpenCode exits. Provider traffic does not use the lane.

## Status

Not built yet. This repository currently holds the contract (`proposal.md`), the
plan (`plan.md`), the reset contract (`reset.md`, `reset.ps1`), this README and
the licence. No binary, plugin, installer or launcher exists, and no build, test
or install has been run.

## What it changes on the machine

- One folder: `%LOCALAPPDATA%\openunltd\`. It holds the binaries, the control
  token, `state.json`, `journal.json`, `changes.md` (an append-only log of every
  change with its before value, after value and undo), `lane.log` with up to 24
  hourly rotations, and `baseline\` with the hashes of `opencode.json` and
  `service.json`. Log files older than 24 hours are deleted at rotation and at
  start.
- Two loopback ports while the lane runs: `127.0.0.1:41987` (proxy) and
  `127.0.0.1:41988` (control). Both are owned by the Go child and released when
  it exits. No external interface, no adapter, no route, no DNS change.
- WARP connect and disconnect. If the WARP daemon answers and reports
  `Disconnected`, the child runs one `warp-cli connect` at launch and verifies it
  by status readback. At session end it runs `warp-cli disconnect` and waits for
  `Disconnected`. A journaled rotation may disconnect and connect in between.
  Connecting is machine-wide, so every application uses WARP while the lane
  runs.
- Proxy environment variables in the launcher's process tree only:
  `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` and their lowercase forms, set for
  OpenCode and nothing else. They are not written to a file, the registry, a
  profile or system settings, so killing the tree removes them.
- Two `openunltd.exe` processes while the session runs: the launcher and an idle
  reaper. If the launcher is killed, the reaper disconnects WARP and finalises
  the journal within 20 s, then exits.

## What it never changes

- `opencode.json` and `service.json` are read only. The lane, the launcher and
  the installer never write them. The one exception is `reset.ps1`, which may
  remove leftover proxy keys from `service.json` after taking a backup, because
  that state is the old product's lockout.
- No firewall rule, no registry key, no PATH entry, no scheduled task, no
  service, no driver, no `hosts` edit, no system proxy setting.
- The WARP service is never installed, started or stopped by this product.
  Starting the `CloudflareWARP` service once is a user action, because its
  service permissions do not allow an unelevated start. Its start type is
  `Automatic`, so that one start survives reboots.
- No elevation. Everything is user scope and never asks for UAC.
- No other application's configuration, and no OpenCode drafts or history.

## How to start it

Start `openunltd.exe`. It is the only entry point. The launcher reads the config,
starts the child, waits for the child to answer on 41988, brings WARP up as far
as Windows allows, sets the proxy environment for OpenCode, and starts
`OpenCode.exe` inside one job object.

Do not start the lane from the plugin. The pane can stop, resume or repair a
running lane, but it cannot create one.

Starting OpenCode without the launcher runs stock OpenCode: no proxy environment,
no lane traffic, and the plugin shows `lane off: launch with openunltd`. Nothing
is changed or written in that mode.

## When WARP fails

The lane fails open. On any lane failure, new connections go direct through the
still-connected WARP; recovery happens after 60 s of healthy WARP and three good
lane probes, never during a rotation. If the WARP daemon does not answer at
launch, the lane stays off, OpenCode still starts, and traffic stays direct; the
pane offers a `Launch WARP` action. If WARP is disconnected during a session, the
child reconnects once; if it is still disconnected after that, the lane is marked
degraded for the rest of the session. No failure path leaves a live proxy
environment pointing at a closed port.

## How to reset

`reset.md` explains the manual path and the panic commands. `reset.ps1` does the
same work: stop the launcher, stop any recorded OpenCode daemon whose PID, image
and start time still match, disconnect WARP only when the last session did not
end cleanly, compare the config files with the stored hashes, repair the old
`service.json` proxy keys if present, move `changes.md` to
`%LOCALAPPDATA%\openunltd-history\`, and delete `%LOCALAPPDATA%\openunltd\`.

It is safe to run at any time, including twice, needs no elevation, and a second
copy running at the same time prints `reset already running` and exits `3`
without touching anything. Nothing in it needs a reboot.

## Requirements

Windows 10 or 11, Cloudflare WARP (`warp-cli.exe`), and OpenCode Desktop 2.x. No
Python, no Tor, no relay, and no always-on service or scheduled task.

## Prior art

The routing and WARP behaviour follows `Opencode-Unlimited-Limit-Bypass-` by
ShadowySphinX (MIT). This is a separate Go implementation, not a rebrand; the
MIT notice is kept wherever code is derived from that project.

## Licence

MIT. See `LICENSE`.
