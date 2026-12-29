# Run as both Windows PowerShell 5.1 and PowerShell 7 on a disposable runner.
# ASCII source is intentional. No actual services, tasks or profiles are read.
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\..\windows\Inventory.ps1')
$chinese = [string][char]0x4e2d + [char]0x6587
$sample = 'C:\' + $chinese + '\' + [char]::ConvertFromUtf32(0x1f9ea) + '\bin\runporter'
$original = [Console]::OutputEncoding
try {
    foreach ($cp in @(437,936,65001)) {
        [Console]::OutputEncoding = [Text.Encoding]::GetEncoding($cp)
        foreach ($mode in @('ready','different')) {
            $json = & node "$PSScriptRoot\doctor-fixture.mjs" $mode | Out-String
            if ($LASTEXITCODE -or $json -match '[^\x00-\x7f]') { throw 'Node output failed' }
            $data = $json | ConvertFrom-Json
            if ($data.localOnly.roles[0].source -cne $sample) { throw 'path changed' }
            if ($mode -eq 'ready') {
                if ($data.issues.Count -ne 0) {throw 'unexpected issues'}
            } elseif ($data.issues.Count -ne 3 -or $data.issues[0].code -ne 'different-installation' -or
                $data.issues[0].next -notmatch '[\u4e00-\u9fff]' -or $data.issues[0].next -cne $data.next) {
                throw 'issues changed'
            }
        }
    }
} finally { [Console]::OutputEncoding = $original }

# Internal PowerShell -> Node channel, exercised before substituting Write-Reply.
$writer = New-Object IO.StringWriter
$output = [Console]::Out
try {
    [Console]::SetOut($writer)
    Write-Reply @{path=$sample;issues=@(@{next=$chinese})}
} finally { [Console]::SetOut($output) }
if ($writer.ToString() -match '[^\x00-\x7f]' -or ($writer.ToString() | ConvertFrom-Json).path -cne $sample) {
    throw 'internal reply changed'
}
. (Join-Path $PSScriptRoot 'inventory-fixture.ps1')

# The SSH endpoint may disclose only same-account, approved names and flag presence.
function Get-CimInstance {
    @(
        [pscustomobject]@{Name='Unity.exe';ProcessId=100;CommandLine='Unity.exe -batchmode -logFile C:\sensitive -custom '}
        [pscustomobject]@{Name='Unity.exe';ProcessId=200;CommandLine='Unity.exe -quit'}
        [pscustomobject]@{Name='Unlisted.exe';ProcessId=300;CommandLine='Unlisted.exe -quit'}
    )
}
function Invoke-CimMethod($InputObject,$MethodName) {
    if ($MethodName -ne 'GetOwnerSid') {throw 'unexpected method'}
    if ($InputObject.ProcessId -eq 200) { return @{Sid='S-1-5-18'} }
    return @{Sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value}
}
$writer = New-Object IO.StringWriter
try {
    [Console]::SetOut($writer)
    & (Join-Path $PSScriptRoot '..\..\windows\Diagnostics.ps1') 'Unity.exe'
} finally { [Console]::SetOut($output) }
$rows = @($writer.ToString() | ConvertFrom-Json)
if ($rows.Count -ne 1 -or $rows[0].pid -ne 100 -or ($rows[0].flags -join ',') -ne 'batchmode,logfile' -or
    $writer.ToString() -match 'sensitive|custom|CommandLine|Sid') { throw 'process disclosure' }
