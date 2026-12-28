# Optional headless startup. Run once per role as the local installer.
# The scheduler owns the logon secret. No password in task arguments or files.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][ValidatePattern('^[a-z0-9-]{1,30}$')][string]$Name,
  [Parameter(Mandatory)][ValidateSet('online','windows-worker','windows-builder')][string]$Role,
  [Parameter(Mandatory)][ValidatePattern('^[a-zA-Z0-9_.-]{1,20}$')][string]$Account,
  [Parameter(Mandatory)][string]$Location,
  [string]$Pipe,
  [string]$DeviceSid,
  [switch]$Plan
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $root 'bin\runporter'
$node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
if ($root -notlike "$env:ProgramFiles\*" -or !(Test-Path -LiteralPath $entry -PathType Leaf) -or !(Test-Path -LiteralPath $node -PathType Leaf)) {
  throw 'Use a protected installation and system Node 24.'
}
if ($Location -notmatch '^[A-Z]:\\[^"%\x00-\x1f]*[^"%\\\x00-\x1f]$' -or [IO.Path]::GetFullPath($Location) -cne $Location -or !(Test-Path -LiteralPath $Location)) {throw 'Invalid absolute path'}
$identity = Get-LocalUser -Name $Account
if (!$identity.Enabled -or $identity.SID.Value -eq $DeviceSid -or (Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.SID -eq $identity.SID })) {throw 'A separate standard local account is required'}
$task = "RunPorter-$Name-$Role"
if(Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue){throw 'Task already exists'}
if ($Role -eq 'online') {
  if ($Pipe -or $DeviceSid) {throw 'Device role only takes its private state directory'}
  $homeArg=[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($Location)).TrimEnd('=').Replace('+','-').Replace('/','_')
  $arguments = '"' + $entry + '" --service-home ' + $homeArg + ' online'
} else {
  if ($Pipe -notmatch '^runporter-[a-z0-9-]{1,64}$' -or $DeviceSid -notmatch '^S-1-5-21-(?:[0-9]+-){3}[1-9][0-9]*$') {throw 'Pipe and device SID required'}
  if (($Role -eq 'windows-builder') -ne $Pipe.StartsWith('runporter-build-')) {throw 'Pipe role mismatch'}
  $arguments = '"' + $entry + '" --scheduled-worker ' + $Role + ' ' + $Pipe + ' ' + $DeviceSid + ' "' + $Location + '"'
}
$principal = "$env:COMPUTERNAME\$Account"
if ($Plan) {
  [pscustomobject]@{Name=$task; Account=$principal; Role=$Role; Executable=$node}
  return
}
$action = New-ScheduledTaskAction -Execute $node -Argument $arguments -WorkingDirectory $root
$start = New-ScheduledTaskTrigger -AtStartup
if ($Role -eq 'online') { $start.Delay = 'PT30S' }
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$credential = Get-Credential -UserName $principal -Message "RunPorter $Role scheduled task logon"
if (!$credential -or $credential.UserName -ine $principal) {throw 'Account mismatch'}
try {
  Register-ScheduledTask -TaskName $task -Action $action -Trigger $start -Settings $settings -User $principal -Password $credential.GetNetworkCredential().Password -RunLevel Limited | Out-Null
} finally {
  $credential = $null
}
Start-ScheduledTask -TaskName $task
Write-Output $task
