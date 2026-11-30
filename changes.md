# Machine change log

Every change this product makes to the machine is appended here, in the order it
happens. It exists for one situation: the machine is stuck and nobody remembers
what was touched. One entry names the exact location, the value before, the value
after, and the command that undoes it.

The live file is `%LOCALAPPDATA%\cooly\changes.md`. This file in the repository
is the template and the format definition. The live file is created by the first
append, from the installer or from the launcher, and is never overwritten.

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
`%LOCALAPPDATA%\cooly`, or the exact Windows error text.

## Rules

- Append only. No entry is edited or deleted, by any component.
- Time is UTC, ISO 8601, with milliseconds.
- One change writes two entries with the same `id`: `phase: start` with
  `result: pending` before the attempt, and `phase: end` with the outcome after.
  A start with no end is evidence that the machine died mid-change, not an error.
- `reset` is the one actor that writes a single `phase: end` entry per batch,
  because its actions are removals and were already reported by the components
  that made them, or happened while no component was alive to log them. The
  entry names the batch and the state before and after, and uses the same
  one-line JSON shape and field order as every other entry. It is appended to
  the preserved copy in `%LOCALAPPDATA%\cooly-history\`, because the product
  folder itself is about to be deleted.
- One entry is one line, appended under the lock file `changes.lock` beside the
  log, taken with an exclusive create, so concurrent writers never interleave
  half a line. A lock older than 10 s is treated as abandoned.
- Rotate at 1 MB: the file is renamed to `changes-<timestamp>.md` in the same
  folder and a new one starts. Rotation never deletes anything.
- Only effects are logged, not intentions: a file copied outside the product
  folder, a listener bound, a process started or stopped, an environment
  variable set, a service or tunnel state changed. Internal writes
  (`state.json`, `journal.json`, `settings.json`) are not machine changes and are
  not listed.
- `opencode.json` and `service.json` appear only as `action: verify` with
  `to: unchanged`, because nothing writes them.
- A failed append is reported as one warning and the action still proceeds. The
  log is evidence, not a gate.

## Fields

| Field | Required | Meaning |
| --- | --- | --- |
| `id` | yes | unique per change, for example `c-20261130T235812-07` |
| `phase` | yes | `start` before the attempt, `end` after it |
| `time` | yes | UTC, ISO 8601, milliseconds |
| `actor` | yes | `install`, `launcher`, `reaper`, `lane`, `reset` |
| `action` | yes | what is attempted, in plain words |
| `from` | yes | exact value before: `unset`, `absent`, `free`, or a state |
| `to` | yes | exact value after; on `start` it is the intended value |
| `location` | yes | exact target: path, port, service, process, tunnel, registry |
| `revert` | yes | one command or one sentence that undoes it |
| `result` | yes | `pending`, `ok`, `refused`, `unknown`, `failed` |

## Format

One JSON object per line, the ten keys in this order, `\n` terminated, no blank
lines and no comments inside the log:

```
{"id":"c-20261130T235812-07","phase":"start","time":"2026-11-30T23:58:12.412Z","actor":"launcher","action":"warp connect","from":"Disconnected","to":"Connected","location":"tunnel","revert":"warp-cli disconnect","result":"pending"}
{"id":"c-20261130T235812-07","phase":"end","time":"2026-11-30T23:58:12.418Z","actor":"launcher","action":"warp connect","from":"Disconnected","to":"Connected","location":"tunnel","revert":"warp-cli disconnect","result":"ok"}
{"id":"c-20261130T235907-08","phase":"start","time":"2026-11-30T23:59:07.104Z","actor":"install","action":"install file","from":"absent or older","to":"%USERPROFILE%\\.config\\opencode\\plugin\\cooly\\server.js","location":"%USERPROFILE%\\.config\\opencode\\plugin\\cooly\\server.js","revert":"Remove-Item -LiteralPath '%USERPROFILE%\\.config\\opencode\\plugin\\cooly\\server.js'","result":"pending"}
{"id":"c-20261130T235907-08","phase":"end","time":"2026-11-30T23:59:07.140Z","actor":"install","action":"install file","from":"absent or older","to":"%USERPROFILE%\\.config\\opencode\\plugin\\cooly\\server.js","location":"%USERPROFILE%\\.config\\opencode\\plugin\\cooly\\server.js","revert":"Remove-Item -LiteralPath '%USERPROFILE%\\.config\\opencode\\plugin\\cooly\\server.js'","result":"ok"}
{"id":"c-20261130T235915-09","phase":"start","time":"2026-11-30T23:59:15.002Z","actor":"launcher","action":"warp disconnect","from":"Connected","to":"Disconnected","location":"tunnel","revert":"warp-cli connect","result":"pending"}
{"id":"c-20261130T235915-09","phase":"end","time":"2026-11-30T23:59:17.311Z","actor":"launcher","action":"warp disconnect","from":"Connected","to":"Disconnected","location":"tunnel","revert":"warp-cli connect","result":"ok"}
```

A reader splits on newlines and parses each line on its own. The first malformed
line is a stop signal: report it rather than guessing what it meant.

## Log

Empty. The first line is written by the installer, before it copies a binary.
