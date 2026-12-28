# Exercise only the shipped authorization predicate. Do not start a desktop,
# access the live pipe, create an account or capture pixels during CI.
param([string]$Source = (Join-Path $PSScriptRoot '..\..\windows\Share.ps1'))
$ErrorActionPreference = 'Stop'
$tokens=$null
$errors=$null
$tree=[System.Management.Automation.Language.Parser]::ParseFile((Resolve-Path $Source).Path,[ref]$tokens,[ref]$errors)
if($errors.Count){throw $errors[0]}
$predicate=$tree.Find({param($node)
  $node -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Test-ShareBinding'
},$true)
if(!$predicate){throw 'Missing presenter guard'}
. ([scriptblock]::Create($predicate.Extent.Text))
$Workspace='app'
$Subject='caller'
$DeviceId=[Guid]::NewGuid()
$Revision=[long]3
$Project='src'
$Label='Test'
$AllowScreen=$false
$op=@{
  workspace=$Workspace;subject=$Subject;deviceId=$DeviceId.ToString();revision=3
  project=$Project;generation=7;requestId=[Guid]::NewGuid().ToString()
  type='window_capture';window=$Label
}
function Check-Binding($inputObject,[bool]$expected){
  $message=($inputObject|ConvertTo-Json -Compress|ConvertFrom-Json)
  if((Test-ShareBinding $message) -ne $expected){throw 'Presenter binding check failed'}
}
Check-Binding $op $true
foreach($change in @(
  @{subject='Caller'},@{workspace='other'},@{deviceId=[Guid]::NewGuid().ToString()},
  @{revision=4},@{revision='3'},@{project='src/other'},@{window='Other'},
  @{generation=0},@{generation='1'},@{requestId='not-an-id'},@{type='other'}
)){
  $bad=$op.Clone()
  foreach($key in $change.Keys){$bad[$key]=$change[$key]}
  Check-Binding $bad $false
}
$op.type='windows'
Check-Binding $op $true
$op.type='screenshot'
$op.Remove('window')
Check-Binding $op $false
$AllowScreen=$true
Check-Binding $op $true
Write-Output 'Presenter binding tests passed'
