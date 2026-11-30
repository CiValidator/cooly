# Reset to normal

How to return this machine to stock OpenCode plus stock WARP, with or without the
script. Read the first two sections, then use whichever path fits.

Status: the product is not built yet. This file and `reset.ps1` are the contract
for what the reset will do; they are written now so the recovery path exists
before any code does.

## What this product can change

Only five things, and only three of them are on disk:

1. Two loopback listeners while OpenCode runs: `127.0.0.1:41987` (proxy) and
   `127.0.0.1:41988` (control). They exist only while the child runs.
2. Proxy environment variables in the launcher's process tree. They are never
   written to a file, the registry, or a profile, so they die with that tree.
3. WARP connect at launch and disconnect at session end, both journaled, and a
   journaled rotation in between that changes the machine-wide egress `/64` for
   a moment. The state before the first change is recorded in `journal.json`.
4. A second `openunltd.exe` in reaper mode, idle during the session. If the
   launcher dies without a clean exit, it disconnects WARP and finalises the
   journal within 20 s, then exits.
5. One folder: `%LOCALAPPDATA%\openunltd\`, which holds `changes.md` — an
   append-only log of every change, with the before value, the after value and
   the exact location — plus an optional shortcut if that option was chosen.

Nothing else. No firewall rule, no registry key, no PATH entry, no service, no
scheduled task, no driver, no `hosts` edit, no system proxy, and no write to
`opencode.json` or `service.json` by the lane, the launcher or the installer.
`reset.ps1` has one narrow exception: it may remove the old product's proxy keys
from `service.json`, after a backup, because that state is the old lockout.

Because of that, the old lockout state — a persistent proxy pointing at a dead
port plus a firewall block — cannot be produced by this product. If something
looks wrong, a reset is enough. **You do not need to restore Windows.**

## Fast path

Close OpenCode, then:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\reset.ps1
```

Add `-DryRun` to see every action without changing anything:

```powershell
.\reset.ps1 -DryRun
```

The script never needs elevation for the default path. It exits `0` when the
machine is clean and `1` when something still needs attention, listing exactly
what.

## What the script does, in order

1. Stops any process whose name starts with `openunltd` (with `-Force`, also
   leftover `OpencodeUnlimited-*` processes).
2. Reads `journal.json`. If it lists an OpenCode background daemon that was
   spawned during a lane session, stops it after checking that the PID, image
   and start time still match, so it cannot keep a proxy setting that no longer
   works. A daemon that existed before the session is never listed and never
   touched. If OpenCode itself is running, this step is skipped and reported:
   close the app first.
3. Reads `journal.json` again to decide about WARP. It disconnects only when the
   last session did **not** end cleanly, or recorded that it left the tunnel on.
   An unreadable journal counts as "did not end cleanly", because a lane ran and
   its record is damaged. A session that ended cleanly and a tunnel you
   reconnected by hand afterwards are both left alone. With no journal at all,
   WARP is never touched.
4. Compares `opencode.json` and `service.json` with the hashes stored in
   `baseline\`. It reports a difference and never restores `opencode.json`.
5. Repairs the one legacy damage the old product could do: if `service.json`
   holds `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` or `NO_PROXY` in either case,
   including the old shape that nests them under `env` and repeats the names in
   both cases, it copies the file to `service.json.bak-<timestamp>` and removes
   only those keys. The rest, including `password`, is preserved. The lane never
   writes that file; the reset is allowed to clean it because that was the old
   lockout.
6. Removes the product shortcut if one exists and points at `openunltd.exe`.
7. Deletes `%LOCALAPPDATA%\openunltd\` (with `-KeepLogs`, keeps `lane*.log`,
   `changes.md` and `journal.json` in place). Before deleting, it copies
   `changes.md` to
   `%LOCALAPPDATA%\openunltd-history\changes-<timestamp>.md`, so the record of
   what happened survives the reset, and appends one `actor: reset` entry to
   that copy describing the batch.
8. Deletes `%LOCALAPPDATA%\opencode-unlimited\` if the old product left it.
9. Removes stale user-PATH entries pointing into either folder.
10. Reports `OUC*` firewall rules. Deletes them only with `-RemoveLegacyFirewall`
    in an elevated shell.
11. Reports `OpencodeUnlimited-*` scheduled tasks. Unregisters them only with
    `-RemoveLegacyTasks` in an elevated shell.
12. Verifies that ports `41987`/`41988` are free, no `openunltd` process
    remains, and prints the final WARP status.

Safe to run twice. Every step tolerates "already gone". A second copy started while
one is still running exits `3` and touches nothing.

No step waits forever. `warp-cli` runs under a process handle and is killed at
8-10 s, WMI queries carry an operation timeout, and a stopped process is waited
on for at most 5 s. A wedged WARP service therefore ends with a warning and exit
`1`, never with a hung reset.

## Manual path, if the script is unavailable

Run these in a normal PowerShell window, in this order.

```powershell
taskkill /IM openunltd.exe /F
```

Then check WARP. If it says `Connected` and a lane session just ran, turn the
tunnel off; otherwise leave it alone.

```powershell
warp-cli status
warp-cli disconnect
```

Then remove the files and the stale PATH entry. Keep the change log first: it is
the record of what went wrong, and it is the one thing worth keeping.

```powershell
New-Item -ItemType Directory "$env:LOCALAPPDATA\openunltd-history" -Force | Out-Null
Copy-Item "$env:LOCALAPPDATA\openunltd\changes.md" "$env:LOCALAPPDATA\openunltd-history\changes-manual.md" -Force -ErrorAction SilentlyContinue
Remove-Item "$env:LOCALAPPDATA\openunltd" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$env:LOCALAPPDATA\opencode-unlimited" -Recurse -Force -ErrorAction SilentlyContinue

$old = [Environment]::GetEnvironmentVariable('Path','User')
$keep = ($old -split ';' | Where-Object { $_ -and ($_ -notmatch 'opencode-unlimited\\bin') -and ($_ -notmatch 'openunltd\\') }) -join ';'
[Environment]::SetEnvironmentVariable('Path', $keep, 'User')
```

Legacy cleanup, only if you want it gone. These two need an elevated PowerShell.

```powershell
Get-NetFirewallRule | Where-Object { $_.DisplayName -like '*OUC*' }
Remove-NetFirewallRule -DisplayName 'OUC_LEAKGUARD_CLI'

Unregister-ScheduledTask -TaskName 'OpencodeUnlimited-Guard','OpencodeUnlimited-Keeper' -Confirm:$false
```

The firewall rule is the one leftover that caused the old lockout. If the first
command prints nothing, there is nothing to remove.

## If a specific thing is wrong

**OpenCode will not start, or starts but chats fail.**
Run the fast path. Then start stock OpenCode directly from its own shortcut. If
it works, the lane was the problem and it is now out of the picture. Check that
`%APPDATA%\ai.opencode.desktop\drafts.sqlite` still exists; if it does, your
history is intact and nothing needs restoring.

**No internet at all.**
Run `warp-cli status`. `Disconnected` means WARP is off; `warp-cli connect`
brings it back. If it reports that the daemon cannot be reached, WARP is not
running at all — start it from the tray app. `Connected` with no internet means
something outside this product; check whether an old `OUC_*` firewall rule
exists and remove it.

**WARP will not connect.**
If `warp-cli status` prints `Unable to connect to the CloudflareWARP daemon`, the
WARP client is not running at all; start it from the Cloudflare WARP tray app
first. That is Cloudflare's client, not this product, and the reset does not
start or stop that service; starting it needs elevation. Otherwise try `warp-cli disconnect` then `warp-cli connect`.
This product never deletes the registration, so there is nothing to re-register.

**The pane says LANE OFF.**
That is the normal state when OpenCode was started without the launcher. Nothing
is broken and nothing needs resetting. Start it through `openunltd.exe`, or
ignore it.

**A terminal inside OpenCode cannot reach the internet after OpenCode closed.**
That is the one known leftover: OpenCode's background service
(`opencode-cli.exe`, with `opencode-pty.exe` under it) can keep the proxy
setting from the session. It affects only that service and shells it starts;
browsers and everything else are fine. The next launch of the lane, or
`reset.ps1`, stops that service after checking it is the recorded one, and
OpenCode starts a fresh one. You can also stop it yourself:

```powershell
Stop-Process -Name opencode-cli -Force
```

**Chats fail the same way every time, even after closing OpenCode.**
Check the app's own service descriptor for a leftover proxy:

```powershell
Get-Content "$env:USERPROFILE\.config\opencode\service.json"
```

If it contains `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` or `NO_PROXY`, that is
the old product's lockout. `reset.ps1` removes only those keys and keeps the
rest, after a `service.json.bak-<timestamp>` backup. Do not delete the file.

**After a crash or power loss.**
Nothing persists except the folder. Run the fast path. If WARP was left connected,
the journal tells the script to disconnect it; without a journal, check
`warp-cli status` yourself.

**You want to verify the reset worked.**
All four should hold:

```powershell
Get-Process openunltd* -ErrorAction SilentlyContinue        # nothing
Get-NetTCPConnection -LocalPort 41987,41988 -State Listen  # nothing
Test-Path "$env:LOCALAPPDATA\openunltd"                    # False
warp-cli status                                            # Disconnected after a lane session
```

## What is never touched

- OpenCode's data: `%APPDATA%\ai.opencode.desktop\`, including `drafts.sqlite`,
  settings and window state.
- OpenCode's background service, `opencode-cli.exe` and `opencode-pty.exe`, if it
  was already running before the session. It is not the lane and it is not
  stopped by the reset.
- `opencode.json`, always. `service.json` is only ever cleaned of the old
  product's proxy keys, after a backup; nothing else in it is changed.
- `%LOCALAPPDATA%\openunltd-dev\`, the developer folder with the throwaway
  account note. It is outside the product and the reset leaves it alone.
- WARP's registration, mode, scope and service state. The reset can call
  `connect`; it never starts or stops the service.
- DNS servers, `hosts`, routes, adapter settings, other VPN profiles, and
  Windows' own proxy settings.
- Any other application's configuration.

## No reboot required

The reset kills the processes, closes the ports, restores WARP if it was left
down, and deletes one folder. A reboot changes nothing that the reset has not
already changed. If you want a clean environment anyway, signing out and back in
is enough; a full Windows restore is not.
