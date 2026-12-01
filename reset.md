# Reset to normal

How to return this machine to stock OpenCode plus stock WARP, with or without the
script. Read the first two sections, then use whichever path fits.

Status: the product is built. This file and `reset.ps1` are the recovery path: the
script is the fast path, and the commands below work when it is not available.

## What this product can change

Only these things, and nothing outside them:

1. Two loopback listeners while OpenCode runs with the lane loaded:
   `127.0.0.1:41987` (proxy) and `127.0.0.1:41988` (control). They are bound by
   the OpenCode plugin inside `opencode-cli.exe`, and exist only while that
   process runs.
2. Proxy environment variables in the process tree the launcher starts. They are
   never written to a file, the registry, or a profile, so they die with that
   tree. The plugin deletes them when it unloads, so a lane that cannot bind
   cannot leave a live environment aimed at a closed port.
3. WARP connect at launch and disconnect at session end, both journaled, and a
   journaled rotation in between that changes the machine-wide egress `/64` for
   a moment. The state before the first change is recorded in `journal.json`.
4. A second `proxy.exe` in reaper mode, `--reaper <pid>`, idle during the
   session. If the launcher dies without a clean exit, it disconnects WARP and
   finalises the journal within 20 s, then exits.
5. One installed plugin folder:
   `%USERPROFILE%\.config\opencode\plugin\proxy\`, or `plugins\proxy\` if that
   is the name the loader used. It holds the lane and the panel, and it does
   nothing unless the launcher has started a session. One entry in the global
   `opencode.json` names that folder: OpenCode Desktop loads a plugin's GUI part
   only for plugins listed there.
6. One data folder: `%LOCALAPPDATA%\Proxy\`. It holds `proxy.exe`, the control
   token, `journal.json`, `state.json`, `settings.json`, `launcher.pid`,
   `changes.md` — an append-only log of every change, with the before value, the
   after value and the exact location — `baseline\` (the config hashes the
   installer records), and `logs\` (`launcher.log`, `lane.log` and their
   rotations).

Nothing else. No firewall rule, no registry key, no PATH entry, no service, no
scheduled task, no driver, no `hosts` edit, and no system proxy. The one config
edit is the plugin entry in `opencode.json`; the installer adds it, and no other
key or plugin is touched. The plugin and the launcher never write either config.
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

The script never needs elevation for the default path. Close OpenCode first: the
launcher keeps OpenCode inside a kill-on-close job object, so stopping the
launcher ends OpenCode as well. If `opencode-cli`, `opencode-pty` or `OpenCode`
is still running and `-Force` is not passed, a real run prints those names and
exits `1` without touching anything; `-Force` lets it run anyway. A dry run only
reports them, because it changes nothing. The lane itself lives in OpenCode's
plugin, so a reset cannot leave a half-loaded lane behind. It exits `0` when the
machine is clean and `1` when something still needs attention, listing exactly
what. `-DryRun` uses the same exit codes for problems, so a dry run that finds
one also exits `1`.

## What the script does, in order

1. Stops any process named `proxy` or `cooly`: launcher mode first, then
   reaper mode (`--reaper <pid>`), each with the same `Wait-Process` check and a
   warning if it will not die. If OpenCode is still running, it says so first:
   the launcher holds the app in a kill-on-close job, so this step ends it too.
2. Removes the product plugin entry from the global `opencode.json`, leaving every other
   key and plugin in place, then removes the installed plugin,
   `%USERPROFILE%\.config\opencode\plugin\proxy\` or `plugins\proxy\` if that is
   the one present, and nothing else in `.config\opencode`. With `-Force`, also
   leftover `OpencodeUnlimited-*` processes.
3. Reads `journal.json`. If it lists an OpenCode background daemon that was
   spawned during a lane session, stops it after checking that the PID, image
   and start time still match, so it cannot keep a proxy setting that no longer
   works. A daemon that existed before the session is never listed and never
   touched. If OpenCode itself is running, this step is skipped and reported:
   close the app first.
4. Reads `journal.json` again to decide about WARP. It disconnects only when the
   last session did **not** end cleanly, or recorded that it left the tunnel on.
   An unreadable journal counts as "did not end cleanly", because a lane ran and
   its record is damaged. A session that ended cleanly and a tunnel you
   reconnected by hand afterwards are both left alone. With no journal at all,
   WARP is never touched.
5. Compares `opencode.json` and `service.json` with the hashes stored in
   `baseline\`. The `opencode.json` hash is taken after the installer adds its
   plugin entry, so a later hand edit is still reported. It reports a difference
   and never restores either file. If no hash was recorded, the step says so
   instead of guessing.
6. Repairs the one legacy damage the old product could do: if `service.json`
   holds `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY` or `NO_PROXY` in either case,
   including the old shape that nests them under `env` and repeats the names in
   both cases, it copies the file to `service.json.bak-<timestamp>` and removes
   only those keys. The rest, including `password`, is preserved. The plugin
   never writes that file; the reset is allowed to clean it because that was the
   old lockout.
7. Removes the product shortcut if one exists and points at `proxy.exe`.
8. Deletes `%LOCALAPPDATA%\Proxy\` and the previous `%LOCALAPPDATA%\cooly\` folder
   (with `-KeepLogs`, keeps `logs\`,
   `changes.md` and `journal.json` in place). Before deleting, it copies
   `changes.md` to
   `%LOCALAPPDATA%\Proxy-history\changes-<timestamp>.md`, so the record of
   what happened survives the reset, and appends one `actor: reset` entry to
   that copy describing the batch. The entry is one JSON line with the same ten
   fields as every other entry, so a reader keeps working.
9. Deletes `%LOCALAPPDATA%\opencode-unlimited\` if the old product left it.
10. Removes stale user-PATH entries pointing into either folder, after saving
    the old value to
    `%LOCALAPPDATA%\Proxy-history\path-before-reset-<timestamp>.txt`, so the
    edit can be undone by hand.
11. Reports `OUC*` firewall rules. Deletes them only with `-RemoveLegacyFirewall`
    in an elevated shell.
12. Reports `OpencodeUnlimited-*` scheduled tasks. Unregisters them only with
    `-RemoveLegacyTasks` in an elevated shell.
13. Verifies that ports `41987`/`41988` are free — the lane listener lives in the
    OpenCode plugin, so a still-open port means OpenCode is still running —
    that no `Proxy` process remains, and prints the final WARP status.

Safe to run twice. Every step tolerates "already gone". A second copy started while
one is still running exits `3` and touches nothing.

No step waits forever. `warp-cli` runs under a process handle and is killed at
8-10 s, WMI queries carry an operation timeout, and a stopped process is waited
on for at most 5 s. A wedged WARP service therefore ends with a warning and exit
`1`, never with a hung reset.

## Manual path, if the script is unavailable

Run these in a normal PowerShell window, in this order.

```powershell
taskkill /IM proxy.exe /F
taskkill /IM cooly.exe /F
```

That stops both modes at once, the launcher and the reaper. Then check WARP. If
it says `Connected` and a lane session just ran, turn the tunnel off; otherwise
leave it alone.

```powershell
warp-cli status
warp-cli disconnect
```

Then remove the installed plugin, the files and the stale PATH entry. Keep the
change log first: it is the record of what went wrong, and it is the one thing
worth keeping.

```powershell
$cfg = "$env:USERPROFILE\.config\opencode\opencode.json"
$entry = "$env:USERPROFILE\.config\opencode\plugin\proxy".Replace('\', '/')
$doc = Get-Content $cfg -Raw | ConvertFrom-Json
$doc.plugins = @($doc.plugins | Where-Object { $_ -ne $entry })
$doc | ConvertTo-Json -Depth 100 | Set-Content $cfg -Encoding UTF8
Remove-Item "$env:USERPROFILE\.config\opencode\plugin\proxy" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$env:USERPROFILE\.config\opencode\plugins\proxy" -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory "$env:LOCALAPPDATA\Proxy-history" -Force | Out-Null
Copy-Item "$env:LOCALAPPDATA\Proxy\changes.md" "$env:LOCALAPPDATA\Proxy-history\changes-manual.md" -Force -ErrorAction SilentlyContinue
Remove-Item "$env:LOCALAPPDATA\Proxy" -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item "$env:LOCALAPPDATA\opencode-unlimited" -Recurse -Force -ErrorAction SilentlyContinue

$old = [Environment]::GetEnvironmentVariable('Path','User')
$keep = ($old -split ';' | Where-Object { $_ -and ($_ -notmatch 'opencode-unlimited\\bin') -and ($_ -notmatch 'Proxy\\') }) -join ';'
[Environment]::SetEnvironmentVariable('Path', $keep, 'User')
```

If `opencode.json` has comments, remove the one line naming the Proxy folder by
hand instead of running the `ConvertFrom-Json` block.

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
is broken and nothing needs resetting. Start it through `proxy.exe`, or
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
Nothing persists except the two folders. Run the fast path. If WARP was left
connected, the journal tells the script to disconnect it; without a journal, check
`warp-cli status` yourself.

**You want to verify the reset worked.**
All five should hold:

```powershell
Get-Process Proxy* -ErrorAction SilentlyContinue        # nothing
Get-NetTCPConnection -LocalPort 41987,41988 -State Listen  # nothing
Test-Path "$env:LOCALAPPDATA\Proxy"                    # False
Test-Path "$env:USERPROFILE\.config\opencode\plugin\proxy"  # False
warp-cli status                                            # Disconnected after a lane session
```

## What is never touched

- OpenCode's data: `%APPDATA%\ai.opencode.desktop\`, including `drafts.sqlite`,
  settings and window state.
- OpenCode's background service, `opencode-cli.exe` and `opencode-pty.exe`:
  never stopped wholesale, only a daemon the journal names with a matching PID,
  image and start time. Stopping the launcher does end OpenCode, because the
  launcher keeps the app in a kill-on-close job; close OpenCode first when a
  normal exit matters.
- `opencode.json`: every key and every other plugin. The reset removes only the
  one Proxy plugin entry. `service.json` is only ever cleaned of the old
  product's proxy keys, after a backup; nothing else in it is changed.
- `%LOCALAPPDATA%\Proxy-dev\`, the developer folder with the throwaway
  account note. It is outside the product and the reset leaves it alone.
- `%LOCALAPPDATA%\Proxy-history\`, the preserved change logs and the saved
  user-PATH value. The reset only adds to it; nothing deletes it. Remove it by
  hand when the history is no longer wanted.
- WARP's registration, mode, scope and service state. The reset can call
  `disconnect`; it never starts or stops the service.
- DNS servers, `hosts`, routes, adapter settings, other VPN profiles, and
  Windows' own proxy settings.
- Any other application's configuration.

## No reboot required

The reset kills the processes, closes the ports, disconnects WARP if a session
left it connected, and deletes the data folder and the installed plugin folder.
A reboot changes nothing that the reset has not already changed. If you want a
clean environment anyway, signing out and back in is enough; a full Windows
restore is not.
