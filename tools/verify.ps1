#Requires -Version 5.1
# One command for every allowed check. It never starts OpenCode, WARP or the
# lane, and never writes outside the build folders these tools already own.
[CmdletBinding()]
param()

$ErrorActionPreference = 'Continue'
$root = Split-Path -Parent $PSScriptRoot
$failed = New-Object System.Collections.Generic.List[string]

function Section([string]$name) {
    Write-Host ''
    Write-Host ('== ' + $name)
}

function Report([string]$name, [int]$code) {
    if ($code -eq 0) {
        Write-Host '   ok'
    } else {
        $failed.Add($name)
        Write-Host ('   FAIL exit ' + $code)
    }
}

Push-Location $root
try {
    Section 'plugin typecheck'
    Push-Location plugin
    & npx tsc --noEmit
    $code = $LASTEXITCODE
    Pop-Location
    Report 'plugin typecheck' $code

    Section 'plugin build'
    Push-Location plugin
    & npm run build
    $code = $LASTEXITCODE
    Pop-Location
    Report 'plugin build' $code

    Section 'gui shape'
    & node (Join-Path $root 'tools\gui-shim.cjs')
    Report 'gui shape' $LASTEXITCODE

    Section 'launcher format'
    Push-Location launcher
    $bad = @(& gofmt -l . | Where-Object { $_ -ne '' })
    Pop-Location
    if ($bad.Count -gt 0) {
        Write-Host ($bad -join "`n")
        Report 'launcher format' 1
    } else {
        Report 'launcher format' 0
    }

    Section 'launcher build'
    Push-Location launcher
    & go build ./...
    $code = $LASTEXITCODE
    Pop-Location
    Report 'launcher build' $code

    Section 'launcher artifact'
    $app = Join-Path $root 'app'
    if (-not (Test-Path -LiteralPath $app)) { New-Item -ItemType Directory -Path $app -Force | Out-Null }
    Push-Location launcher
    & go build -o (Join-Path $app 'proxy.exe') .\cmd\proxy
    $code = $LASTEXITCODE
    Pop-Location
    Report 'launcher artifact' $code

    Section 'built files'
    foreach ($rel in @('app\proxy.exe', 'plugin\dist\server.js', 'plugin\dist\gui.cjs')) {
        $path = Join-Path $root $rel
        if ((Test-Path -LiteralPath $path -PathType Leaf) -and ((Get-Item -LiteralPath $path).Length -gt 0)) {
            Write-Host ('   ok    ' + $rel)
        } else {
            Write-Host ('   FAIL  missing ' + $rel)
            $failed.Add('built files')
        }
    }

    Section 'launcher vet'
    Push-Location launcher
    & go vet ./...
    $code = $LASTEXITCODE
    Pop-Location
    Report 'launcher vet' $code

    Section 'installer dry run'
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'install\install.ps1') -DryRun
    Report 'installer dry run' $LASTEXITCODE

    Section 'reset dry run'
    # -Force keeps the check usable while a session is open; a real reset still
    # refuses without it.
    & powershell -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'reset.ps1') -DryRun -Force
    Report 'reset dry run' $LASTEXITCODE
} finally {
    Pop-Location
}

Write-Host ''
if ($failed.Count -eq 0) {
    Write-Host 'ALL CHECKS PASS'
    exit 0
}
Write-Host ('FAILED: ' + ($failed -join ', '))
exit 1
