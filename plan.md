# open-unltd rewrite — plan for review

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
   daemon goroutine, `openunltd.exe --snoop` scheduled task, and a plugin timer.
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
   `%LOCALAPPDATA%\openunltd\lane\daemon.log` with a request id the pane can show.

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
  go.mod                    module github.com/<user>/open-unltd
  cmd/openunltd/main.go     daemon, --snoop, --ctl, --version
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
  openunltd.ps1             task registration helper
snapshot/                   old install + recovered source (reference only)
docs/POSTMORTEM.md          section 0 expanded with evidence lines
```

## 5. The daemon contract

Loopback only, no auth beyond a random token written to
`%LOCALAPPDATA%\openunltd\lane\token` (mode 0600). Ports:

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

- Go module, `config` paths mirroring today (`%LOCALAPPDATA%\openunltd\...`),
  atomic JSON write, rolling logs, `--version` carrying git hash + build time.
- `--ctl state` prints the snapshot without starting the proxy.

Proof: `go build ./... && go test ./...`; `openunltd.exe --ctl state` on a clean
machine prints a snapshot with `proxy: stopped`.

### Phase 2 — WARP adapter (1 day)

- Port `warp.ts`: `status`, `connect`, `rotateKeys`, `registrationHealthy`,
  `repairRegistration`, `applyScope`, `localV6`, `localV4`, `normalize64`,
  `publicV6`, `hop`.
- `hop` must confirm the public `/64` changed before it reports success; retry on
  a longer cooldown, never drop live sockets in the same tick.
- Windows adapter address read via `GetAdaptersAddresses`-equivalent; fall back to
  parsing `warp-cli` output, never to a hardcoded interface name.

Proof: `openunltd.exe --ctl warp-hop` twice returns two different `/64`s and the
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
- Copies `plugin/dist` and `app/openunltd.exe` to
  `%LOCALAPPDATA%\openunltd\plugins\open-unltd\`.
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

Repo name: `open-unltd`. Private until the trip test passes, then public if you
want. Publish is a separate explicit step; this plan does not push anything.
Before the first push: `.gitignore` covers `proxy.json`, `yo.json`,
`**/opencode.json`, `**/service.json`, `*.exe`, `*.log`, `snapshot/`, and lane
state. The 12 provider keys visible in the dumps must be rotated regardless.

## 10. Decisions I need from you

1. Repo owner: `Yash-Awasthi/open-unltd` (public) or a new private repo?
2. Keep the old Python upstream untouched as the reference, or vendor only the
   parts the Go daemon needs (warp-cli orchestration)?
3. Firewall kill switch: keep as opt-in, or drop it entirely since the snoopdog
   makes it unnecessary?
4. The old `snapshot/` (installed dist + recovered source) in git: keep for
   history, or delete after the port?
