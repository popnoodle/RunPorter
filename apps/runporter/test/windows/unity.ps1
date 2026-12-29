# Use a disposable installation, a trusted editor and a dedicated standard
# builder. This invokes the local owner command, never Unity.exe.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Helper,
    [Parameter(Mandatory)][string]$Editor,
    [Parameter(Mandatory)][string]$BuilderSid,
    [string]$Sdk = '8.0.408',
    [string]$Version = '2022.3.12f1'
)
$ErrorActionPreference = 'Stop'
$dotnet = 'C:\Program Files\dotnet\dotnet.exe'
$base = @('csharp-plan', $Sdk, 'unity', $Version)
$source = @('--unity-root', $Editor, '--builder-sid', $BuilderSid)
function Get-TestPlan([string[]]$Options) {
    $text = & $dotnet $Helper @base @source @Options
    if ($LASTEXITCODE -ne 0) { throw 'Reference import failed' }
    if ($text.Contains($Editor) -or $text.Contains($BuilderSid)) { throw 'Private import options in policy' }
    $plan = $text | ConvertFrom-Json
    if ($plan.program -cne '/C/Program Files/dotnet/dotnet.exe' -or $plan.args.Count -ne 0 -or
        $plan.csharp.referenceSet -cnotmatch '^[a-f0-9]{64}$' -or $plan.csharp.version -cne $Version) {
        throw 'Invalid managed policy'
    }
    $plan.csharp
}
function Assert-InvalidPlan([string[]]$Options) {
    # Windows PowerShell 5 converts stderr from a native process to ErrorRecords.
    $ErrorActionPreference = 'Continue'
    $result = & $dotnet $Helper @Options 2>$null
    if ($LASTEXITCODE -eq 0 -or $result) { throw 'Unexpectedly accepted an invalid plan' }
}
$modern = Get-TestPlan @('--lang-version', '9.0')
$legacy = Get-TestPlan @('--lang-version', '7.3')
$default = Get-TestPlan @()
if ($modern.langVersion -cne '9.0' -or $legacy.langVersion -cne '7.3' -or
    $modern.referenceSet -cne $legacy.referenceSet -or $modern.sha256 -ceq $legacy.sha256 -or
    ($Version.StartsWith('2022.') -and $default.sha256 -cne $modern.sha256)) {
    throw 'Incorrect reference or language binding'
}
Assert-InvalidPlan ($base + @('--unity-root', $Editor))
Assert-InvalidPlan ($base + @('--builder-sid', $BuilderSid))
Assert-InvalidPlan ($base + $source + @('--lang-version', 'latest'))
Assert-InvalidPlan ($base + $source + @('--lang-version', '9.0', '--lang-version', '7.3'))
Assert-InvalidPlan ($base + $source + @('--args', 'override'))
Assert-InvalidPlan ($base + $source + @('--api', 'untrusted'))
Assert-InvalidPlan ($base + @('--libraries', $Editor))
Assert-InvalidPlan ($base + @('--unity-root', $Editor, '--builder-sid', 'S-1-5-32-544'))
Assert-InvalidPlan (@('csharp-plan', $Sdk, 'net8.0', '8.0.15') + $source)
Assert-InvalidPlan (@('csharp-plan', $Sdk, 'unity', '9999.9.9f9') + $source)
foreach ($invalid in @('.\Editor', '\\server\share', '\\?\C:\Editor', "$Editor\.", "$Editor\..", ($Editor + ':stream'))) {
    Assert-InvalidPlan ($base + @('--unity-root', $invalid, '--builder-sid', $BuilderSid))
}
Write-Output 'Unity owner import, policy privacy, version and path checks passed'
