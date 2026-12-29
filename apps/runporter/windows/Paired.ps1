# Invoked by the standalone CLI. No arbitrary script, program or task arguments.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('inventory','prepare','start','disable')][string]$Action,
    [ValidatePattern('^[0-9a-f]{12}$')][string]$Key,
    [ValidatePattern('^S-1-5-21-(?:[0-9]+-){3}[1-9][0-9]*$')][string]$DeviceSid,
    [ValidatePattern('^S-1-5-21-(?:[0-9]+-){3}[1-9][0-9]*$')][string]$BuilderSid
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$root = Split-Path -Parent $PSScriptRoot
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
$dotnet = Join-Path $env:ProgramFiles 'dotnet\dotnet.exe'
$helper = Join-Path $PSScriptRoot 'out\RunPorter.Windows.dll'
$entry = Join-Path $root 'bin\runporter'
$admin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if ($Action -eq 'inventory') {
    $complete = $admin
    $roles = @()
    $registered = @()
    $loaded = @{}
    $currentHelper = @{}
    try {
        foreach ($child in (Get-CimInstance Win32_Process -Filter "Name='dotnet.exe'")) {
            if ($child.CommandLine -match '\\RunPorter\.Windows\.dll"? --loaded-version=([0-9a-z.+-]{1,48}) (worker|builder|pair-server) ') {
                $loaded[$child.ParentProcessId] = $Matches[1]
                $currentHelper[$child.ParentProcessId] = $child.CommandLine.IndexOf('"' + $helper + '"', [StringComparison]::OrdinalIgnoreCase) -ge 0
            }
        }
    } catch { $complete=$false }
    try {
        foreach ($task in (Get-ScheduledTask)) {
            foreach ($a in $task.Actions) {
                if ($a.Arguments -match '(?i)\\bin\\runporter(?:\.ts)?[" ]+.*?\b(online|windows-builder|windows-worker)\b') {
                    $registered += [pscustomobject]@{ role=$Matches[1]; name=$task.TaskName; state=[string]$task.State; args=$a.Arguments }
                }
            }
        }
    } catch { $complete=$false }
    try {
        foreach ($proc in (Get-CimInstance Win32_Process -Filter "Name='node.exe'")) {
            $line = $proc.CommandLine
            if (!$line) { $complete=$false; continue }
            if ($line -notmatch '(?i)(?:^|[ "])((?:[A-Z]:[\\/][^"]*?[\\/]|\.[\\/])?bin[\\/]runporter(?:\.ts)?)[" ]+(?:--service-home [\w-]+ |--scheduled-worker )?(online|windows-builder|windows-worker)(?=[" ]|$)') { continue }
            $source=$Matches[1].Replace('/','\')
            $role=$Matches[2]
            $sid=$null
            try { $sid=(Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid).Sid } catch { $complete=$false }
            $matched=@($registered | Where-Object { $_.role -eq $role -and $line.EndsWith($_.args) })
            $roles += [pscustomobject]@{ role=$role; pid=$proc.ProcessId; sid=$sid; source=$source; current=($source -eq $entry -or $currentHelper[$proc.ProcessId] -eq $true); version=$loaded[$proc.ProcessId];
                entry=$(if ($matched.Count -eq 1) {'scheduled'} else {'direct-or-unknown'}) }
        }
    } catch { $complete=$false }
    [pscustomobject]@{admin=$admin; complete=$complete; roles=$roles; registered=@($registered | Select-Object role,name,state)} | ConvertTo-Json -Depth 4 -Compress
    return
}
if (!$admin -or !$Key -or !$DeviceSid -or (Split-Path -Parent $root) -ne $env:ProgramFiles -or $root -match '["%]') {throw 'protected-installation-required'}
& $dotnet $helper check-installation $root
if ($LASTEXITCODE) {throw 'installation-acl'}
$directory = Join-Path $env:ProgramFiles "RunPorter-Builder-$Key"
$policy = Join-Path $directory 'policy.json'
$user = "rpB$Key"
$name = "RunPorter-Builder-$Key"
$tag = "RunPorter $Key"
$pipe = "runporter-build-$Key"
$account = Get-LocalUser | Where-Object { $_.Name -eq $user }
if ($Action -eq 'prepare') {
    if (!(Test-Path -LiteralPath $directory)) {
        New-Item -ItemType Directory -Path $directory | Out-Null
    }
    & $dotnet $helper check-installation $directory
    if ($LASTEXITCODE) {throw 'policy-directory-acl'}
    if (!$account) {
        $random = New-Object byte[] 36
        $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
        try { $rng.GetBytes($random) } finally { $rng.Dispose() }
        $secret = ConvertTo-SecureString ([Convert]::ToBase64String($random) + 'Z!a7') -AsPlainText -Force
        try { $account=New-LocalUser -Name $user -Password $secret -Description $tag -UserMayNotChangePassword }
        finally { $secret.Dispose(); [Array]::Clear($random,0,$random.Length) }
    }
}
if (!$account -or $account.Description -ne $tag -or $account.SID.Value -eq $DeviceSid -or
    (Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.SID -eq $account.SID })) { throw 'builder-account-conflict' }
$principal = "$env:COMPUTERNAME\$user"
$arguments = '"' + $entry + '" --scheduled-worker windows-builder ' + $pipe + ' ' + $DeviceSid + ' "' + $policy + '"'
$existing = @(Get-ScheduledTask | Where-Object { $_.TaskName -eq $name })
if ($existing.Count -gt 1 -or ($existing.Count -eq 1 -and ($existing[0].TaskPath -ne '\' -or
    $existing[0].Actions.Count -ne 1 -or $existing[0].Actions[0].Arguments -cne $arguments -or
    $existing[0].Actions[0].Execute -ne $node -or $existing[0].Principal.LogonType -ne 'S4U' -or
    $existing[0].Principal.RunLevel -ne 'Limited' -or $existing[0].Principal.UserId -notin @($principal,$user,$account.SID.Value)))) {throw 'builder-startup-conflict'}
if ($Action -eq 'disable') {
    if (!$BuilderSid -or $BuilderSid -ne $account.SID.Value) {throw 'builder-account-conflict'}
    if ($existing.Count) {
        Disable-ScheduledTask -TaskName $name | Out-Null
        Stop-ScheduledTask -TaskName $name
    }
    Disable-LocalUser -SID $account.SID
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
    Start-ScheduledTask -TaskName $name
}
[pscustomobject]@{sid=$account.SID.Value;pipe=$pipe} | ConvertTo-Json -Compress
