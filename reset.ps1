#Requires -Version 5.1
<#
    reset.ps1 - return this machine to stock OpenCode plus stock WARP.

    Safe to run repeatedly. No elevation for the default path. Elevation is only
    needed for -RemoveLegacyFirewall and -RemoveLegacyTasks, which clean up
    leftovers of the removed Python product, not of this one.

    -DryRun                 print every action, change nothing
    -Force                  run even when OpenCode is still open, and stop
                            leftover OpencodeUnlimited-* processes
    -KeepLogs               keep logs\, changes.md and journal.json when the
                            product folder is removed
    -RemoveLegacyFirewall   delete OUC_* firewall rules (needs elevation)
    -RemoveLegacyTasks      unregister OpencodeUnlimited-* tasks (needs elevation)

    Reads journal.json to decide whether WARP may be disconnected: only a session
    that did not end cleanly, or that recorded a tunnel left connected, is
    disconnected. A clean session that the user reconnected afterwards is left
    alone. It also repairs the one legacy damage the old product could do, proxy
    keys written into service.json, after taking a backup.

    See README.md for the reset contract.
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

$resetMutex = New-Object System.Threading.Mutex($false, 'Local\proxy-reset')
$haveMutex = $false
try { $haveMutex = $resetMutex.WaitOne(0) }
catch [System.Threading.AbandonedMutexException] { $haveMutex = $true }
if (-not $haveMutex) {
    Write-Host 'reset already running; nothing was touched (exit 3)'
    exit 3
}

$script:problems = New-Object System.Collections.Generic.List[string]
$root   = Join-Path $env:LOCALAPPDATA 'Proxy'
$legacyRoot = Join-Path $env:LOCALAPPDATA 'cooly'
$history = Join-Path $env:LOCALAPPDATA 'Proxy-history'
$legacy = Join-Path $env:LOCALAPPDATA 'opencode-unlimited'
$config = Join-Path $env:USERPROFILE '.config\opencode'

function Write-Section([string]$text) { Write-Host ''; Write-Host ('== ' + $text) }
function Write-Ok([string]$text)      { Write-Host ('   ok    ' + $text) }
function Write-Skip([string]$text)    { Write-Host ('   skip  ' + $text) }
function Write-Plan([string]$text)    { Write-Host ('   plan  ' + $text) }
function Write-Warn([string]$text)    { Write-Host ('   warn  ' + $text); $script:problems.Add($text) }
# A note is worth printing but needs no action, so it must not force exit 1.
function Write-Note([string]$text)    { Write-Host ('   note  ' + $text) }

# OpenCode accepts comments and trailing commas; PowerShell 5.1's parser does
# not. Strings are copied verbatim so a `//` inside a URL stays a URL.
function ConvertFrom-LooseJson([string]$text) {
    $nextSignificant = {
        param([int]$from)
        $j = $from
        while ($true) {
            while ($j -lt $text.Length -and [char]::IsWhiteSpace($text[$j])) { $j++ }
            if ($j + 1 -lt $text.Length -and $text[$j] -eq '/' -and $text[$j + 1] -eq '/') {
                while ($j -lt $text.Length -and $text[$j] -ne "`n") { $j++ }
                continue
            }
            if ($j + 1 -lt $text.Length -and $text[$j] -eq '/' -and $text[$j + 1] -eq '*') {
                $j += 2
                while ($j + 1 -lt $text.Length -and -not ($text[$j] -eq '*' -and $text[$j + 1] -eq '/')) { $j++ }
                $j += 2
                continue
            }
            break
        }
        if ($j -lt $text.Length) { return [char]$text[$j] }
        return [char]0
    }
    $sb = New-Object System.Text.StringBuilder
    $inStr = $false
    $esc = $false
    for ($i = 0; $i -lt $text.Length; $i++) {
        $ch = $text[$i]
        if ($inStr) {
            [void]$sb.Append($ch)
            if ($esc) { $esc = $false }
            elseif ($ch -eq '\') { $esc = $true }
            elseif ($ch -eq '"') { $inStr = $false }
            continue
        }
        if ($ch -eq '"') { $inStr = $true; [void]$sb.Append($ch); continue }
        if ($ch -eq '/' -and $i + 1 -lt $text.Length) {
            $next = $text[$i + 1]
            if ($next -eq '/') {
                while ($i -lt $text.Length -and $text[$i] -ne "`n") { $i++ }
                [void]$sb.Append("`n")
                continue
            }
            if ($next -eq '*') {
                $i += 2
                while ($i + 1 -lt $text.Length -and -not ($text[$i] -eq '*' -and $text[$i + 1] -eq '/')) { $i++ }
                $i++
                continue
            }
        }
        if ($ch -eq ',') {
            $after = & $nextSignificant ($i + 1)
            if ($after -eq '}' -or $after -eq ']') { continue }
        }
        [void]$sb.Append($ch)
    }
    return ($sb.ToString() | ConvertFrom-Json -ErrorAction Stop)
}

# A same-length copy with comment characters blanked, so a key search cannot
# match text inside a comment while the indices still point into the raw file.
function Get-JsoncMask([string]$text) {
    $chars = $text.ToCharArray()
    $inStr = $false
    $esc = $false
    for ($i = 0; $i -lt $chars.Length; $i++) {
        $ch = $chars[$i]
        if ($inStr) {
            if ($esc) { $esc = $false }
            elseif ($ch -eq '\') { $esc = $true }
            elseif ($ch -eq '"') { $inStr = $false }
            continue
        }
        if ($ch -eq '"') { $inStr = $true; continue }
        if ($ch -eq '/' -and $i + 1 -lt $chars.Length) {
            if ($chars[$i + 1] -eq '/') {
                while ($i -lt $chars.Length -and $chars[$i] -ne "`n") { $chars[$i] = ' '; $i++ }
                continue
            }
            if ($chars[$i + 1] -eq '*') {
                $chars[$i] = ' '
                $chars[$i + 1] = ' '
                $i += 2
                while ($i + 1 -lt $chars.Length -and -not ($chars[$i] -eq '*' -and $chars[$i + 1] -eq '/')) {
                    $chars[$i] = ' '
                    $i++
                }
                if ($i -lt $chars.Length) { $chars[$i] = ' ' }
                if ($i + 1 -lt $chars.Length) { $chars[$i + 1] = ' ' }
                $i++
                continue
            }
        }
    }
    return (-join $chars)
}

# True when the match sits directly inside the root object, so a nested
# "plugins" key is never mistaken for the top-level one.
function Test-TopLevelKey([string]$text, [int]$index) {
    $depth = 0
    $inStr = $false
    $esc = $false
    for ($i = 0; $i -lt $index; $i++) {
        $ch = $text[$i]
        if ($inStr) {
            if ($esc) { $esc = $false }
            elseif ($ch -eq '\') { $esc = $true }
            elseif ($ch -eq '"') { $inStr = $false }
            continue
        }
        if ($ch -eq '"') { $inStr = $true }
        elseif ($ch -eq '{' -or $ch -eq '[') { $depth++ }
        elseif ($ch -eq '}' -or $ch -eq ']') { $depth-- }
    }
    return ($depth -eq 1)
}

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

# The JSON form this build can print carries a boolean, where the word
# "connected" also appears in `"connected": false`, so the boolean is read first.
function Read-WarpText([string]$text) {
    if (-not $text) { return 'unknown' }
    if ($text -match '"connected"\s*:\s*(true|false)') {
        if ($Matches[1] -eq 'true') { return 'Connected' }
        return 'Disconnected'
    }
    if ($text -match 'Disconnected') { return 'Disconnected' }
    if ($text -match 'Reconnecting') { return 'Reconnecting' }
    if ($text -match 'Connecting')   { return 'Connecting' }
    if ($text -match 'Connected')    { return 'Connected' }
    return 'unknown'
}

function Get-WarpStatus([string]$warp) {
    if (-not $warp) { return 'absent' }
    $run = Invoke-Tool $warp @('status') 8000
    if ($run.TimedOut) { return 'unknown' }
    $verdict = Read-WarpText $run.Output
    if ($verdict -ne 'unknown') { return $verdict }
    # One retry in the machine-readable form; the plain call may print nothing
    # this build can classify.
    $json = Invoke-Tool $warp @('--json', 'status') 8000
    if ($json.TimedOut) { return 'unknown' }
    return (Read-WarpText $json.Output)
}

# Every external tool call is bounded. A wedged WARP service must not hang the
# reset, so a call that does not exit is killed and reported as "timed out".
function Invoke-Tool([string]$exe, [string[]]$arguments, [int]$timeoutMs = 10000) {
    $outFile = [IO.Path]::GetTempFileName()
    $errFile = [IO.Path]::GetTempFileName()
    $proc = $null
    try {
        $proc = Start-Process -FilePath $exe -ArgumentList $arguments -NoNewWindow -PassThru `
            -RedirectStandardOutput $outFile -RedirectStandardError $errFile -ErrorAction Stop
        if (-not $proc.WaitForExit($timeoutMs)) {
            try { $proc.Kill() } catch { }
            return [pscustomobject]@{ TimedOut = $true; ExitCode = -1; Output = '' }
        }
        $text = ''
        try { $text = [string](Get-Content $outFile -Raw -ErrorAction SilentlyContinue) } catch { }
        try { $text += "`n" + [string](Get-Content $errFile -Raw -ErrorAction SilentlyContinue) } catch { }
        return [pscustomobject]@{ TimedOut = $false; ExitCode = $proc.ExitCode; Output = $text }
    } catch {
        return [pscustomobject]@{ TimedOut = $false; ExitCode = -1; Output = '' }
    } finally {
        Remove-Item $outFile, $errFile -Force -ErrorAction SilentlyContinue
    }
}

function Compare-Baseline([string]$name, [string]$livePath) {
    $saved = Join-Path (Join-Path $root 'baseline') ($name + '.sha256')
    if (-not (Test-Path $saved)) { Write-Skip ('no baseline hash for ' + $name); return }
    if (-not (Test-Path $livePath)) { Write-Note ($name + ' is absent at ' + $livePath + '; nothing to compare'); return }
    # A locked or half-written file is one warning, never an abort mid-run.
    try {
        $want = (Get-Content -LiteralPath $saved -Raw -ErrorAction Stop).Trim().ToLower()
        $have = (Get-FileHash -LiteralPath $livePath -Algorithm SHA256 -ErrorAction Stop).Hash.ToLower()
    } catch {
        Write-Warn ('could not compare ' + $name + ' with its baseline: ' + $_.Exception.Message)
        return
    }
    if ($want -eq $have) { Write-Ok ($name + ' is unchanged since install') }
    else { Write-Note ($name + ' changed since install; it is reported and left alone') }
}

function Read-JournalOnce {
    $path = Join-Path $root 'journal.json'
    if (-not (Test-Path $path)) { return $null }
    try { return (Get-Content $path -Raw -ErrorAction Stop | ConvertFrom-Json) }
    catch { return 'corrupt' }
}

function Test-OpenCodeRunning {
    return @(Get-Process -Name 'OpenCode' -ErrorAction SilentlyContinue).Count -gt 0
}

# The launcher and the reaper are the same image, so the mode comes from the
# command line. A process whose command line cannot be read counts as a launcher.
function Test-ReaperProcess([int]$processId) {
    $info = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $processId) -OperationTimeoutSec 5 -ErrorAction SilentlyContinue
    if (-not $info) { return $false }
    return ([string]$info.CommandLine -match '--reaper')
}

function Stop-OurProcess([object]$proc, [string]$kind) {
    try {
        Stop-Process -Id $proc.Id -Force -ErrorAction Stop
        Wait-Process -Id $proc.Id -Timeout 5 -ErrorAction SilentlyContinue
        Write-Ok ('stopped ' + $kind + ' (' + $proc.Id + ')')
    } catch {
        Write-Warn ('could not stop ' + $kind + ' (' + $proc.Id + ')')
    }
}

$proxyKeyNames = @(
    'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
    'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'
)

Write-Host 'Proxy reset'
if ($DryRun) { Write-Host 'mode: dry run (nothing will change)' } else { Write-Host 'mode: live' }
Write-Host ('product folder: ' + $root)
Write-Host ('legacy folder : ' + $legacy)
Write-Host ('old product  : ' + $legacyRoot)
Write-Host ('history folder: ' + $history)

Write-Section 'environment'
if (Test-Admin) { Write-Ok 'running elevated' } else { Write-Skip 'not elevated (only legacy cleanup needs it)' }
if (Test-Path $root)   { Write-Ok 'product folder present' }   else { Write-Skip 'product folder absent' }
if (Test-Path $legacy) { Write-Ok 'legacy folder present' }    else { Write-Skip 'legacy folder absent' }
if (Test-Path $legacyRoot) { Write-Ok 'previous product folder present' } else { Write-Skip 'previous product folder absent' }
$warp = Get-WarpCli
if ($warp) { Write-Ok ('warp-cli: ' + $warp) } else { Write-Skip 'warp-cli not found' }

# A running OpenCode holds the lane and can rewrite the journal the later steps
# read, so this is checked before anything is changed.
Write-Section 'OpenCode'
$openCodeImages = @('opencode-cli', 'opencode-pty', 'opencode')
$runningOpenCode = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $openCodeImages -contains $_.ProcessName.ToLower() })
if ($runningOpenCode.Count -eq 0) {
    Write-Skip 'no OpenCode process is running'
} else {
    $openCodeNames = @($runningOpenCode | ForEach-Object { $_.ProcessName } | Sort-Object -Unique)
    Write-Host ('   running: ' + ($openCodeNames -join ', '))
    if ($Force) {
        Write-Note 'continuing because -Force was passed'
    } elseif ($DryRun) {
        # A dry run changes nothing, so it reports the block rather than taking it.
        Write-Note 'a real run would stop here with exit 1 unless -Force is passed'
    } else {
        Write-Host '   OpenCode must be closed, or -Force passed, before the reset runs.'
        exit 1
    }
}

Write-Section 'stop our processes'
# Name alone is not identity: another tool can be called proxy.exe. Only an image
# inside one of this product's folders is stopped.
function Test-OurImage([object]$proc) {
    if (@('proxy', 'cooly') -notcontains $proc.ProcessName.ToLower()) { return $false }
    try {
        $image = [string]$proc.Path
        if ([string]::IsNullOrWhiteSpace($image)) { return $false }
        foreach ($base in @($root, $legacyRoot, $legacy)) {
            if ($image.StartsWith($base + '\', [StringComparison]::OrdinalIgnoreCase)) { return $true }
        }
    } catch { }
    return $false
}
$ours = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { Test-OurImage $_ })
if ($ours.Count -eq 0) {
    Write-Skip 'no Proxy or legacy cooly process is running'
} else {
    if (Test-OpenCodeRunning) {
        Write-Note 'OpenCode is running; the launcher holds it in a kill-on-close job, so stopping the launcher ends OpenCode too'
    }
    # The launcher goes first; its reaper is a separate process that waits on the
    # launcher handle, so it is only stopped once the launcher is gone.
    $launchers = @()
    $reapers = @()
    foreach ($proc in $ours) {
        if (Test-ReaperProcess $proc.Id) { $reapers += $proc } else { $launchers += $proc }
    }
    if ($launchers.Count -eq 0) {
        Write-Skip 'no Proxy launcher is running'
    } else {
        Invoke-Step ('stop ' + $launchers.Count + ' Proxy launcher process(es)') {
            foreach ($proc in $launchers) { Stop-OurProcess $proc 'launcher' }
        }
    }
    if ($reapers.Count -eq 0) {
        Write-Skip 'no Proxy reaper is running'
    } else {
        # The reaper only finalises a session the launcher did not close. With
        # the launcher gone it exits on its own within its 20 s window, so give
        # it a moment before killing a disconnect or journal rewrite mid-flight.
        if (-not $DryRun) {
            Wait-Process -Id ($reapers | ForEach-Object { $_.Id }) -Timeout 8 -ErrorAction SilentlyContinue
            $reapers = @($reapers | Where-Object { Get-Process -Id $_.Id -ErrorAction SilentlyContinue })
        }
        if ($reapers.Count -eq 0) {
            Write-Ok 'the reaper finished on its own'
        } else {
            Invoke-Step ('stop ' + $reapers.Count + ' Proxy reaper process(es)') {
                foreach ($proc in $reapers) { Stop-OurProcess $proc 'reaper' }
            }
        }
    }
}

Write-Section 'plugin registration'
$configFile  = Join-Path $config 'opencode.json'
$pluginEntries = @(
    ((Join-Path $config 'plugin\proxy').Replace('\', '/').TrimEnd('/')),
    ((Join-Path $config 'plugins\proxy').Replace('\', '/').TrimEnd('/')),
    ((Join-Path $config 'plugin\cooly').Replace('\', '/').TrimEnd('/')),
    ((Join-Path $config 'plugins\cooly').Replace('\', '/').TrimEnd('/'))
)
Compare-Baseline 'opencode.json' $configFile
$script:entryRemovalFailed = $false
if (-not (Test-Path -LiteralPath $configFile -PathType Leaf)) {
    Write-Skip 'opencode.json absent; no plugin entry to remove'
} else {
    $configRaw = $null
    try { $configRaw = [IO.File]::ReadAllText($configFile) }
    catch { Write-Warn ('could not read ' + $configFile + ': ' + $_.Exception.Message); $script:entryRemovalFailed = $true }
    $configDoc = $null
    if ($configRaw) {
        try { $configDoc = ConvertFrom-LooseJson $configRaw }
        catch { Write-Warn ($configFile + ' is not JSON or JSONC; remove its plugin entry by hand'); $script:entryRemovalFailed = $true }
    }
    if ($null -ne $configDoc) {
        $kept = @()
        $found = $false
        foreach ($item in @($configDoc.plugins)) {
            $target = $null
            if ($item -is [string]) { $target = $item }
            elseif ($null -ne $item.package) { $target = [string]$item.package }
            if ($null -ne $target -and (@($pluginEntries | Where-Object { $target.Replace('\', '/').TrimEnd('/') -ieq $_ }).Count -gt 0)) {
                $found = $true
                continue
            }
            if ($null -ne $item) { $kept += $item }
        }
        if (-not $found) {
            Write-Skip 'no product plugin entry in opencode.json'
        } else {
            Invoke-Step ('remove the product plugin entry from ' + $configFile) {
                $tmp = $configFile + '.proxy.tmp'
                try {
                    # Cut the one string out of the array as text and leave the
                    # rest of the file alone; a ConvertTo-Json round trip would
                    # reformat the user's providers and keys. A comment-blanked
                    # copy is searched so a commented key is never edited.
                    $mask = Get-JsoncMask $configRaw
                    $key = $null
                    foreach ($candidate in [regex]::Matches($mask, '"plugins"\s*:\s*\[')) {
                        if (Test-TopLevelKey $mask $candidate.Index) { $key = $candidate; break }
                    }
                    if ($null -eq $key) { throw 'the top-level plugins array was not found' }
                    $start = $key.Index + $key.Length
                    $depth = 1
                    $i = $start
                    $inStr = $false
                    $esc = $false
                    while ($i -lt $mask.Length) {
                        $ch = $mask[$i]
                        if ($inStr) {
                            if ($esc) { $esc = $false }
                            elseif ($ch -eq '\') { $esc = $true }
                            elseif ($ch -eq '"') { $inStr = $false }
                        } elseif ($ch -eq '"') { $inStr = $true }
                        elseif ($ch -eq '[') { $depth++ }
                        elseif ($ch -eq ']') { $depth--; if ($depth -eq 0) { break } }
                        $i++
                    }
                    $inner = $configRaw.Substring($start, $i - $start)
                    $newInner = $inner
                    foreach ($entry in $pluginEntries) {
                        # The same path may be stored with backslashes, another case
                        # or a trailing separator; all forms are the same entry.
                        $loose = [regex]::Escape($entry).Replace('/', '[\\/]')
                        $pattern = '"' + $loose + '/?"'
                        $newInner = [regex]::Replace($newInner, '\s*,\s*' + $pattern, '')
                        $newInner = [regex]::Replace($newInner, $pattern + '\s*,\s*', '')
                        $newInner = [regex]::Replace($newInner, $pattern, '')
                    }
                    $next = $configRaw.Substring(0, $start) + $newInner + $configRaw.Substring($i)
                    $after = ConvertFrom-LooseJson $next
                    # Text replacement must be proven, not assumed: a surviving
                    # entry plus a deleted plugin folder is a dangling config.
                    foreach ($item in @($after.plugins)) {
                        $target = $null
                        if ($item -is [string]) { $target = $item }
                        elseif ($null -ne $item.package) { $target = [string]$item.package }
                        if ($null -ne $target -and (@($pluginEntries | Where-Object { $target.Replace('\', '/').TrimEnd('/') -ieq $_ }).Count -gt 0)) {
                            throw 'the plugin entry is still present after the edit'
                        }
                    }
                    [IO.File]::WriteAllText($tmp, $next, (New-Object System.Text.UTF8Encoding($false)))
                    $swap = $configFile + '.proxy.bak'
                    [IO.File]::Replace($tmp, $configFile, $swap)
                    Remove-Item -LiteralPath $swap -Force -ErrorAction SilentlyContinue
                    Write-Ok ('removed the product plugin entry from ' + $configFile)
                } catch {
                    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
                    Write-Warn ('could not remove the plugin entry: ' + $_.Exception.Message)
                    $script:entryRemovalFailed = $true
                }
            }
        }
    }
}

Write-Section 'installed plugin'
$pluginDirs = @(
    (Join-Path $config 'plugin\proxy'),
    (Join-Path $config 'plugins\proxy'),
    (Join-Path $config 'plugin\cooly'),
    (Join-Path $config 'plugins\cooly')
)
$pluginFound = $false
if ($script:entryRemovalFailed) {
    # Removing the folder while the config still names it leaves a broken entry.
    Write-Warn 'installed plugin folders kept because the opencode.json entry could not be removed'
} else {
foreach ($pluginDir in $pluginDirs) {
    if (-not (Test-Path $pluginDir)) { continue }
    $pluginFound = $true
    Invoke-Step ('remove installed plugin ' + $pluginDir) {
        try {
            Remove-Item $pluginDir -Recurse -Force -ErrorAction Stop
            Write-Ok ('removed ' + $pluginDir)
        } catch {
            Write-Warn ('could not remove ' + $pluginDir + ': ' + $_.Exception.Message)
        }
    }
}
if (-not $pluginFound) { Write-Skip 'installed plugin already absent' }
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
$journal = Read-JournalOnce
$sessionDaemons = @()
if ($journal -eq 'corrupt') {
    Write-Note 'journal.json is unreadable; leaked-daemon check skipped'
} elseif ($journal -and $journal.session_daemons) {
    $sessionDaemons = @($journal.session_daemons)
}
$appRunning = Test-OpenCodeRunning
if ($sessionDaemons.Count -eq 0) {
    Write-Skip 'no OpenCode daemon recorded from a lane session'
} elseif ($appRunning -and -not $Force) {
    Write-Warn 'OpenCode is running; close it so the daemon recorded from the last session can be stopped'
} else {
    if ($appRunning) { Write-Note 'OpenCode is running; its recorded daemon is stopped because -Force was passed' }
    $daemonImages = @('opencode-cli.exe', 'opencode-pty.exe')
    foreach ($entry in $sessionDaemons) {
        $procId = 0
        if (-not [int]::TryParse([string]$entry.pid, [ref]$procId)) {
            Write-Warn 'journal entry without a usable pid; left alone'
            continue
        }
        if ($daemonImages -notcontains ([string]$entry.image)) {
            Write-Warn ('journal names an unexpected image, left alone: ' + [string]$entry.image)
            continue
        }
        # A PID alone cannot prove identity, so an entry without a start time is
        # never acted on. This is the C11 rule, not a convenience check.
        if (-not $entry.started) {
            Write-Skip ('daemon ' + $procId + ' has no recorded start time; left alone')
            continue
        }
        $proc = Get-CimInstance Win32_Process -Filter ('ProcessId=' + $procId) -OperationTimeoutSec 5 -ErrorAction SilentlyContinue
        if (-not $proc) {
            Write-Skip ('daemon ' + $procId + ' is already gone')
            continue
        }
        if ($proc.Name -ne [string]$entry.image) {
            Write-Skip ('pid ' + $procId + ' is now ' + $proc.Name + '; left alone')
            continue
        }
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
        Invoke-Step ('stop leaked ' + $proc.Name + ' (' + $procId + ')') {
            try {
                Stop-Process -Id $procId -Force -ErrorAction Stop
                Wait-Process -Id $procId -Timeout 5 -ErrorAction SilentlyContinue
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
$disconnectNeeded = $false
if (-not $journal -and $journal -ne 'corrupt') {
    Write-Skip 'no lane session recorded; WARP state is left exactly as it is'
} else {
    if ($journal -eq 'corrupt') {
        # An unreadable journal is "not clean", never "clean": a lane ran and its
        # record is damaged, so the tunnel is treated as possibly left on.
        Write-Note 'journal.json is unreadable; the last session counts as not clean'
    }
    $endedCleanly = ($journal -ne 'corrupt') -and ($journal.session_end -eq $true) -and ($journal.warp_left_connected -eq $false)
    if ($endedCleanly) {
        Write-Skip 'the last lane session ended cleanly with the tunnel off; WARP is left as it is'
    } elseif ($statusBefore -eq 'Connected') {
        $disconnectNeeded = $true
    } elseif ($statusBefore -eq 'Disconnected') {
        Write-Ok 'WARP is already disconnected'
    } else {
        Write-Skip ('WARP is ' + $statusBefore + '; left as it is')
    }
}
if ($disconnectNeeded) {
    if (-not $warp) {
        Write-Warn 'a lane session left WARP connected but warp-cli is missing'
    } else {
        Invoke-Step 'warp-cli disconnect (a lane session did not end cleanly)' {
            $run = Invoke-Tool $warp @('disconnect') 10000
            if ($run.TimedOut) {
                Write-Warn 'warp-cli disconnect did not finish in 10 s; killed, WARP state unknown'
            } else {
                $statusNow = $statusBefore
                $unknown = 0
                for ($i = 0; $i -lt 10; $i++) {
                    Start-Sleep -Seconds 1
                    $statusNow = Get-WarpStatus $warp
                    if ($statusNow -eq 'Disconnected') { break }
                    if ($statusNow -eq 'unknown') {
                        $unknown++
                        if ($unknown -ge 2) { break }
                    }
                }
                if ($statusNow -eq 'Disconnected') { Write-Ok 'WARP is disconnected' }
                elseif ($statusNow -eq 'unknown') { Write-Ok 'WARP no longer answers; service state left as found' }
                else { Write-Warn ('WARP is still ' + $statusNow + ' after disconnect') }
            }
        }
    }
}

Write-Section 'config files'
Compare-Baseline 'service.json'  (Join-Path $config 'service.json')

Write-Section 'stale proxy keys (old product only)'
$servicePath = Join-Path $config 'service.json'
if (-not (Test-Path $servicePath)) {
    Write-Skip 'service.json absent'
} else {
    $raw = $null
    try { $raw = Get-Content $servicePath -Raw -ErrorAction Stop }
    catch { Write-Warn 'service.json is unreadable; left alone' }
    if ($raw) {
        # The old product nested these under an "env" object and wrote both the
        # uppercase and lowercase names, which is invalid JSON for some parsers.
        # Removal is textual so duplicate keys and nesting cannot defeat it.
        $found = @()
        foreach ($key in $proxyKeyNames) {
            $pattern = '(?is)"' + [regex]::Escape($key) + '"\s*:\s*("(?:[^"\\]|\\.)*"|null|true|false|-?\d+(?:\.\d+)?)\s*,?'
            if ([regex]::IsMatch($raw, $pattern)) { $found += $key }
        }
        if ($found.Count -eq 0) {
            Write-Ok 'service.json has no proxy keys'
        } else {
            Write-Host ('   found proxy keys in service.json: ' + ($found -join ', '))
            Invoke-Step ('remove ' + $found.Count + ' proxy key(s) from service.json after a backup') {
                try {
                    $clean = $raw
                    foreach ($key in $found) {
                        $pattern = '(?is)"' + [regex]::Escape($key) + '"\s*:\s*("(?:[^"\\]|\\.)*"|null|true|false|-?\d+(?:\.\d+)?)\s*,?'
                        $clean = [regex]::Replace($clean, $pattern, '')
                    }
                    for ($i = 0; $i -lt 3; $i++) {
                        $clean = $clean -replace ',\s*([}\]])', '$1'
                        $clean = $clean -replace '(\{|,)\s*,', '$1'
                    }
                    $clean = $clean -replace ',\s*"env"\s*:\s*\{\s*\}', ''
                    $clean = $clean -replace '"env"\s*:\s*\{\s*\}\s*,?', ''
                    $null = $clean | ConvertFrom-Json -ErrorAction Stop
                    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
                    $backup = $servicePath + '.bak-' + $stamp
                    Copy-Item $servicePath $backup -Force -ErrorAction Stop
                    # A reader holding the live file makes a direct write land
                    # half-way; temp plus replace keeps the JSON whole.
                    $temporary = $servicePath + '.tmp'
                    [IO.File]::WriteAllText($temporary, $clean, (New-Object System.Text.UTF8Encoding($false)))
                    Move-Item -LiteralPath $temporary -Destination $servicePath -Force -ErrorAction Stop
                    Write-Ok ('proxy keys removed; backup at ' + $backup)
                } catch {
                    Write-Warn ('could not repair service.json: ' + $_.Exception.Message)
                }
            }
        }
    }
}

Write-Section 'shortcuts'
$shell = $null
try { $shell = New-Object -ComObject WScript.Shell } catch { Write-Warn 'WScript.Shell unavailable; shortcuts will be left alone' }
$programs = [Environment]::GetFolderPath('Programs')
$desktop = [Environment]::GetFolderPath('Desktop')
$shortcuts = @(
    (Join-Path $programs 'OpenCode (unltd).lnk'),
    (Join-Path $programs 'Proxy.lnk'),
    (Join-Path $programs 'cooly.lnk'),
    (Join-Path $desktop 'Proxy.lnk'),
    (Join-Path $desktop 'OpenCode (unltd).lnk')
)
$shortcutFound = $false
foreach ($shortcut in $shortcuts) {
    if (Test-Path $shortcut) {
        $shortcutFound = $true
        if (-not $shell) { continue }
        Invoke-Step ('remove shortcut ' + $shortcut) {
            try {
                $target = $shell.CreateShortcut($shortcut).TargetPath
                if ($target -and (([IO.Path]::GetFileName($target) -like 'proxy*') -or ([IO.Path]::GetFileName($target) -like 'cooly*'))) {
                    Remove-Item $shortcut -Force -ErrorAction Stop
                    Write-Ok ('removed ' + $shortcut)
                } else {
                    Write-Warn ('shortcut does not point at Proxy, left alone: ' + $shortcut)
                }
            } catch {
                Write-Warn ('could not remove shortcut ' + $shortcut)
            }
        }
    }
}
if (-not $shortcutFound) { Write-Skip 'no product shortcut found' }

Write-Section 'change log'
$script:preserved = $null
$script:preserveFailed = $false
# Rotated archives are part of the record too; the live file alone would lose
# everything older than the last megabyte.
$changesFiles = @(Get-ChildItem -LiteralPath $root -Filter 'changes*.md' -File -ErrorAction SilentlyContinue)
if ($changesFiles.Count -gt 0) {
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
    Invoke-Step ('preserve ' + $changesFiles.Count + ' change log file(s) in ' + $history) {
        $lockPath = Join-Path $root 'changes.lock'
        $held = $false
        try {
            if (-not (Test-Path $history)) { New-Item -ItemType Directory -Path $history -Force | Out-Null }
            # The launcher and the plugin append under this same lock, so a copy
            # taken without it can catch a half-written line.
            $deadline = (Get-Date).AddSeconds(2)
            while (-not $held) {
                try {
                    $handle = [IO.File]::Open($lockPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
                    $handle.Close()
                    $held = $true
                } catch {
                    if ((Test-Path -LiteralPath $lockPath -PathType Leaf) -and
                        (((Get-Date) - (Get-Item -LiteralPath $lockPath).LastWriteTime).TotalSeconds -gt 10)) {
                        Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
                        continue
                    }
                    if ((Get-Date) -gt $deadline) { break }
                    Start-Sleep -Milliseconds 25
                }
            }
            if (-not $held) { Write-Warn 'changes lock not taken; copying the change logs unlocked' }
            foreach ($file in $changesFiles) {
                $changesCopy = Join-Path $history ('changes-' + $stamp + '-' + $file.Name)
                Copy-Item $file.FullName $changesCopy -Force -ErrorAction Stop
                Write-Ok ('kept ' + $changesCopy)
                if ($file.Name -eq 'changes.md') { $script:preserved = $changesCopy }
            }
            if (-not $script:preserved) { $script:preserved = $history }
        } catch {
            Write-Warn ('could not preserve the change logs: ' + $_.Exception.Message)
            $script:preserveFailed = $true
        } finally {
            if ($held) { Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue }
        }
    }
} else {
    Write-Skip 'no changes log to preserve'
}
if ($DryRun -and $changesFiles.Count -gt 0) { $script:preserved = 'planned' }

Write-Section 'files'
if (Test-Path $root) {
    if ($script:preserveFailed) {
        # Deleting now would destroy the only remaining copy of the audit trail.
        Write-Warn ('kept ' + $root + ' because the change logs could not be preserved')
    } elseif ($KeepLogs) {
        Invoke-Step ('remove product folder except logs and records: ' + $root) {
            try {
                Get-ChildItem $root -Force | Where-Object {
                    -not ($_.Name -in @('logs', 'changes.md', 'journal.json'))
                } | Remove-Item -Recurse -Force -ErrorAction Stop
                Write-Ok ('kept logs, changes.md and journal.json in ' + $root)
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

if (Test-Path $legacyRoot) {
    Invoke-Step ('delete the previous product folder ' + $legacyRoot) {
        try {
            Remove-Item $legacyRoot -Recurse -Force -ErrorAction Stop
            Write-Ok 'previous product folder deleted'
        } catch {
            Write-Warn ('could not delete ' + $legacyRoot + ': ' + $_.Exception.Message)
        }
    }
} else {
    Write-Skip 'previous product folder already absent'
}

Write-Section 'user PATH'
$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
$pathBeforeCount = 0
$pathAfterCount = 0
$script:pathBackup = $null
if ($userPath) {
    # Empty segments are not entries; filtering them first keeps the counts honest.
    $parts = @($userPath -split ';' | Where-Object { $_ })
    $keep = @($parts | Where-Object {
        if (-not $_) { return $false }
        $lower = $_.ToLower()
        if ($lower -match 'opencode-unlimited\\bin') { return $false }
        if ($lower.StartsWith($root.ToLower()) -or $lower.StartsWith($legacyRoot.ToLower())) { return $false }
        return $true
    })
    $removed = $parts.Count - $keep.Count
    $pathBeforeCount = $parts.Count
    $pathAfterCount = $keep.Count
    if ($removed -gt 0) {
        $pathStamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
        $pathBackup = Join-Path $history ('path-before-reset-' + $pathStamp + '.txt')
        Invoke-Step ('remove ' + $removed + ' stale PATH entry/entries, after saving the old value') {
            try {
                if (-not (Test-Path $history)) { New-Item -ItemType Directory -Path $history -Force -ErrorAction Stop | Out-Null }
                # The old value goes to the surviving folder so the edit is reversible.
                [IO.File]::WriteAllText($pathBackup, $userPath, (New-Object System.Text.UTF8Encoding($false)))
                $script:pathBackup = $pathBackup
                [Environment]::SetEnvironmentVariable('Path', ($keep -join ';'), 'User')
                Write-Ok ('user PATH cleaned (' + $parts.Count + ' -> ' + $keep.Count + ' entries); old value at ' + $pathBackup)
            } catch {
                Write-Warn ('could not clean the user PATH: ' + $_.Exception.Message)
            }
        }
        if ($DryRun) { $script:pathBackup = 'planned backup' }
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
# A dry run removes nothing, so every live process here belongs to the product
# that is still running; checking them would only report what was never stopped.
if ($DryRun) {
    Write-Plan 'ports 41987 and 41988, processes and WARP are verified after a real run'
    $statusAfter = Get-WarpStatus (Get-WarpCli)
    Write-Host ('   WARP status now: ' + $statusAfter)
} else {
$listening = @()
foreach ($port in 41987, 41988) {
    try {
        $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue
        if ($conn) { $listening += $port }
    } catch { }
}
if ($listening.Count -eq 0) { Write-Ok 'ports 41987 and 41988 are free (the lane listener lives in the OpenCode plugin)' }
else { Write-Warn ('still listening: ' + ($listening -join ', ') + '; the lane listener lives in the OpenCode plugin, so OpenCode is still running') }

$remaining = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { @('proxy', 'cooly') -contains $_.ProcessName.ToLower() })
if ($remaining.Count -eq 0) { Write-Ok 'no product process remains' }
else { Write-Warn ('process still running: ' + (($remaining | ForEach-Object { $_.ProcessName }) -join ', ')) }

$statusAfter = Get-WarpStatus (Get-WarpCli)
Write-Host ('   WARP status now: ' + $statusAfter)
}

# The entry is written last so its fields describe the machine as it was left,
# including the legacy cleanups and the verification above.
if ($script:preserved) {
    $folderOutcome = if ($KeepLogs) {
        'kept, records only'
    } elseif (Test-Path $root) {
        'partly removed'
    } else {
        'removed'
    }
    $pathFrom = if ($pathBeforeCount -gt 0) { '; user PATH ' + $pathBeforeCount + ' entries' } else { '' }
    $pathTo = if ($pathBeforeCount -gt 0) { '; user PATH ' + $pathAfterCount + ' entries' } else { '' }
    $pathLocation = if ($pathBeforeCount -gt 0) { '; HKCU user Path' } else { '' }
    $pathRevert = if ($script:pathBackup) {
        'restore the user Path value from ' + $script:pathBackup + '; service.json has a .bak copy; every other action is a removal'
    } else {
        'nothing to undo; the reset only removes what the product added, and service.json keeps a .bak copy'
    }
    Invoke-Step 'append the reset entry to the preserved change log' {
        try {
            $now = (Get-Date).ToUniversalTime()
            # One JSON line, the ten fields in the documented order, because every
            # reader parses a line on its own and stops at the first bad one.
            $entry = [pscustomobject][ordered]@{
                id       = 'c-' + $now.ToString('yyyyMMddTHHmmss') + '-' + (Get-Random -Minimum 0 -Maximum 65536).ToString('x4')
                phase    = 'end'
                time     = $now.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
                actor    = 'reset'
                action   = 'return the machine to stock OpenCode plus stock WARP'
                from     = 'WARP ' + $statusBefore + '; recorded daemons ' + $sessionDaemons.Count + '; OpenCode running ' + $appRunning + $pathFrom
                to       = 'WARP ' + $statusAfter + '; product folder ' + $folderOutcome + $pathTo
                location = $root + '; ' + $servicePath + '; WARP tunnel' + $pathLocation
                revert   = $pathRevert
                result   = $(if ($script:problems.Count -eq 0) { 'ok' } else { 'unknown' })
            } | ConvertTo-Json -Compress
            $target = if (Test-Path -LiteralPath (Join-Path $root 'changes.md') -PathType Leaf) {
                Join-Path $root 'changes.md'
            } elseif (Test-Path -LiteralPath $script:preserved -PathType Leaf) {
                $script:preserved
            } else {
                Join-Path $history ('changes-' + $now.ToString('yyyyMMddTHHmmssZ') + '.md')
            }
            [IO.File]::AppendAllText($target, $entry + "`n", (New-Object System.Text.UTF8Encoding($false)))
            Write-Ok ('reset entry appended to ' + $target)
        } catch {
            Write-Warn ('could not append the reset entry: ' + $_.Exception.Message)
        }
    }
}

Write-Section 'result'
if ($DryRun) {
    if ($script:problems.Count -eq 0) {
        Write-Host '   Dry run complete. Nothing was changed.'
        exit 0
    }
    foreach ($problem in $script:problems) { Write-Host ('   ! ' + $problem) }
    Write-Host '   Dry run found the items above. Nothing was changed.'
    exit 1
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
