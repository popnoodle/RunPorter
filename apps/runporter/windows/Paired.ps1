# Invoked by the standalone CLI. No arbitrary script, program or task arguments.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('inventory','file-identity','prepare','start','disable','status','check-role','start-role','stop-role')][string]$Action
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$dotnet = Join-Path $env:ProgramFiles 'dotnet\dotnet.exe'
$helper = Join-Path $PSScriptRoot 'out\RunPorter.Windows.dll'
$entry = Join-Path $root 'bin\runporter'
$admin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
. (Join-Path $PSScriptRoot 'Inventory.ps1')
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
if ($Action -eq 'file-identity') {
    if (!$admin) {throw 'local-admin-required'}
    $reader = @(Get-LocalUser | Where-Object { $_.SID.Value -eq $payload.sid -and $_.Enabled })
    if ($reader.Count -ne 1 -or (Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.SID -eq $reader[0].SID })) {
        throw 'file-account-required'
    }
    Write-Reply @{ok=$true}
    return
}
if ($Action -eq 'inventory') { Get-Inventory; return }
if ($Action -like '*-role') { Invoke-RoleStep $payload $Action; return }
$Key=$payload.key
$DeviceSid=$payload.deviceSid
$BuilderSid=$payload.builderSid
$OwnerId=$payload.owner
if ($Key -cnotmatch '^[a-f0-9]{12}$' -or $DeviceSid -cnotmatch '^S-1-5-21-(?:[0-9]+-){3}[1-9][0-9]*$' -or
    ($OwnerId -and $OwnerId -cnotmatch '^[a-f0-9]{32}$')) {throw 'builder-account-conflict'}
if (!$admin -or !$Key -or !$DeviceSid -or (Split-Path -Parent $root) -ne $env:ProgramFiles -or $root -match '["%]') {throw 'protected-installation-required'}
& $dotnet $helper check-installation $root
if ($LASTEXITCODE) {throw 'installation-acl'}
$directory = Join-Path $env:ProgramFiles "RunPorter-Builder-$Key"
$policy = Join-Path $directory 'policy.json'
$user = "rpB$Key"
$name = "RunPorter-Builder-$Key"
$tag = if ($OwnerId) {"RunPorter $OwnerId"} else {"RunPorter $Key"}
$pipe = "runporter-build-$Key"
$account = Get-LocalUser | Where-Object { $_.Name -eq $user }
if ($Action -eq 'disable' -and !$account -and $OwnerId -and !$BuilderSid) {
    Write-Reply @{absent=$true}
    return
}
$marker=Join-Path $directory 'owner.id'
if ($Action -ne 'prepare' -and $OwnerId) {
    & $dotnet $helper check-installation $directory
    if ($LASTEXITCODE) {throw 'policy-directory-acl'}
    if (!(Test-Path -LiteralPath $marker -PathType Leaf) -or [IO.File]::ReadAllText($marker) -cne $OwnerId) {throw 'builder-account-conflict'}
}
if ($Action -eq 'prepare') {
    if (!$OwnerId -or (!$account -and $BuilderSid)) {throw 'builder-account-conflict'}
    if ($account -and $account.Description -cne $tag) {throw 'builder-account-conflict'}
    if (!$account -and (Get-ScheduledTask | Where-Object { $_.TaskName -eq $name })) {throw 'builder-startup-conflict'}
    if (!(Test-Path -LiteralPath $directory)) {
        New-Item -ItemType Directory -Path $directory | Out-Null
        [IO.File]::WriteAllText($marker,$OwnerId)
    }
    & $dotnet $helper check-installation $directory
    if ($LASTEXITCODE) {throw 'policy-directory-acl'}
    if (!(Test-Path -LiteralPath $marker -PathType Leaf) -or [IO.File]::ReadAllText($marker) -cne $OwnerId) {throw 'builder-account-conflict'}
    if (!$account) {
        $random = New-Object byte[] 36
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($random) } finally { $rng.Dispose() }
        $secret = ConvertTo-SecureString ([Convert]::ToBase64String($random) + 'Z!a7') -AsPlainText -Force
        try { $account=New-LocalUser -Name $user -Password $secret -Description $tag -UserMayNotChangePassword }
        finally { $secret.Dispose(); [Array]::Clear($random,0,$random.Length) }
    }
}
if (!$account -or ($BuilderSid -and $BuilderSid -ne $account.SID.Value) -or $account.Description -cne $tag -or $account.SID.Value -eq $DeviceSid -or
    (Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.SID -eq $account.SID })) { throw 'builder-account-conflict' }
$principal = "$env:COMPUTERNAME\$user"
$arguments = '"' + $entry + '" --scheduled-worker windows-builder ' + $pipe + ' ' + $DeviceSid + ' "' + $policy + '"'
$existing = @(Get-ScheduledTask | Where-Object { $_.TaskName -eq $name })
if ($existing.Count -gt 1 -or ($existing.Count -eq 1 -and ($existing[0].TaskPath -ne '\' -or
    $existing[0].Actions.Count -ne 1 -or $existing[0].Actions[0].Arguments -cne $arguments -or
    $existing[0].Actions[0].WorkingDirectory -ne $root -or $existing[0].Actions[0].Execute -ne $node -or $existing[0].Principal.LogonType -ne 'S4U' -or
    $existing[0].Principal.RunLevel -ne 'Limited' -or $existing[0].Principal.UserId -notin @($principal,$user,$account.SID.Value)))) {throw 'builder-startup-conflict'}
if ($Action -eq 'disable') {
    if (!$BuilderSid -and !$OwnerId) {throw 'builder-account-conflict'}
    if ($existing.Count) {
        Disable-ScheduledTask -InputObject $existing[0] | Out-Null
        Stop-ScheduledTask -InputObject $existing[0] | Out-Null
    }
    Disable-LocalUser -SID $account.SID
} elseif ($Action -eq 'status') {
    if (!$existing.Count) {throw 'builder-startup-conflict'}
    $details=Get-ScheduledTaskInfo -InputObject $existing[0]
    Write-Reply @{started=[string]$details.LastRunTime.Ticks;result=[int64]$details.LastTaskResult;state=[string]$existing[0].State}
    return
} elseif ($Action -eq 'prepare') {
    if (!$account.Enabled) {throw 'builder-disabled'}
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetAccessRuleProtection($true,$false)
    foreach ($id in @('S-1-5-18','S-1-5-32-544',$account.SID.Value)) {
        $rights=if ($id -eq $account.SID.Value) {'ReadAndExecute'} else {'FullControl'}
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($id),$rights,'ContainerInherit,ObjectInherit','None','Allow'))
    }
    Set-Acl -LiteralPath $directory -AclObject $acl
    & $dotnet $helper batch-logon $account.SID.Value
    if ($LASTEXITCODE) {throw 'batch-logon'}
} else {
    if (!(Test-Path -LiteralPath $policy -PathType Leaf)) {throw 'missing-policy'}
    if (!$existing.Count) {
        $act=New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $root
        $identity=New-ScheduledTaskPrincipal -UserId $principal -LogonType S4U -RunLevel Limited
        $settings=New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName $name -Action $act -Principal $identity -Trigger (New-ScheduledTaskTrigger -AtStartup) -Settings $settings | Out-Null
    }
    # A resumed pre-proposal attempt must run the access checks again,
    # even when a builder from the previous attempt still has a pipe open.
    if ($existing.Count -and $existing[0].State -eq 'Running') {
        Stop-ScheduledTask -InputObject $existing[0] | Out-Null
        for ($i=0; $i -lt 40; $i++) {
            if ((Get-ScheduledTask -TaskName $name -TaskPath '\').State -eq 'Ready') {break}
            Start-Sleep -Milliseconds 250
        }
        if ($i -ge 40) {throw 'task-stop-timeout'}
    }
    $previous=(Get-ScheduledTaskInfo -TaskName $name -TaskPath '\').LastRunTime
    Start-ScheduledTask -TaskName $name -TaskPath '\' | Out-Null
    Write-Reply @{previous=[string]$previous.Ticks}
    return
}
Write-Reply @{sid=$account.SID.Value;pipe=$pipe}
