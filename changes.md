# Machine change log

Every change this product makes to the machine is appended here, in the order it
happens. It exists for one situation: the machine is stuck and nobody remembers
what was touched. One entry names the exact location, the value before, the value
after, and the command that undoes it.

The live file is `%LOCALAPPDATA%\openunltd\changes.md`. This file in the
repository is the template and the format definition. The installer copies it
into the product folder once and never overwrites a log that has entries.

## When the machine is stuck

1. Find the last entry whose `result` is `pending` and whose `id` has no later
   entry with `phase: end`. That is the change the process was making when it
   stopped. If there is no such entry, the log is complete and the fault is
   somewhere this product did not touch.
2. Read `location`. It is exact: a file path, a port, a service name, a process,
   a registry path, or a WARP state.
3. Read `from` and `to`. They say what the machine held before and after.
4. Run the `revert` line. Every change in this product is reversible with one
   command or by ending one process.

The `location` values are the strings to search on the internet: for example
`127.0.0.1:41987`, `CloudflareWARP`, `warp-cli disconnect`,
`%LOCALAPPDATA%\openunltd`, or the exact Windows error text.

## Rules

- Append only. No entry is edited or deleted, by any component.
- Time is UTC, ISO 8601, with milliseconds.
- One change writes two entries with the same `id`: `phase: start` with
  `result: pending` before the attempt, and `phase: end` with the outcome after.
  A start with no end is evidence that the machine died mid-change, not an error.
- `reset` is the one actor that writes a single `phase: end` entry per batch,
  because its actions are removals and were already reported by the components
  that made them, or happened while no component was alive to log them. The
  entry names the batch and the state before and after.
- One entry is one append under a named mutex, so concurrent writers never
  interleave half a line.
- Rotate at 1 MB: the file is renamed to `changes-<timestamp>.md` in the same
  folder and a new one starts. Rotation never deletes anything.
- Only effects are logged, not intentions: a listener bound, a process started
  or stopped, an environment variable set, a service or tunnel state changed, a
  file written outside the product folder. Internal writes (`state.json`,
  `journal.json`) are not machine changes and are not listed.
- `opencode.json` and `service.json` appear only as `action: verify` with
  `to: unchanged`, because nothing writes them.
- A failed append is reported in `lane.log` and the action still proceeds. The
  log is evidence, not a gate. The one exception is the installer, which refuses
  to continue if it cannot create the log.
- Before `reset.ps1` deletes the product folder, it copies this file to
  `%LOCALAPPDATA%\openunltd-history\changes-<timestamp>.md`, so the evidence
  survives a reset. `-KeepLogs` keeps the live file in place instead.

## Fields

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | unique per change, for example `c-20261130T235812-07` |
| `phase` | yes | `start` before the attempt, `end` after it |
| `time` | yes | UTC, ISO 8601, milliseconds |
| `actor` | yes | `installer`, `launcher`, `child`, `reaper`, `reset` |
| `action` | yes | what is attempted, in plain words |
| `from` | yes | exact value before: `unset`, `absent`, `free`, or a state |
| `to` | yes | exact value after; on `start` it is the intended value |
| `location` | yes | exact target: path, port, service, process, tunnel, registry |
| `revert` | yes | one command or one sentence that undoes it |
| `result` | yes | `pending`, `ok`, `refused`, `unknown`, `failed` |

## Format

```
## c-20261130T235812-07
phase: start
time: 2026-11-30T23:58:12.412Z
actor: child
action: bind the proxy listener
from: 127.0.0.1:41987 free
to: 127.0.0.1:41987 listening, pid 27184
location: port 127.0.0.1:41987
revert: stop the process that owns it
result: pending

## c-20261130T235812-07
phase: end
time: 2026-11-30T23:58:12.418Z
actor: child
action: bind the proxy listener
from: 127.0.0.1:41987 free
to: 127.0.0.1:41987 listening, pid 27184
location: port 127.0.0.1:41987
revert: stop the process that owns it
result: ok

## c-20261130T235907-08
phase: start
time: 2026-11-30T23:59:07.104Z
actor: launcher
action: set the proxy environment for the process tree
from: HTTP_PROXY, HTTPS_PROXY, NO_PROXY, ALL_PROXY unset
to: HTTP_PROXY=http://127.0.0.1:41987, HTTPS_PROXY=http://127.0.0.1:41987,
  NO_PROXY=<provider hosts, loopback, localhost>, ALL_PROXY unset
location: environment block of the launcher and its child processes only
revert: end the process tree; nothing was written to disk
result: pending

## c-20261130T235915-09
phase: end
time: 2026-11-30T23:59:15.002Z
actor: child
action: warp-cli connect (lane bring-up)
from: Disconnected
to: Connected, verified by status readback
location: WARP tunnel, machine-wide egress /64
revert: warp-cli disconnect
result: ok
```

## Log

Empty. The first entry is written by the installer, before it copies a binary.
