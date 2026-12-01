# cooly rewrite — plan for review

> **Status: history plus runbook.** Sections 0–10 below are the early plan and
> are kept for context only. Where they disagree with `proposal.md`, the
> proposal wins: it is the locked contract. The authoritative, executable
> instructions are in **Execution runbook** at the end of this file, which starts
> at "R0". Nothing in this repository is implemented, run, tested or installed
> until the user explicitly says so.
>
> **NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

The launcher and plugin shape, which supersedes the child-process steps in R0 to R13, is specified in R14.

Status: plan only. Nothing under `app/`, `plugin/` or `install/` is implemented yet.
Snapshot of the old, deleted plugin is in `snapshot/`.

## 0. Why the last attempt died

Evidence: `proxy.json` (plugin session), `yo.json` (upstream Python session), and the
recovered source in `snapshot/recovered-src/`.

The plugin did five things that combined into a self-lockout:

1. It wrote `HTTPS_PROXY=http://127.0.0.1:41987` plus `NO_PROXY=127.0.0.1,localhost,::1`
   into `~/.config/opencode/service.json`. Every request the agent made - including
   `api.tokenrouter.com` - then depended on the plugin's own listener.
2. It also armed a Windows firewall rule (`OUC_LEAKGUARD_CLI`) that blocks
   `opencode-cli.exe` from every public address except loopback. So there was no
   direct route left if the listener went away.
3. `install.mjs` rewrote `~/.config/opencode/opencode.json` while OpenCode was
   running. OpenCode reloads plugins when that file changes, which killed the
   plugin instance that owned the listener.
4. The listener died, the env still pointed at it, the firewall still blocked
   direct traffic, and the agent's next request had nowhere to go. Strict mode
   turned that into a hard 503 instead of a fallback. That is the loop: to fix
   the plugin you had to edit the plugin, each edit reloaded the plugin and
   removed the network needed to continue.
5. There was no independent watchdog and no fail-open path. Recovery required
   the user to repair things by hand (`SO I basocally killed yourself`).

Confirmed in this workspace today:

- No proxy variables in the environment, only `NO_PROXY=127.0.0.1,localhost,::1`.
- Direct `https://api64.ipify.org/` returns 200 and a public address.
- `https://api.tokenrouter.com/v1/models` answers (401 without a key, so reachable).
- Port 41987 is still listening from the old install; the old firewall rule is
  still present. Both are left untouched until the new daemon replaces them.

Also: `proxy.json`, `yo.json` and the old `opencode.json` contain 12 live provider
API keys in plain text. They stay out of git and should be rotated separately.

## 1. What ships

One repository with three layers:

```
plugin/   thin OpenCode Desktop plugin (TypeScript + TSX) - UI only
app/      lane daemon (Go, single static exe, stdlib only) - all networking
install/  installer, uninstaller, scheduled-task and task registration
```

The plugin keeps the chip, the pane and the existing IPC contract. All proxy,
WARP, guard and watchdog work moves to the Go daemon. The plugin spawns it, sends
control calls over loopback, and stops it on `onCleanup`. No Node network code and
no Python.

Why Go over Rust: the workload is stdlib-shaped (`net/http`, `net`, `os/exec`,
`syscall` for the adapter address, `x/sys/windows` avoided unless required), builds
to one static `.exe` with no runtime, and is faster to harden under a deadline.
Rust would give a smaller binary but needs a crate graph for the same behaviour.
If that trade changes, the daemon is behind an HTTP contract, so it can be
replaced without touching the plugin.

## 2. Safety invariants (non-negotiable)

These are the acceptance rules for every phase. A change that breaks one is
rejected regardless of feature value.

1. **The plugin never edits `opencode.json` while OpenCode runs.** The installer
   detects `OpenCode.exe` / `opencode-cli.exe` and refuses. `--force` is refused
   too; it prints how to close the app.
2. **The lane is never the only route.** `service.json` may point at the daemon,
   but the daemon always has a working direct path for every host, including
   `opencode.ai`. Strict mode may refuse a request; the machine's network may
   not be globally unusable.
3. **Fail-open is the default failure.** Any unhealthy lane trip sends new
   connections direct within 15 seconds. No admin rights and no config edit are
   needed to restore connectivity.
4. **The watchdog is outside the thing it watches.** Three independent layers:
   daemon goroutine, `cooly.exe --snoop` scheduled task, and a plugin timer.
   Each can clear the bypass latch without the other two.
5. **Only OpenCode hosts are pinned to WARP, and provider traffic does not use
   the proxy at all.** `NO_PROXY` includes every configured provider baseURL host
   plus loopback, so a `tokenrouter` request never opens a socket to 41987. The
   proxy still answers a non-OpenCode CONNECT by dialling direct, but that is a
   safety net, not the route. See section 3.5.
6. **The firewall rule is opt-in and non-blocking for the daemon.** It is off by
   default. If armed, it blocks only the CLI's non-loopback egress; the daemon
   still serves loopback. The snoopdog removes it on trip and reports failure if
   it lacks admin.
7. **No process kills by PID guess.** The old session ran `taskkill /F /T` on a
   PID it guessed. The new daemon owns its child processes and stops them by
   handle; the plugin stops only the daemon PID it spawned.
8. **Every control call is idempotent and logged** to
   `%LOCALAPPDATA%\cooly\lane\daemon.log` with a request id the pane can show.

## 3. The snoopdog (fail-open watchdog)

Name: `snoop` package. Always running in the daemon, plus a detached mode.

Probes, every 2 s:

- listener accept loop is alive (`/healthz` on the control port)
- direct DNS + TCP + TLS to a neutral host (`api64.ipify.org`, then
  `1.1.1.1:443` as a second opinion; no proxy env)
- one `CONNECT api.opencode.ai:443` through the lane
- one direct request to the configured provider host, bypassing the lane
- daemon heartbeat file refreshed every 2 s

Trip rule:

```
if now - lastSuccessfulProbe > 15s AND consecutiveFailures >= 3   -> trip
```

Trip actions, in this order, all best-effort and bounded to 2 s each:

1. Set state `mode = bypass`, write `lane/snoop.json` (`since`, `reason`, `probe`).
2. Stop dialling WARP for new connections. Existing sockets keep a 10 s drain
   deadline, then close.
3. Remove the firewall rule if present (only if armed).
4. Keep the listener open and answer every CONNECT with a direct dial. This is
   what makes the fix config-free: the env still points at 41987, but 41987 is
   now a plain pass-through, not a WARP lane.
5. Notify the pane and log one line.

Recovery: probe direct and WARP every 5 s. When WARP is healthy for 60 s and
three lane probes pass, clear `bypass` and resume pinned routing. Never do this
while a rotation is in flight.

Independent supervisor (`--snoop`, scheduled task every 15 s): if the heartbeat
is older than 20 s, or the control port is closed, it sets `bypass.flag` itself
and rewrites `service.json` atomically to remove proxy keys. It does not touch
`opencode.json`.

Plugin timer (last resort, renderer-safe): if the IPC snapshot has not refreshed
for 25 s, it calls one control endpoint that only sets `bypass.flag`; if that
fails too, it removes the proxy keys from `service.json` with an atomic write and
logs it. This is the only path that touches `service.json`, and it never touches
the plugin list.

The 15 s budget is measured from the last successful probe, not from a single
request timeout, so one slow rotation does not trip it.

## 3.5 Provider traffic never enters the proxy

Yes, this is possible, and it should be the primary rule, not a fallback.

The proxy is only useful for OpenCode's own allowance hosts. A `tokenrouter`
request that reaches 41987 gains nothing and loses everything if the daemon is
unhealthy. So provider traffic is removed from the proxy path, in this order:

1. **Client-side bypass (the real fix).** `service.json` gets the proxy keys plus
   `NO_PROXY`/`no_proxy` set to loopback and every provider host. Bun, undici,
   curl and Node all honour `NO_PROXY` suffixes; that means the request is dialled
   by the client itself, never through our listener.
2. **Config-driven list, not guesses.** On every start the daemon reads
   `~/.config/opencode/opencode.json`, walks `providers.*.settings.baseURL` and
   adds each hostname. Defaults are appended for `api.tokenrouter.com`,
   `api.deepseek.com`, `api.openai.com`, `api.anthropic.com`,
   `generativelanguage.googleapis.com`, `openrouter.ai`, `api.groq.com`,
   `api.mistral.ai`, `api.x.ai`, plus any host the user adds in
   `lane/bypass_hosts.txt`. A broken or missing config must not break this step.
3. **Server-side safety net.** If a provider CONNECT still arrives (a client that
   ignores `NO_PROXY`), the daemon dials direct, never WARP, and logs
   `direct: <host> (bypass list)`. It does not 407, 403 or 502; a misconfigured
   client must still work.
4. **PAC for clients that support it.** `GET http://127.0.0.1:41988/proxy.pac`
   returns `DIRECT` for every host except the OpenCode set. This is optional:
   OpenCode's Bun fetch may ignore it, so it is never the only mechanism.

Consequences:

- Snoopdog probes `api.tokenrouter.com` **directly**, never through 41987. Its
  health signal therefore measures the machine's internet, not the lane.
- Stopping or crashing the daemon cannot affect `tokenrouter`. The failure that
  killed the last attempt is structurally removed.
- The proxy listener may bind only after the provider list is written, so a start
  order race cannot send provider traffic through a half-configured lane.

Acceptance test for this section: with the daemon running, a `tokenrouter`
request with `HTTPS_PROXY=http://127.0.0.1:41987` and the real `NO_PROXY` set
produces **zero** connections on 41987 (`Get-NetTCPConnection` sample and daemon
log both empty), while `api64.ipify.org` through 41987 still works. Then stop the
daemon; tokenrouter still answers.

## 4. Repository layout

```
plan.md
README.md
LICENSE                     MIT
.gitignore                  session dumps, keys, build output, lane state
app/
  go.mod                    module github.com/<user>/cooly
  cmd/cooly/main.go     daemon, --snoop, --ctl, --version
  internal/config/          paths, atomic JSON, env handling
  internal/warp/            warp-cli wrapper, /64, hop, rotate, repair
  internal/lane/            HTTP/CONNECT proxy, host routing, egress modes
  internal/snoop/           probes, trip latch, supervisor
  internal/guard/           wall detection, rotation state, timed rotate, resume
  internal/control/         loopback JSON API + SSE snapshot
  internal/state/           snapshot, logs, ring buffer
  app_test.go               unit tests per package (table-driven)
plugin/
  package.json
  vite.config.ts
  src/contract.ts           unchanged IPC surface
  src/gui.tsx               chip + pane (ported, same layout)
  src/hints.ts              control help, gains snoopdog wording
  src/client.ts             HTTP client for the daemon
  src/supervisor.ts         spawn, restart, cleanup, last-resort trip
  src/index.ts              plugin entry
  tests/                    node:test for pure helpers
install/
  install.mjs               refuses while OpenCode runs, copies dist + exe
  uninstall.mjs             removes tasks, rule, files; verifies
  cooly.ps1             task registration helper
snapshot/                   old install + recovered source (reference only)
docs/POSTMORTEM.md          section 0 expanded with evidence lines
```

## 5. The daemon contract

Loopback only, no auth beyond a random token written to
`%LOCALAPPDATA%\cooly\lane\token` (mode 0600). Ports:

- `41987` proxy (fixed, OpenCode config already points here)
- `41988` control API (`127.0.0.1` only)

```
GET  /healthz                     -> 200 plain ok
GET  /api/snapshot                -> Snapshot JSON (same shape as today)
POST /api/proxy/start|stop
POST /api/warp/rotate
POST /api/guard/rotate
POST /api/lane/strict             {on: bool}
POST /api/lane/autorepair         {on: bool}
POST /api/lane/autoresume         {on: bool}
POST /api/lane/autrotate          {on: bool, seconds: int}
POST /api/lane/repair
POST /api/snoop/clear             clears bypass latch
GET  /api/events                  SSE, one Snapshot per state change
```

Snapshot keeps the old fields (`proxy`, `warp`, `usage`, `autoRotate`,
`lastRotate`, `nextRotate`, `strict`, `snoop`) so the pane port is mechanical.

## 6. Phase plan

Each phase ends with its proof command. No phase starts before the previous
phase's proof is quoted in the PR/commit body.

### Phase 1 — skeleton and state (0.5 day)

- Go module, `config` paths mirroring today (`%LOCALAPPDATA%\cooly\...`),
  atomic JSON write, rolling logs, `--version` carrying git hash + build time.
- `--ctl state` prints the snapshot without starting the proxy.

Proof: `go build ./... && go test ./...`; `cooly.exe --ctl state` on a clean
machine prints a snapshot with `proxy: stopped`.

### Phase 2 — WARP adapter (1 day)

- Port `warp.ts`: `status`, `connect`, `rotateKeys`, `registrationHealthy`,
  `repairRegistration`, `applyScope`, `localV6`, `localV4`, `normalize64`,
  `publicV6`, `hop`.
- `hop` must confirm the public `/64` changed before it reports success; retry on
  a longer cooldown, never drop live sockets in the same tick.
- Windows adapter address read via `GetAdaptersAddresses`-equivalent; fall back to
  parsing `warp-cli` output, never to a hardcoded interface name.

Proof: `cooly.exe --ctl warp-hop` twice returns two different `/64`s and the
old `/64` is blacklisted for the next attempt; `warp-cli status` still reports
connected.

### Phase 3 — proxy (1.5 days)

- HTTP and CONNECT on `127.0.0.1:41987`, IPv4 only, loopback bind only.
- Route table: OpenCode hosts (`opencode.ai`, `*.opencode.ai`, `*.opencode.com`,
  plus pinned hosts) go through WARP by binding the socket to the adapter v6
  address and dialling a Cloudflare edge. Everything else goes direct.
- `custom` mode (SOCKS5/HTTP upstream) for later Tor/relay use; `clean` = direct.
- Strict applies per host, never globally.
- Hard budgets: dial 12 s, first byte 30 s, drain 10 s, max 512 concurrent.

Proof: `curl -x http://127.0.0.1:41987 https://api64.ipify.org` returns the WARP
`/64`; `curl` direct returns the ISP address; `CONNECT api.opencode.ai` is 200;
provider host through the proxy logs `direct` and never enters WARP. Then the
section 3.5 test: a real `tokenrouter` request with the service env makes zero
connections to 41987, and still works after the daemon is stopped.

### Phase 4 — snoopdog (1 day)

- Probes, 15 s trip, bypass latch, pass-through listener, recovery, supervisor
  task, plugin last resort.
- Trip state survives daemon restart; `--ctl snoop` shows `lastSuccess`,
  `failures`, `mode`, `since`.

Proof (the important one):

1. Start daemon with WARP healthy, `curl` provider through 41987 -> ok.
2. Confirm the provider probe uses the direct path, not 41987.
3. `warp-cli disconnect`, hold for 20 s.
4. Same `curl` still succeeds within 15 s, log shows `snoop trip: direct`.
5. `curl` direct still works; `service.json` unchanged.
6. `warp-cli connect`, after 60 s log shows `snoop: recovered`.
7. Kill the daemon with `taskkill /F`; the scheduled snoop task within 15 s
   removes proxy keys from `service.json`; direct internet works.

### Phase 5 — guard and resume (1.5 days)

- Port `guard.ts`: wall markers, rotation state machine, timed rotate, backoff,
  blacklist, auto-resume.
- Wall detection reads OpenCode's log *and* its sqlite DB (`opencode.db`) so a
  provider sentence change cannot hide a limit.
- Resume sends one prompt to the session that hit the wall, with a retry budget.
- Rotation and snoop share one mutex: never rotate while tripped, never trip
  because a rotation is in progress.

Proof: fake a limit row in a temp DB -> guard rotates once, resumes once, no
duplicate; timed rotate at 60 s produces two distinct `/64`s and zero dropped
provider requests.

### Phase 6 — plugin rewrite (1 day)

- Keep `contract.ts`, `gui.tsx`, `hints.ts`; replace `lane.ts` with `client.ts`
  and `supervisor.ts`.
- Chip states: `starting`, `lane`, `bypass`, `down`, `rotating`.
- Pane gains one row: `Snoopdog` with last successful probe age and a
  `force direct` button.
- `onCleanup` stops only the daemon this plugin spawned (PID + start time), never
  by name.

Proof: `npm test`, `npm run build`; install into a scratch config; kill the daemon
from Task Manager and watch the chip go `bypass` then `recovered`.

### Phase 7 — installer (0.5 day)

- `install.mjs` detects running OpenCode and exits 2 with instructions.
- Copies `plugin/dist` and `app/cooly.exe` to
  `%LOCALAPPDATA%\cooly\plugins\cooly\`.
- Registers exactly one plugin path, backup first, idempotent, `--check`.
- Optional tasks and firewall only with explicit flags.
- `uninstall.mjs` removes everything it created and verifies, exit non-zero if not.

Proof: on a machine with OpenCode running, install refuses and changes nothing
(`git diff` of config empty). After closing, install succeeds; uninstall leaves no
task, no rule, no file, and direct internet works.

### Phase 8 — release (0.5 day)

- GitHub Actions: `go test`, `npm test`, Windows build, sha256.
- `docs/POSTMORTEM.md`, README with the trip test.
- Tag `v0.1.0`.

Proof: fresh clone + `install/install.mjs` on a clean VM gets a working chip.

## 7. Tests that must exist before v0.1.0

- `snoop/trip_test.go`: 15 s boundary (14.9 s no trip, 15.1 s trip), recovery.
- `snoop/passthrough_test.go`: tripped daemon still answers CONNECT direct.
- `lane/hostroute_test.go`: table of OpenCode hosts vs lookalikes.
- `lane/strict_test.go`: strict refuses OpenCode only.
- `config/atomic_test.go`: concurrent reader never sees half a JSON file.
- `install/guard_test.go` (node): running app -> exit 2, config untouched.
- plugin `client.test.mjs`: snapshot timeout triggers one trip call, not a loop.

## 8. Out of scope for this rewrite

- Tor/relay bundling (custom SOCKS5 is the seam).
- WARP proxy-mode/MASQUE (system tun stays the verified route).
- Desktop branding of `app.asar` (drop it; it rewrote files inside OpenCode).
- Account switching.
- macOS/Linux wrappers. Windows first.

## 9. GitHub

Repo name: `cooly`. Private until the trip test passes, then public if you
want. Publish is a separate explicit step; this plan does not push anything.
Before the first push: `.gitignore` covers `proxy.json`, `yo.json`,
`**/opencode.json`, `**/service.json`, `*.exe`, `*.log`, `snapshot/`, and lane
state. The 12 provider keys visible in the dumps must be rotated regardless.

## 10. Decisions I need from you

1. Repo owner: `Yash-Awasthi/cooly` (public) or a new private repo?
2. Keep the old Python upstream untouched as the reference, or vendor only the
   parts the Go daemon needs (warp-cli orchestration)?
3. Firewall kill switch: keep as opt-in, or drop it entirely since the snoopdog
   makes it unnecessary?
4. The old `snapshot/` (installed dist + recovered source) in git: keep for
   history, or delete after the port?

---

# Execution runbook (authoritative)

Everything below this line is the runbook. It exists so a fresh session, with no
memory of the conversation that wrote it, can run exactly one phase end to end
and stop. It does not replace `proposal.md`; it turns the contract into ordered,
checkable work.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

"Explicitly said" means the user wrote a sentence that names the phase and asks
for it to be run, for example "run phase 2" or "start phase 2". Reading files,
listing directories and asking read-only questions about the machine is always
allowed. Building, starting, testing, installing, changing WARP, or touching any
process is not, until that sentence exists.

## R0. Session bootstrap

Run this at the start of every session. It writes nothing.

1. Read `proposal.md` in full, then this runbook. Do not read only the phase you
   want; the invariants are spread across the contract.
2. `git status --short` and `git log --oneline -3`. The tree must be clean and
   the last commit must match the remote. If not, stop and report.
3. Confirm which phase is next from `R2`. Do not start a later phase because it
   looks easy.
4. Read-only environment check, one command each:
   - `go version` (expect `go1.27.0 windows/amd64`)
   - `node --version` and `npm --version` (expect `v26.8.1`, `11.19.0`)
   - `Test-Path "$env:LOCALAPPDATA\Programs\ai.opencode.desktop\OpenCode.exe"`
   - `warp-cli --json status` (read-only)
   - `Get-NetTCPConnection -LocalPort 41987,41988 -State Listen`
   - `Get-Process cooly* -ErrorAction SilentlyContinue`
5. Report the checks in one short table, then ask for the phase. Nothing else.

At the end of every session, leave the tree committed and pushed, and write the
next step in the last commit body. A crashed session must cost at most one
checkpoint.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R1. Fixed decisions

These are settled. A session does not re-ask them and does not invent new ones.

| Item | Value |
| --- | --- |
| Go module | `github.com/CiValidator/cooly` |
| Product folder | `%LOCALAPPDATA%\cooly\` |
| Binaries | one `cooly.exe`; modes `--child`, `--reaper <pid>`, `--version`, `--log-level` |
| Proxy listener | `127.0.0.1:41987`, IPv4, loopback only |
| Control listener | `127.0.0.1:41988`, token required |
| Token file | `%LOCALAPPDATA%\cooly\token`, 32 random bytes, lowercase hex, current-user ACL only, deleted at exit |
| `state.json` | `version, state, pid, started_at, listen, last_probe, rotation, wall_pause_until` |
| Journal | fields in `proposal.md` §6, "Journal schema" |
| Log line | `2026-12-01T01:02:03.004Z LEVEL component message` |
| Log levels | `DEBUG`, `INFO`, `WARN`, `ERROR` |
| Log rotation | hourly to `lane-<YYYYMMDDTHH>.log`, delete older than 24 h |
| `changes.md` | append-only, one write under a named mutex, rotate at 1 MB |
| Version string | `0.1.0+<git short sha>` until a tag exists |
| Plugin | `plugin/`, TypeScript, UI only, never spawns, never binds |
| Repo | `CiValidator/cooly`, public, branch `main` |
| Commit identity | `CiValidator <civanode@users.noreply.github.com>`, repo-local |
| Push policy | commit and push every green checkpoint |
| Tests | **not written or run unless the user asks**; each phase uses manual proofs |

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R2. Phase map and gates

The old phases in section 6 above are history. These nine are the contract.

| Phase | Deliverable | Gate proof | Push |
| --- | --- | --- | --- |
| 1 | protocol doc, README, licence, failure matrix | files exist, no code | yes |
| 2 | child skeleton: config, state, token, journal, health, control, logs | start, read health, restart, mutex | yes |
| 3 | proxy: direct default, WARP pin for OpenCode hosts, per-host strict | trace shows `warp=on` through lane, provider host never enters | yes |
| 4 | snoopdog: 15 s trip, latch, pass-through, recovery, crash cap | WARP down, request still succeeds within 15 s | yes |
| 5 | C4 gate, then rotation, guard, wall detection, resume | one rotation clears or does not clear one wall | yes |
| 6 | pane: chip, health rows, actions, toggles, logs | pane controls a running child; fallback if no slot | yes |
| 7 | installer, uninstaller, baseline hashes, repair | install refuses while app runs; uninstall leaves nothing | yes |
| 8 | launcher, env block, job object, reaper | close app: WARP off ≤20 s; kill launcher: reaper finishes | yes |
| 9 | release: tags, hashes, docs | fresh clone installs and works | yes |

A phase is done only when its proof output is quoted in the commit body and the
tree is pushed. No phase starts while the previous gate is red.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R3. Phase 1 — protocol and docs

Goal: everything a coder needs without this conversation, and no executable code.

Checklist:

- [ ] `docs/PROTOCOL.md`: ports, token file, `/health`, `/healthz`, `/warp`,
      `/control`, `/repair`, request and reply shapes, error codes, idempotency.
- [ ] `docs/PROTOCOL.md`: journal schema copied from the contract, including
      `session_end`, `warp_left_connected`, `session_daemons`, `generation`.
- [ ] `README.md`: what it is, what it changes, the lane only exists under the
      launcher, reset pointer, build instructions placeholders.
- [ ] `LICENSE`: MIT, `Copyright (c) 2026 Yash Awasthi`.
- [ ] `proposal.md` §10 failure matrix confirmed as the acceptance table.
- [ ] No `.go`, `.ts`, `.ps1` behaviour change in this phase.

Proof, only when told to run it:

```powershell
Test-Path docs\PROTOCOL.md, README.md, LICENSE
Select-String -Path docs\PROTOCOL.md -Pattern 'session_end|warp_left_connected|41987|41988'
```

Expect: three `True`, and the journal fields and both ports present.

After this checkpoint you can: hand the repo to any session and it knows the
wire protocol, the file layout and the reset path.

If it fails: the doc is incomplete; fix the doc, never the contract.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R4. Phase 2 — child skeleton

Goal: a process that owns nothing but its own state, and can prove it.

Checklist:

- [ ] `go.mod` at `child/` with module path from R1; stdlib only.
- [ ] `cmd/cooly/main.go`: flag parsing for `--child`, `--version`,
      `--log-level`; `--reaper <pid>` accepted but exits with "not implemented"
      until phase 8.
- [ ] `internal/config`: product path, atomic JSON write (temp file + rename),
      defaults on parse error, quarantine a corrupt journal.
- [ ] `internal/state`: snapshot struct with the fields in R1, written atomically.
- [ ] Token: 32 random bytes hex, written once, ACL current user only.
- [ ] Journal: created before the listener binds, `generation` from UTC time plus
      four random hex characters, `session_started_at`, `state: running`.
- [ ] Logs: line format from R1, hourly rotation, 24 h retention.
- [ ] `GET /health` on 41988 with the token: state, pid, version, uptime, journal
      generation. Without the token: `401`.
- [ ] Single instance: a named mutex; second `--child` exits `2` with
      "lane already running, pid N".
- [ ] `--version` prints `0.1.0+<sha>` and exits 0.

Proof, only when told to run it:

```powershell
cd child
go build ./...
go vet ./...
.\cooly.exe --version
Start-Process .\cooly.exe -ArgumentList '--child'
$token = Get-Content "$env:LOCALAPPDATA\cooly\token" -Raw
Invoke-RestMethod -Uri http://127.0.0.1:41988/health -Headers @{ Authorization = "Bearer $token" }
Get-Content "$env:LOCALAPPDATA\cooly\journal.json" -Raw
Start-Process .\cooly.exe -ArgumentList '--child' -Wait   # expect exit 2
```

Expect: version string with the commit, a health object with `state: running`,
a journal with `generation` and `session_started_at`, and the second process
exiting `2` without a second listener.

After this checkpoint you can: stop and start the child without residue, and
every later phase has a state surface to inspect.

If it fails: fix the skeleton. Do not proceed to phase 3 with a second listener,
a missing token, or a journal that appears after the bind.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R5. Phase 3 — proxy

Goal: route only OpenCode hosts through WARP; everything else direct; providers
never touch 41987.

Checklist:

- [ ] Direct dialer that never consults `HTTP(S)_PROXY`; explicit `net.Dialer`.
- [ ] Bypass list from `providers.*.settings.baseURL`, normalised to `host[:port]`,
      plus `localhost`, `127.0.0.1`, `::1`, both ports; refuses to start when the
      config is unreadable or yields no host (C12.4).
- [ ] Host classifier: `opencode.ai`, `*.opencode.ai`, `*.opencode.com` pinned;
      provider and everything else direct.
- [ ] WARP pin: bind the socket to the adapter address; `warp-cli connect` only,
      then status readback, never start or stop the service (C8).
- [ ] Strict per host, never global.
- [ ] Budgets: dial 12 s, first byte 30 s, drain 10 s.
- [ ] One log line per request with host, route (`warp` or `direct`), status, ms.

Proof, only when told to run it:

```powershell
# in one window
.\cooly.exe --child
# in another, with the lane env set by hand
curl.exe -x http://127.0.0.1:41987 https://opencode.ai/cdn-cgi/trace
curl.exe https://opencode.ai/cdn-cgi/trace
curl.exe -x http://127.0.0.1:41987 https://api.tokenrouter.com/v1/models
Get-NetTCPConnection -LocalPort 41987 -State Established | Measure-Object
```

Expect: the first trace shows `warp=on`, the direct trace `warp=off`, the
provider request answers `401` (reachable, no key) and leaves zero established
connections created for it on 41987, and the log marks it `direct`.

After this checkpoint you can: prove the lane carries only what it should, and
that killing it cannot break provider traffic.

If it fails: do not proceed. A provider host through 41987 is the old failure
shape returning.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R6. Phase 4 — snoopdog

Goal: a dead tunnel costs at most 15 s, and the machine keeps working.

Checklist:

- [ ] Probe loop on a monotonic clock: health, direct trace, lane trace, WARP
      readback; timers reset after sleep (C12.3).
- [ ] Trip on 15 s without success or three consecutive failures; latch durable
      across restart.
- [ ] Trip action: state `bypass`, stop pinning for new sockets, keep 41987 open
      and dial direct, log one line, notify.
- [ ] Recovery only after WARP healthy for 60 s, never mid-rotation.
- [ ] Crash cap 3/60 s, then one repair, then message and terminate (C12.2/C13).
- [ ] `GET /health` exposes `mode`, `since`, `last_success`, `failures`.

Proof, only when told to run it, and only with explicit permission to disconnect
WARP for 20 s:

```powershell
.\cooly.exe --child
warp-cli disconnect
# immediately, within 15 s
curl.exe -x http://127.0.0.1:41987 https://opencode.ai/cdn-cgi/trace
warp-cli connect
```

Expect: the curl still answers, the trace shows `warp=off`, the log has one
`snoop trip` line, and after reconnect a `snoop recovered` line within 60 s.
If WARP is left disconnected, recovery waits; that is correct.

After this checkpoint you can: lose WARP mid-session without losing the machine.

If it fails: fix the latch. A trip that closes 41987 is the old lockout shape.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R7. Phase 5 — C4 gate, guard and resume

Goal: know what the wall follows, then rotate and resume safely.

Checklist, in order:

- [ ] C4 gate first, with the user present:
      - [ ] trigger one real wall and record the time and the error text;
      - [ ] one rotation, confirm the public `/64` changed;
      - [ ] retry the same account or chat;
      - [ ] record `cleared` or `not cleared` in `proposal.md` §18.
- [ ] Guard state machine: three sources, priority manual > wall > timer.
- [ ] Wall detection from the OpenCode log and the sqlite row, both.
- [ ] Timer defers up to 60 s while a response streams.
- [ ] Rotation and snoop share one mutex.
- [ ] Auto-resume on, one retry per wall, never mid-rotation.
- [ ] Rotation journaled before it starts; failed rotation cools down 180 s.

Proof, only when told to run it:

```powershell
.\cooly.exe --child
# manual rotation twice, ten minutes apart
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:41988/control `
  -Headers @{ Authorization = "Bearer $token" } -Body '{"action":"rotate_now"}'
curl.exe https://opencode.ai/cdn-cgi/trace
```

Expect: two different `/64`s, the journal names the source and reason, and no
provider request is dropped during the rotation.

After this checkpoint you can: spend a block deliberately and know what the wall
means.

If the C4 gate cannot run, stop here. Do not code rotation against a guess.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R8. Phase 6 — pane

Goal: the cockpit, without giving the plugin any power over processes.

Checklist:

- [ ] Probe the host: does 2.4.3 expose a pane slot? Record the answer.
- [ ] If yes: chip and pane in the host, the C14 contents.
- [ ] If no: token-gated pane at `127.0.0.1:41988` in a small window, plus a
      `lane` command. Accepted in §19 item 11.
- [ ] Token read only; no spawn, no bind, no kill, no file writes outside the pane.
- [ ] Health rows with inline `fix` and `fix_label`; every action calls
      `POST /control` and renders the reply verbatim.
- [ ] 3 s poll plus manual refresh; confirmation modal for rotate, stop, restart.
- [ ] Without a child the pane is inert and says "lane off: launch with cooly".

Proof, only when told to run it:

```powershell
cd plugin
npm ci
npm run build
# then load the built plugin in a scratch OpenCode config, never the live one
```

Expect: chip on with a running child; stop the child from Task Manager and watch
the chip go `down`, then the pane offer one repair.

After this checkpoint you can: run the whole lane from the UI.

If it fails: the fallback is already accepted; do not block on the host.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R9. Phase 7 — installer and uninstaller

Goal: install and remove without leftovers, and never while the app runs.

Checklist:

- [ ] Refuse when `OpenCode.exe` or `opencode-cli.exe serve --service` is running,
      exit `2`, print what to close. `--force` refused too.
- [ ] Copy the binary and reset files into `%LOCALAPPDATA%\cooly\`.
- [ ] Write the first `changes.md` entry before the first binary copy; refuse if
      it cannot.
- [ ] Store `opencode.json` and `service.json` hashes in `baseline\`.
- [ ] No PATH entry, no service, no scheduled task, no firewall rule, no registry.
- [ ] Uninstall removes exactly what install created, then verifies.

Proof, only when told to run it:

```powershell
# with OpenCode running
.\install\install.ps1      # expect exit 2 and no change
# after closing it
.\install\install.ps1
Get-ChildItem "$env:LOCALAPPDATA\cooly"
.\install\uninstall.ps1
Test-Path "$env:LOCALAPPDATA\cooly"   # expect False
```

Expect: the first run refuses; the second installs; uninstall leaves no product
folder, no process, no port, and unchanged config hashes.

After this checkpoint you can: put the product on a machine and take it off.

If it fails: leftover state is a release blocker.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R10. Phase 8 — launcher, env and reaper

Goal: one entry point owns the tree, and nothing survives it.

Checklist:

- [ ] Launcher takes the single-instance mutex, waits up to 20 s for a reaper.
- [ ] Reads the journal, stops recorded daemons after PID/image/start-time checks.
- [ ] Builds a stripped env for every child it creates; sets proxy vars for OpenCode
      only (C12.1).
- [ ] If no `opencode-cli serve --service` is running, starts one from the newest
      `%APPDATA%\ai.opencode.desktop\cli\*\opencode-cli.exe` with proxy vars
      stripped (C11 prevention).
- [ ] Starts the child, waits for `/health`, connects WARP, verifies, then starts
      `OpenCode.exe` with the env block.
- [ ] Job object with `KILL_ON_JOB_CLOSE`; child inside, reaper outside.
- [ ] Exit path exactly as §5: shutdown, disconnect, verify, journal, job, reaper.
- [ ] Records daemons created during the session in `session_daemons`.

Proof, only when told to run it:

```powershell
.\cooly.exe
# use OpenCode, then close the process (not just the window)
warp-cli --json status          # expect Disconnected within 20 s
# repeat, then kill the launcher
Stop-Process -Name cooly -Force
Start-Sleep -Seconds 21
warp-cli --json status          # expect Disconnected
Get-Content "$env:LOCALAPPDATA\cooly\journal.json" -Raw
```

Expect: both endings leave `Disconnected`, the journal says `session_end: true`
and `warp_left_connected: false`, and the reaper is gone.

After this checkpoint you can: use the product as designed.

If it fails: the reaper is the guarantee; do not ship without it.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R11. Phase 9 — release

Goal: a stranger can install it from the repo.

Checklist:

- [ ] Tag `v0.1.0`; build from the tag; record the SHA-256 in the release notes.
- [ ] README: what it changes, how to start, how to reset, the trip test.
- [ ] `docs/POSTMORTEM.md` with the evidence lines.
- [ ] No token, no provider key, no dump, no reference clone, no binary in git.

Proof, only when told to run it:

```powershell
git clone https://github.com/CiValidator/cooly scratch/cooly
# follow README on a clean profile
```

Expect: chip on, provider chat works, reset returns the machine to stock.

After this checkpoint the product exists outside this machine.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R12. When a session dies mid-phase

Nothing in a phase is allowed to leave the machine worse than it found it. If
the session is lost:

1. New session runs R0.
2. Read `%LOCALAPPDATA%\cooly\journal.json` and `changes.md` if they exist.
   An entry with `phase: start` and no `phase: end` names the last change.
3. If WARP is `Connected` and the journal is not clean, the reset is the right
   move; if WARP is `Connected` and the journal says clean, leave it.
4. Run `reset.ps1` only when the user says so. It is not a reflex.
5. Resume from the last pushed commit, not from memory.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R13. Definition of done, per phase

A phase is done when all five are true:

- [ ] every checklist item is checked or explicitly deferred with a reason;
- [ ] the proof command was run **because the user asked**, and its output is pasted
      into the commit body;
- [ ] the expected result above matches what was observed;
- [ ] `proposal.md` is updated if reality contradicted it;
- [ ] the commit is pushed and the tree is clean.

Otherwise the phase is open, and the next phase does not start.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R14. The launcher and plugin shape

This section supersedes the process shape in R0 to R13. The steps above remain as
history. This is the current build.

### Launcher

`cooly.exe`, built from `launcher/` with module `github.com/CiValidator/cooly`, is
a launcher and nothing else. It:

- takes the single-instance mutex `Local\cooly-lane`;
- writes the journal under `%LOCALAPPDATA%\cooly\`;
- connects WARP at start and disconnects it at exit, with status readback;
- runs in `--reaper <pid>` mode to finish a session the launcher did not close;
- writes the control token to `%LOCALAPPDATA%\cooly\token`;
- builds the proxy environment for `OpenCode.exe` only;
- starts OpenCode inside one job object and waits for it.

It has no listener and no API. It never proxies traffic.

### Server plugin

`plugin/dist/server.js` is an ES module loaded into `opencode-cli.exe`. It
default-exports `{ id: 'cooly', setup }` and owns:

- the proxy relay on `127.0.0.1:41987`;
- the control API on `127.0.0.1:41988`;
- WARP readback and rotation;
- the wall guard and the probe;
- `state.json` and log rotation;
- the fail-open environment rules: the six proxy variables are asserted only
  after `41987` binds and cleared when the bind fails, when start throws, at
  unload and on process exit. Provider hosts always go in `NO_PROXY`.

### GUI plugin

`plugin/dist/gui.cjs` default-exports `Plugin.define({ setup, main })`. The
renderer runs `setup` and registers the `cooly` side panel and the `cooly`
composer pill. Electron main runs `main`, registers one `Ipc`, and forwards panel
calls to the control API with the bearer token read from
`%LOCALAPPDATA%\cooly\token`.

### Install

`install\install.ps1` copies three files:

- `app\cooly.exe` to `%LOCALAPPDATA%\cooly\cooly.exe`;
- `plugin\dist\server.js` to
  `%USERPROFILE%\.config\opencode\plugin\cooly\server.js`;
- `plugin\dist\gui.cjs` to
  `%USERPROFILE%\.config\opencode\plugin\cooly\gui-experimental.cjs`.

The plugin folder therefore holds `server.js` and `gui-experimental.cjs` and no
`package.json`. That omission is deliberate: with no `name` and no `exports` the
loader takes the filename branch (`gui-experimental.cjs`, then
`gui-experimental.js`) instead of resolving a package specifier.

### Verification without a live run

Run these only when the user asks. None of them starts OpenCode, WARP or the
product.

```powershell
cd launcher
go build ./...
go vet ./...
cd ..\plugin
npm install
npm run build
npx tsc --noEmit
cd ..
powershell -NoProfile -ExecutionPolicy Bypass -File .\install\install.ps1 -DryRun
powershell -NoProfile -ExecutionPolicy Bypass -File .\reset.ps1 -DryRun
```

Exit criterion: every command above exits `0` and every dry run prints only the
actions it would take. `git status --short` lists only intended changes.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

## R15. The later fixes and the extraction

Additive. R0 to R14 stay as written; this section records what changed after
them, and why some of the old tree's ideas were not adopted.

### Defects fixed

- `strict` is enforced in the process that dials: while it is on, provider hosts
  leave `NO_PROXY`, the listener routes them to the `warp` path, and that path
  answers `503` until WARP reports `connected`. The environment and the proxy
  route are derived from one list, so they cannot disagree.
- `mode` and routing agree. In `bypass` every connection is labelled and counted
  as direct, and the tunnel counter no longer credits traffic to a stopped lane.
- `state: "bypass"` is what `stop_lane`, a failed bind, and a failed auto-repair
  report, because the reply reads the state after the change.
- `repair_warp` now disconnects and reconnects a tunnel that is not connected;
  `rebind_port` closes and rebinds the listener; `refresh_config` re-reads
  `opencode.json` and re-asserts `NO_PROXY` without dropping the listener.
- `last_probe.time` is the instant the probe was issued, not the last success.
- `listen` in `/health` and `state.json` is read from the bound socket, so a
  reader never assumes a port.
- `auto_resume` gates only the resume of walled chats. A wall rotation is never
  held because resume is off.
- `restart_lane` always re-opens the control listener, even when the proxy bind
  failed, so the panel can still ask for help.
- A rotation whose disconnect is not confirmed reconnects instead of leaving the
  machine down.
- The settings count is five toggles plus the interval, not four.
- `apply_fix` answers with `fix` and `fix_result`, and the panel has one button
  per issue.
- The plugin appends `changes.md` start/end pairs for the effects it owns.
- `warp-cli` status is classified from the JSON boolean when the build answers
  with JSON, and the plain call is retried as `--json status` only when the text
  cannot be classified.

### Extracted from the old trees

- Rotation is a ladder: `tunnel rotate-keys`, disconnect, reconnect, then read
  the egress `/64` back through the trace endpoint, up to three attempts, and
  never accept a `/64` already in `avoid` (the day's blacklist plus the prefix
  in use before the attempt).
- The blacklist is populated: the previous `/64` is added after a confirmed
  fresh one, capped at 64, and cleared at 00:00 UTC or by the panel.
- Nineteen wall phrases, checked in log text as well as status codes, so a wall
  inside a `200` body is not invisible. `402` and `429` are walls by status;
  `401` never is.
- Rotation gating: a manual rotation always runs; wall and timer rotations hold
  while a wall pause is active, during the 180 s failure cooldown, and within
  15 s of the last rotation. A wall that survives two fresh blocks pauses for
  15 min; three pauses until the UTC day rolls over.
- Rotation defers for 20 s while the host log is being written, capped at 5 min.
- `repair_warp` waits up to 60 s for the live tunnel count to fall before it
  drops sockets. The count is every upstream socket through `41987`, because in
  `tun` mode every one of them egresses through WARP.
- `warp-cli.exe` is discovered from `WARP_CLI`, then `PATH`, then the two
  Program Files locations, once per process.
- Chats can be continued in-process through the host client's
  `session.prompt` when the plugin context exposes it; otherwise `resume_now`
  reports `available: false` and the panel offers no false promise.
- The panel reads the lane log, parses typed durations (`2m 3s`, `90`, `1:30`),
  shows five toggles and hints, and drives `apply_fix` per issue.
- A command palette entry repairs the lane, rotates it, and switches direct or
  lane; a `session.header` slot shows one line without opening the panel.

### Deliberately not adopted

- Pinned egress and an edge address pool. They belong to WARP's proxy mode, and
  only `tun` is used; the proxy here is a plain CONNECT relay over the machine's
  routed tunnel.
- `warp-cli registration delete`, `warp-cli mode`, proxy port switching, scope
  switching, the `netsh` firewall rule, scheduled tasks, `HKCU\...\Run`, PATH
  writes, `service.json` writes, `opencode.json` writes, asar branding,
  `drafts.sqlite` edits, account switching, Tor, relays and package-manager
  bootstrap. None of them is needed for this shape, and several are destructive.
- A separate proxy process or service. The lane is the plugin, in the process
  that makes the requests.

### One audit mechanism

`changes.md` writers in Go, PowerShell and TypeScript take `changes.lock` with an
exclusive create, wait at most 2 s, and treat a lock older than 10 s as
abandoned. The Windows named mutex was not reachable from the plugin without a
native addon, so the one primitive all three runtimes share replaced it; the
field set and the 1 MB rotation are unchanged. `docs/PROTOCOL.md` section 16 and
the `changes.md` template say the same thing.

The installer records `baseline\opencode.json.sha256` and
`baseline\service.json.sha256` once, by reading the files. The reset compares
them, reports a change without touching the file, saves the old user `Path`
value to `cooly-history\` before removing an entry, and names that backup in the
`revert` field of its single entry.

### Reference trees

`ref/old-poison/`, `ref/ref-old/` and `ref/snapshot/` hold the old trees, kept
locally and gitignored; nothing in the build reads them. The live `plugin/` is
not under `ref/`, because it is the product rather than evidence. Every rule
taken from those trees is already in the code and in the sections above.

### Shipped limits

The parallel audits closed every failure path that could leave a live proxy
environment, lose WARP state, or corrupt the record. What remains is deliberate
and stated in `docs/PROTOCOL.md`: the proxy is a loopback-only relay with no
token of its own, a custom provider host is unknown until `opencode.json` can be
read, a wall inside a 2xx body is detected from the host log, the guard's pause
and blacklist are per-process, and the lane mutex is per Windows session. None
of these can make provider access depend on the lane.

**NEVER RUN OR TEST UNLESS EXPLICITLY SAID.**

