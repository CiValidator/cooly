# Wire protocol

This file is the contract between three processes and nothing else:

- the **child**, a single Go binary in `--child` mode, which owns both loopback
  listeners, every `warp-cli` call, all probes, rotation and the state files;
- the **launcher**, a Go process that starts the child, sets the environment for
  OpenCode only, and holds the job object. It reads the protocol as a client;
- the **pane**, a TypeScript UI inside OpenCode. It reads the token, calls the
  control API, and renders what the child says. It never spawns, binds, kills or
  writes a state file.

The child is the only actor. The other two are clients with different privileges:
the launcher may shut the child down, the pane may not. Everything below is what
they can rely on, and nothing below is optional.

## 1. Ports and transport

Two listeners, both IPv4, both bound to the loopback address and never to `::`,
`0.0.0.0` or an interface address:

| Address | Owner | Purpose |
| --- | --- | --- |
| `127.0.0.1:41987` | child | HTTP/CONNECT proxy |
| `127.0.0.1:41988` | child | control API |

`41987` carries proxy traffic and is documented only for what the child
guarantees: it accepts `CONNECT`, it answers every request whether the lane is
pinned to WARP or dialling direct, and it is closed only during shutdown. It is
never authenticated with the control token; the token exists for `41988` alone.

`41988` carries JSON only and always requires the token (section 2).
`41989` is deliberately unused: the launcher listens on nothing. `40000` and
`42914` belong to WARP and to OpenCode's managed service; this product neither
binds nor probes them.

Plain HTTP, no TLS, no cookies, no redirects. Every request and reply body is
`application/json` except where an endpoint says otherwise. Both listeners are
bound without `SO_REUSEADDR`, so a second child fails to bind instead of
silently sharing the port; that failure surfaces as the single-instance exit in
section 12.

The launcher's readiness wait is an ordinary `GET /health`. There is no separate
readiness path and no plain-text probe endpoint.

## 2. Authentication

The child writes a control token to

```
%LOCALAPPDATA%\openunltd\token
```

at start, before `41988` begins listening, and deletes it at exit. The file
contains exactly 64 lowercase hexadecimal characters (32 random bytes) followed
by a single trailing newline. No prefix, no JSON, no expiry. The file carries an
ACL that grants the current user only.

Every request to `41988` must carry

```
Authorization: Bearer <64 hex chars>
```

A request without the header, with a different scheme, with a value that does not
match the file, or with extra whitespace anywhere in the value is rejected with
`401` before any work is done:

```json
{ "error": "unauthorized" }
```

Nothing else is revealed in that reply: no expected length, no reason, no hint
about whether the token file exists. Comparison is constant-time. `401` applies
to every path on `41988`, including paths that do not exist and methods that are
not allowed, so an unauthenticated caller learns only that the port is open.

The token is never passed in argv, never written into an environment variable,
never appears in a log line, and never appears in a URL or query string. The
launcher does not read it. The pane reads it once from the file; if the file is
missing, unreadable, or was not written by the running build, the pane shows that
and stays inert.

The proxy listener `41987` has no token. Access to it is controlled by it being
loopback-only.

## 3. Common conventions

- All timestamps are UTC, RFC 3339 with milliseconds and a literal `Z`, for
  example `2026-12-01T01:02:03.004Z`.
- Field names are lowercase snake_case. No field is ever omitted because its
  value is unknown; unknown is expressed as `null`, as `"unknown"` where the
  field is a status word, or as the value `true`/`false` where the field is a
  boolean. A reader treats a missing field the same way it treats a corrupt
  file: as "not clean", never as "clean".
- The child answers with `200` when it has done what the caller asked, `202`
  when it has accepted work that finishes after the reply, `400` for a malformed
  or closed-set-invalid request, `401` for authentication, `404` for an unknown
  path, `405` for a known path with the wrong method, and `409` when an
  identical long-running action is already in flight. `500` is reserved for a
  bug and is always accompanied by one `ERROR` log line.
- A `4xx` reply means nothing was changed. The child validates the whole request
  body before it applies any part of it.
- Replies are small, single-shot, and complete. There is no streaming endpoint,
  no long poll and no SSE. The pane polls every 3 s and may force one refresh.
- Idempotency is stated per endpoint. Repeating an idempotent call with the same
  body has the same effect as calling it once, and both calls answer with the
  same status and the same body.

Status codes in this document are the whole set the launcher and the pane may
branch on. Anything else is treated as a broken child.

## 4. `GET /health`

The one endpoint that describes the child. The launcher calls it once at start
and once at the 20 s deadline; the pane calls it on every poll. Safe, read-only,
idempotent, no side effects.

Request: no body, no query parameters.

Reply `200`:

```json
{
  "state": "running",
  "mode": "lane",
  "pid": 12345,
  "version": "0.1.0+7f3a1c2",
  "uptime_seconds": 412,
  "generation": "20261201T010203Z-7f3a",
  "listen": { "proxy": "127.0.0.1:41987", "control": "127.0.0.1:41988" },
  "since": "2026-12-01T01:02:03.004Z",
  "last_success": "2026-12-01T01:09:01.120Z",
  "failures": 0,
  "rotation": {
    "source": null,
    "state": "idle",
    "last_at": null,
    "result": null,
    "cooldown_until": null
  },
  "wall_pause_until": null,
  "issues": []
}
```

Field meaning:

- `state` is `running`, `bypass` or `stopping`. `bypass` is the fail-open latch:
  the child is alive, `41987` is still listening, and every new connection is
  dialled direct. `stopping` is entered on `POST /shutdown` and is never left.
- `mode` is `lane` or `bypass`, and mirrors what `41987` does right now.
- `generation` is the journal generation (section 10) of the current session,
  so a client can tell a restarted child from the one it was talking to.
- `since` is when the current `mode` began.
- `last_success` is the last probe that returned any HTTP answer, including
  `403` and `429`. `failures` is the current consecutive failed-probe count.
- `rotation.source` is `manual`, `wall` or `timer`, and `null` when no rotation
  has run this session. `rotation.state` is `idle`, `holding`, `connecting` or
  `verifying`. `rotation.result` is `fresh`, `reused`, `down`, `unreachable` or
  `null`. `cooldown_until` is set for 180 s after a failed rotation.
- `wall_pause_until` is the 00:00 UTC boundary the guard is paused to, or `null`.
- `issues` is the health list and is always an array, empty when healthy. Each
  element is:

```json
{
  "id": "warp_disconnected",
  "level": "bad",
  "title": "WARP is disconnected",
  "fix": "connect_warp",
  "fix_label": "Reconnect WARP"
}
```

`level` is `bad`, `warn` or `info`. `fix` is one of the closed set
`restart_proxy`, `rebind_port`, `connect_warp`, `repair_warp`, `reroll_edge`,
`refresh_config`, `restart_child`, `open_warp_app`, and is `null` when no
automated fix applies. `fix_label` is the exact text the pane shows; the pane
never invents a label.

`200` is returned in every `state`, including `bypass` and `stopping`, because a
degraded lane is still an answerable child. A client that sees `401`, a
connection error, a timeout, or a body it cannot parse must treat the lane as
unavailable and must not retry in a loop.

## 5. `GET /warp`

WARP's own status call, separate from the network probe. Safe, read-only,
idempotent. Never returns an HTTP error to report tunnel state: the state word is
in the body.

Request: no body, no query parameters.

Reply `200`:

```json
{
  "status": "connected",
  "readback_at": "2026-12-01T01:09:02.006Z",
  "detail": "Mode: Warp, Status: Connected"
}
```

- `status` is exactly one of `connected`, `disconnected`, `not_running`,
  `unknown`.
- `not_running` means the WARP daemon did not answer at all. It is a different
  fact from `disconnected`, and the pane labels it "WARP not connected".
- `unknown` means the daemon answered but the output could not be classified.
  It is never treated as connected and never triggers a rotation.
- `detail` is the raw readback, or `null`. If the status is `unknown`, the child
  has written the raw output once to `lane.log` for this session.
- `readback_at` is when the child last asked, not when this request arrived. A
  cached answer younger than 12 s may be returned; older than that the child
  asks again.

`status` reflects a live status read plus readback, never a zero exit code from
`warp-cli`, and never an inference from a failed model request.

## 6. `POST /control`

The single action surface for the pane. One closed set of action names; the
child never accepts a free-form command, a shell string, a file path or a
program name.

Request:

```json
{ "action": "rotate_now" }
```

`action` is required and must be one of the names below. Arguments appear as
sibling fields. Any other `action`, any missing required argument, or any
argument of the wrong type is `400` with `{"error":"bad_request","detail":"..."}`
and changes nothing.

Common reply `202` — work accepted, and a pane toggle that completes inline may
answer `200` with the same body:

```json
{
  "action": "rotate_now",
  "accepted": true,
  "state": "running",
  "message": "rotation started"
}
```

`message` is one short sentence the pane may show verbatim. `state` is the
child's state after the call. Action-specific fields are listed in the table.

| `action` | Arguments | Effect |
| --- | --- | --- |
| `stop_lane` | none | Enters `bypass`: new connections dial direct. `41987` stays open and keeps answering. |
| `resume_now` | none | Leaves `bypass` and pins OpenCode hosts to WARP again, subject to recovery rules. Refused during a rotation. |
| `rotate_now` | none | Starts a manual rotation immediately. Manual beats wall and timer, and cancels a pending lower-priority rotation. |
| `repair_everything` | none | Identical to `POST /repair` (section 7) with no body. |
| `restart_child` | none | Acknowledges, then exits so the launcher can restart it. The pane confirms first because a stream drops. |
| `warp_launch` | none | Starts the WARP app through one fixed path, with no user input and no shell. Polling `/warp` is the caller's job. |
| `clear_blacklist` | none | Clears the day-scoped `/64` blacklist. |
| `copy_diagnostics` | none | Returns `diagnostics`, a JSON string. The pane copies it; the child never touches the clipboard. |
| `auto_resume` | `on: bool` | Persists the toggle and echoes the effective value. |
| `auto_rotate` | `on: bool`, `seconds: int` | Persists the toggle and interval; `seconds` is required when `on` is `true`. |
| `strict` | `on: bool` | Strict per-host bypass. It may refuse an OpenCode request; it can never make provider access depend on the lane. |
| `verbose_logs` | `on: bool` | Persists the toggle; takes effect on the next line written. |

Replies for the toggle actions add the effective value:

```json
{ "action": "auto_rotate", "accepted": true, "state": "running",
  "message": "auto-rotate on", "auto_rotate": { "on": true, "seconds": 3600 } }
```

`rotate_now` adds `rotation`, shaped as in `/health`. `stop_lane` and
`resume_now` add `mode`. `copy_diagnostics` adds `diagnostics`.

Failure cases, each with a stated status:

- Unknown `action`, malformed JSON, or a bad argument: `400`, nothing changes.
- `rotate_now` while a rotation is already running: `409` with
  `{"error":"busy","detail":"rotation in progress"}`; the running rotation is
  not disturbed and no second one is queued.
- `resume_now` while a rotation is running: `409`, same shape.
- `restart_child` while the child is already `stopping`: `409`.
- `repair_everything` while a repair is running: `409` (section 7).
- Any action while `stopping`: `409`, and within 2 s the listener closes and the
  call becomes a connection error.

Idempotency: every toggle is idempotent for the same body. `stop_lane` and
`clear_blacklist` are idempotent. `resume_now` is idempotent when the lane is
already in `lane` mode (answers `200` with "already live"). `rotate_now` and
`restart_child` are the two actions that ask for a new event, so a repeat after
the first completed is a new request, not a duplicate; the child does not
deduplicate requests that arrive at different times.

The child may refuse an action it cannot honour. A refusal is a `200` with
`"accepted": false` and a `message` plus `detail` naming the reason, when the
action is valid but not possible right now for a reason other than busy. It is
never a silent no-op and never an optimistic success: the pane renders the reply
as received and refreshes health afterwards.

## 7. `POST /repair`

"Repair everything", as one bounded action. This is the same work the
`repair_everything` control action performs, and both share one single-flight
lock, so a pane button and a launcher call cannot run it twice.

Request: `{}` or no body.

Until the repair ladder exists (phase 7) the child answers `501` with
`{"error":"not_implemented"}`; the shape below is what phase 7 must produce.

Reply `200`:

```json
{
  "done":   [ { "fix": "connect_warp", "result": "ok" } ],
  "failed": [ { "fix": "reroll_edge", "result": "failed", "detail": "no fresh /64" } ],
  "manual": [ { "fix": "open_warp_app", "detail": "daemon did not answer" } ],
  "rounds": 2,
  "elapsed_ms": 12400,
  "health": { "...": "same object as GET /health" }
}
```

- The child computes health at entry, runs applicable fixes worst-first, each at
  most once, up to two rounds, inside a 30 s total budget.
- `done`, `failed` and `manual` are always arrays. `manual` lists what the child
  will not do and what the human must do; it is not an error.
- `repair_warp` is deferred while a model response is streaming, for at most
  60 s, then runs. That deferral counts against the caller's patience, not
  against the 30 s of work.
- `restart_child` is never deferred, but the pane asks for confirmation before
  calling it because it drops the stream.
- `health` is freshly computed after the last fix, so the caller does not need a
  second call to learn the result.
- Every fix that changes something appends one `actor: child` line pair to
  `changes.md`.

Failure cases:

- A repair already in flight: `409` with
  `{"error":"busy","detail":"repair in progress"}`. No repair is queued.
- A malformed body: `400`.

Idempotency: calling `/repair` twice in a row is allowed and runs the ladder
twice; a fix that finds nothing to do reports `"result": "skipped"` in `done`
rather than repeating work. The endpoint is not deduplicated across time, only
single-flight at any instant.

## 8. `POST /shutdown`

The launcher's way to end the child. The pane has no access to it in the UI, but
it is the same token-gated port, so the rule is procedural, not technical: a
pane build that calls this endpoint is a bug.

Request: `{}` or no body.

Reply `202`:

```json
{ "ok": true, "accepted": true, "state": "stopping",
  "message": "shutdown accepted" }
```

The generation that this reply would otherwise carry is readable from
`GET /health` and from the journal; the launcher already has it from its
readiness call, so it is not repeated here.

The reply is sent **before** the work starts, so the caller's deadline is never
spent waiting on a `warp-cli` call. The work that follows, in this order:

1. stop accepting new proxy connections and give in-flight requests 2 s;
2. close `41987`;
3. write `state: stopping` to `state.json` and to the journal, and never a
   running state again;
4. replay the journal in reverse;
5. run `warp-cli disconnect` exactly once, unconditionally, and read status
   every second until `Disconnected` or the deadline;
6. write the final journal entry with `session_end` and `warp_left_connected`;
7. delete the token file, close `41988`, exit.

Client timeouts, which are part of the contract:

- The launcher gives the request **2 s**. If the reply does not arrive, the call
  is abandoned, the fact is written to `lane.log`, and the launcher proceeds to
  close the job at 10 s.
- The child has 10 s for steps 1 to 7 measured from the arrival of the request.
  A child that is still working at 10 s is killed with the job.
- The remaining deadline belongs to the reaper (section 11), which measures from
  `session_ended_at` in the journal and never runs past it.

Idempotency: yes, fully. A second call while `state` is `stopping` answers
`202` with `"already_stopping": true` and changes nothing, does not reset a
timer, does not run `warp-cli` again. A call after the child has exited cannot
happen over this API because `41988` is closed; the caller sees a connection
error and treats that as "already gone".

Failure cases:

- No token or a wrong token: `401`, and the child keeps running.
- A malformed body: `400`, and the child keeps running.
- Disconnect refused or not verified by the deadline: the child still exits, with
  exit code 3 (section 12), and the journal records
  `warp_left_connected: true` or `"unknown"`.

## 9. `state.json`

The child's own liveness record, written atomically (temp file in the same
folder, then rename) and read with defaults on any parse error. It is not a
recovery input in the way the journal is; it is what a reader looks at to see
whether the child thinks it is running.

```json
{
  "version": 1,
  "state": "running",
  "pid": 12345,
  "started_at": "2026-12-01T01:02:03.004Z",
  "listen": { "proxy": "127.0.0.1:41987", "control": "127.0.0.1:41988" },
  "last_probe": { "time": "2026-12-01T01:09:01.120Z", "result": "ok", "latency_ms": 214 },
  "rotation": {
    "source": "timer",
    "state": "idle",
    "last_at": "2026-12-01T01:30:00.000Z",
    "result": "fresh",
    "cooldown_until": null
  },
  "wall_pause_until": null
}
```

- `version` is the schema version, integer `1`. A reader that finds any other
  number treats the file as unreadable and uses defaults.
- `state` is `running`, `bypass`, `stopping`, or `stopped` when no session is
  recorded; `pid` is the child's process id; `started_at` is when this child
  process began.
- `listen` is what was actually bound, so a reader never assumes a port.
- `last_probe.result` uses the probe vocabulary `ok`, `proxy_down`, `offline`,
  `timeout`, `upstream`, `checking`, `unknown`; `latency_ms` may be `null`.
- `rotation` uses the same shape as in `/health`.
- `wall_pause_until` is the 00:00 UTC boundary the guard is paused to, or `null`.

A stale file that says `running` with no listener is exactly the failure the old
lane left behind, so no reader may treat this file as proof that the lane is
alive. Only `/health` is proof.

## 10. `journal.json`

The only file the recovery layers read to decide what to undo. Everything in it
is always present; a missing field is never treated as "clean", and a file that
cannot be parsed is quarantined beside itself and replaced, never deleted.

```json
{
  "generation": "20261201T010203Z-7f3a",
  "state": "running",
  "session_started_at": "2026-12-01T01:02:03.004Z",
  "session_ended_at": null,
  "session_end": false,
  "warp_before": "Disconnected",
  "warp_left_connected": "unknown",
  "forced_reset": false,
  "session_daemons": []
}
```

- `generation` is `YYYYMMDDTHHMMSSZ` in UTC followed by a hyphen and four random
  lowercase hex characters, for example `20261201T010203Z-7f3a`. It changes on
  every launch, so a reaper finishing an old session can never overwrite a newer
  session's entry. A reaper compares `generation` before it writes and does
  nothing if it does not match.
- `state` is `running`, `stopping` or `ended`.
- `session_started_at` is written before the first listener binds.
- `session_ended_at` is written by the launcher when the OpenCode process exits,
  and is `null` until then. It starts the 20 s clock.
- `session_end` is `true` only after the disconnect was verified
  `Disconnected`. It is `false` while running, while stopping, and after a
  shutdown that could not verify the disconnect.
- `warp_before` is the WARP status read before the first change of the session,
  for auditing only: the session always ends with WARP disconnected, so there is
  no prior state to restore.
- `warp_left_connected` mirrors the last readback: `false`, `true` or
  `"unknown"` when the daemon stopped answering.
- `forced_reset` is `false` until a reaper, `reset.ps1` or a next launch
  performs a reset for this generation, then `true`.
- `session_daemons` lists only daemons whose start time is after
  `session_started_at`:

```json
[ { "pid": 20340, "image": "opencode-cli.exe", "started": "2026-12-01T01:02:10.000Z" } ]
```

`image` is `opencode-cli.exe` or `opencode-pty.exe`. An entry without a usable
`started` value is written but never acted on, because a PID alone cannot prove
identity. The next launch or `reset.ps1` kills an entry only when PID, image and
start time all still match; a daemon that predates the session is never in this
list and is never touched.

Writing rules that the recovery layers depend on:

- Written atomically, every time, in the same folder as the file it replaces.
  No reader ever sees a half-written journal.
- Written before the first WARP change of the session, before each rotation,
  and before each disconnect.
- A corrupt journal is moved aside with a timestamped suffix and a fresh one is
  created. It is never deleted, because it is the only record of what was done.
- `session_end: true` together with `warp_left_connected: false` is the only
  combination that means clean. Every other combination, including unreadable,
  means a reset is due.
- Internal writes are not `changes.md` events. The journal is the machine's
  record; `changes.md` is the human's.

## 11. Who reads what, and when

- **Launcher, at start:** journal, then `state.json` is ignored, then it starts
  the child and polls `GET /health` for up to 3 s. No `/health` before the
  deadline means OpenCode is not started.
- **Launcher, at OpenCode exit:** writes `session_ended_at`, calls
  `POST /shutdown` with a 2 s timeout, closes the job at 10 s, and lets the
  reaper finish anything still missing by `session_ended_at + 20 s`.
- **Reaper:** reads the journal only when the launcher handle closes. It
  disconnects WARP, verifies, deletes the token, confirms both ports are free,
  rewrites the journal with `forced_reset: true` and the result, and exits. It
  has no listener, no proxy and no health endpoint, and it never connects WARP.
- **Pane:** reads the token once, then `GET /health` every 3 s, `GET /warp` on
  demand, and acts only through `POST /control` and `POST /repair`. Without a
  child it says "lane off: launch with openunltd" and nothing is clickable.

## 12. Process contract

The child accepts `--child`, `--version` and `--log-level`. `--reaper <pid>` is
accepted by the same binary and belongs to the launcher's flow, not to this API.

Exit codes that a caller may branch on:

| Code | Meaning |
| --- | --- |
| `0` | clean: listeners closed, WARP verified disconnected |
| `2` | another child already owns the lane; prints "lane already running, pid N" and binds nothing |
| `3` | shutdown completed but the WARP disconnect was not verified |

Any other non-zero exit is a start refusal, for example an unreadable
`opencode.json` that yields no provider host, and the reason is in `lane.log`.
A start refusal never leaves a listener behind.

One lane per user: one child, one `41987`, one `41988`, one job object. A second
launcher exits `2` without touching the running lane.

## 13. `lane.log` and retention

One line per event, UTF-8, LF, no wrapping:

```
2026-12-01T01:02:03.004Z LEVEL component message
```

- The timestamp is UTC, RFC 3339 with milliseconds and `Z`.
- `LEVEL` is one of `DEBUG`, `INFO`, `WARN`, `ERROR`, uppercase, fixed width by
  convention.
- `component` is one token with no spaces, for example `child`, `proxy`, `warp`,
  `guard`, `snoop`, `control`, `repair`, `launcher`, `reaper`.
- `message` is the rest of the line. It carries the facts that make a line
  actionable, and it never carries the control token, a provider key, or a full
  request body. Newlines inside a message are escaped, so one event is one line.
- A request line names the host, the route (`warp` or `direct`), the status and
  the elapsed milliseconds.
- The 20 s budget is written as one `INFO child` line at exit, with each item's
  final state.

Rotation and retention:

- The live file is `lane.log`. At each hourly boundary it is renamed to
  `lane-<YYYYMMDDTHH>.log` in the same folder and a new `lane.log` starts.
- Every file older than 24 hours is deleted at each rotation and at every start.
  That is 24 files, no compression, no archive, exactly one day.
- Rotation and appends are serialised under one named mutex, so a writer appends
  to either the old file or the new one and no line is lost.
- `journal.json` and `changes.md` are records, not logs, and are outside this
  window. `changes.md` keeps its own 1 MB rotation and is never deleted by the
  product.

## 14. Deliberately absent

For the avoidance of doubt, because the old lane failed by adding these:

- No endpoint starts a lane. The pane can stop, resume, repair and rotate, but
  only the launcher creates a child.
- No endpoint accepts a shell command, a program name, a URL to fetch, a file
  path to write, or a PID to kill as caller-supplied data. `warp_launch` is one
  fixed path inside the child.
- No endpoint writes `opencode.json` or `service.json`, and none changes WARP
  mode, scope, or the registration.
- No endpoint proxies, listens on, or reports port `40000`, and none probes
  `42914` except as a read-only conflict signal.
- No separate WARP launch endpoint, no readiness alias, no SSE, no webhook, no
  callback: `GET /health`, `GET /warp`, `POST /control`, `POST /repair` and
  `POST /shutdown` are the whole surface.
