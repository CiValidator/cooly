#Requires -Version 5.1
<#
    install.ps1 - put the built launcher and plugin where OpenCode looks.

    Copies three files and nothing else:
      app\cooly.exe          -> %LOCALAPPDATA%\cooly\cooly.exe
      plugin\dist\server.js  -> %USERPROFILE%\.config\opencode\plugin\cooly\server.js
      plugin\dist\gui.cjs    -> %USERPROFILE%\.config\opencode\plugin\cooly\gui-experimental.cjs

    The plugin folder deliberately gets no package.json: without a name and an
    exports map, OpenCode's loader takes the file-name branch for the GUI bundle
    instead of resolving a package specifier that would not exist. One entry is
    added to the global opencode.json: OpenCode Desktop loads a plugin's GUI part
    only for plugins listed there. That is the only config edit.

    Safe to run repeatedly: a file whose hash already matches is left alone.
    No elevation, no registry. reset.ps1 undoes all of it.

    -DryRun         print every action, change nothing
    -NoLauncher     skip the launcher copy, install the plugin only
    -Source <path>  repository root, defaults to the parent of this script

    See reset.md for the removal path.
#>
[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$NoLauncher,
    [string]$Source
)

$ErrorActionPreference = 'Continue'

# reset.ps1 takes the same name, so the two never interleave on one machine.
$installMutex = New-Object System.Threading.Mutex($false, 'Local\cooly-reset')
$haveMutex = $false
try { $haveMutex = $installMutex.WaitOne(0) }
catch [System.Threading.AbandonedMutexException] { $haveMutex = $true }
if (-not $haveMutex) {
    Write-Host 'reset or install is already running; nothing was touched (exit 3)'
    exit 3
}

$sourceRoot = if ($Source) { (Resolve-Path $Source).Path } else { Split-Path -Parent $PSScriptRoot }
$root       = Join-Path $env:LOCALAPPDATA 'cooly'
$config     = Join-Path $env:USERPROFILE '.config\opencode'
$pluginDir  = Join-Path $config 'plugin\cooly'

$script:problems = New-Object System.Collections.Generic.List[string]

function Write-Section([string]$text) { Write-Host ''; Write-Host ('== ' + $text) }
function Write-Ok([string]$text)      { Write-Host ('   ok    ' + $text) }
function Write-Skip([string]$text)    { Write-Host ('   skip  ' + $text) }
function Write-Plan([string]$text)    { Write-Host ('   plan  ' + $text) }
function Write-Warn([string]$text)    { Write-Host ('   warn  ' + $text); $script:problems.Add($text) }

function Get-Sha256([string]$path) {
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256 -ErrorAction Stop).Hash
}

# The audit trail from docs/PROTOCOL.md section 16. An append that fails is one
# warning, never a failed install: the copy already happened.
function New-ChangeId { return [guid]::NewGuid().ToString('N') }

function Add-Change([string]$id, [string]$phase, [string]$action, [string]$from, [string]$to, [string]$location, [string]$revert, [string]$result) {
    $line = [pscustomobject][ordered]@{
        id       = $id
        phase    = $phase
        time     = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
        actor    = 'install'
        action   = $action
        from     = $from
        to       = $to
        location = $location
        revert   = $revert
        result   = $result
    } | ConvertTo-Json -Compress
    $lockPath = Join-Path $root 'changes.lock'
    $held = $false
    try {
        $logPath = Join-Path $root 'changes.md'
        $folder = Split-Path -Parent $logPath
        if (-not (Test-Path -LiteralPath $folder -PathType Container)) {
            New-Item -ItemType Directory -Path $folder -Force -ErrorAction Stop | Out-Null
        }
        # Exclusive create; the launcher and the plugin take the same file.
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
        if (-not $held) { Write-Warn 'changes lock not taken; appending unlocked' }
        if ((Test-Path -LiteralPath $logPath -PathType Leaf) -and ((Get-Item -LiteralPath $logPath).Length -ge 1MB)) {
            $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
            Move-Item -LiteralPath $logPath -Destination (Join-Path $folder ('changes-' + $stamp + '.md')) -Force -ErrorAction Stop
        }
        [IO.File]::AppendAllText($logPath, $line + "`n", (New-Object System.Text.UTF8Encoding($false)))
    } catch {
        Write-Warn ('change log not written: ' + $_.Exception.Message)
    } finally {
        if ($held) { Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue }
    }
}

# OpenCode Desktop loads a plugin's GUI part only for plugins listed in the
# global opencode.json. The directory scan alone loads the server half, so the
# one entry is what makes the panel and pill appear. Every other key and plugin
# is kept.
function Register-Plugin([string]$file, [string]$entry) {
    $want = $entry.Replace('\', '/').TrimEnd('/')

    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) {
        if ($DryRun) {
            Write-Plan ('create ' + $file + ' with a plugins entry for ' + $want)
            return
        }
        $id = New-ChangeId
        Add-Change $id 'start' 'register plugin' 'absent' $want $file ('remove the ' + $want + ' entry') 'pending'
        try {
            $doc = [pscustomobject]@{ plugins = [object[]]@($want) }
            [IO.File]::WriteAllText($file, (($doc | ConvertTo-Json -Depth 20) + "`n"), (New-Object System.Text.UTF8Encoding($false)))
            Write-Ok ('created ' + $file + ' with the plugin entry')
            Add-Change $id 'end' 'register plugin' 'absent' $want $file ('remove the ' + $want + ' entry') 'ok'
        } catch {
            Write-Warn ('could not write ' + $file + ': ' + $_.Exception.Message)
            Add-Change $id 'end' 'register plugin' 'absent' $want $file ('remove the ' + $want + ' entry') 'failed'
        }
        return
    }

    # A JSONC file with comments is left alone: the lane still works, and the
    # warning names the one line to add by hand.
    try { $raw = [IO.File]::ReadAllText($file) }
    catch { Write-Warn ('could not read ' + $file + ': ' + $_.Exception.Message); return }
    try { $doc = $raw | ConvertFrom-Json -ErrorAction Stop }
    catch { Write-Warn ($file + ' is not plain JSON; add ' + $want + ' to its plugins array by hand'); return }

    $list = @()
    if ($null -ne $doc.plugins) { $list = @($doc.plugins) }
    foreach ($item in $list) {
        $target = $null
        if ($item -is [string]) { $target = $item }
        elseif ($null -ne $item.package) { $target = [string]$item.package }
        if ($null -ne $target -and $target.Replace('\', '/').TrimEnd('/') -ieq $want) {
            Write-Skip ($want + ' is already registered')
            return
        }
    }
    if ($DryRun) {
        Write-Plan ('add ' + $want + ' to the plugins array in ' + $file)
        return
    }

    $id = New-ChangeId
    $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
    $backup = Join-Path (Join-Path $root 'backup') ('opencode.json.' + $stamp + '.bak')
    $revert = 'restore ' + $backup
    try {
        $folder = Split-Path -Parent $backup
        if (-not (Test-Path -LiteralPath $folder -PathType Container)) {
            New-Item -ItemType Directory -Path $folder -Force -ErrorAction Stop | Out-Null
        }
        Copy-Item -LiteralPath $file -Destination $backup -Force -ErrorAction Stop
    } catch {
        $revert = 'remove the ' + $want + ' entry'
        Write-Warn ('could not back up ' + $file + ': ' + $_.Exception.Message)
    }
    Add-Change $id 'start' 'register plugin' 'absent' $want $file $revert 'pending'
    $tmp = $file + '.cooly.tmp'
    try {
        # Insert the one entry as text instead of re-serialising the document:
        # the file holds the user's providers and keys, and a round trip through
        # ConvertTo-Json would reformat all of it.
        $nl = if ($raw.Contains("`r`n")) { "`r`n" } else { "`n" }
        $quoted = '"' + $want + '"'
        $key = [regex]::Match($raw, '"plugins"\s*:\s*\[')
        if ($key.Success) {
            $at = $key.Index + $key.Length
            $empty = $raw.Substring($at).TrimStart().StartsWith(']')
            if ($empty) { $insert = $quoted } else { $insert = $quoted + ',' }
            $next = $raw.Substring(0, $at) + $insert + $raw.Substring($at)
        } else {
            # The key is absent: put it on its own line after the opening brace.
            $brace = [regex]::Match($raw, '^\s*\{')
            if (-not $brace.Success) { throw 'the file does not start with a JSON object' }
            $at = $brace.Index + $brace.Length
            $eol = $raw.IndexOf("`n", $at)
            if ($eol -ge 0) {
                $lineStart = $eol + 1
                $next = $raw.Substring(0, $lineStart) + '  "plugins": [' + $quoted + '],' + $nl + $raw.Substring($lineStart)
            } else {
                $next = $raw.Substring(0, $at) + '"plugins": [' + $quoted + ']' + $raw.Substring($at)
            }
        }
        # Parse the result before replacing the original: a bad insert leaves the
        # file exactly as it was. File.Replace keeps the destination's attributes;
        # it needs a real backup name, so one is passed and then removed.
        $null = $next | ConvertFrom-Json -ErrorAction Stop
        [IO.File]::WriteAllText($tmp, $next, (New-Object System.Text.UTF8Encoding($false)))
        $swap = $file + '.cooly.bak'
        [IO.File]::Replace($tmp, $file, $swap)
        Remove-Item -LiteralPath $swap -Force -ErrorAction SilentlyContinue
        Write-Ok ('registered ' + $want)
        Add-Change $id 'end' 'register plugin' 'absent' $want $file $revert 'ok'
    } catch {
        if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force -ErrorAction SilentlyContinue }
        Write-Warn ('could not register the plugin: ' + $_.Exception.Message)
        Add-Change $id 'end' 'register plugin' 'absent' $want $file $revert 'failed'
    }
}

function Install-File([string]$from, [string]$to) {
    if (-not (Test-Path -LiteralPath $from -PathType Leaf)) {
        Write-Warn ('missing build output: ' + $from)
        return
    }
    if ((Test-Path -LiteralPath $to -PathType Leaf)) {
        $same = $false
        # A locked or unreadable file is not proof of being current.
        try { $same = (Get-Sha256 $from) -eq (Get-Sha256 $to) } catch { $same = $false }
        if ($same) {
            Write-Skip ($to + ' already current')
            return
        }
    }
    if ($DryRun) {
        Write-Plan ('copy ' + $from + ' -> ' + $to)
        return
    }
    $id = New-ChangeId
    Add-Change $id 'start' 'install file' 'absent or older' $to $to ('Remove-Item -LiteralPath ' + "'" + $to + "'") 'pending'
    try {
        $parent = Split-Path -Parent $to
        if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
            New-Item -ItemType Directory -Path $parent -Force -ErrorAction Stop | Out-Null
        }
        Copy-Item -LiteralPath $from -Destination $to -Force -ErrorAction Stop
        Write-Ok ('copied ' + $to)
        Add-Change $id 'end' 'install file' 'absent or older' $to $to ('Remove-Item -LiteralPath ' + "'" + $to + "'") 'ok'
    } catch {
        Write-Warn ('could not write ' + $to + ': ' + $_.Exception.Message)
        Add-Change $id 'end' 'install file' 'absent or older' $to $to ('Remove-Item -LiteralPath ' + "'" + $to + "'") 'failed'
    }
}

Write-Host 'cooly install'
Write-Host ('source: ' + $sourceRoot)
if ($DryRun) { Write-Host 'mode:   dry run, nothing will be changed' }

Write-Section 'plugin'
Install-File (Join-Path $sourceRoot 'plugin\dist\server.js') (Join-Path $pluginDir 'server.js')
Install-File (Join-Path $sourceRoot 'plugin\dist\gui.cjs')   (Join-Path $pluginDir 'gui-experimental.cjs')

# An earlier install shape left a package.json behind. Its presence changes how
# the loader resolves the GUI bundle, so it is removed rather than ignored.
$staleManifest = Join-Path $pluginDir 'package.json'
if (Test-Path -LiteralPath $staleManifest -PathType Leaf) {
    if ($DryRun) {
        Write-Plan ('remove stale ' + $staleManifest)
    } else {
        $id = New-ChangeId
        Add-Change $id 'start' 'remove stale plugin manifest' 'present' 'absent' $staleManifest 'reinstall the old file' 'pending'
        try {
            Remove-Item -LiteralPath $staleManifest -Force -ErrorAction Stop
            Write-Ok ('removed stale ' + $staleManifest)
            Add-Change $id 'end' 'remove stale plugin manifest' 'present' 'absent' $staleManifest 'reinstall the old file' 'ok'
        } catch {
            Write-Warn ('could not remove ' + $staleManifest + ': ' + $_.Exception.Message)
            Add-Change $id 'end' 'remove stale plugin manifest' 'present' 'absent' $staleManifest 'reinstall the old file' 'failed'
        }
    }
}

# The loader scans both directory names; a stale copy under the other name would
# load twice, so it is reported rather than silently ignored.
$other = Join-Path $config 'plugins\cooly'
if (Test-Path -LiteralPath $other -PathType Container) {
    Write-Warn ('a second plugin copy exists at ' + $other + '; remove one of the two, or the lane loads twice')
}

Write-Section 'registration'
Register-Plugin (Join-Path $config 'opencode.json') $pluginDir

Write-Section 'launcher'
if ($NoLauncher) {
    Write-Skip 'launcher copy not requested'
} else {
    Install-File (Join-Path $sourceRoot 'app\cooly.exe') (Join-Path $root 'cooly.exe')
}

# The reset compares these hashes to prove the product did not write the config
# after install. The opencode.json hash is refreshed after the one plugin entry,
# so the reset can still tell a later hand edit apart from the install itself.
function Save-Baseline([string]$name, [string]$livePath, [switch]$Refresh) {
    if (-not (Test-Path -LiteralPath $livePath -PathType Leaf)) {
        Write-Skip ($name + ' not present; no baseline recorded')
        return
    }
    $saved = Join-Path (Join-Path $root 'baseline') ($name + '.sha256')
    if ((Test-Path -LiteralPath $saved -PathType Leaf) -and -not $Refresh) {
        Write-Skip ($name + ' baseline already recorded')
        return
    }
    if ($DryRun) {
        Write-Plan ('record ' + $name + ' hash in ' + $saved)
        return
    }
    try {
        $folder = Split-Path -Parent $saved
        if (-not (Test-Path -LiteralPath $folder -PathType Container)) {
            New-Item -ItemType Directory -Path $folder -Force -ErrorAction Stop | Out-Null
        }
        [IO.File]::WriteAllText($saved, (Get-Sha256 $livePath).ToLower(), (New-Object System.Text.UTF8Encoding($false)))
        Write-Ok ('recorded ' + $name + ' baseline')
    } catch {
        Write-Warn ('could not record ' + $name + ' baseline: ' + $_.Exception.Message)
    }
}

Write-Section 'baseline'
Save-Baseline 'opencode.json' (Join-Path $config 'opencode.json') -Refresh
Save-Baseline 'service.json'  (Join-Path $config 'service.json')

Write-Section 'result'
if ($script:problems.Count -eq 0) {
    if ($DryRun) { Write-Host '   Dry run complete. Nothing was changed.' }
    else { Write-Host '   Done. Start cooly.exe, or start OpenCode directly.' }
    exit 0
}
foreach ($problem in $script:problems) { Write-Host ('   failed ' + $problem) }
Write-Host ('   ' + $script:problems.Count + ' step(s) failed; nothing else was touched.')
exit 1
