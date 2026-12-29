# For disposable GitHub-hosted Windows runners only. No project, credentials,
# license, firewall, service accounts or external build tools required.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
    throw 'Use a disposable hosted runner'
}
# Each shell gets its own process so the mocked inventory commands and
# console encoding cannot affect the subsequent native checks.
foreach ($shell in @("$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe", 'pwsh.exe')) {
    & $shell -NoProfile -NonInteractive -File "$PSScriptRoot\maintenance.ps1"
    if ($LASTEXITCODE) { throw "Maintenance tests failed in $shell" }
}
& node --test "$PSScriptRoot\..\maintenance.test.ts"
if ($LASTEXITCODE) { throw 'Maintenance tests failed in Node' }

$name = 'rpci' + [guid]::NewGuid().ToString('N').Substring(0,10)
$dir = Join-Path $env:ProgramFiles $name
$dotnet = Join-Path $env:ProgramFiles 'dotnet\dotnet.exe'
New-Item -Path $dir -ItemType Directory | Out-Null
try {
    & $dotnet publish "$PSScriptRoot\NativeSmoke.csproj" -c Release -o $dir
    if ($LASTEXITCODE) { throw 'Test build failed' }
    & $dotnet "$dir\NativeSmoke.dll"
    if ($LASTEXITCODE) { throw 'Owner checks failed' }
    $bytes = [Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
    $password = 'Aa1!' + [Convert]::ToBase64String($bytes)
    $user = New-LocalUser -Name $name -Password (ConvertTo-SecureString $password -AsPlainText -Force) -AccountExpires (Get-Date).AddHours(1)
    if (!(Get-LocalGroupMember -SID 'S-1-5-32-545' | Where-Object SID -eq $user.SID)) {
        Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $user
    }
    $action = New-ScheduledTaskAction -Execute $dotnet -Argument ('"' + $dir + '\NativeSmoke.dll"') -WorkingDirectory $dir
    $task = Register-ScheduledTask -TaskName $name -User "$env:COMPUTERNAME\$name" -Password $password -RunLevel Limited -Action $action
    $password = $null
    Start-ScheduledTask -TaskName $name
    for ($i=0; $i -lt 90; $i++) {
        Start-Sleep 1
        $status = Get-ScheduledTaskInfo -TaskName $name
        if ($status.LastRunTime.Year -gt 2000 -and $status.LastTaskResult -eq 0 -and
            (Get-ScheduledTask -TaskName $name).State -eq 'Ready') { return }
    }
    throw "Native batch checks failed ($($status.LastTaskResult))"
} finally {
    if ($task) {
        Stop-ScheduledTask -TaskName $name
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
    }
    if ($user) { Remove-LocalUser -SID $user.SID }
    Remove-Item -LiteralPath $dir -Recurse -Force
}
