# A fixed, local query. Never return command lines, values or account details.
param([Parameter(Mandatory)][string]$Names)
$ErrorActionPreference = 'Stop'
$allowed = $Names.Split(',')
$self = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$items = @()
foreach ($item in (Get-CimInstance Win32_Process)) {
    if ($items.Count -ge 64) {break}
    if ($allowed -cnotcontains $item.Name) {continue}
    try { $owner=(Invoke-CimMethod -InputObject $item -MethodName GetOwnerSid).Sid } catch {continue}
    if ($owner -ne $self) {continue}
    $flags = @()
    foreach ($flag in @('batchmode','nographics','quit','projectpath','logfile','executemethod','silent-crashes')) {
        if ($item.CommandLine -match ('(?:^|\s)"?-' + $flag + '"?(?:\s|$)')) { $flags += $flag }
    }
    $items += [pscustomobject]@{name=[string]$item.Name;pid=[int]$item.ProcessId;flags=$flags}
}
[Console]::WriteLine((ConvertTo-Json -InputObject $items -Depth 4 -Compress))
