# Wire protocol

This file is the contract between three actors and nothing else:

- the **launcher**, `proxy.exe`, a small Go binary. It takes the single-instance
  mutex, writes the journal, connects WARP, writes the control token, sets the
  proxy environment for OpenCode only, starts OpenCode Desktop, waits for it,
  then disconnects WARP and closes the session. It listens on nothing and has no
  API.
- the **server plugin**, TypeScript running inside the `opencode-cli.exe` service
  process. It owns `127.0.0.1:41987` (the lane proxy), `127.0.0.1:41988` (the
  control API), every `warp-cli` call, every probe, rotation, `state.json` and
  `lane.log`.
- the **GUI plugin**, TypeScript in the OpenCode desktop app. It renders the
  panel, reads the token, and calls the control API. It
  never binds, spawns, kills or writes a state file.

Only the server plugin acts. The other two are clients with different
privileges: the launcher may end the session, the GUI may not.

## 1. Ports and transport

Two listeners, both IPv4, both bound to `127.0.0.1` and never to `::`, `0.0.0.0`
or an interface address:

| Address | Owner | Purpose |
| --- | --- | --- |
| `127.0.0.1:41987` | server plugin | HTTP/CONNECT proxy |
| `127.0.0.1:41988` | server plugin | control API |

`41987` carries proxy traffic and is documented only for what the plugin
guarantees: it accepts `CONNECT`, it answers every request whether the lane is
pinned to WARP or dialling direct, and it is closed only when the plugin is
unloaded. It is never authenticated with the control token; the token exists for
`41988` alone.

`41988` carries JSON only and always requires the token (section 2). `41989` is
deliberately unused: the launcher listens on nothing. `40000` and `42914` belong
to WARP and to OpenCode's managed service; this product neither binds nor probes
them.

Plain HTTP, no TLS, no cookies, no redirects. Every request and reply body is
`application/json` except where an endpoint says otherwise. Both listeners bind
`127.0.0.1` exclusively, so a second lane fails to bind instead of silently
sharing the port.

Only one lane can exist per machine. Two OpenCode servers can run at once, the
desktop's service and a terminal `opencode`, and the second one to load the
plugin finds both ports taken. It then stands down: one log line, no `state.json`
write, no probe, rotate or repair timer, and no change to the environment, which
still names the owner's proxy. Inside the owning process a plugin rebuild
evaluates the module again; the lane handle and its reference count live on
`globalThis`, so the copy that loads next reuses the running lane instead of
binding a second one, and the lane stops only when the last copy unloads.

## 2. Authentication

The launcher writes a control token to

```
%LOCALAPPDATA%\Proxy\token
```

before it starts OpenCode, and deletes it when the session ends. The file
contains exactly 64 lowercase hexadecimal characters (32 random bytes) followed
by a single trailing newline. No prefix, no JSON, no expiry. The file inherits
the default `%LOCALAPPDATA%` ACL; Proxy does not change it, and the launcher
removes the file at session end.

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
launcher does not keep a copy after it writes the file. The GUI plugin reads it
once; if the file is missing, unreadable, or was not written by the running
build, the panel shows that and stays inert.

The proxy listener `41987` has no token. Access to it is controlled by it being
loopback-only.

## 3. The environment contract

The lane only exists because a process on the machine is listening on `41987`.
That is the whole fail-open design, and it has three rules:

1. The launcher sets `HTTPS_PROXY`, `HTTP_PROXY`, `https_proxy`, `http_proxy` to
   `http://127.0.0.1:41987` and `NO_PROXY`, `no_proxy` to the provider hosts plus
   loopback, in the environment of `OpenCode.exe` only. It never writes these to
   a file, the registry, a profile, or `service.json`, and it never touches its
   own parent environment.
2. The server plugin binds `41987` during activation, which happens while the
   `opencode-cli.exe` service is starting and before any provider request. It
   then re-asserts the same six variables in its own process, so the values it
   verified are the values the CLI uses.
3. If the plugin cannot bind, it **deletes** those six variables from its own
   process and logs
   `WARN lane bypass: port 41987 unavailable; proxy environment cleared, dialling direct`.
   Provider traffic then goes direct through the connected WARP tunnel. A live
   proxy environment aimed at a closed port is a contract violation, and this is
   the only path that could produce one.

When OpenCode is started without the launcher there is no inherited proxy
environment. Rule 2 then does the setting as well as the checking: the plugin
asserts the six variables after `41987` binds, so a direct start still produces a
working lane and a direct start that cannot bind changes nothing.

`NO_PROXY` always contains `127.0.0.1`, `localhost`, `::1`, every provider host
derived from `opencode.json` (`providers.*.settings.baseURL` and the built-in
`api.tokenrouter.com`, `opencode.ai`, `api.opencode.ai`, `zen.opencode.ai` and
`models.opencode.ai`), the two egress-trace hosts `www.cloudflare.com` and
`cloudflare.com`, and `41987`, `41988`. Provider traffic therefore never enters
the proxy. That is a routing rule, not a preference.

The one exception is `strict`, which is off by default. While it is on, the
plugin removes the provider hosts from `NO_PROXY` and uses the same list for its
own route choice, so provider traffic reaches the listener and can be refused
with `503` while WARP does not report `connected`. The listener never becomes the
route provider traffic depends on: a refusal is the worst outcome, and turning
`strict` off restores the direct route immediately.

The embedded browser panes inside the desktop app set their own per-tab
`fixed_servers` proxy and are outside this contract. The Chromium renderer and
the updater read the Windows system proxy, not these variables, so the lane
changes neither.

The lane listener has no authentication of its own. It is bound to `127.0.0.1`,
so only the current machine can reach it, and any local process that finds the
port can use it as a CONNECT relay to any host. That is a deliberate limit of a
loopback lane: `strict` is what makes a refusal possible, and pinning egress
would not change which socket the kernel uses. The control listener on `41988`
is the only part that carries a token.

If `opencode.json` cannot be read, only the built-in provider hosts are bypassed.
A provider defined solely in that file would then be routed through the lane,
which is the one case where a custom host can enter the proxy. Health reports it
as `config_unreadable`, and the panel offers `refresh_config`.

A probe or a host response with a 2xx status is never classified as a wall,
because a successful provider body can quote those words. The host log is the
detector for a wall that arrives inside a successful stream.

## 4. Common conventions

- All timestamps are UTC, RFC 3339 with milliseconds and a literal `Z`, for
  example `2026-12-01T01:02:03.004Z`.
- Field names are lowercase snake_case. No field is ever omitted because its
  value is unknown; unknown is expressed as `null`, as `"unknown"` where the
  field is a status word, or as the value `true`/`false` where the field is a
  boolean. A reader treats a missing field the same way it treats a corrupt
  file: as "not clean", never as "clean".
- The plugin answers `200` when it has done what the caller asked, `202` when it
  has accepted work that finishes after the reply, `400` for a malformed or
  closed-set-invalid request, `401` for authentication, `404` for an unknown
  path, `405` for a known path with the wrong method, and `409` when an
  identical long-running action is already in flight. `500` is reserved for a
  bug and is always accompanied by one `ERROR` log line.
- A `4xx` reply means nothing was changed. The plugin validates the whole
  request body before it applies any part of it.
- Replies are small, single-shot, and complete. There is no streaming endpoint,
  no long poll and no SSE. The panel polls every 3 s and may force one refresh.
- Idempotency is stated per endpoint. Repeating an idempotent call with the same
  body has the same effect as calling it once, and both calls answer with the
  same status and the same body.

Status codes in this document are the whole set the panel may branch on.
Anything else is treated as a broken plugin.

## 5. `GET /health`

The one endpoint that describes the lane. The panel calls it on every poll; the
launcher never calls it, because the plugin starts after OpenCode does. Safe,
read-only, idempotent, no side effects.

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
  "rotation_count": 0,
  "wall_pause_until": null,
  "tunnels": 0,
  "blacklist_size": 0,
  "resume": { "pending": 0, "last_at": null, "available": true },
  "warp_cli": "C:\\Program Files\\Cloudflare\\Cloudflare WARP\\warp-cli.exe",
  "settings": {
    "auto_resume": true,
    "auto_repair": true,
    "auto_rotate": false,
    "auto_rotate_seconds": 300,
    "strict": false,
    "verbose_logs": false
  },
  "issues": []
}
```

Field meaning:

- `state` is `running`, `bypass` or `stopping`. `bypass` is the fail-open latch:
  the plugin is alive, `41987` is still listening, and every new connection is
  dialled direct. `stopping` is entered when the plugin unloads and is never
  left.
- `mode` is `lane` or `bypass`, and mirrors what `41987` does right now.
- `pid` is the `opencode-cli.exe` process id, because that is the process that
  owns the listener.
- `generation` is the journal generation of the current session, read from
  `journal.json`, so a client can tell a restarted lane from the one it was
  talking to.
- `since` is when the current `mode` began.
- `last_success` is the last probe that returned any HTTP answer, including
  `403` and `429`. `failures` is the current consecutive failed-probe count.
- `rotation.source` is `manual`, `wall` or `timer`; it is `null` only while no
  rotation has been requested this session. A held request records its source
  with `state: "holding"`, so the panel can name what is waiting.
  `rotation.state` is `idle`, `holding`, `connecting` or `verifying`.
  `rotation.result` is `fresh`, `reused`, `down`, `unreachable` or `null`.
  `cooldown_until` is set for 180 s after a failed rotation.
- `wall_pause_until` is the 00:00 UTC boundary the guard is paused to, or `null`.
- The guard's pause and blacklist are per-process. A restart clears them, and
  `state.json` keeps the last written values for the panel only.
- `rotation_count` is how many rotations reached `fresh` since this process
  started. `tunnels` is the number of upstream sockets currently open through
  `41987`, whichever route label they carry, because in `tun` mode every one of
  them egresses through WARP. `blacklist_size` is the number of `/64` values
  skipped for the rest of the UTC day.
- `resume.pending` is the number of chats recorded as walled and not yet
  continued; `resume.last_at` is the last attempt, and `resume.available` is
  `false` when the host context exposes no supported way to continue a session.
- `warp_cli` is the resolved client path, or `""` when none was found.
- `settings` is the effective `settings.json` content, so the panel does not need
  a second read to draw its toggles.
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
`refresh_config`, `restart_lane`, `open_warp_app`, and is `null` when no
automated fix applies. `fix_label` is the exact text the panel shows; when it is
absent the panel shows the fix id and never invents wording.

`200` is returned in every `state`, including `bypass` and `stopping`, because a
degraded lane is still an answerable plugin. A client that sees `401`, a
connection error, a timeout, or a body it cannot parse must treat the lane as
unavailable and must not retry in a loop.

## 6. `GET /warp`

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
  fact from `disconnected`, and the panel labels it "WARP daemon not running".
- `unknown` means the daemon answered but the output could not be classified.
  It is never treated as connected and never triggers a rotation.
- `detail` is the raw readback, or `null`. If the status is `unknown`, the plugin
  has written the raw output once to `lane.log` for this session.
- `readback_at` is when the plugin last asked, not when this request arrived. A
  cached answer younger than 12 s may be returned; older than that the plugin
  asks again.

`status` reflects a live status read plus readback, never a zero exit code from
`warp-cli`, and never an inference from a failed model request.

## 7. `POST /control`

The single action surface for the panel. One closed set of action names; the
plugin never accepts a free-form command, a shell string, a file path or a
program name.

Request:

```json
{ "action": "rotate_now" }
```

`action` is required and must be one of the names below. Arguments appear as
sibling fields. Any other `action`, any missing required argument, or any
argument of the wrong type is `400` with `{"error":"bad_request","detail":"..."}`
and changes nothing.

Common reply `202` — work accepted, and a toggle that completes inline may
answer `200` with the same body:

```json
{
  "action": "rotate_now",
  "accepted": true,
  "state": "running",
  "message": "rotation started"
}
```

`message` is one short sentence the panel may show verbatim. `state` is the
lane's state after the call. Action-specific fields are listed in the table.

| `action` | Arguments | Effect |
| --- | --- | --- |
| `stop_lane` | none | Enters `bypass`: new connections dial direct. `41987` stays open and keeps answering. |
| `resume_now` | none | Leaves `bypass` and pins OpenCode hosts to WARP again, subject to recovery rules. Refused during a rotation. |
| `rotate_now` | none | Starts a manual rotation immediately. Manual beats wall and timer, and cancels a pending lower-priority rotation. |
| `repair_everything` | none | Identical to `POST /repair` (section 8) with no body. |
| `restart_lane` | none | Closes and rebinds `41987` and `41988` in place. The panel confirms first because a stream drops. |
| `warp_launch` | none | Starts the WARP app through one fixed path, with no user input and no shell. Polling `/warp` is the caller's job. |
| `clear_blacklist` | none | Clears the day-scoped `/64` blacklist. |
| `copy_diagnostics` | none | Returns `diagnostics`, a JSON string. The panel shows it in a read-only box, selects it, and copies it when the renderer allows clipboard access. |
| `apply_fix` | `fix: string` | Runs exactly one of the health fix ids and answers with `fix` and `fix_result` (`ok`, `skipped` or `failed`). |
| `auto_resume` | `on: bool` | Persists the toggle and echoes the effective value. |
| `auto_repair` | `on: bool` | Persists the toggle and echoes the effective value. |
| `auto_rotate` | `on: bool`, `seconds: int` | Persists the toggle and interval; `seconds` is required when `on` is `true` and must be an integer from 60 to 86400. |
| `strict` | `on: bool` | Strict per-host bypass. It may refuse an OpenCode request; it can never make provider access depend on the lane. |
| `verbose_logs` | `on: bool` | Persists the toggle; takes effect on the next line written. |

Replies for the toggle actions add the effective value:

```json
{ "action": "auto_rotate", "accepted": true, "state": "running",
  "message": "auto-rotate on", "auto_rotate": { "on": true, "seconds": 300 } }
```

`rotate_now` adds `rotation`, shaped as in `/health`. `stop_lane` and
`resume_now` add `mode`. `copy_diagnostics` adds `diagnostics`.

Failure cases, each with a stated status:

- Unknown `action`, malformed JSON, or a bad argument: `400`, nothing changes.
- `rotate_now` while a rotation is already running: `409` with
  `{"error":"busy","detail":"rotation in progress"}`; the running rotation is
  not disturbed and no second one is queued.
- `repair_everything` while a rotation is running: `409`, same shape, because a
  repair must not fight the ladder for the tunnel.
- `resume_now` while a rotation is running: `409`, same shape.
- `restart_lane` while the lane is already `stopping`: `409`.
- `repair_everything` while a repair is running: `409` (section 8).
- Any action while `stopping`: `409`, and within 2 s the listener closes and the
  call becomes a connection error.

Idempotency: every toggle is idempotent for the same body. `stop_lane` and
`clear_blacklist` are idempotent. `resume_now` is idempotent when the lane is
already in `lane` mode (answers `200` with "already live"). `rotate_now` and
`restart_lane` are the two actions that ask for a new event, so a repeat after
the first completed is a new request, not a duplicate; the plugin does not
deduplicate requests that arrive at different times.

The plugin may refuse an action it cannot honour. A refusal is a `200` with
`"accepted": false` and a `message` plus `detail` naming the reason, when the
action is valid but not possible right now for a reason other than busy. It is
never a silent no-op and never an optimistic success: the panel renders the
reply as received and refreshes health afterwards.

`GET /log` is the read-only companion the panel needs for its log viewer. It is
safe, idempotent, takes no arguments, and answers `200`:

```json
{ "log": "2026-12-01T01:02:03.004Z INFO lane ..." }
```

`log` is at most the last 8 KiB of `lane.log`, so the reply stays small. `405`
is the answer to any other method.

## 8. `POST /repair`

"Repair everything", as one bounded action. This is the same work the
`repair_everything` control action performs, and both share one single-flight
lock, so a panel button and an automatic repair cannot run it twice.

Request: `{}` or no body.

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

- The plugin computes health at entry, runs applicable fixes worst-first, each at
  most once, up to two rounds, inside a 30 s total budget.
- `done`, `failed` and `manual` are always arrays. `manual` lists what the plugin
  will not do and what the human must do; it is not an error.
- `repair_warp` is deferred while a model response is streaming, for at most
  60 s, then runs. That deferral counts against the caller's patience, not
  against the 30 s of work.
- `restart_lane` is never deferred, but the panel asks for confirmation before
  calling it because it drops the stream.
- `health` is freshly computed after the last fix, so the caller does not need a
  second call to learn the result.
- Every fix that changes something appends one line pair to `changes.md`.

Failure cases:

- A repair already in flight: `409` with
  `{"error":"busy","detail":"repair in progress"}`. No repair is queued.
- A malformed body: `400`.

Idempotency: calling `/repair` twice in a row is allowed and runs the ladder
twice; a fix that is no longer needed is not attempted and does not appear in
`done`, while one that runs without changing anything reports
`"result": "skipped"`. The endpoint is not deduplicated across time, only
single-flight at any instant.

## 9. `state.json`

The plugin's own liveness record, written atomically (temp file in the same
folder, then rename) and read with defaults on any parse error. It is not a
recovery input in the way the journal is; it is what a reader looks at to see
whether the lane thinks it is running.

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
  recorded; `pid` is the `opencode-cli.exe` pid; `started_at` is when this lane
  began.
- `listen` is what was actually bound, so a reader never assumes a port.
- `last_probe.result` uses the probe vocabulary `ok`, `proxy_down`, `offline`,
  `timeout`, `upstream`, `checking`, `unknown`; `latency_ms` may be `null`.
- `rotation` uses the same shape as in `/health`.
- `wall_pause_until` is the 00:00 UTC boundary the guard is paused to, or `null`.

A stale file that says `running` with no listener is exactly the failure the old
lane left behind, so no reader may treat this file as proof that the lane is
alive. Only `/health` is proof.

`settings.json` sits beside it and holds the five toggles that section 7 says
persist plus the interval: `auto_resume`, `auto_repair`, `auto_rotate`,
`auto_rotate_seconds`, `strict`, `verbose_logs`. It is written atomically in the
same way and is read at activation with the documented defaults on any error.
The default interval is 300 seconds; the panel shows and accepts it as `5m`,
`90s`, `1h 30m` or `2:30`. The effective values also appear in
`/health.settings`, which is what the panel reads; the file is the durable copy,
not a second source of truth.

## 10. `journal.json`

The only file the recovery layers read to decide what to undo. It is owned by the
launcher and by nothing else; the plugin never writes it. Everything in it is
always present; a missing field is never treated as "clean", and a file that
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
- `session_started_at` is written before WARP is touched.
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
- `forced_reset` is `false` until the reaper finishes a session that the launcher
  did not close, then `true`. `reset.ps1` removes the journal instead of editing
  it, so the next launch starts a new generation with `forced_reset: false`.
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

Rotation is deliberately not a journal event. A rotation ends with WARP
connected and the lane running, or with the lane in `bypass`; neither changes
what a reset must undo, which is only "disconnect if the session did not end
clean". Rotation is recorded in `state.json`, in `lane.log` and in `changes.md`.

Writing rules that the recovery layers depend on:

- Written atomically, every time, in the same folder as the file it replaces.
  No reader ever sees a half-written journal.
- Written before the first WARP change of the session and before each disconnect.
- A corrupt journal is moved aside with a timestamped suffix and a fresh one is
  created. It is never deleted, because it is the only record of what was done.
- `session_end: true` together with `warp_left_connected: false` is the only
  combination that means clean. Every other combination, including unreadable,
  means a reset is due.
- Internal writes are not `changes.md` events. The journal is the machine's
  record; `changes.md` is the human's.

## 11. Who reads what, and when

- **Launcher, at start:** takes `Local\proxy-lane`, waits up to 20 s for a reaper
  from a previous session, reads the journal and kills a recorded leaked daemon
  that still matches PID, image and start time, disconnects WARP if the last
  journal entry was not clean, writes a fresh journal generation, reads
  `opencode.json` for provider hosts, writes the token, sets the proxy
  environment, starts `OpenCode.exe`, records its daemons, and waits.
- **Launcher, at OpenCode exit:** writes `session_ended_at`, runs
  `warp-cli disconnect` once, reads status every second until `Disconnected` or
  a 10 s deadline, writes `session_end` and `warp_left_connected`, deletes the
  token, closes the job, exits. It never calls an HTTP API, because there is
  none.
- **Reaper:** reads the journal only when the launcher handle closes. It
  disconnects WARP, verifies, deletes the token, confirms both ports are free,
  rewrites the journal with `forced_reset: true` and the result, and exits. It
  has no listener, no proxy and no health endpoint, and it never connects WARP.
- **Server plugin, at activation:** reads `journal.json` for `generation` and
  `opencode.json` for bypass hosts, writes the control token if it is missing or
  malformed, binds both ports, sets `state: running`, starts the probe loop and
  the rotation timer. At unload it closes both listeners, writes `state: stopped`
  and removes `process.env` proxy values, so a dying lane cannot leave a live
  environment behind.
- **GUI plugin:** the Electron main entry reads the token and calls `GET /health`
  every 3 s, `GET /warp` and `GET /log` on the same poll, and `POST /control`
  when the user clicks. The renderer never reads the token and never opens a
  socket. Without a listening `41988` the panel says "lane off" and nothing is
  clickable.

## 12. Launcher process contract

`proxy.exe` has no API, no listener and no JSON. It accepts:

| Flag | Meaning |
| --- | --- |
| `--version` | print the version and exit `0` |
| `--log-level <level>` | `debug`, `info`, `warn`, `error`; default `info` |
| `--reaper <pid>` | reaper mode for the given launcher pid; exits silently when the journal is already clean |
| `--no-launch` | do every bootstrap step and exit without starting OpenCode, for diagnostics |
| `--opencode <path>` | start that executable instead of the discovered `OpenCode.exe` |

Exit codes that a caller may branch on:

| Code | Meaning |
| --- | --- |
| `0` | clean: OpenCode exited, WARP verified disconnected, token removed |
| `2` | another launcher owns the lane; prints "lane already running, pid N" and starts nothing |
| `3` | OpenCode exited but the WARP disconnect was not verified |
| `4` | bootstrap failed before OpenCode started; nothing is left behind |

Any other non-zero exit is a start refusal, and the reason is in `launcher.log`.

One lane per user: one launcher, one `41987`, one `41988`, one job object. A
second launcher exits `2` without touching the running lane. Its own process id
is written to `%LOCALAPPDATA%\Proxy\launcher.pid` so that message can name a real
pid even when the run has no other state.

## 13. `lane.log` and retention

Two writers, one format, both under `%LOCALAPPDATA%\Proxy\logs`:

- `lane.log`, written by the server plugin, component `lane`, `proxy`, `warp`,
  `guard`, `control`, `repair`, `resume`, `changes`.
- `launcher.log`, written by the launcher and the reaper, component `launcher`,
  `reaper`.

One line per event, UTF-8, LF, no wrapping:

```
2026-12-01T01:02:03.004Z LEVEL component message
```

- The timestamp is UTC, RFC 3339 with milliseconds and `Z`.
- `LEVEL` is one of `DEBUG`, `INFO`, `WARN`, `ERROR`, uppercase, fixed width by
  convention.
- `component` is one token with no spaces.
- `message` is the rest of the line. It carries the facts that make a line
  actionable, and it never carries the control token, a provider key, or a full
  request body. Newlines inside a message are escaped, so one event is one line.
- A request line names the host, the route (`warp` or `direct`), the status and
  the elapsed milliseconds.
- The 20 s budget is written as one `INFO reaper` line at exit, with each item's
  final state.

Rotation and retention, applied to both files independently:

- The live file is `<name>.log`. At each hourly boundary it is renamed to
  `<name>-<YYYYMMDDTHH>.log` in the same folder and a new `<name>.log` starts.
  A live file that already belongs to the current hour is not renamed when a
  process starts, so a restart does not split the hour.
- Every file older than 24 hours is deleted at each rotation and at every start.
  That is 24 files, no compression, no archive, exactly one day.
- Rotation and appends are serialised inside each writer, so a writer appends to
  either the old file or the new one and no line is lost.
- `journal.json` and `changes.md` are records, not logs, and are outside this
  window. `changes.md` keeps its own 1 MB rotation and is never deleted by the
  product.

## 14. Deliberately absent

For the avoidance of doubt, because the old lane failed by adding these:

- No second executable beyond the launcher. The plugin process is
  `opencode-cli.exe`; there is no separate proxy, daemon, tray app or service.
- No endpoint starts a lane. The panel can stop, resume, repair and rotate. The
  lane is a plugin, so it exists whenever OpenCode runs; only `proxy.exe` adds a
  journal, and so only it can promise a disconnect at session end.
- No endpoint accepts a shell command, a program name, a URL to fetch, a file
  path to write, or a PID to kill as caller-supplied data. `warp_launch` is one
  fixed path inside the plugin.
- No endpoint writes `opencode.json` or `service.json`, and none changes WARP
  mode, scope, or the registration.
- No endpoint proxies, listens on, or reports port `40000`, and none probes
  `42914` except as a read-only conflict signal.
- No shutdown endpoint. The lane ends when its host process ends, and the
  launcher's disconnect is what makes that safe.

## 15. Install layout

The plugin loads from a directory, so the install is a copy and nothing else.
`%USERPROFILE%\.config\opencode\plugin\proxy\` holds exactly two files:

| File | Built from | Loaded as |
| --- | --- | --- |
| `server.js` | `plugin/dist/server.js` | the server plugin, default export `{ id, setup }` |
| `gui-experimental.cjs` | `plugin/dist/gui.cjs` | the GUI bundle, default export `Plugin.define({ setup, main })` |

There is no `package.json` in that folder on purpose. OpenCode's loader reads a
`name` and an `exports` map from it when present, and then resolves
`<name>/gui-experimental` as a package specifier; with no `package.json` it
takes the file-name branch and looks for `gui-experimental.cjs` and
`gui-experimental.js` beside `server` instead. The file-name branch is the one
that works from a plain directory.

The loader scans `<config>\plugin\` for server parts, and that scan alone loads
the lane. OpenCode Desktop loads a plugin's GUI part only for plugins listed in
the global `opencode.json(c)`, so `install\install.ps1` adds one entry to that
file's `plugins` array:

```json
"plugins": ["C:/Users/<name>/.config/opencode/plugin/proxy"]
```

The edit keeps every other key and every other plugin, uses an atomic replace,
and is skipped when the entry is already present. It is the only config edit the
install makes; the entry is what makes the panel and the commands appear. A
file that is JSONC with comments is left untouched, with one warning naming the
line to add by hand: the lane still works, but its GUI stays hidden. The reset
removes that entry, including one under the previous product name, and leaves the rest of the file as it is.

The loader scans both `<config>\plugin\` and `<config>\plugins\`. Installing
under both names would load the lane twice and the second bind fails, so exactly
one of the two must exist. `install\install.ps1` writes the first and warns when
the second is present. `reset.ps1` removes both.

`%LOCALAPPDATA%\Proxy\proxy.exe` is the launcher. Nothing is added to
`cli.json` or `service.json`: the lane's only config touch is that one plugin
entry.

The same folder holds `token`, `journal.json`, `state.json`, `settings.json`,
`launcher.pid`, `changes.md` and `logs\`. The installer adds one pair,
`baseline\opencode.json.sha256` and `baseline\service.json.sha256`: the first is
taken after the plugin entry is added, the second hashes `service.json` as found.
Neither config is backed up, and `service.json` is never written. `reset.ps1`
reads those hashes only to report a later hand edit; it never restores a config.

## 16. `changes.md`

`%LOCALAPPDATA%\Proxy\changes.md` is the audit trail for every effect outside the
product folder. It is append only: no line is ever rewritten or removed.

One entry per line, JSON, the ten fields in this order every time:

```
{"id":"...","phase":"start","time":"2026-12-01T01:02:03.004Z","actor":"launcher","action":"warp connect","from":"Disconnected","to":"Connected","location":"tunnel","revert":"warp-cli disconnect","result":"pending"}
```

| Field | Meaning |
| --- | --- |
| `id` | unique per change; the `start` and `end` entries of one change share it |
| `phase` | `start` before the attempt, `end` after it |
| `time` | UTC, RFC 3339 with milliseconds and `Z` |
| `actor` | `launcher`, `reaper`, `lane`, `install` or `reset` |
| `action` | what is being changed, in plain words |
| `from` | the value or state before |
| `to` | the value or state after, or the value being sought |
| `location` | exact path, port, service name, process or tunnel state: the search key |
| `revert` | one command or one sentence that undoes it |
| `result` | `pending` for `start`, then `ok`, `refused`, `unknown` or `failed` |

A `start` with no matching `end` is the fingerprint of a machine that died during
that change, so the pairs are what makes the file usable after a crash.

Writers take `changes.lock` beside the file with an exclusive create, waiting at
most 2 s; a lock older than 10 s is treated as abandoned and removed, so a crash
cannot wedge the log. The launcher, the plugin and the installer all use that one
file. If a writer cannot take the lock in time it appends anyway and logs one
warning: a stuck log is worse than a rare, warned interleave, and every line is a
single append. At 1 MB the file is renamed to `changes-<UTC>.md` and a fresh one
starts; rotations are never deleted by the product.

`reset.ps1` copies the live file and every `changes-*.md` rotation to
`%LOCALAPPDATA%\Proxy-history\` before deleting the product folder, taking the
same `changes.lock` first, and `-KeepLogs` keeps them in place instead. The reset
appends one `actor: reset` entry, `phase: end`, to that preserved copy: the same
one-line JSON shape with the ten fields in order, so a reader never meets a
different format. Nothing deletes `Proxy-history`; it is the surviving record.

The reset refuses to run while `opencode-cli`, `opencode-pty` or `OpenCode` is
running, unless `-Force` is passed, because the lane and the journal belong to
those processes. `-DryRun` changes nothing and uses the same exit codes: `0` for
a clean preview, `1` when it found something that needs attention.
