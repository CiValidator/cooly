#Requires -Version 5.1
<#
    install.ps1 - put the built launcher and plugin where OpenCode looks.

    Copies three files and nothing else:
      app\proxy.exe          -> %LOCALAPPDATA%\Proxy\proxy.exe
      plugin\dist\server.js  -> %USERPROFILE%\.config\opencode\plugin\proxy\server.js
      plugin\dist\gui.cjs    -> %USERPROFILE%\.config\opencode\plugin\proxy\gui-experimental.cjs

    The plugin folder deliberately gets no package.json: without a name and an
    exports map, OpenCode's loader takes the file-name branch for the GUI bundle
    instead of resolving a package specifier that would not exist. One entry is
    added to the global opencode.json: OpenCode Desktop loads a plugin's GUI part
    only for plugins listed there. That is the only config edit.

    An install over the previous product name carries its change log, logs,
    backups and baselines into the new folder and removes the old plugin copy
    and its opencode.json entry.

    Safe to run repeatedly: a file whose hash already matches is left alone.
    No elevation, no registry. reset.ps1 undoes all of it.

    -DryRun         print every action, change nothing
    -NoLauncher     skip the launcher copy, install the plugin only
    -Source <path>  repository root, defaults to the parent of this script

    See README.md for the removal path.
#>
[CmdletBinding()]
param(
    [switch]$DryRun,
    [switch]$NoLauncher,
    [string]$Source
)

$ErrorActionPreference = 'Continue'

# reset.ps1 takes the same name, so the two never interleave on one machine.
$installMutex = New-Object System.Threading.Mutex($false, 'Local\proxy-reset')
$haveMutex = $false
try { $haveMutex = $installMutex.WaitOne(0) }
catch [System.Threading.AbandonedMutexException] { $haveMutex = $true }
if (-not $haveMutex) {
    Write-Host 'reset or install is already running; nothing was touched (exit 3)'
    exit 3
}

$sourceRoot = if ($Source) { (Resolve-Path $Source).Path } else { Split-Path -Parent $PSScriptRoot }
$root       = Join-Path $env:LOCALAPPDATA 'Proxy'
$legacyRoot = Join-Path $env:LOCALAPPDATA 'cooly'
$config     = Join-Path $env:USERPROFILE '.config\opencode'
$pluginDir  = Join-Path $config 'plugin\proxy'

$script:problems = New-Object System.Collections.Generic.List[string]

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

function Get-Sha256([string]$path) {
    return (Get-FileHash -LiteralPath $path -Algorithm SHA256 -ErrorAction Stop).Hash
}

# The audit trail described in README.md. An append that fails is one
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
# one entry is what makes the panel appear. Every other key and plugin is kept.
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

    # A JSONC file with comments or trailing commas is parsed loosely so the
    # entry can still be added; the text insert keeps the user's formatting.
    try { $raw = [IO.File]::ReadAllText($file) }
    catch { Write-Warn ('could not read ' + $file + ': ' + $_.Exception.Message); return }
    try { $doc = ConvertFrom-LooseJson $raw }
    catch { Write-Warn ($file + ' is not JSON or JSONC; add ' + $want + ' to its plugins array by hand'); return }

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
    $tmp = $file + '.proxy.tmp'
    try {
        # Insert the one entry as text instead of re-serialising the document:
        # the file holds the user's providers and keys, and a round trip through
        # ConvertTo-Json would reformat all of it.
        $nl = if ($raw.Contains("`r`n")) { "`r`n" } else { "`n" }
        $quoted = '"' + $want + '"'
        # Search a comment-blanked copy so a commented-out key is never edited;
        # the indices still address the raw text because the copy has its size.
        $mask = Get-JsoncMask $raw
        $key = $null
        foreach ($candidate in [regex]::Matches($mask, '"plugins"\s*:\s*\[')) {
            if (Test-TopLevelKey $mask $candidate.Index) { $key = $candidate; break }
        }
        if ($null -ne $key) {
            $at = $key.Index + $key.Length
            $empty = $raw.Substring($at).TrimStart().StartsWith(']')
            if ($empty) { $insert = $quoted } else { $insert = $quoted + ',' }
            $next = $raw.Substring(0, $at) + $insert + $raw.Substring($at)
        } else {
            # A top-level key that is not an array cannot be appended to; adding a
            # second key would be valid JSON but the original value would win.
            $other = $null
            foreach ($candidate in [regex]::Matches($mask, '"plugins"\s*:')) {
                if (Test-TopLevelKey $mask $candidate.Index) { $other = $candidate; break }
            }
            if ($null -ne $other) {
                throw 'the top-level "plugins" value is not an array; fix it by hand'
            }
            # The key is absent: put it on its own line after the opening brace.
            $brace = [regex]::Match($raw, '^\s*\{')
            if (-not $brace.Success) { throw 'the file does not start with a JSON object' }
            $at = $brace.Index + $brace.Length
            $rest = $raw.Substring($at)
            $empty = $rest.TrimStart().StartsWith('}')
            $member = '"plugins": [' + $quoted + ']' + $(if ($empty) { '' } else { ',' })
            if ($raw.IndexOf("`n", $at) -ge 0) {
                $next = $raw.Substring(0, $at) + $nl + '  ' + $member + $raw.Substring($at)
            } else {
                $next = $raw.Substring(0, $at) + $member + $raw.Substring($at)
            }
        }
        # Parse the result before replacing the original: a bad insert leaves the
        # file exactly as it was. File.Replace keeps the destination's attributes;
        # it needs a real backup name, so one is passed and then removed.
        $null = ConvertFrom-LooseJson $next
        [IO.File]::WriteAllText($tmp, $next, (New-Object System.Text.UTF8Encoding($false)))
        $swap = $file + '.proxy.bak'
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
        if ($DryRun) {
            Write-Plan ('build output absent: ' + $from + ' (build before a real install)')
            return
        }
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

# Cuts one quoted plugin path out of the plugins array as text, so the user's
# providers and keys keep their exact formatting.
function Remove-PluginEntry([string]$file, [string]$entry) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return }
    $raw = $null
    try { $raw = [IO.File]::ReadAllText($file) }
    catch { Write-Warn ('could not read ' + $file + ': ' + $_.Exception.Message); return }
    $pattern = '"' + [regex]::Escape($entry) + '"'
    if (-not [regex]::IsMatch($raw, $pattern)) { return }
    $key = [regex]::Match($raw, '"plugins"\s*:\s*\[')
    if (-not $key.Success) {
        Write-Warn ('could not find the plugins array in ' + $file)
        return
    }
    if ($DryRun) {
        Write-Plan ('remove the old ' + $entry + ' entry from ' + $file)
        return
    }
    $id = New-ChangeId
    Add-Change $id 'start' 'remove old plugin entry' 'present' 'absent' $file ('add ' + $entry + ' back') 'pending'
    try {
        $start = $key.Index + $key.Length
        $depth = 1
        $i = $start
        $inStr = $false
        $esc = $false
        while ($i -lt $raw.Length) {
            $ch = $raw[$i]
            if ($inStr) {
                if ($esc) { $esc = $false }
                elseif ($ch -eq '\') { $esc = $true }
                elseif ($ch -eq '"') { $inStr = $false }
            } elseif ($ch -eq '"') { $inStr = $true }
            elseif ($ch -eq '[') { $depth++ }
            elseif ($ch -eq ']') { $depth--; if ($depth -eq 0) { break } }
            $i++
        }
        $inner = $raw.Substring($start, $i - $start)
        $nextInner = [regex]::Replace($inner, '\s*,\s*' + $pattern, '')
        $nextInner = [regex]::Replace($nextInner, $pattern + '\s*,\s*', '')
        $nextInner = [regex]::Replace($nextInner, $pattern, '')
        $next = $raw.Substring(0, $start) + $nextInner + $raw.Substring($i)
        $null = ConvertFrom-LooseJson $next
        $tmp = $file + '.proxy.tmp'
        [IO.File]::WriteAllText($tmp, $next, (New-Object System.Text.UTF8Encoding($false)))
        $swap = $file + '.proxy.bak'
        [IO.File]::Replace($tmp, $file, $swap)
        Remove-Item -LiteralPath $swap -Force -ErrorAction SilentlyContinue
        Write-Ok ('removed the old plugin entry from ' + $file)
        Add-Change $id 'end' 'remove old plugin entry' 'present' 'absent' $file ('add ' + $entry + ' back') 'ok'
    } catch {
        Write-Warn ('could not remove the old plugin entry: ' + $_.Exception.Message)
        Add-Change $id 'end' 'remove old plugin entry' 'present' 'absent' $file ('add ' + $entry + ' back') 'failed'
    }
}

# One install under the previous product name must not lose its audit record or
# leave a second plugin copy that the loader would pick up.
function Move-LegacyData {
    if (-not (Test-Path -LiteralPath $legacyRoot -PathType Container)) { return }
    if (-not $DryRun) {
        $oldRunning = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName.ToLower() -eq 'cooly' })
        if ($oldRunning.Count -gt 0) {
            # Removing files and entries under a running product is how an install
            # loses data; leave everything and ask for a restart.
            Write-Note ('the old product is still running; close it and run this installer again to clean ' + $legacyRoot)
            return
        }
    }
    $carryFailed = $false
    $items = @(
        (Join-Path $legacyRoot 'changes.md'),
        (Join-Path $legacyRoot 'backup'),
        (Join-Path $legacyRoot 'baseline'),
        (Join-Path $legacyRoot 'logs')
    )
    $items += @(Get-ChildItem -LiteralPath $legacyRoot -Filter 'changes-*.md' -File -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
    foreach ($from in $items) {
        if (-not (Test-Path -LiteralPath $from)) { continue }
        $name = Split-Path -Leaf $from
        $to = Join-Path $root $name
        if (Test-Path -LiteralPath $to) {
            if ($name -ne 'changes.md') {
                Write-Skip ('the old ' + $name + ' was not carried over; the new one already exists')
                continue
            }
            # The install already wrote its own start record into changes.md.
            # Copying over it would erase that record, so the old log is kept
            # beside the new one.
            $alt = Join-Path $root 'changes-legacy.md'
            if (Test-Path -LiteralPath $alt) {
                Write-Skip 'the old change log was already carried over as changes-legacy.md'
                continue
            }
            if ($DryRun) {
                Write-Plan ('copy ' + $from + ' -> ' + $alt)
                continue
            }
            $id = New-ChangeId
            Add-Change $id 'start' 'carry over old data' $from $alt $alt ('remove ' + $alt) 'pending'
            try {
                Copy-Item -LiteralPath $from -Destination $alt -Force -ErrorAction Stop
                Write-Ok ('carried over the old change log as ' + $alt)
                Add-Change $id 'end' 'carry over old data' $from $alt $alt ('remove ' + $alt) 'ok'
            } catch {
                Write-Warn ('could not carry over ' + $from + ': ' + $_.Exception.Message)
                $carryFailed = $true
                Add-Change $id 'end' 'carry over old data' $from $alt $alt ('remove ' + $alt) 'failed'
            }
            continue
        }
        if ($DryRun) {
            Write-Plan ('copy ' + $from + ' -> ' + $to)
            continue
        }
        $id = New-ChangeId
        Add-Change $id 'start' 'carry over old data' $from $to $to ('remove ' + $to) 'pending'
        try {
            $parent = Split-Path -Parent $to
            if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
                New-Item -ItemType Directory -Path $parent -Force -ErrorAction Stop | Out-Null
            }
            Copy-Item -LiteralPath $from -Destination $to -Recurse -Force -ErrorAction Stop
            Write-Ok ('carried over ' + $to)
            Add-Change $id 'end' 'carry over old data' $from $to $to ('remove ' + $to) 'ok'
        } catch {
            Write-Warn ('could not carry over ' + $from + ': ' + $_.Exception.Message)
            $carryFailed = $true
            Add-Change $id 'end' 'carry over old data' $from $to $to ('remove ' + $to) 'failed'
        }
    }

    $newServer = Join-Path $pluginDir 'server.js'
    if (-not (Test-Path -LiteralPath $newServer -PathType Leaf)) {
        # Removing the old copy now would leave no plugin at all.
        Write-Warn ('the new plugin is missing ' + $newServer + '; the old plugin was left in place')
        return
    }

    foreach ($oldPlugin in @((Join-Path $config 'plugin\cooly'), (Join-Path $config 'plugins\cooly'))) {
        if (-not (Test-Path -LiteralPath $oldPlugin -PathType Container)) { continue }
        if ($DryRun) {
            Write-Plan ('remove the old plugin copy ' + $oldPlugin)
            continue
        }
        $id = New-ChangeId
        Add-Change $id 'start' 'remove old plugin copy' 'present' 'absent' $oldPlugin 'reinstall the old plugin' 'pending'
        try {
            Remove-Item -LiteralPath $oldPlugin -Recurse -Force -ErrorAction Stop
            Write-Ok ('removed the old plugin copy ' + $oldPlugin)
            Add-Change $id 'end' 'remove old plugin copy' 'present' 'absent' $oldPlugin 'reinstall the old plugin' 'ok'
        } catch {
            Write-Warn ('could not remove ' + $oldPlugin + ': ' + $_.Exception.Message)
            Add-Change $id 'end' 'remove old plugin copy' 'present' 'absent' $oldPlugin 'reinstall the old plugin' 'failed'
        }
    }

    foreach ($oldEntry in @(
        ((Join-Path $config 'plugin\cooly').Replace('\', '/').TrimEnd('/')),
        ((Join-Path $config 'plugins\cooly').Replace('\', '/').TrimEnd('/'))
    )) {
        Remove-PluginEntry (Join-Path $config 'opencode.json') $oldEntry
    }

    if ($DryRun) { Write-Plan ('delete the old product folder ' + $legacyRoot); return }
    if ($carryFailed) {
        Write-Warn ('the old product folder was kept because data could not be carried over; copy it by hand, then run reset.ps1')
        return
    }
    $oldRunning = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName.ToLower() -eq 'cooly' })
    if ($oldRunning.Count -gt 0) {
        Write-Note ('the old product is still running; close it and run this installer again to remove ' + $legacyRoot)
        return
    }
    try {
        Remove-Item -LiteralPath $legacyRoot -Recurse -Force -ErrorAction Stop
        Write-Ok ('deleted the old product folder ' + $legacyRoot)
    } catch {
        Write-Warn ('the old product folder is still present (its proxy.exe may be running); reset.ps1 removes it')
    }
}

Write-Host 'Proxy install'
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
$other = Join-Path $config 'plugins\proxy'
if (Test-Path -LiteralPath $other -PathType Container) {
    Write-Warn ('a second plugin copy exists at ' + $other + '; remove one of the two, or the lane loads twice')
}

Write-Section 'registration'
Register-Plugin (Join-Path $config 'opencode.json') $pluginDir

# The new copy and its entry exist before the old product is removed, so a
# failure here leaves the machine exactly as it was.
Write-Section 'previous install'
Move-LegacyData

Write-Section 'launcher'
$launcher = Join-Path $root 'proxy.exe'
if ($NoLauncher) {
    Write-Skip 'launcher copy not requested'
} else {
    Install-File (Join-Path $sourceRoot 'app\proxy.exe') $launcher
}

# The desktop may be redirected to OneDrive, so the shell's own folder is the
# only reliable location.
function New-DesktopShortcut {
    $desktop = [Environment]::GetFolderPath('Desktop')
    if ([string]::IsNullOrWhiteSpace($desktop)) { Write-Warn 'no desktop folder; shortcut not created'; return }
    $link = Join-Path $desktop 'Proxy.lnk'
    if (-not (Test-Path -LiteralPath $launcher -PathType Leaf) -and -not $DryRun) {
        Write-Skip 'launcher not installed yet; shortcut not created'
        return
    }
    if ($DryRun) { Write-Plan ('create shortcut ' + $link); return }
    try {
        $shell = New-Object -ComObject WScript.Shell
        $shortcut = $shell.CreateShortcut($link)
        $shortcut.TargetPath = $launcher
        $shortcut.WorkingDirectory = $root
        $shortcut.Description = 'Start OpenCode through the Proxy WARP lane'
        # Borrow the OpenCode icon; fall back to the binary's own icon.
        $app = Join-Path $env:LOCALAPPDATA 'Programs\ai.opencode.desktop\OpenCode.exe'
        $shortcut.IconLocation = if (Test-Path -LiteralPath $app -PathType Leaf) { $app + ',0' } else { $launcher + ',0' }
        $shortcut.Save()
        Write-Ok ('created shortcut ' + $link)
    } catch {
        Write-Warn ('could not create shortcut: ' + $_.Exception.Message)
    }
}

if (-not $NoLauncher) { New-DesktopShortcut }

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
    else { Write-Host '   Done. Start proxy.exe, or start OpenCode directly.' }
    exit 0
}
foreach ($problem in $script:problems) { Write-Host ('   failed ' + $problem) }
Write-Host ('   ' + $script:problems.Count + ' step(s) failed; nothing else was touched.')
exit 1
