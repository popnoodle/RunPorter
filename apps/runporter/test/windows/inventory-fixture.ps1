# Inventory.ps1 is loaded by maintenance.ps1. All OS inputs are synthetic.
$ErrorActionPreference = 'Stop'
$node='C:\Program Files\nodejs\node.exe'
$program='C:\Program Files\Before'
$entry='C:\Program Files\After\bin\runporter'
$admin=$true
$sid='S-1-5-21-1-2-3-1001'
$ps="$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$action=[pscustomobject]@{Execute=$ps;Arguments='-NoProfile -File ".\start.ps1"';WorkingDirectory=$program}
$task=[pscustomobject]@{TaskName='OtherStartup';State='Running';Actions=@($action)}
$parent=[pscustomobject]@{Name='powershell.exe';CommandLine=('"'+$ps+'" '+$action.Arguments);ExecutablePath=$ps;ProcessId=5;CreationDate=1}
$child=[pscustomobject]@{Name='node.exe';CommandLine='node .\bin/runporter online';ExecutablePath=$node;ProcessId=7;ParentProcessId=5;CreationDate=2}
$helperProcess=[pscustomobject]@{Name='dotnet.exe';CommandLine=('dotnet "'+$program+'\windows\out\RunPorter.Windows.dll" home C:\demo');ProcessId=8;ParentProcessId=7;CreationDate=3}
$fixtures=@($parent,$child,$helperProcess)
$scheduled=@($task)
$account=$sid
function Get-CimInstance { $fixtures }
function Get-ScheduledTask { $scheduled }
function Invoke-CimMethod { @{Sid=$account} }
function Get-RoleIdentity { [pscustomobject]@{sid='S-1-5-21-1-2-3-1001'} }
function Get-DiskBuild { 'abcdabcdabcdabcd' }
function Write-Reply($Value) { $Value }

if ((Get-LauncherPath $action) -cne ($program+'\start.ps1')) {throw 'relative launcher'}
if (Get-LauncherPath @{Execute=$ps;Arguments='-Command C:\fake.ps1'}) {throw 'command launcher'}
if (Get-LauncherPath @{Execute=$ps;Arguments='-File C:\dir\..\fake.ps1'}) {throw 'ambiguous path'}
$r=Get-Inventory
if (!$r.complete -or $r.roles.Count -ne 1) {throw 'missing role'}
$role=$r.roles[0]
if ($role.entry -ne 'scheduled-wrapper' -or !$role.task -or $role.source -ne ($program+'\bin\runporter') -or
    $role.version -or $role.onDisk -ne 'abcdabcdabcdabcd' -or $role.current) {throw 'wrapper attribution'}
$account='S-1-5-21-1-2-3-2001'
if ((Get-Inventory).roles[0].task) {throw 'wrong principal'}
$account=$sid
$scheduled=@($task,$task)
if ((Get-Inventory).roles[0].task) {throw 'ambiguous match'}
$scheduled=@($task)
$parent.CreationDate=4
if ((Get-Inventory).roles[0].task) {throw 'reused parent pid'}
$fixtures=@($child)
if ((Get-Inventory).roles[0].task) {throw 'orphaned wrapper'}
$action.Execute=$node
$action.Arguments='"C:\Program Files\Before\bin\runporter" --scheduled-worker windows-worker x'
$child.CommandLine='"'+$node+'" '+$action.Arguments
$helperProcess.CommandLine='dotnet "'+$program+'\windows\out\RunPorter.Windows.dll" --loaded-version=0.0.0+pair1.abc worker x'
$fixtures=@($child,$helperProcess)
$r=Get-Inventory
if (!$r.roles[0].task -or $r.roles[0].entry -ne 'scheduled' -or $r.roles[0].version -ne '0.0.0+pair1.abc') {throw 'direct entry'}
$admin=$false
$r=Get-Inventory
if ($r.complete -or $r.roles[0].task) {throw 'partial visibility'}
