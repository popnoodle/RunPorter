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
