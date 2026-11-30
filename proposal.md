# DO NOT RUN TESTS OR IMPLEMENT UNLESS STATED

Status: proposal only. Nothing here is implemented. No test, build, install or
process has been run for this proposal. Every claim marked with a bracketed file
name was read directly from that file in this repository; claims marked
`[inferred]` are deductions and are listed in section 18 so they can be
challenged. Section 19 lists the few actions that need the user rather than this
document.

This file is the locked contract. `plan.md` stays the long-form plan; if the two
disagree, this file wins until it is changed in writing.

## 0. Evidence base

### 0.1 Objects

| Object | Size | What it is |
| --- | --- | --- |
| `yo.json` | 2.7 MB, 518 messages | session dump of the Python lane: self-kill, WARP mode probe, wall behaviour |
| `proxy.json` | 1.6 MB, 267 messages | session dump of the TypeScript lane: the second lockout |
| `snapshot/recovered-src/` | 15 files | source of the deleted TS lane |
| `snapshot/installed-plugin/`, `old-poison/cooly/` | 3 files each | built copies, byte-identical, see 0.2 |
| `plugin/` | 11 files | current scaffold |
| local reference trees | not in the repo | earlier implementations, read for behaviour only |
| `…/README.md` | 40.9 KB | the reference's own user documentation; the only place the metering rule and the Windows scope advice are stated in prose |
| `…/relay/` | 4 files | blockrelay, a server-side egress farm |
| `…/tests/` | 8 files | the only place failure semantics are asserted |
| `…/scripts/`, `…/install*`, `…/uninstall*` | 13 files | Linux lane and both installers |
| `…/src/ui/index.html`, `…/*.cjs` | 84 KB + 60 KB | dashboard markup and its bundle |
| `plan.md` | 392 lines | long-form plan |
| `.gitignore` | 31 lines | repo hygiene |

### 0.2 Duplicate objects

`old-poison/cooly/` and `snapshot/installed-plugin/` are byte-identical:
bundle `C0630379…` (60 047 bytes), `README.md` `9BB244D4…` (5 689 bytes),
`package.json` `8C672E4B…` (556 bytes). Both are builds of
`snapshot/recovered-src/`, so only the source is treated as evidence.
`[hash check]`

### 0.3 Coverage

Every file in 0.1 has now been read end to end except three that cannot carry a
decision: `plugin/package-lock.json` (generated, 34 KB), `assets/ui-preview.png`
(an image) and the 60 KB minified `gui-experimental.cjs`, which is byte-identical
to the copy already hashed in 0.2 and adds nothing over `recovered-src`.

That includes the second-pass reads this revision added: `README.md` in full,
`relay/blockrelay.py` (1 865 lines), `relay/warpgate_pool.py` (724 lines),
`relay/blockrelay.service`, `relay/config.example.json`, `relay/README.md`,
`tests/test_relay.py` and `tests/test_desktop_brand.py` in full,
`src/ui/index.html` (2 170 lines) including all renderer logic,
`src/desktop_brand.py`, both `build_*.ps1`, `scripts/build_common.ps1`,
`scripts/doctor.sh`, `warp-keeper.sh`, `zen-guard.sh`, `zen-lane.sh`,
`zen-hop.sh`, `install.sh`, `install.ps1`, `install.bat`, `uninstall.sh`,
`uninstall.ps1`, `uninstall.bat` and `assets/README.md`. Nothing in the
reference is now cited from a symbol index alone.

### 0.4 Reference licence

Nothing in this repository is copied, vendored or redistributed from any earlier
implementation. The earlier trees were read for behaviour only; every line here
is written fresh, so no third-party notice applies and none is claimed. The
readme states plainly that no prior implementation is included.

## 1. Product

An OpenCode Desktop plugin for Windows that puts the WARP rotation lane where it
belongs: inside OpenCode, started when OpenCode starts, gone when OpenCode exits.

Runtime dependencies, and only these:

- Windows 10/11
- Cloudflare WARP (`warp-cli.exe`)
- OpenCode Desktop 2.x
- our plugin bundle, one Go child binary, and the launcher that owns both

No Python, no Tor, no relay, no electron/asar patching, no separate service, no
task that outlives the OpenCode session it started. `[requirements.txt,
warp_keeper.py, tor_manager.py, proxy_chain.py, desktop_brand.py, relay/]`

The launcher is a process, not a service: it exists only for the lifetime of the
OpenCode session it started, and it is what makes decision 1 true. It is small
on purpose — read two files, start the child, set the tree's env, wait.

No elevation. The reference needs admin only for the things this product drops —
the Windows firewall rule, the Linux iptables chain, the root keeper unit and
the sudoers entry — while its own dashboard shows a "Standard User" badge and
keeps working. Our installer writes user-scope files only and never asks for
UAC; `warp-cli` is called as the logged-in user. `[install.ps1, install.sh,
index.html]`

## 2. Locked decisions

1. **Launcher.** With the launcher, the proxy env exists only in the launched
   process tree. Without the launcher, OpenCode runs exactly as stock: no proxy
   env, no lane traffic, plugin idle. The launcher, not the plugin, owns the
   child and its job object (C7).
2. **Fail-open.** Escalation is A only. On any lane failure, traffic goes direct
   through the still-connected WARP. WARP is disconnected only inside a
   journaled rotation or when the session ends (C2, C9). No failure path may
   leave a live proxy env pointing at a closed port.
3. **Auto-resume.** On by default, one retry per wall.
4. **Rotation.** Three sources, all on: manual, wall-triggered, timed.
   Priority: manual > wall > timer.
   - Manual: immediate; a live stream may drop.
   - Wall: immediate; the stream is already dead.
   - Timer: defers while a stream is open, up to 60 s, then rotates.
   - A higher-priority rotate cancels a pending lower-priority one; the journal
     records which source won.
5. **Repository.** `Yash-Awasthi/cooly`, public, MIT. Push is for recovery
   and happens when work is stated to start, never before.
6. **Provider keys.** The 13 provider keys in the live `opencode.json` and the
   12 account keys in the session dumps are left as-is. They stay local; they
   are not part of this product.

## 3. Corrigenda to the locked list

**C1. WARP on this client has one mode.**
`warp-cli mode proxy` answers `Success` and the next `warp-cli status` still says
`Mode: Warp`; nothing listens on `127.0.0.1:40000`. Per-application isolation
does not exist here, so the plugin cannot "put only OpenCode behind WARP".
Consequence: rotation is machine-wide (section 7). `[yo.json]`

**C2. A rotation necessarily disconnects.**
Both ladders call `disconnect` then `connect`: `hop_report` in `ouc_common.py`
and `hop()` in `warp.ts`, with `_full_registration_reset` as the last resort
(600 s cooldown) and `_repair_warp_tunnel` refusing to touch a healthy tunnel.
Decision 2 therefore needs an explicit exception: **disconnect/connect is
allowed inside a rotation only, is journaled before it starts, and is bounded by
the ladder.** Outside a rotation, and outside the session-end disconnect in C9,
the connection is read-only, never driven.
`[ouc_common.py, warp.ts, zen_hop.py, test_reliability.py]`

**C3. Wall detection cannot be stdlib-only SQLite.**
The reference reads OpenCode's database with `sqlite3` to find stuck sessions
(`FreeUsageLimitError` in `zen_guard.py`; `session_message.data.finish = error`
with `provider.free-limit` and a ~17 h `retry_after`). Go's standard library has
no SQLite driver and the product forbids extra dependencies. Detection is
therefore `opencode` logs plus the HTTP 429 on the wire; the database is read
only if a `sqlite3` executable happens to be on PATH, and its absence is never an
error. `[zen_guard.py, auto_resume.py, yo.json]`

**C4. Prove the wall is block-scoped before building rotation.**
The limiter is metered **per egress block** — one IPv6 `/64` per day, reset at
00:00 UTC — per `relay/README.md`, and the guard's own latch (`FREE_WALL_HOPS_MAX
= 2`, pause to the next UTC midnight) exists for the case where two confirmed
fresh blocks still hit it. In `yo.json` the wall returned 21 s after a verified
new IP, which fits either "the `/64` did not really change" or "the wall follows
the account". `account_pool.py` exists because switching the OpenCode account
answers a wall without touching WARP. Gate: before phase 5, rotate once and
confirm the `/64` changed *as measured from `opencode.ai/cdn-cgi/trace`*, then
try one request from a second account on the same block. Either result is
allowed; building rotation without this measurement is not.
`[relay/README.md, zen_guard.py, account_pool.py, yo.json]`

**C5. `warp-cli` exit codes mean nothing.**
The reference already knows this: `warp.ts` `applyScope()` verifies by readback,
`warp_keeper.py` waits for the SOCKS port, `clean_endpoint.py` re-reads status,
and `doctor.sh` refuses to trust a bare `Connected`. Every state change must be
confirmed by a status read plus a connectivity probe; a zero exit code is never
evidence. `[warp.ts, warp_keeper.py, clean_endpoint.py, doctor.sh]`

**C6. The postmortem must quote the kill command.**
Section 13 carries the exact 18:59:44 script. Without it the postmortem is
rumour.

**C7. The child has one owner, and it is the launcher.**
The locked list, section 4 and section 5 disagreed with each other: decision 1
implies a launcher, section 4 gave the child's lifecycle to the plugin, section 5
gave the job object to the launcher, and the failure matrix let "plugin reload"
release 41987. Resolved in writing: the **launcher** owns the child, the job
object, and therefore 41987. The plugin owns the chip, the pane and the IPC
contract; it never spawns, binds, kills or restarts anything. Consequences: a
plugin crash or reload cannot disturb the lane, and "child crash" is the
launcher's restart, not the plugin's. The alternative — plugin-owned child — was
rejected because it makes the UI a reliability dependency and leaves the port
without an owner when the pane goes away.

**C8. WARP can be connected unelevated; on this client it cannot be started.**
Measured: the `CloudflareWARP` service is installed with start type `Automatic`
and is currently `Stopped`, and its DACL grants Interactive Users
`CCLCSWLOCRRC` — query and read, no `RP` (start) and no `WP` (stop). An
unelevated launcher therefore cannot start the service, and this product still
does not ask for elevation. Consequences:

- The launcher cannot promise "WARP started". It can promise "WARP connected
  whenever the daemon is reachable".
- One-time, user-initiated setup: start the service once (`Start-Service
  CloudflareWARP` in an elevated shell, or open the WARP app). Because the start
  type is `Automatic`, it then survives reboots. Nothing is installed or
  scheduled by this product to make that happen.
- Every launch, owned by the child: probe the daemon. Unreachable means lane
  off, reported, with a pane action that opens the WARP app, and a retry every
  60 s for 10 minutes. Reachable and `Disconnected` means `warp-cli connect`,
  wait up to 20 s for `Connected`, and verify by status readback (C5). Only then
  is the lane live.
- The service is never stopped. WARP is connected at start and disconnected at
  session end (C9); `reset.ps1` disconnects a leftover lane connection and
  leaves the service exactly as it found it.

**C9. The session owns the tunnel: connect on start, disconnect on end.**
Chosen over "leave WARP as the user left it" for one predictable rule: while
OpenCode is closed, this product leaves no VPN behind. Consequences:

- At start: if the daemon answers and WARP is `Disconnected`, the child runs one
  `connect` and waits for `Connected` by readback.
- At graceful end: the child runs `warp-cli disconnect`, waits for
  `Disconnected`, verifies, and only then exits.
- "Session end" means the OpenCode **process** exits, not the window closing
  (3a). The WARP service keeps running; only the tunnel is disconnected (2a).
- A hard kill of the launcher skips the graceful disconnect, because the job
  kills the child instantly. That is what the reaper in C10 covers: within 20 s
  of the launcher ending, WARP is disconnected and the journal is final. Power
  loss is still repaired at the next launch, which disconnects before
  connecting. `reset.ps1` does the same on demand.
- This is the only place besides a journaled rotation where a disconnect is
  allowed, and it is machine-wide: every app loses WARP when the session ends.
  That is intended.
- The disconnect is unconditional (2b): it runs even if WARP was already
  connected before the session started. The rule is "no tunnel after the
  session", so there is no prior state to remember or restore; the journal
  records what it found at start for auditing only.
- Connecting at start is machine-wide too. While the session runs, all traffic
  uses WARP, not just OpenCode's (C1).

**C10. A 20 s reaper makes the reset certain whenever Windows is running.**
With 1a, killing the launcher left WARP connected because the job object kills
the child instantly. A dead process cannot clean up after itself, so the only
way to cover that case is a second, tiny process that is waiting anyway.

- At session start the launcher starts one extra instance of the same binary in
  reaper mode: `cooly.exe --reaper <launcher-pid>`. It has no window, no
  listener, no proxy, no config access, and it is deliberately **outside** the
  job object.
- The child stays in the job with `KILL_ON_JOB_CLOSE`, so the kernel guarantee
  for the proxy and the lane port is unchanged.
- The reaper waits on the launcher process handle. When the launcher ends it
  reads `journal.json`. A journal that already records `session_end: true` and
  `warp_left_connected: false` means work is done and it exits silently.
- Otherwise it performs the forced reset inside a hard 20 s window measured
  from `session_ended_at` in the journal: `warp-cli disconnect`, readback until
  `Disconnected` or deadline, delete the control token, confirm 41987 and 41988
  are free, rewrite the journal with `forced_reset: true` and the result, exit.
- It never connects WARP, never starts or stops the service, never restarts the
  child, never writes `opencode.json` or `service.json`, and never runs past
  the deadline. A `warp-cli` invocation that hangs is killed at the deadline
  and recorded as failed, not retried forever. If the reaper itself hangs, it
  kills itself; the next launch and `reset.ps1` are the remaining layers.
- A new launch inside the reaper's window is normal, not a conflict. The
  launcher takes a named single-instance mutex, waits up to 20 s for a reaper
  **from a previous session** to exit, then disconnects before it connects. The
  journal carries a generation id, so a finishing reaper can never overwrite a
  newer session's entry. The launcher never waits for the reaper it starts
  itself, and the reaper never waits for anything the launcher holds; each wait
  has one owner and one deadline, so the pair cannot deadlock.
- Cost, recorded in section 20: two `cooly.exe` processes during a session
  (one idle), and after a killed launcher one survives for at most 20 s. This
  is the single exception to "nothing outlives the session", and it exists only
  to end the session's effects.
- Power loss and BSOD remain uncovered by definition: nothing runs after power
  is gone. Those are reconciled at the next launch, which disconnects before it
  connects.

**C11. OpenCode's background daemon is not the app, and the lane must not leak
into it.** Measured while the desktop app was open:

- `opencode-cli.exe serve --service` (pid 20340) started 16:23:08, eleven
  minutes after boot and seven hours before the running `OpenCode.exe`
  (pid 8248, 23:28). Its parent PID no longer exists, so it was spawned
  detached and survived the process that created it.
- It owns `opencode-pty.exe` (pid 2868, `daemon --runtime-dir
  %USERPROFILE%\.local\state\opencode\pty`). That is why a pty process is still
  listed after X closes the window.
- The app itself is pid 8248 plus four Electron children (GPU, network,
  renderer, crashpad), all parented to 8248.

Consequences:

- Session end is the exit of the `OpenCode.exe` the launcher started (3a). What
  the daemon does afterwards never extends the session.
- The launcher never stops, kills or proxies a daemon that existed before the
  session. It is OpenCode's, shared with the CLI, and not ours.
- The risk is inheritance: if the app spawns that daemon while the proxy env is
  set, the detached daemon keeps `HTTPS_PROXY=127.0.0.1:41987` after the port
  closes. That is the stale-env class without the firewall rule.
- Prevention, before the env is set: the launcher checks for
  `opencode-cli serve --service`. If one is running, the app uses it and nothing
  can inherit. If none is running, the launcher starts one itself from the
  newest `%APPDATA%\ai.opencode.desktop\cli\*\opencode-cli.exe` with
  `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` and `NO_PROXY` removed, and waits for
  its pipe. A failure here is logged and the session still starts.
- Backstop, chosen as 7b: nothing is killed at session end. At exit the
  launcher enumerates any `opencode-cli.exe` or `opencode-pty.exe` created
  after `session_started_at` and writes them to the journal as
  `session_daemons: [{pid, image, started}]`. The next launch reads that list,
  checks that the PID, image and start time still match, kills those processes
  before it sets its own env, and then starts from a clean daemon.
  `reset.ps1` performs the same check on demand. A daemon that predates the
  session is never in the list and is never touched.
- Accepted cost of 7b: between the end of one session and the start of the
  next, a daemon spawned during the session keeps the dead proxy env. Only that
  daemon and the shells it spawns see `127.0.0.1:41987` refused; every other
  application is unaffected, there is no system proxy and no firewall rule, and
  the connection fails immediately rather than hanging.
- The pane labels these "OpenCode background service, not the lane", so their
  survival after X is expected, not a fault.

**C12. Deterministic defaults for what the earlier sections left open.**
Each item below is now a rule, not a judgement call.

**12.1 Environment isolation.** The launcher builds one explicit environment
block for every process it creates: child, reaper and OpenCode.
`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY` and their lowercase forms
are removed from the inherited environment first, then set exactly once, for
OpenCode only. The child and the reaper always get the stripped block, including
after a crash restart, so a restarted child can never inherit the lane env and
call itself. The child's own probes and `warp-cli` calls never use
`ProxyFromEnvironment` or `http.DefaultClient`; they dial direct.

**12.2 Child restart cap.** The policy stays three restarts in 60 s. At the cap
the launcher runs one `repair everything` (C13, 30 s), then shows one native
message naming the reason and `lane.log`, waits 30 s at most, and terminates
OpenCode and closes the job only if health is still bad. It never leaves a live
proxy env aimed at a closed port, and it never restarts OpenCode afterwards.

**12.3 Sleep and resume.** The child compares a monotonic clock between ticks.
A gap longer than two probe intervals, or a wall clock that moved backwards,
counts as a resume: rebind 41987 if the listen socket is dead, probe once,
verify WARP by readback, reset the snoop timer, drop half-open tunnels. The gap
itself is not a failure; the first post-gap probe decides.

**12.4 Provider hosts.** `providers.*.settings.baseURL` is read at start and
normalised to `host[:port]`. `NO_PROXY` is those hosts plus `localhost`,
`127.0.0.1`, `::1` and the control port. If `opencode.json` is unreadable, has
no `providers`, or yields no host, the launcher **refuses to start OpenCode** and
prints why. It never runs with an empty bypass list.

**12.5 Clock.** Deadlines use a monotonic clock. The wall clock is used only for
the 00:00 UTC allowance boundary, log timestamps and journal timestamps. A wall
clock jump over 5 minutes in either direction makes the child re-evaluate the
allowance boundary once and write a `changes.md` entry `action: clock jump`.

**12.6 WARP status parsing.** `warp-cli --json status` is tried first when the
client accepts it; otherwise the English words are parsed. Anything else is
`unknown`. The first `unknown` per session writes the raw output once to
`lane.log`. `unknown` is never treated as connected and never triggers a
rotation.

**12.7 WARP turned off by the user.** The first time a probe reports
`Disconnected` during a session, the child reconnects once and verifies. If it is
`Disconnected` again after that, the child stops reconnecting for the rest of the
session, marks the lane degraded and reports "WARP turned off by you". The
allowance resets per session: the next launch performs normal bring-up (C9) and
connects again. It never disconnects WARP itself outside a rotation or session
end.

**12.8 Launcher discovery and arguments.** OpenCode is
`%LOCALAPPDATA%\Programs\ai.opencode.desktop\OpenCode.exe`, as measured. If that
is missing, the launcher reads `InstallLocation` once from
`HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\ai.opencode.desktop`.
If that also fails, it refuses and prints the expected path. Arguments after
`--` are logged and ignored in v1, because the lane owns the environment.

**12.9 One lane per user.** A second `cooly.exe` exits `2` with "lane
already running, pid N". Windows opened by the one launcher share the single
child and the single env. A window that the app opens for itself inherits the
same env because it stays inside the same process tree.

**12.10 Config edited while running.** Provider hosts are read once. The child
hashes `opencode.json` every 60 s and logs one warning if it changed; it never
applies the change. A relaunch is required, and the pane says so.

**12.11 Log rotation is serialised.** `changes.md` rotation happens under the
same named mutex as appends; a writer either appends to the old file or to the
new one, never to both, and no entry is lost.

**12.12 Reset is single-instance.** `reset.ps1` takes a local named mutex; a
second copy prints "reset already running" and exits `3` without touching
anything.

**12.12a No step may wait forever.** Every external call the reset makes is
bounded: `warp-cli` runs under a process handle and is killed at 8-10 s, WMI
queries carry an operation timeout, and every process it stops is waited on for
at most 5 s. A wedged WARP service or a stuck WMI repository therefore produces
a warning and exit `1`, never a hung reset. The same rule covers the child: the
control listener has read, write and idle timeouts, the journal and log writes
retry for a bounded time instead of blocking on a reader, and the HTTP shutdown
is capped at 2 s. No lock is held while waiting for another process, and no
process waits for a process that is waiting for it.

**12.13 Scope notes.** QUIC/UDP is not carried by an environment proxy; if the
app or a provider speaks HTTP/3 it can bypass the lane, and `--proxy-server` in
phase 8 is the fallback (section 18). `session_daemons` covers the current
user's processes only; a daemon in another Windows session is out of scope.

**C13. "Repair everything" is a bounded ladder, and it is one action.**
The reference's `fix_everything` walks health issues worst-first, runs each fix
at most once, allows two rounds, and reports done, failed and manual. Its repair
loop ticks every 25 s, caps at 6 actions per hour, cools `repair_warp` down for
900 s, defers tunnel repair while a response is streaming, and never changes the
mode, clears chats, restarts OpenCode, or deletes the registration. Adopted
with one difference: there is no separate repair loop. The snoopdog ladder is
the automatic path; repair is an explicit action.

- The child computes health at `GET /health`: issues of
  `{id, level: bad|warn|info, title, fix, fix_label}`.
- The fix set is closed: `restart_proxy`, `rebind_port`, `connect_warp`,
  `repair_warp`, `reroll_edge`, `refresh_config`, `restart_child`,
  `open_warp_app`. None of them writes `opencode.json` or `service.json`,
  installs anything, elevates, or touches a daemon that predates the session.
- `POST /repair` runs the applicable fixes worst-first, each at most once, two
  rounds, 30 s total. It returns `done`, `failed`, `manual` and fresh health.
- `repair_warp` is deferred while a model response is streaming, for at most
  60 s, then runs. `restart_child` is never deferred, but the pane confirms it
  first because it drops the stream.
- The pane has one "Repair everything" button that calls the same endpoint. The
  launcher calls it once at the crash cap before it may terminate OpenCode (12.2).
- Every repair action appends to `changes.md` with `actor: child`, so a repair
  that made things worse is still auditable.

**C14. The pane is the full control surface; the child is still the only
actor.** C7 does not change: the plugin never spawns, binds, kills or writes
outside its own pane.

- Every action goes through `POST /control` on 41988 with the token. The pane
  renders the child's reply verbatim; there are no optimistic toggles.
- Actions: stop lane, resume now, rotate now, repair everything, restart child,
  launch WARP, clear blacklist, copy diagnostics.
- Toggles, persisted by the child: auto-resume, auto-rotate and its interval,
  strict per-host bypass, verbose logs.
- Health rows carry an inline `fix` id and `fix_label` (C13).
- Log tabs: lane, proxy, warp, guard, blacklist, plus read-only tails of
  `journal.json` and `changes.md`.
- Header strip: state dot, port, and the countdown to the next timed rotation,
  borrowed from `old-poison/`'s one-line strip so the current state is visible
  without opening the pane.
- Usage block, from the recovered pane: auto-resumes, last resume, accounts
  burned, account switches, blacklisted `/64`s. Every number is read from the
  child, never computed in the pane.
- A confirmation modal guards rotate now, stop lane, restart child, and any
  repair that restarts the child. Rotate and restart drop sockets; the modal
  says so.
- Without a child the pane is inert: chip reads "lane off: launch with
  cooly", and nothing is clickable.
- Starting the lane stays launcher-only (decision 1); the pane can stop it,
  resume it, or repair it, but it cannot create one. That is the single control
  the UI does not have, and it is deliberate.

What is taken from which source, for the best version:

- Reference dashboard: the health/fix model, `Real test` tag, log tabs, 3 s
  poll plus forced refresh, diagnostics copy, confirmation modal.
- `snapshot/recovered-src/` and `plugin/`: the host integration points (chip,
  pane, IPC client) and the token-file read.
- `old-poison/`: the compact one-line status strip.
- Not taken: the `App-only` scope claim (C1), the brand patch, the firewall
  toggle, the PATH shim, and any config write.

The merge is behavioural, not textual. No file from those trees is copied into
the product; each behaviour is reimplemented against this contract, so the
result is one binary, one plugin and one owner per resource rather than four
products stitched together.

## 4. Architecture

```
cooly.exe  (launcher: reads config, owns the job object)
  ├── child (Go: proxy, WARP, watchdog, rotation, guard)
  └── OpenCode Desktop  (env set here, and nowhere else)
        plugin (TypeScript: chip, pane, IPC)
```

The launcher owns the child, the job object and therefore port 41987 (C7). The
plugin owns the chip, the pane and the IPC contract only. The Go child owns every
socket, every `warp-cli` call, all probes, the bypass latch, rotation and resume.
Two languages are not a reliability claim; the process boundary is.

The split is not forced: the plugin does not spawn, and the only file it reads
is one token, so an OpenCode plugin runtime that turns out to lack `spawn` does
not block the design.

The reference proves this split can work, in the other direction: its Linux
launcher (`zen-lane.sh`) starts a local CONNECT proxy on an ephemeral port,
exports `HTTP(S)_PROXY` **only into the child it is about to exec**, and traps
exit to kill the proxy. It refuses to start at all if the proxy does not bind,
"refusing to leak the home IP". That is exactly decision 1, and it is the model
to copy — no file outside the process tree is written. `[zen-lane.sh]`

### Ports

- `41987` — proxy, loopback only, owned by the Go child. The reference keeper
  uses the same number, so it is kept. `[warp_keeper.py, README.md]`
- `41988` — control API, loopback only, token file with owner-only ACL.
- `41989` — deliberately unused. The launcher listens on nothing; it only
  starts processes and waits.
- `40000` — WARP's own isolated SOCKS listener. It exists only in the
  reference's Linux `mode proxy` lane; on this client it never opens (C1), so
  nothing may bind to, depend on, or advertise it. `[README.md, install.sh]`
- `42914` — OpenCode's managed background service. It is not ours and is never
  bound or probed except as a read-only conflict signal; the reference's
  "Fix port conflict" stops and restarts that service through OpenCode's own
  CLI, which our product does not do. `[README.md, avatar_ui.py]`

`41987` is also the exact value the old lane wrote into `service.json` as
`HTTPS_PROXY`; that write is what outlived every process and broke the machine
after the listener died. The port number stays; the config write does not.

### Paths

User scope only; nothing outside `%LOCALAPPDATA%` and `%USERPROFILE%\.config`:

- `%LOCALAPPDATA%\cooly\` - `token`, `state.json`, `journal.json`,
  `lane.log` plus the last 24 hourly rotations.
- The token file carries an owner-only ACL. The child writes it; the plugin
  reads it; it is never passed in argv and never logged. `[inferred]`

### Shared resources, single owner

| Resource | Owner | Everyone else |
| --- | --- | --- |
| 41987, 41988 | Go child | read-only client |
| `warp-cli` | Go child | never called |
| job object, child lifetime | launcher | plugin never spawns or kills |
| `opencode.json` | installer, app closed | never written at runtime |
| `service.json` | nobody at runtime | read once for reporting; repaired offline |
| WARP connection state | Go child | read-only outside a rotation or session end |

`service.json` holds unrelated keys, including the service `password` in clear
text, so any edit must merge and never rewrite the whole object. The rule is
stronger than that: **nothing writes it while OpenCode can read it.** A stale
proxy entry is repaired by the installer or `repair` command with the app closed,
never by the plugin and never by the child. `[avatar_ui.py, install.ps1, yo.json]`

A stale entry is less dangerous than it was, because the child now owns 41987: a
leftover `HTTPS_PROXY=127.0.0.1:41987` points at a port that is listening for as
long as the launcher is up. The damage case is narrow and stated — OpenCode
started stock, with a stale env, and no child running. That state is detected at
start, reported, and fixed offline.

## 5. Lifecycle

**With launcher**

1. Launcher reads `opencode.json` provider hosts to build `NO_PROXY`, and reads
   `service.json` once for reporting. It writes neither. The child reads the same
   `opencode.json` independently, because the bypass must hold even if a client
   ignores `NO_PROXY` (section 6).
2. Launcher starts the Go child and waits for `GET /health` (max 3 s). If the child
   does not answer, the launcher **refuses to start OpenCode** and says why. It
   never starts OpenCode against a port that is not listening. In the same step
   it starts the reaper instance (`--reaper`, C10); a reaper that fails to start
   is logged and the session continues, with the 20 s guarantee reduced to the
   two remaining layers.
3. The child ensures WARP, as far as Windows allows (C8): the daemon must answer
   and report `Connected`; if it reports `Disconnected`, the child runs
   `warp-cli connect` and verifies by readback. If the daemon does not answer,
   the launcher opens the WARP app once — no elevation, verified to work on this
   client — and waits up to 20 s for the daemon. If it still does not answer, the
   lane stays off but OpenCode still starts, and the pane keeps a "Launch WARP"
   button.
4. Launcher sets `HTTP(S)_PROXY` and `NO_PROXY` for the process tree, puts the
   child and OpenCode in one job object with `KILL_ON_JOB_CLOSE`, then starts
   OpenCode.
5. OpenCode exits; the launcher sends `POST /shutdown`; the child replays the
   journal in reverse, disconnects WARP by readback, and exits; the launcher
   closes the job and verifies connectivity once. Anything still missing at
   20 s is finished by the reaper. The section below gives the order and the
   deadline.
6. The launcher reports the exit and quits. Nothing from the session survives
   beyond the 20 s deadline.

**Without launcher**

1. OpenCode starts stock: no proxy env.
2. Plugin loads, finds no proxy env, does not spawn anything, shows
   "lane off: launch with cooly".
3. Nothing is changed, nothing is written, nothing is proxied.

**Every start, launcher or not**

1. Read `service.json` and `opencode.json`; if either points at 41987 and no
   child is listening, say so. Do not write. Repair is an offline action.
2. With no child running (stock OpenCode), stop here: the pane says lane off and
   nothing else happens.
3. With a child running, read the control token file. If it is missing,
   unreadable, or older than this build, show that and stay inert.
4. Handshake plugin and child: `api`, `core sha`, `launcher sha`. Mismatch means
   do not run mixed versions; show the mismatch and stay inert.
5. Then, and only then, render the pane.

**Exit path — what happens when OpenCode closes**

1. OpenCode runs its own shutdown. The launcher only watches the process; it
   never force-kills OpenCode, because that loses drafts and chat state. The one
   exception is the child-crash cap in C12.2, which terminates OpenCode rather
   than leave it against a dead proxy. This step has no timeout: a modal dialog
   holding the app open keeps the session alive, with WARP still connected.
2. The OpenCode **process** exits. Closing a window that only hides the app to
   the tray does not count (3a); the session ends when the process does. The
   launcher writes `session_ended_at` to the journal and starts the clock.
3. The launcher sends `POST /shutdown` on 41988 with the control token, 2 s
   timeout.
4. The child enters `stopping` and does this in order: closes 41987 and refuses
   new connections, giving in-flight requests 2 s; writes
   `"state": "stopping"` and never a running state again; replays the journal in
   reverse; runs `warp-cli disconnect` exactly once, unconditionally, even if
   WARP was connected before launch, and reads status every second until
   `Disconnected`; writes the final journal entry; deletes the control token,
   closes 41988, and exits 0, or 3 if the disconnect was not verified.
5. At 10 s the launcher closes the job object regardless. A child that hangs
   cannot keep the lane port.
6. The reaper (C10) owns the rest of the deadline. It wakes when the launcher
   handle closes, reads the journal, and when the session is not cleanly closed
   it finishes the reset: disconnect, verify, delete the token, confirm both
   ports are free, rewrite the journal. Its window is `session_ended_at + 20 s`
   when the journal has that line; when the launcher was killed it uses 20 s
   from its own wake-up. It may not run past the deadline.
7. One connectivity check, `https://opencode.ai/cdn-cgi/trace` with a 5 s
   timeout. The result is written to the log only; no UI is left to show it.
8. The launcher exits. Its environment block dies with it, so `HTTP(S)_PROXY`
   and `NO_PROXY` stop existing. A reaper that is still working finishes alone
   and exits by 20 s; it never keeps OpenCode or the launcher alive.

**The 20 s budget** — hard, measured from step 2, while Windows is running

| seconds | owner | must be true at the end |
| --- | --- | --- |
| 0–2 | launcher | `POST /shutdown` delivered, or abandoned and recorded |
| 0–10 | child | 41987 closed, WARP `Disconnected` by readback, journal final |
| 10 | launcher | job closed, child gone |
| 10–20 | reaper | anything above still missing is finished, or recorded as failed |
| 20 | all | none of this product is running |

The 20 s is a deadline, not a countdown you watch: there is no UI left at that
point. It is written to `lane.log` as one line with each item's final state.

**Three layers, by when they act**

1. Child — normal close, expected 1–3 s.
2. Reaper — launcher killed, launcher crash, blocked `warp-cli`; at most 20 s.
3. Next launch or `reset.ps1` — power loss, BSOD, or everything killed at once.

Guaranteed: from OpenCode process exit, while Windows runs, WARP is
`Disconnected` and no listener and no proxy env of this product remain within
20 s. Not guaranteed, by physics: power loss, or a machine that never boots
again. Nothing can act there; the journal records it and the next launch or
`reset.ps1` repairs it.

After a clean exit: `warp-cli status` reports `Disconnected`, nothing listens on
41987 or 41988, and no `cooly` process exists.

**If a step fails**

- Child does not answer 41988: the launcher closes the job at 10 s and the
  reaper finishes the reset.
- `warp-cli disconnect` refused, or still not `Disconnected` at the deadline:
  the journal records `warp_left_connected: true`; the reaper retries once
  inside its window; next launch reconciles.
- `warp-cli` hangs mid-disconnect: the child is killed at 10 s; the reaper
  invokes it once more with its own deadline and records the outcome either way.
- The WARP service stopped during the session: every disconnect attempt returns
  `unknown`. The journal records `warp_left_connected: unknown`, the service is
  left stopped, and the next launch treats it as "daemon unreachable".
- A new launch starts inside the 20 s window: it waits on the single-instance
  mutex for the reaper to exit, then disconnects first. The two never race.
- OpenCode killed from Task Manager or crashes: the launcher sees the process
  exit and runs the same path.
- Launcher killed: the job kills the child instantly; the reaper disconnects
  WARP and finalises the journal within 20 s (C10).
- Reaper killed too (for example `taskkill /IM cooly.exe /F`): nothing is
  left to act, so this is the power-loss case. Next launch and `reset.ps1` both
  disconnect before anything else.
- Power loss: nothing runs. Reconciled at next launch.

The launcher is built as a GUI-subsystem binary, so there is no console window
to close by accident; closing one would be the killed-launcher path.

OpenCode's detached `opencode-cli`/`opencode-pty` daemon is not in the job and
is not part of the session. X closes the app while that daemon keeps running,
and the lane still ends on the app's exit; the daemon is never proxied and never
stopped by the session. If it was spawned during the session, the next launch or
`reset.ps1` stops it (C11, 7b).

**Crash matrix**

- Child crash: the **launcher** restarts it; 3 restarts in 60 s, then one
  `repair everything` (C13), then one message and termination of OpenCode only
  if health is still bad (C12.2), so no live proxy env is left aimed at a closed
  port. A restarted child reconciles WARP and is started with a stripped
  environment (C12.1).
- Plugin crash: nothing else is affected. The child is not the plugin's, so
  41987 stays bound and the pane returns on reload; provider traffic never
  depended on the plugin.
- Launcher crash: the job dies, the child dies, and the env is gone with the
  tree. OpenCode dies with it. That is correct by construction and is exactly
  why the launcher must stay trivial: spawn, set env, wait.
- Self-healing scope: restart the proxy, repair or reconnect the tunnel, retry
  the dial, re-roll the edge. It never changes the selected mode, clears chats,
  restarts OpenCode, deletes the WARP registration, or overrides a control the
  user turned off. `[README.md, avatar_ui.py]`

**Why a shim is not enough.** The reference's Windows install prepends
`%LOCALAPPDATA%\opencode-unlimited\bin` to the user PATH so a typed `opencode`
runs its lane shim, and its uninstaller restores a shim that execs the stock
binary. That covers the CLI only. OpenCode Desktop is started from its own
`OpenCode.exe`, which never consults PATH, so the same install had to fall back
to writing `service.json`. Phase 8 therefore has to name which entry point it
covers; "a shim" alone is not a launcher for the desktop app. The launcher is
the answer: it starts `OpenCode.exe` itself, so there is no entry point to
intercept and no config to rewrite.
`[install.ps1, uninstall.sh, avatar_ui.py, index.html]`

The reference runs keeper and guard as Scheduled Tasks plus a third watchdog
task, each with `-RestartCount 3 -RestartInterval 1 minute`, a minute-repeating
trigger and `-MultipleInstances IgnoreNew`, and falls back to an `HKCU\…\Run`
entry if registration fails. It also writes `HTTPS_PROXY` into `service.json`
and keeps it there across restarts. That model is rejected: it is the always-on
process this product removes, and the env write is what turned a dead listener
into a dead machine. `[install.ps1, avatar_ui.py, ouc_watchdog.py]`

## 6. Routing and fail-open

- Provider traffic never enters the proxy. `NO_PROXY` covers loopback plus every
  `providers.*.settings.baseURL` host, plus defaults (`api.tokenrouter.com`,
  `api.deepseek.com`, `api.openai.com`, `api.anthropic.com`,
  `generativelanguage.googleapis.com`, `openrouter.ai`, `api.groq.com`,
  `api.mistral.ai`, `api.x.ai`).
- The live config on this machine declares 13 providers (`tr1`..`tr12` plus
  `tokenrouter`) and every one uses the single baseURL
  `https://api.tokenrouter.com/v1`. The default list is kept for other machines,
  but `api.tokenrouter.com` is the only host that must be proven bypassed.
  `[opencode.json]`
- The host list is read on every launch, not at install: a provider added
  tomorrow is bypassed without reinstalling, and a removed one stops being
  bypassed. Both config files are opened read-only.
- `NO_PROXY` is advisory, not enforcement. A client that ignores it sends
  provider traffic into the lane, and the old lane's `NO_PROXY` covered loopback
  only, so provider calls already depended on a listener. The child therefore
  also enforces it: a `CONNECT` for a loopback or provider host is **dialled
  direct and relayed locally**, never sent through WARP. The client sees a
  normal tunnel, the call works, and no allowance is spent. Both layers exist
  because either one alone has already failed on this machine.
- One probe target, one budget. Liveness and the egress identity both use
  `https://opencode.ai/cdn-cgi/trace`; a provider API is never probed, because a
  metered request would spend the very allowance the product preserves. The
  Cloudflare trace is a fallback only when `opencode.ai` itself is unreachable,
  and a disagreement between the two is reported, not silently accepted.
  `[relay/warpgate_pool.py, doctor.sh]`
- Only OpenCode hosts are pinned to WARP. The canonical list is `PINNED_HOSTS`
  plus the suffix predicate in `ouc_common.py`; adopt that list rather than
  inventing one. `[ouc_common.py]`
- Snoopdog: probe every 2 s; trip when `now - lastGood > 15 s` and three
  consecutive failures. On trip, the listener keeps answering and dials direct.
  No config rewrite is required to restore connectivity. `[hints.ts]`
- A probe is honest when **any** HTTP answer counts as reachable — including 403
  and 429 — because DNS, TCP and TLS all worked. Only transport errors
  (`proxy`, `timeout`, `upstream`) count as failure; when the proxy fails, the
  reference re-probes direct to tell "offline" from "proxy broken". Copy this
  three-way classification. `[avatar_ui.py]`
- Recovery: 60 s of healthy WARP plus three good lane probes; never during a
  rotation.
- Strict applies per OpenCode host only. It may refuse an OpenCode request; it
  may never make the machine's provider access depend on the lane. In the
  reference, strict is `OUC_STRICT_PROXY=1` or `strict_proxy.flag`, and the lane
  falls back to Tor then direct, writing `fallback.flag`. Tor is out of scope;
  the fallback must be direct. `[zen_proxy.py, zen_lane.py]`
- Edge selection: the reference keeps a primary Cloudflare edge, skips edges
  that failed, limits tries, and only retires an edge after **two** mid-stream
  resets in five minutes. A single cut is not a verdict. `[zen_proxy.py,
  test_reliability.py]`

**CONNECT mechanics the child must copy.** The reference's own release notes
name four proxy bugs that read like quota walls but are not one:

1. Read the request header **unbuffered** up to `\r\n\r\n`. A buffered reader
   swallows the first TLS bytes after `CONNECT` and leaves the tunnel waiting
   for a response that already arrived. `[README.md]`
2. Set `TCP_NODELAY` and TCP keepalive on **both** sockets.
3. When upstream sends FIN, drain the client briefly, so Windows closes with
   FIN instead of turning a completed response into `ECONNRESET`.
4. A WARP reconnect changes the local IPv6 while a dial is in flight; the bind
   fails `WinError 10049` / `EADDRNOTAVAIL` and must be retried **once** with
   the fresh address, not surfaced as a route failure.
   `[README.md, test_reliability.py]`

The probe vocabulary is fixed by the reference dashboard: `ok`, `proxy_down`,
`offline`, `timeout`, `upstream`, `checking`, `unknown`. `proxy_down` means the
proxy refused, `offline` means a direct re-probe also failed, `timeout` and
`upstream` mean the route opened but no answer came. Keep those labels in the
pane and in logs. `[index.html, avatar_ui.py]`

## 7. WARP constraints (from C1, C2, C5)

- Only `tun` mode is usable. Rotation changes the machine-wide `/64`, so every
  socket on the machine is reset, not just OpenCode's. This is why the timer
  must defer while a stream is open, and why manual rotation may drop a stream.
- Nothing may assume a second WARP profile, a proxy-mode listener, or per-app
  routing.
- **A disconnected tunnel is connected, not rotated.** `hop_once` checks status
  first and issues exactly one `connect`; it never starts a ladder on a tunnel
  that is already down. `[test_reliability.py]`
- Ladder, in order: `tunnel rotate-keys` → `disconnect` → `connect` → full
  registration reset. Full reset is refused a second time inside a 600 s
  window, and a refused registration never falls through to `connect`.
  `[ouc_common.py, test_reliability.py]`
- Registration repair backs off 2 s, 4 s, 8 s and stops on first success; a
  healthy registration skips every retry. `[test_reliability.py]`
- A pause file older than `ROTATION_FRESH_SECONDS` (120 s) is a leftover from a
  killed guard and must **not** hold requests. A fresh one means a rotation is
  running. `[test_reliability.py, zen_proxy.py]`
- `_repair_warp_tunnel` runs at most once per failed connect and only when no
  other tunnel is open; with a second stream live it raises instead of repairing
  underneath it. `[test_reliability.py]`
- Endpoint switching (`clean_endpoint.py`), scope changes, protocol changes and
  registration resets beyond the ladder stay out of v1.
- Egress identity is the `/64`, not the address. `normalize_v6_64` is the
  canonical normaliser; a rotation succeeds only when the `/64` changed.
  `[ouc_common.py, zen_hop.py]`
- **Measure the `/64` on the host the model traffic uses**: `opencode.ai/cdn-cgi
  /trace` first, then ipify. Another Cloudflare host can answer from a different
  route and make a rotation that changed nothing look successful. `doctor.sh`
  prints a warning when the two disagree and a hard failure when
  `opencode.ai` leaves over IPv4, because rotating a `/64` cannot clear a wall
  that follows an IPv4 address. `[ouc_common.py, doctor.sh,
  test_reliability.py]`
- Grace window: `Connecting`, `Reconnecting` and `Network: unstable` are normal
  states. Nothing is called broken until it has been non-`Connected` for 20 s;
  a child that "repairs" a tunnel mid-connect is the loop the reference had to
  fix. `[README.md, avatar_ui.py]`
- WARP bring-up, every step verified by readback (C5): the daemon must answer;
  if it reports `Disconnected`, exactly one `connect`; wait up to 20 s for
  `Connected`. If that does not arrive, report and stay direct. If the daemon
  does not answer at all, the child reports `not_running` and never tries to
  start the service (C8); the launcher opens the WARP app once, and the child
  retries the probe every 60 s for 10 minutes.
- WARP is disconnected on graceful exit and the service is never stopped (C9).
  A crash can skip it; the next start disconnects a leftover connection before
  connecting.
- `POST /shutdown` is how the launcher ends the child. It takes the same control
  token, answers `202`, and the child then closes 41987, disconnects WARP,
  writes the journal and exits. It is idempotent: a second call while the child
  is already `stopping` answers `202` and does nothing. Section 5 gives the
  order and the deadlines.
- WARP has its own status call, separate from the network probe:
  `GET /warp` returns `connected`, `disconnected`, `not_running` or `unknown`.
  `not_running` means the daemon did not answer at all, which is the case the
  pane labels "WARP not connected". The pane never infers this from a failed
  model request.
- `POST /warp/launch` runs one fixed, allowlisted command — no user input, no
  general shell:
  `Start-Process -FilePath "C:\Program Files\Cloudflare\Cloudflare WARP\Cloudflare WARP.exe"`.
  It is triggered only by the pane's "Launch WARP" button, then polls `/warp`
  for up to 20 s. If the daemon still does not answer, the pane offers the
  elevated fallback `Start-Service CloudflareWARP` through a UAC prompt. No
  elevation is attempted without that click.
- `warp-cli` is executed directly, never through `cmd.exe` or a shell, so a path
  with spaces or non-ASCII survives. `--accept-tos` is passed by the one caller
  that needs it, once: a wrapper that passes it twice makes every command fail.
  `[install.ps1, ouc_common.py]`
- `GET /health` returns the issue list from C13, each with `fix` and
  `fix_label`. `POST /repair` runs the closed fix set worst-first, once each,
  two rounds, 30 s budget, and returns `done`, `failed`, `manual` and the new
  health. The pane's "Repair everything" button and the launcher's crash-cap
  step call the same endpoint.
- `POST /control` carries every pane action and toggle from C14. It validates
  the token, rejects unknown action names with `400`, and never accepts a
  free-form command. The pane renders the reply verbatim.
- The allowance boundary is 00:00 UTC; computing it from local midnight shifts
  the pause by the timezone offset. Deadlines themselves use the monotonic
  clock (C12.5), so a wall clock correction cannot expire a rotation early.
  `[relay/README.md]`
- The listener is bound without `SO_REUSEADDR` on Windows, and the control token
  never appears in argv. Reuse-address lets a second child steal 41987 silently;
  argv is visible in every process listing. `[inferred]`
- State files are written atomically and read with defaults on any parse error;
  a corrupt journal is quarantined, not deleted.

### Journal schema

`journal.json` is the only file the recovery layers read to decide what to undo.
Its fields are fixed, and a missing field is never treated as "clean":

```json
{
  "generation": "20261201T010203Z-7f3a",
  "state": "running",
  "session_started_at": "2026-12-01T01:02:03.004Z",
  "session_ended_at": "2026-12-01T03:04:05.006Z",
  "session_end": true,
  "warp_before": "Disconnected",
  "warp_left_connected": false,
  "forced_reset": false,
  "session_daemons": [
    { "pid": 20340, "image": "opencode-cli.exe", "started": "2026-12-01T01:02:10.000Z" }
  ]
}
```

- `session_end` is `true` only after the disconnect was verified `Disconnected`.
  `warp_left_connected` mirrors the last readback and may also be `"unknown"`.
- `state` is `running`, `stopping` or `ended`. `generation` changes every
  launch, so a late reaper can never overwrite a newer session's file.
- `session_daemons` lists only daemons whose start time is after
  `session_started_at`, with the image name, so the reset can verify a PID was
  not reused. An entry without a usable start time is never acted on.
- `reset.ps1` disconnects WARP when a journal exists and `session_end` is not
  `true` or `warp_left_connected` is not `false`. An unreadable journal counts as
  not clean, which can cause one extra disconnect and never a tunnel left on.
  With no journal file at all, no lane session is recorded and WARP is left as
  it is, because the tunnel may be the user's own.

## 8. Rotation and the guard

Sources and priority are decision 4. The state machine is taken from
`zen_guard.py` and its tests:

- Log poll every 10 s; `COOLDOWN_SECONDS = 75`, `ROTATION_RETRY_SECONDS = 180`
  after a failed hop (the Linux script uses 75 s flat; the Windows guard raises
  the wait after a failure — keep the Windows behaviour).
- `QUIET_SECONDS = 20`, `QUIET_MAX_WAIT = 300`: the timer waits for quiet, then
  rotates anyway.
- `TUNNEL_STATUS_MAX_AGE = 12`: a tunnel count older than this is not evidence.
- A free wall pauses hopping until the next 00:00 UTC and sets `backoff_until` to
  the same instant; `FREE_WALL_HOPS_MAX = 2`; a landed rotation cannot lift that
  pause. `[test_guard_pause.py, test_reliability.py]`
- A wall measured on the fallback route, or on a shared Tor exit, is **not
  counted**: the request never used the new block, so it proves nothing about
  it. `[test_guard_pause.py]`
- The blacklist is day-scoped and capped at 200 entries; last night's burned
  block is fresh this morning; entries written before the day field existed are
  adopted into today. `[test_guard_pause.py]`
- `hop_report` classifies four outcomes — `fresh`, `reused`, `down`,
  `unreachable` — and each maps to a different next step. Keep the vocabulary in
  logs and in the pane. `[test_reliability.py]`
- `ROTATION_FRESH_SECONDS = 120`: an IP younger than this is not a new IP.
- Account switching via `opencode auth switch` bypasses rotation entirely.
  `account_pool.py` exports only `id`, `label`, `active`; tokens are never
  parsed or logged; the burn list is day-scoped; one signed-in account is not a
  pool; a refused switch marks nothing as burned. `[test_account_pool.py]`

**Door hold.** A request that arrives during a rotation waits (`hold:`) instead
of failing, up to a fixed budget; past the budget it fails with `connect_fail:`.
This is the difference between a rotation the user notices and one they do not.
`[zen_proxy.py, test_reliability.py]`

**Streaming definition.** A stream is open when the child has at least one live
proxy tunnel to an OpenCode host *and* the OpenCode log has grown inside
`QUIET_SECONDS`. A tunnel snapshot older than `TUNNEL_STATUS_MAX_AGE` is
ignored; a missing log is not live; a zero tunnel count with a quiet log is not
live. `[test_guard_pause.py]`

Deferral bug to avoid: the old lane decided "streaming" from idle keep-alive
tunnels plus log freshness, so the timer fired on the first quiet poll when
`sched_done == 0`. Streaming is defined once, here, and nowhere else.

**Stream reset accounting.** A reset after the client has already closed is not
a cut stream; a reset while the client still waits is. Two cuts in five minutes
retire the edge and surface "Response streams keep dropping" with a rotate
action; one cut is not shown. `[test_reliability.py, avatar_ui.py]`

## 9. Wall detection and resume

- Walls are seen as an HTTP 429 or as `provider.free-limit` / a
  `FreeUsageLimitError`-shaped error in the log; a `retry_after` around 17 h
  means a daily wall, not a per-IP wall. `[yo.json, zen_guard.py]`
- The allowance resets at 00:00 UTC and is counted per egress block, not per
  account: one IPv6 `/64` **or one IPv4 `/32`** gets one day's budget, and the
  reference states it is metered "in requests rather than tokens". A `/48` is
  65 536 blocks; 300 requests per block is about 43 000 user-days. When WARP
  cannot carry IPv6 the traffic leaves over IPv4 or direct, and no amount of
  `/64` rotation changes the bucket — which is why the doctor hard-fails that
  case instead of reporting a successful hop. `[README.md, relay/README.md,
  doctor.sh]`
- Auto-resume is on by default, one retry per wall, controlled by a flag file
  whose absence means enabled and whose content `0` means disabled. A second
  `continue` for the same chat waits `STUCK_RETRY_SECONDS` before it is sent.
  `[auto_resume.py, test_guard_pause.py]`
- Only a chat whose **newest** message is the wall is stuck; a chat that typed
  after the error is not, an archived one is not, and one older than
  `STUCK_LOOKBACK` is not. `[test_guard_pause.py]`
- Resume never runs while a rotation is in flight, and never twice for the same
  wall id. A pause that ends because the allowance window reopened sends the
  waiting `continue`; an ordinary backoff pause does not. `[test_guard_pause.py]`
- The reference also deletes client-side lockout rows from `drafts.sqlite`
  (`DELETE FROM state WHERE key IN ('free-limit','go-upsell')`). That step
  needs SQLite and is therefore optional here (C3), and is reported as skipped
  when unavailable. Only those keys are touched; `document` and `session_v2`
  (history) are never rewritten. `[README.md, zen_guard.py]`
- Two delivery paths, in this order: send `continue` into the live Desktop
  window **without reloading** — a reload aborts a turn that is still
  generating; reload only when no stream is live. If the window cannot be
  focused safely at all, fall back to `opencode run --continue "continue"`
  through the CLI. A rescue that just failed is not repeated for 15 minutes
  (`STUCK_RETRY_SECONDS = 900`), so a chat standing on the same wall does not
  collect failed turns. `[README.md, auto_resume.py, zen_guard.py]`
- The log tail must survive truncation **and** rotation. A bare byte offset goes
  blind after either; track inode/size and restart from the beginning of a new
  file. And silence is not death: an SSE stream can be quiet for minutes, so
  the idle timeout on a tunnel is far longer than any wall backoff.
  `[inferred]`
- `Ctrl+R` in the app clears the banner without any rotation. That is a user
  action, not something the child ever synthesises; the pane may mention it.

## 10. Failure matrix (planned; verified only when work is stated to start)

| Case | Planned action | Recovery |
| --- | --- | --- |
| OpenCode crash | launcher sees the exit, runs the normal shutdown path | WARP disconnected; no orphan |
| Plugin crash, app alive | nothing else is affected | pane returns on reload |
| Child crash | launcher restarts, cap 3/60 s | at the cap: one repair, then message and termination if still bad (C12.2) |
| Child hang | watchdog trips direct | restart after cap check |
| Plugin reload | nothing rebinds; 41987 stays with the child | provider unaffected |
| Launcher crash | job dies, child dies, env gone with the tree | reaper disconnects WARP within 20 s |
| Reaper crash or hang | self-kill at the 20 s deadline | journal records it; next launch reconciles |
| Detached CLI daemon survives X | not in the job; session still ends on app exit | reported as OpenCode service (C11) |
| Daemon spawned in session | recorded in the journal, never killed then (7b) | next launch or reset kills it after a PID check |
| Power loss or BSOD | nothing runs | next launch disconnects before connecting |
| Dead WARP | stay connected, trip A, report | reconnect when WARP healthy |
| WARP service stopped | lane off, pane offers to open WARP | retry probe every 60 s for 10 min |
| Daemon unreachable at start | launcher opens WARP app once, waits 20 s | lane off, button, retry |
| Session end | `disconnect`, verify `Disconnected` within 20 s | reaper finishes; then next start |
| `warp-cli connect` refused | stay direct, report | retry after the next probe |
| `warp-cli` unknown output | never success, never trip | report "unknown" |
| Stale proxy env | detect and report, never write | repair offline, app closed |
| Port 41987 busy | single-instance lock, report | do not fight the owner |
| Child restart cap | 3/60 s, then one repair, then message and termination if still bad | no dead proxy env is left behind |
| Sleep or resume | monotonic gap over two probes: rebind, probe, verify WARP | lane recovers or reports |
| `opencode.json` unreadable or empty | refuse to start, print the reason | fix the file, relaunch |
| Wall clock jump over 5 min | re-evaluate the allowance boundary once | logged in `changes.md` |
| WARP disconnected by the user | reconnect once, then off for this session | degraded, reported, no loop |
| Second launcher | exit 2 with the running pid | use the running lane |
| Config edited mid-session | hash check warns once, never applies | relaunch |
| Repair while a stream is active | `repair_warp` deferred up to 60 s | then runs; `restart_child` asks first |
| Repair action fails | recorded in `done`/`failed` and `changes.md` | manual retry or reset |
| Second reset script | exits 3, touches nothing | run one copy |
| Corrupt state/journal | quarantine file, defaults | report path |
| Disk full | refuse writes, keep serving | report |
| Update interrupted | staged binary, swap on next start | old binary remains valid |
| Uninstall with lane running | refuse, ask to close OpenCode | verify removal after |
| Version mismatch | do not spawn mixed versions | show mismatch |
| Timer fires mid-stream | defer up to 60 s, then rotate | log source and reason |
| Rotation cannot confirm `/64` | treat as failed, no retry inside cooldown | report `reused`/`unreachable` |
| Request arrives mid-rotation | hold it, then proceed | fail only past the hold budget |
| Stale pause file | ignore it, do not hold requests | rotation freshness check |
| Two stream cuts in 5 min | retire edge, surface it | one cut is not a verdict |
| Second stream already open | do not repair the tunnel | raise instead |
| Second registration reset in 600 s | refuse | keep old registration |

No code until this table is approved and a proof command exists for each row.
The reference tests are the source of the proof shapes: every row above has a
counterpart in `tests/`, and those tests are the specification we are porting,
not code we are shipping.

## 11. Repository layout

```
proposal.md              this contract
plan.md                  long-form plan
reset.md                 manual: return the machine to stock
reset.ps1                the same steps, scripted and idempotent
changes.md               template and format for the append-only change log
past.zip                 the three reference trees in one archive: the Python
                         product, the deleted TypeScript plugin, and the
                         recovered session snapshot
plugin/                  TypeScript: chip, pane, IPC client
  src/index.ts  src/gui.tsx  src/contract.ts  src/client.ts
launcher/                Go, stdlib only: read config, job object, spawn, wait,
                         and the --reaper mode (C10)
child/                   Go, stdlib only
  cmd/cooly/  internal/lane/  internal/warp/  internal/snoop/
  internal/guard/  internal/control/  internal/repair/  internal/win/
install/                 installer, uninstaller, repair; refuses while app runs
docs/POSTMORTEM.md       the lockout, with evidence lines
```

`plugin/src/supervisor.ts` disappears with C7: nothing in the plugin manages a
process any more.

Excluded from git: `proxy.json`, `yo.json`, the local reference trees,
`node_modules/` and `dist/`. Those are working artefacts, not product code. The
`.gitignore` covers every one of them. `[.gitignore]`

## 12. Scaffold verdict

Nothing in `plugin/` is kept as-is:

- `index.ts` starts the listener on load and stops it by recorded PID only — no
  job object, no ownership check. The cleaned plugin starts nothing at all: it
  has no listener to start and no PID to own (C7).
- `supervisor.ts` uses `tasklist`/`taskkill` and a pid file.
- The control API on 41988 has no token.
- `contract.ts` exposes `warp disconnect` as a command, which decision 2 bounds.
- `listener/` is a stub that fakes `snoop` and implements only `state` and
  `proxy start|stop`; it is deleted, not extended, once the Go child exists.
  It also demonstrates the failure it must not repeat: at 09:30 UTC today it
  left `%LOCALAPPDATA%\cooly\lane\state.json` saying `"running": true` with
  no process and no listener behind it.
- `hints.ts` already documents the 2 s probe, 15 s trip, 60 s recovery and
  "provider bypass always on", so it is the one file whose intent survives.
- `package.json` declares `test: node:test` and `lint: tsc --noEmit`; neither is
  run for this proposal.

The reference **dashboard**, not the scaffold, is the UI contract worth copying:
health issues as rows with an inline `fix` id and `fix_label`; a `Real test` tag
carrying the probe vocabulary from section 6; five log tabs (guard, keeper,
opencode, proxy, blacklist); a 3 second poll plus a forced egress refresh; a
confirmation modal for irreversible actions; and a one-click diagnostic JSON
copy. C14 turns that into the concrete pane. Its one claim we must not copy is
WARP scope: it advertises `App-only` on port 40000, while its own README
recommends **Full system TUN** on Windows because App-only often shows no
adapter, and on this client `mode proxy` never sticks (C1). The pane shows only
what the child can prove.
`[index.html, README.md, yo.json]`


## 13. Postmortem (evidence, not narrative)

The final command of the Python session, at 18:59:44, killed the processes that
were carrying its own traffic:

```powershell
$ErrorActionPreference='Continue'
function Port-Open { [bool](Get-NetTCPConnection -LocalPort 41987 -State Listen -ErrorAction SilentlyContinue) }
function Workers { Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'OpencodeUnlimited-Multi.exe' -and $_.CommandLine -match '--worker' } }
function Gui { Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'OpencodeUnlimited-Multi.exe' -and $_.CommandLine -notmatch '--worker' } }
Gui | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Stop-ScheduledTask -TaskName 'OpencodeUnlimited-Keeper' -ErrorAction SilentlyContinue
Stop-ScheduledTask -TaskName 'OpencodeUnlimited-Guard' -ErrorAction SilentlyContinue
Start-Sleep -Seconds 1
Workers | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
for ($i=0; $i -lt 25; $i++) { if (-not (Port-Open)) { break }; Start-Sleep -Milliseconds 200 }
"gui: $((Gui | Measure-Object).Count) workers: $((Workers | Measure-Object).Count) port_open: $(Port-Open)"
```

It printed `gui: 0 workers: 0 port_open: False`. `service.json` still pointed
`HTTPS_PROXY` at `127.0.0.1:41987`, the firewall rule `OUC_LEAKGUARD_CLI`
blocked every non-loopback destination, and the assistant's next reply was
empty. `[yo.json]`

The file is the app's background-service descriptor, not a scratch file: it
carries the service `password` in clear text and describes the managed service
that listens on 42914. The reference's own dashboard labels this control
"Desktop app proxy" and explains it as wiring `serve --service` through
`127.0.0.1:41987`, which is precisely why the env survived every process death.
Rewriting that object is how a listener becomes a single point of failure for
the whole machine. `[index.html, avatar_ui.py, yo.json]`

The TypeScript lane repeated three of the same mistakes — `system.ts` wrote
proxy env into `service.json` with `NO_PROXY=127.0.0.1,localhost,::1`,
installed `OUC_LEAKGUARD_CLI`, and `install.mjs` rewrote `opencode.json` while
the app was running — and ended with empty assistant messages at 22:32 and
08:19. `[proxy.json, system.ts, install.mjs]`

Five things combined, and each is now forbidden:

1. Proxy env written into a file the app reads at startup.
2. A firewall rule with no route back to the internet.
3. A config rewrite while the owner of the listener was running.
4. No watchdog owning the listener.
5. Self-termination of the process tree that carried the control channel.

### 13.1 State of the machine at the time of writing

Measured read-only while drafting this file. Nothing was changed; no process was
started or stopped.

- `%USERPROFILE%\.config\opencode\opencode.json`: 20 611 bytes, top-level keys
  `$schema, experimental, agent, mcp, model, providers`. There are 13 entries
  under `providers` (`tr1`..`tr12`, `tokenrouter`), every one with
  `settings.baseURL = https://api.tokenrouter.com/v1`. The key is `providers`
  (plural); `provider` is absent. A case-insensitive search for `proxy`, `41987`
  or `service` returns nothing.
- `%USERPROFILE%\.config\opencode\service.json`: 64 bytes, one key, `password`.
  There is **no** `HTTP_PROXY`, `HTTPS_PROXY` or `NO_PROXY`. The env described in
  the postmortem above was the state during the incident; today the file is back
  to its stock shape.
- `%LOCALAPPDATA%\opencode-unlimited\`: **removed during this revision.** It held
  86.5 MB across `bin, guard, keeper, lane, logs, scripts, tor, webview_cache`,
  and one `tor.exe` (PID 7884) was still running from `tor\tor\tor.exe`. That
  process was stopped and the tree deleted. The user PATH entry pointing at
  `…\opencode-unlimited\bin` was removed with it (45 → 44 entries), so a plain
  `opencode` resolves only to the npm install. Two Scheduled Tasks,
  `OpencodeUnlimited-Guard` and `OpencodeUnlimited-Keeper`, remain registered
  against the deleted paths; both are **Disabled** and cannot run. No
  `HKCU\…\Run` entry exists.
- Firewall rule `OUC_LEAKGUARD_CLI`: the first read found it present and enabled;
  two later reads and a full `*OUC*` scan found no such rule, so it is gone.
  Nothing from the old install is live.
- `%LOCALAPPDATA%\cooly\lane\`: left by the scaffold stub at 09:30 UTC today.
  `listener.log` says `listener bound to 127.0.0.1:41988 pid=30824`, and
  `state.json` says `"running": true`, but no process and no listener exist. That
  is the stale-state class the new design forbids, and `reset.ps1` deletes it.
- WARP: the service was `Stopped` when first measured. The user then opened the
  WARP app; it is now `Running` (start type `Automatic`) and `warp-cli status`
  reports `Disconnected`, `Reason: Settings Changed`. `Cloudflare WARP.exe` and
  `warp-svc` are running. Starting it from the app needed no elevation even
  though the service DACL still gives Interactive Users no `SERVICE_START`
  (C8), so the app has its own path to start it. That is the path the
  "Launch WARP" button uses.

The practical consequence: the first phase does not start from poisoned config.
`service.json` is clean, the firewall rule is gone, WARP is installed and
reachable, and the only leftover is one stale lane folder.

## 14. Phases (each gated; nothing starts on its own)

1. Repo + failure matrix + protocol doc. No code.
2. Go child skeleton: state, logs, token, health, handshake.
3. Proxy: direct default, WARP pin for OpenCode hosts, strict per host; WARP
   bring-up connects only and never starts the service (C8).
4. Snoopdog: 15 s trip, bypass latch, recovery, restart cap.
5. Account-scope gate (C4), then rotation and guard: three sources, priority,
   wall detection, resume. The gate is run at this phase, at one accepted cost:
   one real wall and one burned `/64` on the user's key (section 19 item 10).
6. Plugin: chip, pane, IPC client, token read, health rows with inline fixes,
   the control actions and toggles, log tabs, confirmation modal (C14). The pane
   slot is probed first; if 2.4.3 has none, the accepted fallback is the
   token-gated loopback page plus a `lane` command (section 19 item 11). No
   process ownership, no spawn, no listener (C7).
7. Installer/uninstaller/repair: refusal, staging, journal, verification, and
   the C13 fix set behind `POST /repair`.
8. Launcher: start the child, verify `GET /health`, set the tree's env, own the job
   object, start OpenCode. If the app turns out to ignore the env, Chromium
   `--proxy-server` flags are the fallback; a PATH shim is accepted for the CLI
   only, because it does not reach `OpenCode.exe` (section 5). `[avatar_ui.py,
   install.ps1]`
9. Release: public repo, checksums, docs.

Every phase carries a `doctor`-shaped self-check that prints the lane, the
assigned block or `unassigned`, the exit and its reset time, and exits nonzero
on any failed invariant — the shape of `scripts/doctor.sh` and `blockrelay.py
doctor`. A phase is not done while its check can only say "connected": the
reference's own doctor refuses to trust a bare `Connected` (C5).
`[doctor.sh, blockrelay.py]`

`plan.md` carries the executable runbook: per-phase checklists, the exact
commands, the expected output, the failure branch and the reset, written so a
fresh session can run one phase end to end without this conversation.

## 15. Non-goals

- Rust. Go only, unless this document is changed.
- Tor, relay, custom egress, WarpGate, IPv6 prefix farming in v1. The relay is a
  server-side product with its own capacity model (one token = one sticky `/64`,
  burnt until UTC midnight, `503` when the pool is empty) and its own reason to
  exist: consumer WARP hands out `/64`s from a shared pool that is often spent.
  `[relay/README.md]`
- WARP scope/MASQUE changes, endpoint switching, `mode proxy`.
- Any always-on process outside OpenCode: no Scheduled Tasks, no `HKCU\…\Run`
  entry, no systemd unit, no watchdog task. The single exception is the reaper
  in C10: same binary, no listener, no window, alive only as long as the
  launcher plus at most 20 s, and it acts only to end the session's effects.
- Automatic WARP disconnect except inside a journaled rotation and at session end
  (C9).
- Windows firewall rules and iptables/ip6tables leak guards.
- Editing `opencode.json` at runtime.
- Writing `service.json` at runtime, even atomically to repair it. Offline only.
- A plugin-owned child, or any process control inside the plugin (C7).
- Patching `app.asar` or any desktop branding (`desktop_brand.py`). The
  reference rewrites five strings, appends new entries and repoints only their
  offsets, refuses while the app is open, refuses when Electron's asar-integrity
  fuse is enabled, and restores byte-exactly from a saved header. It is careful,
  and it is still a second write to a file the app holds open. Consequence we
  accept: the free-tier card keeps saying "Subscribe" while the guard resumes
  behind it. `[desktop_brand.py, test_desktop_brand.py]`
- `unshare`/machine-id spoofing (`zen-lane.sh`).
- Shipping a Python runtime or a PyInstaller bundle.
- Tests, until asked.

## 16. What the reference teaches about the product boundary

Four findings shape the design more than any constant:

1. **The limiter is a block budget, not a rate limit.** A `/64` gets one day's
   allowance and every device behind it shares that allowance. That is why
   rotating works at all, why it must rotate the `/64` and not the address, and
   why a wall that survives a confirmed new block means the budget is no longer
   address-scoped. `[relay/README.md, zen_guard.py]`
2. **A blind CONNECT is the only proxy shape that survives.** A TLS-terminating
   proxy changes the client fingerprint and is answered with
   `403 FreeTierError`; Tor exits are refused the same way. The relay is
   deliberately blind: it authenticates with a client token (`407` without
   one), enforces a host allowlist (`403`), and never parses TLS. Our child must
   be a CONNECT proxy, never a MITM. `[relay/README.md, zen_proxy.py,
   blockrelay.py]`
3. **Env-only wiring is fragile by construction.** The Linux lane can put the
   env in the process tree because it spawns OpenCode. On Windows the app is
   already running when the plugin loads, which is why the old lane fell back to
   `service.json` and killed itself. The launcher is therefore not a
   convenience; it is the design that keeps decision 1 true (C7).
4. **Capacity, not cleverness, is what the meter answers.** The relay exists
   because consumer WARP hands out `/64`s from a shared pool that is largely
   spent, so one fresh address is often a fresh bucket for exactly one request.
   Its invariants are the ones a single-machine product cannot fake: one token
   gets one sticky `/64`, a rotated block is burnt until 00:00 UTC, two clients
   never share a block, an operator-pinned instance is never re-registered, and
   an exhausted pool answers `503` instead of pretending. A desktop plugin has
   no prefix and no second registration, so v1 rotates the one block WARP gives
   it and stops at the allowance window. That limit is stated, not hidden.
   `[relay/README.md, blockrelay.py, test_relay.py]`

## 17. Push and recovery

Remote is `CiValidator/cooly` on GitHub: a disposable account created for this
project, not the owner's personal account. It carries no personal history, no
fork network and no attribution; deleting it at the end costs nothing. The
repository is public, default branch `main`.

Authentication is a classic PAT held in Windows Credential Manager
(`git:https://github.com`, user `CiValidator`), never in a remote URL, never in a
file in the tree. The account and token are recorded once in
`%LOCALAPPDATA%\Cooly-dev\github-account.md`, outside the repository, because
the account is disposable and already exposed. That file is ignored by git.

The repository already exists and is empty. The first push happens when work is
stated to start, and it contains this file, `plan.md`, and the docs; no secrets,
no dumps, no old plugin copies, no reference clone.

After that, every green checkpoint is committed and pushed immediately: a phase
gate passed, a proof command that now passes, a design change written down. The
work is expected to crash often, so the repository is the recovery point, not the
release. Commits stay small and the push happens as soon as the tree is green, so
a lost session costs at most one checkpoint. The release build is tagged
separately, and its binary hash is recorded in the release notes.

Private material never enters a checkpoint: no token, no `openProxyPlugin` dumps,
no reference clone, no built binary. `todo.md` and scratch notes stay local.

An unsigned single binary will meet SmartScreen exactly as the reference's
PyInstaller build does; the reference mitigates with `--noupx`, an embedded
version resource, a retrying file swap when the target is in use, and optional
`signtool.exe` signing through environment variables. Our build keeps the first
three (version resource, retrying swap, no packing) and leaves signing as an
explicit later step rather than a release blocker. `[build_multi_exe.ps1,
scripts/build_common.ps1, README.md]`

## 18. Inferred, not read

Stated separately so it is not mistaken for evidence:

- That the wall is account-scoped is a hypothesis from one 21 s sample; C4 is
  the test that settles it.
- That the timer deferral bug fired on the first quiet poll is a reading of
  `zen_guard.py` plus the old lane's logs, not a reproduced run.
- That the scaffold `listener/` was ever exercised against a real Go child is
  unknown; it currently has no such child to talk to.
- The Windows guard's exact `QUIET_SECONDS` is not asserted here beyond the
  tests' use of it; the Linux script polls at 20 s and cools down at 75 s.
- Whether `--proxy-server` flags survive an OpenCode Desktop update is untested;
  phase 8 decides between that and the process-tree env.
- That the App-Only scope is unavailable is measured on this one client. The
  reference documents the same failure on Windows ("App-Only mode shows no
  adapter"), but other builds may differ; C1 stands because this machine is the
  target.
- That the README's "waits 10 minutes" after an unconfirmed hop is the same
  bound as the guard's `keeper_pause_ctx(seconds=600)` is an inference. The 600
  is a context-manager argument in `zen_guard.py`; no exported constant states
  the retry interval itself.
- Treating the relay's sticky-block and pinning rules as out of scope is a
  scoping judgment, not a measurement. Nothing in this proposal claims a
  desktop plugin can match a relay's capacity.
- That the plugin runtime can read a small token file from user scope is
  expected but unverified. Spawning is no longer required of it (C7), so this is
  the only runtime capability the design depends on.
- That Chromium reads `HTTPS_PROXY` from its inherited environment on Windows is
  untested on this build. It is why phase 8 keeps `--proxy-server` as a
  fallback rather than the primary mechanism.
- That the app does not speak QUIC/HTTP3 around the lane is unverified. An
  environment proxy carries TCP only; if Electron or a provider negotiates
  HTTP/3 over UDP, that traffic bypasses the lane and is measured as direct
  egress (C12.13). Phase 8 must check this before claiming the lane is airtight.
- That `warp-cli connect` works without elevation is assumed. The old lane
  called it from the app process, and the CLI talks to a LocalSystem daemon, but
  the daemon's own IPC permissions were not measured. If it is refused, the pane
  reports it and the lane stays off.
- That the WARP app can start its service without a UAC prompt is unverified.
  The measured service DACL says an ordinary process cannot, so the one-time
  action in section 19 may show an elevation prompt.
- That the `cdn-cgi/trace` probe is not metered against the model allowance is an
  assumption. It is a Cloudflare endpoint, not a provider endpoint, and the
  reference uses it as its own liveness and identity check.

## 19. What only the user can do

Status at this revision: C7 confirmed (launcher-owned child), launcher-only lane
accepted with no shortcut, probe target accepted, session-end disconnect chosen
(C9), 1a replaced by the 20 s reaper (C10), service stays running (2a), session
end means process exit (3a), OpenCode's detached daemon documented (C11) with
7b chosen, the open cases closed by C12, repair as a bounded ladder (C13), and
the pane specified as the full control surface (C14). All C12 defaults are
settled, the C4 test is scheduled for phase 5 with its cost accepted, and the
pane fallback is accepted if the host has no slot. WARP is running and
reachable. Work is **not** started; `plan.md` holds the runbook.

Everything else in this document was resolved here. These need hands or a
decision.

**1. Stale firewall rule — closed.**
`OUC_LEAKGUARD_CLI` appeared enabled in the first read. A full `*OUC*` scan now
returns nothing, and `reset.ps1` scans for it on every run, so the rule is gone.
Nothing to do. If it ever reappears (for example after reinstalling the old
product), the check is:

```powershell
Get-NetFirewallRule | Where-Object { $_.DisplayName -like '*OUC*' }
Remove-NetFirewallRule -DisplayName 'OUC_LEAKGUARD_CLI'
```

The second command needs an elevated shell.

**2. Old install tree — done.**
`%LOCALAPPDATA%\opencode-unlimited\` was removed and its PATH entry dropped
(section 13.1). What remains is two **disabled** Scheduled Tasks pointing at the
deleted paths. They are inert. Unregistering them is optional and may prompt for
elevation:

```powershell
Unregister-ScheduledTask -TaskName 'OpencodeUnlimited-Guard','OpencodeUnlimited-Keeper' -Confirm:$false
```

Do **not** delete `%APPDATA%\ai.opencode.desktop`. That is OpenCode's own data —
`drafts.sqlite`, settings, window state — not ours.

**3. C7 — confirmed.**
Launcher owns the child, the job object and 41987; the plugin is UI only. Kept
here as the record of the decision, not as an open question.

**3b. WARP start — closed.**
The service was started by opening the WARP app, with no elevation. The product
rarely needs this path again: the service is `Automatic`, and the launcher opens
the app itself when the daemon does not answer, then keeps a "Launch WARP"
button. If a future state still refuses, the button offers
`Start-Service CloudflareWARP` through a UAC prompt, and that is the only
elevation the product can ever request.

**4. Launcher-only start — accepted, no shortcut.**
The lane exists only when OpenCode is started through `cooly.exe`; a normal
OpenCode launch is stock. No Start-menu or desktop entry is created. Adding one
later is a manual right-click on `cooly.exe`, not a reinstall.

**5. Confirm the probe target.**
Liveness and `/64` measurement use `https://opencode.ai/cdn-cgi/trace`. If that
host is blocked or undesirable on this network, name the replacement; otherwise
this stands.

**6. Say "start".**
Nothing is built, installed, or tested until you say it. Until then this file is
the whole product.

**7. OpenCode's background daemon — 7b chosen (C11).**
`opencode-cli serve --service` and its `opencode-pty` child are detached: they
predate the app window and survive X. The launcher never kills a daemon that
already existed, and it does not kill one spawned during the session either.
Instead it records such a daemon in `journal.json`, and the next launch or
`reset.ps1` kills it after checking PID, image and start time, then lets
OpenCode start a clean one. The launcher still pre-starts a sanitised daemon
when none is running, so the common case never leaks at all. The price is
accepted and bounded: until the next launch, that daemon and the shells it
spawns see the dead proxy; nothing else does.

**8. C12 defaults — settled.**
- **12.2.** After three child crashes in 60 s the launcher runs one bounded
  "repair everything" (C13); only if health is still bad does it show one
  message and close OpenCode, rather than leave it against a dead proxy.
- **12.7.** If you switch WARP off during a session, the child reconnects once,
  then keeps it off for the rest of that session. The next launch performs
  normal bring-up and connects again.

**9. Interface — yes, the pane is the cockpit (C14).**
Everything is controllable from inside OpenCode: lane stop, resume, rotate,
repair, WARP launch, toggles, health fixes, logs and diagnostics. The plugin
stays UI only; every action is a call into the child, so there is still one
owner per resource.

**10. C4 account-scope test — run at phase 5, cost accepted.**
The gate runs once, on the real key, at phase 5: trigger one wall, rotate once,
then check whether the wall clears. One real wall and one burned `/64` are
accepted as the price of knowing whether the wall follows the account or the
egress block. If the test cannot be run at that moment, phase 5 waits; it is not
skipped and the hypothesis is not silently promoted to fact. Result goes to
§18 and to the guard's behaviour.

**11. Pane fallback — accepted.**
If OpenCode 2.4.3 exposes no pane slot, the pane is served by the child at
`127.0.0.1:41988` behind the control token and opened in a small window, with a
`lane` command inside the app for the same actions. Phase 6 probes first and
uses the slot when it exists. The fallback is accepted now so phase 6 cannot
stall on a host capability the product does not control.

## 20. What changes on the machine, and how it is reverted

The promise is narrow enough to audit: outside one folder, this product changes
nothing that survives a session. The old product broke the machine because it
made three *persistent* changes — a firewall block rule, proxy env written into
`service.json`, and a config rewrite while the app was running. None of the three
exists in this design.

### The change log — `changes.md`

Every effect outside the product folder is appended to
`%LOCALAPPDATA%\cooly\changes.md` before and after it happens. It is the
human-readable twin of `journal.json`: same events, exact values, one command to
undo each. The repository carries the template and the format definition.

- Required fields per entry: `id`, `phase`, `time` (UTC, ms), `actor`, `action`,
  `from`, `to`, `location`, `revert`, `result`.
- Two entries per change, same `id`: `phase: start` with `result: pending` before
  the attempt, and `phase: end` with `ok`, `refused`, `unknown` or `failed`
  after. A start with no matching end is the fingerprint of a machine that died
  during that exact change.
- `location` is the search key when the machine is stuck: exact path, port,
  service name, process, registry path or tunnel state. `revert` is the undo.
- Append only, one write under a named mutex, rotate at 1 MB without deleting.
- Only effects are listed. Internal `state.json`/`journal.json` writes are not;
  `opencode.json` and `service.json` appear only as `verify` with
  `to: unchanged`.
- `reset.ps1` copies the log to
  `%LOCALAPPDATA%\cooly-history\changes-<timestamp>.md` before it deletes the
  product folder, so the evidence outlives the reset. `-KeepLogs` keeps the live
  file in place instead.

### Log retention — the last 24 hours

`lane.log` rotates hourly to `lane-<YYYYMMDDTHH>.log` in the same folder, and
every file older than 24 hours is deleted at each rotation and at every start.
That is 24 files, no compression, no archive: the window is exactly one day. The
pane's log tabs show the live file plus the rotated ones. `journal.json` and
`changes.md` are records, not logs, and are not covered by this window;
`changes.md` keeps its own 1 MB rotation and is never deleted by the product.

### During a session — nothing persists

- Two loopback listeners: `127.0.0.1:41987` (proxy) and `127.0.0.1:41988`
  (control). Bound by the child, released when it exits. No external interface,
  no adapter, no route, no DNS, no firewall rule.
- `HTTP_PROXY`, `HTTPS_PROXY` and `NO_PROXY` in the launcher's process tree only.
  They are never written to the registry, to WinINET/WinHTTP settings, to
  `service.json`, or to a shell profile. Killing the tree removes them; after a
  reboot the environment is stock by construction.
- WARP: at launch the child may run `warp-cli connect` once if the daemon
  answers and WARP reports `Disconnected`; that turns the tunnel on
  machine-wide. At graceful exit it runs `warp-cli disconnect` and verifies
  `Disconnected` (C9). If the launcher is killed, the reaper finishes that
  within 20 s (C10). A journaled rotation may run `disconnect` and `connect` in
  between. The journal records the status **before** the first change. The
  service is never started or stopped by the child, the registration is never
  deleted, mode and scope are never changed.
- Two `cooly.exe` processes while the session runs: the launcher and the
  idle reaper. The reaper holds no port, no proxy and no config. It survives the
  launcher for at most 20 s, and only to disconnect WARP and finalise the
  journal. Nothing else outlives the session.
- Files in `%LOCALAPPDATA%\cooly\`: binaries, `token`, `state.json`,
  `journal.json`, `changes.md`, `lane.log` and up to 24 hourly rotations,
  `baseline\`. The logs self-delete after 24 hours.

### At install — OpenCode closed, no elevation

- Create `%LOCALAPPDATA%\cooly\` and copy the binaries.
- Copy `reset.ps1`, `reset.md` and `changes.md` beside them and print the paths.
- Write the first `changes.md` entry before copying any binary; if the log cannot
  be created, the installer refuses to continue.
- Optional: one Start-menu shortcut (only if that option is chosen).
- Nothing else. No registry key, no Add/Remove entry, no scheduled task, no
  service, no driver, no PATH entry, no firewall rule, no `hosts` edit, no system
  proxy, and no write to `opencode.json` or `service.json`. Those two are read
  only; the installer stores their hashes in `baseline\` for comparison. The
  WARP service is not started by the installer either; that is a one-time user
  action (C8).

### `reset.ps1` and `reset.md` — stored before anything can break

The repository carries both; the installer copies the same two files into the
product folder. Safe to run at any time, including twice, and it needs no
elevation for the default path. A second concurrent copy exits `3` and touches
nothing (C12.12):

1. If `cooly.exe` is running, stop it and let the job object take the child.
2. If `journal.json` lists `session_daemons`, stop each one whose PID, image
   (`opencode-cli.exe` or `opencode-pty.exe`) and start time still match, so no
   OpenCode daemon keeps a stale proxy env (C11). If `OpenCode.exe` is running,
   this step is skipped with a warning instead, because stopping its daemon under
   a live app is worse than leaving it for the next launch.
3. Read the journal and disconnect WARP only when the last session did **not**
   end cleanly, or recorded `warp_left_connected` other than `false`. A clean
   session that the user reconnected by hand afterwards is left exactly as it
   is. Then poll status for up to 10 s. It never connects, and with no journal it
   never touches WARP.
4. Compare `opencode.json` and `service.json` with `baseline\` and report any
   difference; neither is restored, because this product never writes them.
5. Repair the one legacy damage the old product could do: if `service.json`
   (the old product only) contains any of `HTTP_PROXY`, `HTTPS_PROXY`,
   `ALL_PROXY`, `NO_PROXY` in either case, copy the file to
   `service.json.bak-<timestamp>` and remove only those keys. The measured
   legacy shape nests them under an `env` object and writes both cases of the
   same name, which is duplicate-key JSON that some parsers reject; removal is
   therefore textual, then the result is validated as JSON and written without a
   BOM. `password` and every other field are preserved. The lane never writes
   this file; the reset is allowed to repair it because that state is the old
   lockout.
6. Remove the shortcut if one was created.
7. Preserve `changes.md` in `%LOCALAPPDATA%\cooly-history\`, append one
   `actor: reset` entry describing the batch, then delete
   `%LOCALAPPDATA%\cooly\`. With `-KeepLogs`, keep `lane*.log`,
   `changes.md` and `journal.json` and delete the rest.

The journal fields this depends on are fixed: `session_end` (boolean),
`warp_left_connected` (boolean or `unknown`), `session_ended_at` (UTC),
`session_daemons` (array of `{pid, image, started}`) and `generation` (string).
A missing field is treated as "not clean", which is the safe direction: it can
only cause one disconnect, never a tunnel left on.

Nothing in this list needs a reboot. The panic path uses only Windows built-ins:

```powershell
taskkill /IM cooly.exe /F
warp-cli disconnect
New-Item -ItemType Directory "$env:LOCALAPPDATA\cooly-history" -Force | Out-Null
Copy-Item "$env:LOCALAPPDATA\cooly\changes.md" "$env:LOCALAPPDATA\cooly-history\changes-panic.md" -Force
Remove-Item "$env:LOCALAPPDATA\cooly" -Recurse -Force
```

After those commands the machine is stock OpenCode plus stock WARP, the WARP
service is exactly as it was, and the change log is still in
`%LOCALAPPDATA%\cooly-history\`.

### Why the stuck state cannot recur

The old stuck state needed a persistent proxy env pointing at a dead port **and**
a firewall block rule leaving no route back to the internet. Here the env cannot
outlive the tree, no rule is created, and if the listener dies either the
snoopdog dials direct or the launcher kills the tree. A killed launcher is
covered by the reaper's 20 s window, and anything even that misses is repaired
at the next launch. There is no file on disk that can leave a dangling proxy
pointer.

### What is never touched

DNS servers, `hosts`, adapter metrics, routing table, other VPN profiles, WARP
registration and service state, Windows proxy settings, OpenCode's
`drafts.sqlite` and history, OpenCode's detached `opencode-cli`/`opencode-pty`
daemon when it predates the session, `%LOCALAPPDATA%\Cooly-dev\` (the
developer folder that holds the throwaway account note), and any other
application's configuration.

The single exception to "the product never writes a config file" is the legacy
repair above: `reset.ps1` may strip proxy keys from `service.json` when the old
product left them there, and only after taking a backup. The lane itself, the
launcher and the installer never write that file or `opencode.json`.

## 21. Architecture revision: the lane lives in the plugin

This section is additive. Where it disagrees with sections 1 to 15, this section
wins and the earlier text is history.

The first design put the lane in a separate Go child process. That was wrong for
this product. The requirement is an OpenCode plugin: one feature inside OpenCode,
not a second application beside it. The corrected shape is:

- **One extra binary, the launcher.** `cooly.exe` does bootstrap and supervision
  only: single-instance mutex, journal, WARP connect at start and disconnect at
  exit, the control token, the proxy environment for OpenCode, and the job
  object that ties OpenCode's processes together. It listens on nothing, serves
  nothing, and owns no lane.
- **The lane is a server plugin.** OpenCode loads plugins into its
  `opencode-cli.exe` service process, which is a full Bun runtime with `node:net`
  available and is the same process that performs provider requests. That plugin
  binds `127.0.0.1:41987`, runs the CONNECT relay, owns the control API on
  `41988`, calls `warp-cli`, runs the probe loop, rotation and repair, and writes
  `state.json` and `lane.log`.
- **The UI is a GUI plugin.** OpenCode's GUI plugin API exposes `Panel`,
  `ComposerPill`, `TitlebarItem`, `Command`, `MenuItem` and `Ipc`. The panel and
  the pill are plugin components inside the app; there is no separate window, no
  tray icon and no browser tab in the normal path.
- **Fail-open is now provable.** Because the plugin shares the process that makes
  provider requests, it can delete its own proxy environment variables when it
  cannot bind. A live environment aimed at a closed port therefore cannot
  survive a failed start. That was the one guarantee the separate child could
  only approximate.
- **No shutdown endpoint.** Nothing needs shutting down: the lane ends when its
  host process ends, and the launcher's verified disconnect is what makes that
  safe. `restart_child` becomes `restart_lane`, which rebinds in place.

Everything else survives unchanged: escalation A only, auto-resume on, the
rotation priority manual > wall > timer, C4 measured at phase 5, C5 readback
instead of exit codes, C9 no automatic disconnect outside a journaled rotation or
session end, C10 the 20 s reaper, C11 no daemon kill at exit, C12 and C13 as
written, C14 the panel as the full control surface, and every rule in
`reset.ps1`.

`docs/PROTOCOL.md` is the authoritative wire and process contract for this
shape. It is rewritten, not appended to, because the actor that served the API
changed.

Evidence for the three claims above, from this machine and this build
(OpenCode Desktop 2.4.3):

- plugin loading happens in `opencode-cli.exe` with no sandbox, and
  `Bun.serve`/`node:net`/`Bun.spawn` are present in that binary;
- the CLI spawns with `env: {...process.env}` so the launcher's proxy variables
  reach the service, and `@opencode/plugin/gui` really exports `Panel`,
  `usePanel`, `ComposerPill`, `TitlebarItem` and `Ipc`;
- the Electron renderer and the updater read the Windows system proxy, not
  these variables, so the lane changes neither.