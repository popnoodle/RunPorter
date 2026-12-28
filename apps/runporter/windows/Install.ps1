# Run from a trusted, freshly extracted standalone package.
$ErrorActionPreference = 'Stop'
$Dotnet = Join-Path $env:ProgramFiles 'dotnet\dotnet.exe'
if (-not [Environment]::Is64BitProcess -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
    throw 'Run in an x64 PowerShell on Windows x64.'
}
if (-not (Test-Path -LiteralPath $Dotnet)) { throw 'Install the x64 .NET 8 SDK.' }
if (-not (& $Dotnet --list-sdks | Select-String '^8\.')) { throw '.NET 8 SDK required.' }
if ((node --version) -notmatch '^v24\.') { throw 'Node 24 required.' }
Push-Location (Split-Path -Parent $PSScriptRoot)
try {
    if (-not (Test-Path -LiteralPath 'bin\runporter')) { throw 'Standalone package required.' }
    & $Dotnet build windows -c Release -o windows/out --nologo
    if ($LASTEXITCODE) { throw 'Native helper build failed.' }
    npm.cmd ci --ignore-scripts --omit=dev --omit=optional --no-audit --no-fund --workspaces=false
    if ($LASTEXITCODE) { throw 'Dependency installation failed.' }
    node bin/runporter --help
    if ($LASTEXITCODE) { throw 'CLI check failed.' }
    Write-Output 'Installed. Run node bin/runporter windows-doctor as each standard account.'
} finally {
    Pop-Location
}
