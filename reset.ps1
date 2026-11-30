#Requires -Version 5.1
<#
    reset.ps1 - return this machine to stock OpenCode plus stock WARP.

    Safe to run repeatedly. No elevation for the default path. Elevation is only
    needed for -RemoveLegacyFirewall and -RemoveLegacyTasks, which clean up
    leftovers of the removed Python product, not of this one.

    -DryRun                 print every action, change nothing
    -Force                  also stop leftover OpencodeUnlimited-* processes
    -KeepLogs               keep lane.log when the product folder is removed
    -RemoveLegacyFirewall   delete OUC_* firewall rules (needs elevation)
    -RemoveLegacyTasks      unregister OpencodeUnlimited-* tasks (needs elevation)

    See reset.md for the human version and the manual path.
#>
[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$Force,
    [switch]$KeepLogs,
    [switch]$RemoveLegacyFirewall,
    [switch]$RemoveLegacyTasks
)

$ErrorActionPreference = 'Continue'

$resetMutex = New-Object System.Threading.Mutex($false, 'Local\openunltd-reset')
$haveMutex = $false
try { $haveMutex = $resetMutex.WaitOne(0) }
catch [System.Threading.AbandonedMutexException] { $haveMutex = $true }
if (-not $haveMutex) {
    Write-Host 'reset already running; nothing was touched (exit 3)'
    exit 3
}

$script:problems = New-Object System.Collections.Generic.List[string]
$root   = Join-Path $env:LOCALAPPDATA 'openunltd'
$history = Join-Path $env:LOCALAPPDATA 'openunltd-history'
$legacy = Join-Path $env:LOCALAPPDATA 'opencode-unlimited'
$config = Join-Path $env:USERPROFILE '.config\opencode'

function Write-Section([string]$text) { Write-Host ''; Write-Host ('== ' + $text) }
function Write-Ok([string]$text)      { Write-Host ('   ok    ' + $text) }
function Write-Skip([string]$text)    { Write-Host ('   skip  ' + $text) }
function Write-Plan([string]$text)    { Write-Host ('   plan  ' + $text) }
function Write-Warn([string]$text)    { Write-Host ('   warn  ' + $text); $script:problems.Add($text) }

function Invoke-Step([string]$description, [scriptblock]$action) {
    if ($DryRun) { Write-Plan $description; return }
    & $action
}

function Test-Admin {
    try {
        $id = [Security.Principal.WindowsIdentity]::GetCurrent()
        $principal = New-Object Security.Principal.WindowsPrincipal($id)
        return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    } catch { return $false }
}

function Get-WarpCli {
    $cmd = Get-Command warp-cli -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    $candidates = @(
        (Join-Path $env:ProgramFiles 'Cloudflare\Cloudflare WARP\warp-cli.exe')
    )
    if (${env:ProgramFiles(x86)}) {
        $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Cloudflare\Cloudflare WARP\warp-cli.exe')
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path $candidate)) { return $candidate }
    }
    return $null
}

function Get-WarpStatus([string]$warp) {
    if (-not $warp) { return 'absent' }
    try { $out = (& $warp status 2>&1 | Out-String) } catch { return 'unknown' }
    if ($out -match 'Disconnected') { return 'Disconnected' }
    if ($out -match 'Connecting')   { return 'Connecting' }
    if ($out -match 'Reconnecting') { return 'Reconnecting' }
    if ($out -match 'Connected')    { return 'Connected' }
    return 'unknown'
}

function Compare-Baseline([string]$name, [string]$livePath) {
    $saved = Join-Path (Join-Path $root 'baseline') ($name + '.sha256')
    if (-not (Test-Path $saved)) { Write-Skip ('no baseline hash for ' + $name); return }
    if (-not (Test-Path $livePath)) { Write-Warn ($name + ' is missing at ' + $livePath); return }
    $want = (Get-Content $saved -Raw).Trim().ToLower()
    $have = (Get-FileHash -Path $livePath -Algorithm SHA256).Hash.ToLower()
    if ($want -eq $have) { Write-Ok ($name + ' is unchanged') }
    else { Write-Warn ($name + ' differs from baseline; this product never writes it') }
}

Write-Host 'openunltd reset'
if ($DryRun) { Write-Host 'mode: dry run (nothing will change)' } else { Write-Host 'mode: live' }
Write-Host ('product folder: ' + $root)
Write-Host ('legacy folder : ' + $legacy)
Write-Host ('history folder: ' + $history)

Write-Section 'environment'
if (Test-Admin) { Write-Ok 'running elevated' } else { Write-Skip 'not elevated (only legacy cleanup needs it)' }
if (Test-Path $root)   { Write-Ok 'product folder present' }   else { Write-Skip 'product folder absent' }
if (Test-Path $legacy) { Write-Ok 'legacy folder present' }    else { Write-Skip 'legacy folder absent' }
$warp = Get-WarpCli
if ($warp) { Write-Ok ('warp-cli: ' + $warp) } else { Write-Skip 'warp-cli not found' }

Write-Section 'stop our processes'
$ours = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'openunltd*' })
if ($ours.Count -eq 0) {
    Write-Skip 'no openunltd process is running'
} else {
    Invoke-Step ('stop ' + $ours.Count + ' openunltd process(es)') {
        foreach ($proc in $ours) {
            try {
                Stop-Process -Id $proc.Id -Force -ErrorAction Stop
                Write-Ok ('stopped ' + $proc.ProcessName + ' (' + $proc.Id + ')')
            } catch {
                Write-Warn ('could not stop ' + $proc.ProcessName + ' (' + $proc.Id + ')')
            }
        }
    }
}

$legacyProcs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'OpencodeUnlimited*' })
if ($legacyProcs.Count -gt 0) {
    if ($Force) {
        Invoke-Step ('stop ' + $legacyProcs.Count + ' legacy process(es)') {
            foreach ($proc in $legacyProcs) {
                try {
                    Stop-Process -Id $proc.Id -Force -ErrorAction Stop
                    Write-Ok ('stopped ' + $proc.ProcessName + ' (' + $proc.Id + ')')
                } catch {
                    Write-Warn ('could not stop legacy ' + $proc.ProcessName + ' (' + $proc.Id + ')')
                }
            }
        }
    } else {
        Write-Warn ('legacy process running: ' + (($legacyProcs | ForEach-Object { $_.ProcessName }) -join ', ') + '; re-run with -Force to stop it')
    }
}

Write-Section 'leaked OpenCode daemon'
$journalFile = Join-Path $root 'journal.json'
$sessionDaemons = @()
if (Test-Path $journalFile) {
    try {
        $journal = Get-Content $journalFile -Raw -ErrorAction Stop | ConvertFrom-Json
        if ($journal.session_daemons) { $sessionDaemons = @($journal.session_daemons) }
    } catch {
        Write-Warn 'journal.json is unreadable; leaked-daemon check skipped'
    }
}
if ($sessionDaemons.Count -eq 0) {
    Write-Skip 'no OpenCode daemon recorded from a lane session'
} else {
    foreach ($entry in $sessionDaemons) {
        $procId = 0
        if (-not [int]::TryParse([string]$entry.pid, [ref]$procId)) {
            Write-Warn 'journal entry without a usable pid; left alone'
            continue
        }
        $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $procId) -ErrorAction SilentlyContinue
        if (-not $proc) {
            Write-Skip ('daemon ' + $procId + ' is already gone')
            continue
        }
        if ($proc.Name -ne [string]$entry.image) {
            Write-Skip ('pid ' + $procId + ' is now ' + $proc.Name + '; left alone')
            continue
        }
        if ($entry.started) {
            try {
                $recorded = [datetime]::Parse([string]$entry.started).ToUniversalTime()
                $actual = $proc.CreationDate.ToUniversalTime()
                if ([Math]::Abs(($actual - $recorded).TotalSeconds) -gt 5) {
                    Write-Skip ('pid ' + $procId + ' was reused; left alone')
                    continue
                }
            } catch {
                Write-Skip ('pid ' + $procId + ' has no usable start time; left alone')
                continue
            }
        }
        Invoke-Step ('stop leaked ' + $proc.Name + ' (' + $procId + ')') {
            try {
                Stop-Process -Id $procId -Force -ErrorAction Stop
                Write-Ok ('stopped ' + $proc.Name + ' (' + $procId + ')')
            } catch {
                Write-Warn ('could not stop ' + $proc.Name + ' (' + $procId + ')')
            }
        }
    }
}

Write-Section 'WARP'
$statusBefore = Get-WarpStatus $warp
Write-Host ('   status now: ' + $statusBefore)
$journalPath = Join-Path $root 'journal.json'
$hadSession = $false
if (Test-Path $journalPath) {
    try {
        Get-Content $journalPath -Raw -ErrorAction Stop | ConvertFrom-Json | Out-Null
        $hadSession = $true
    } catch {
        Write-Warn 'journal.json is unreadable; WARP will not be touched'
    }
}
if (-not $hadSession) {
    Write-Skip 'no lane session recorded; WARP state is left exactly as it is'
} elseif ($statusBefore -eq 'Connected') {
    if (-not $warp) {
        Write-Warn 'a lane session left WARP connected but warp-cli is missing'
    } else {
        Invoke-Step 'warp-cli disconnect (a lane session ends with the tunnel off)' {
            & $warp disconnect | Out-Null
            Start-Sleep -Seconds 2
            $statusNow = Get-WarpStatus $warp
            if ($statusNow -eq 'Disconnected') { Write-Ok 'WARP is disconnected' }
            elseif ($statusNow -eq 'unknown') { Write-Ok 'WARP no longer answers; service state left as found' }
            else { Write-Warn ('WARP is still ' + $statusNow + ' after disconnect') }
        }
    }
} elseif ($statusBefore -eq 'Disconnected') {
    Write-Ok 'WARP is already disconnected'
} else {
    Write-Skip ('WARP is ' + $statusBefore + '; left as it is')
}

Write-Section 'config files'
Compare-Baseline 'opencode.json' (Join-Path $config 'opencode.json')
Compare-Baseline 'service.json'  (Join-Path $config 'service.json')

Write-Section 'shortcuts'
$shell = $null
try { $shell = New-Object -ComObject WScript.Shell } catch { Write-Warn 'WScript.Shell unavailable; shortcuts will be left alone' }
$shortcuts = @(
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\OpenCode (unltd).lnk'),
    (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\openunltd.lnk'),
    (Join-Path $env:USERPROFILE 'Desktop\OpenCode (unltd).lnk')
)
$shortcutFound = $false
foreach ($shortcut in $shortcuts) {
    if (Test-Path $shortcut) {
        $shortcutFound = $true
        if (-not $shell) { continue }
        Invoke-Step ('remove shortcut ' + $shortcut) {
            try {
                $target = $shell.CreateShortcut($shortcut).TargetPath
                if ($target -and ([IO.Path]::GetFileName($target) -like 'openunltd*')) {
                    Remove-Item $shortcut -Force -ErrorAction Stop
                    Write-Ok ('removed ' + $shortcut)
                } else {
                    Write-Warn ('shortcut does not point at openunltd, left alone: ' + $shortcut)
                }
            } catch {
                Write-Warn ('could not remove shortcut ' + $shortcut)
            }
        }
    }
}
if (-not $shortcutFound) { Write-Skip 'no product shortcut found' }

Write-Section 'change log'
$changesFile = Join-Path $root 'changes.md'
if (Test-Path $changesFile) {
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
    $changesCopy = Join-Path $history ('changes-' + $stamp + '.md')
    Invoke-Step ('preserve ' + $changesFile + ' as ' + $changesCopy) {
        try {
            if (-not (Test-Path $history)) { New-Item -ItemType Directory -Path $history -Force | Out-Null }
            Copy-Item $changesFile $changesCopy -Force -ErrorAction Stop
            Write-Ok ('kept ' + $changesCopy)
        } catch {
            Write-Warn ('could not preserve changes.md: ' + $_.Exception.Message)
        }
    }
} else {
    Write-Skip 'no changes.md to preserve'
}

Write-Section 'files'
if (Test-Path $root) {
    if ($KeepLogs) {
        Invoke-Step ('remove product folder except lane.log, changes.md, journal.json: ' + $root) {
            try {
                Get-ChildItem $root -Force | Where-Object { $_.Name -notin @('lane.log', 'changes.md', 'journal.json') } | Remove-Item -Recurse -Force -ErrorAction Stop
                Write-Ok ('kept lane.log, changes.md, journal.json in ' + $root)
            } catch {
                Write-Warn ('could not fully remove ' + $root)
            }
        }
    } else {
        Invoke-Step ('delete ' + $root) {
            try {
                Remove-Item $root -Recurse -Force -ErrorAction Stop
                Write-Ok 'product folder deleted'
            } catch {
                Write-Warn ('could not delete ' + $root + ': ' + $_.Exception.Message)
            }
        }
    }
} else {
    Write-Skip 'product folder already absent'
}

if (Test-Path $legacy) {
    Invoke-Step ('delete legacy folder ' + $legacy) {
        try {
            Remove-Item $legacy -Recurse -Force -ErrorAction Stop
            Write-Ok 'legacy folder deleted'
        } catch {
            Write-Warn ('could not delete ' + $legacy + ': ' + $_.Exception.Message)
        }
    }
} else {
    Write-Skip 'legacy folder already absent'
}

Write-Section 'user PATH'
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if ($userPath) {
    $parts = $userPath -split ';'
    $keep = @($parts | Where-Object {
        if (-not $_) { return $false }
        $lower = $_.ToLower()
        if ($lower -match 'opencode-unlimited\\bin') { return $false }
        if ($lower -match 'openunltd\\') { return $false }
        return $true
    })
    $removed = $parts.Count - $keep.Count
    if ($removed -gt 0) {
        Invoke-Step ('remove ' + $removed + ' stale PATH entry/entries') {
            [Environment]::SetEnvironmentVariable('Path', ($keep -join ';'), 'User')
            Write-Ok ('user PATH cleaned (' + $parts.Count + ' -> ' + $keep.Count + ' entries)')
        }
    } else {
        Write-Skip 'no stale PATH entry'
    }
} else {
    Write-Skip 'no user PATH to inspect'
}

Write-Section 'legacy firewall rule'
$oucRules = @(Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like '*OUC*' })
if ($oucRules.Count -eq 0) {
    Write-Skip 'no OUC firewall rule found'
} else {
    foreach ($rule in $oucRules) {
        Write-Host ('   found ' + $rule.DisplayName + ' (' + $rule.Direction + ', ' + $rule.Action + ', enabled=' + $rule.Enabled + ')')
    }
    if ($RemoveLegacyFirewall) {
        if (-not (Test-Admin)) {
            Write-Warn 'legacy firewall cleanup needs an elevated shell; skipped'
        } else {
            Invoke-Step 'remove OUC firewall rules' {
                foreach ($rule in $oucRules) {
                    try {
                        Remove-NetFirewallRule -Name $rule.Name -ErrorAction Stop
                        Write-Ok ('removed rule ' + $rule.DisplayName)
                    } catch {
                        Write-Warn ('could not remove rule ' + $rule.DisplayName)
                    }
                }
            }
        }
    } else {
        Write-Skip 'left alone; pass -RemoveLegacyFirewall in an elevated shell to delete'
    }
}

Write-Section 'legacy scheduled tasks'
foreach ($taskName in @('OpencodeUnlimited-Keeper', 'OpencodeUnlimited-Guard')) {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if (-not $task) { Write-Skip ('no task ' + $taskName); continue }
    Write-Host ('   found ' + $taskName + ' (' + $task.State + ')')
    if ($RemoveLegacyTasks) {
        if (-not (Test-Admin)) {
            Write-Warn 'task cleanup needs an elevated shell; skipped'
        } else {
            Invoke-Step ('unregister ' + $taskName) {
                try {
                    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
                    Write-Ok ('unregistered ' + $taskName)
                } catch {
                    Write-Warn ('could not unregister ' + $taskName + ' (it may be disabled, not removable here)')
                }
            }
        }
    } else {
        Write-Skip ('left alone; pass -RemoveLegacyTasks to delete ' + $taskName)
    }
}

Write-Section 'verification'
$listening = @()
foreach ($port in 41987, 41988) {
    try {
        $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
        if ($conn) { $listening += $port }
    } catch { }
}
if ($listening.Count -eq 0) { Write-Ok 'ports 41987 and 41988 are free' }
else { Write-Warn ('still listening: ' + ($listening -join ', ')) }

$remaining = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -like 'openunltd*' })
if ($remaining.Count -eq 0) { Write-Ok 'no openunltd process remains' }
else { Write-Warn ('process still running: ' + (($remaining | ForEach-Object { $_.ProcessName }) -join ', ')) }

$statusAfter = Get-WarpStatus (Get-WarpCli)
Write-Host ('   WARP status now: ' + $statusAfter)

Write-Section 'result'
if ($DryRun) {
    Write-Host '   Dry run complete. Nothing was changed.'
    exit 0
}
if ($script:problems.Count -eq 0) {
    Write-Host '   Reset complete. Stock OpenCode plus stock WARP.'
    Write-Host '   No reboot needed.'
    exit 0
}

foreach ($problem in $script:problems) { Write-Host ('   ! ' + $problem) }
Write-Host '   Reset finished with the items above.'
Write-Host '   Close the listed processes, or re-run elevated for legacy cleanup.'
exit 1
