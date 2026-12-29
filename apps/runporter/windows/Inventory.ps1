# Loaded only from the installed package. Never evaluate or dot-source a
# discovered launcher. Task names and script arguments are not proof of identity.
function Write-Reply($Value) {
    $text = ConvertTo-Json -InputObject $Value -Depth 8 -Compress
    [Console]::WriteLine([regex]::Replace($text,'[^\x20-\x7e]', {
        param($match)
        '\u' + ([int][char]$match.Value).ToString('x4')
    }))
}

function Get-PrincipalSid($Task) {
    $userId = $Task.Principal.UserId
    if ($userId -match '^S-1-5-21-(?:[0-9]+-){3}[1-9][0-9]*$') { return $userId }
    $localName = $userId -replace ('^(' + [regex]::Escape($env:COMPUTERNAME) + '|\.)\\'), ''
    if ($localName -match '[\\/@]' -or !$localName) {return}
    $account = @(Get-LocalUser | Where-Object { $_.Name -eq $localName })
    if ($account.Count -eq 1) { return $account[0].SID.Value }
}

function Get-LauncherPath($Action) {
    $executable = $Action.Execute.Trim('"')
    if ($executable -notin @('pwsh.exe','powershell.exe','powershell','pwsh',
        "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe","$env:ProgramFiles\PowerShell\7\pwsh.exe")) {return}
    # Literal -File only. Never interpret -Command, expressions or environment variables.
    if ($Action.Arguments -notmatch '^(?:\s*-(?:NoProfile|NoLogo|NonInteractive|WindowStyle\s+Hidden|ExecutionPolicy\s+\w+)\s+)*\s*-File\s+(?:"([^"]+\.ps1)"|(\S+\.ps1))(?:\s|$)') {return}
    $path = if ($Matches[1]) {$Matches[1]} else {$Matches[2]}
    $path = $path.Replace('/','\')
    if ($path -notmatch '^[a-z]:\\' -and $Action.WorkingDirectory -match '^[a-z]:\\' -and $path -match '^(?:\.\\)?[\w.-]+\.ps1$') {
        $path = $Action.WorkingDirectory.TrimEnd('\') + '\' + ($path -replace '^\.\\','')
    }
    if ($path -match '^[a-z]:\\[^":%?/<>|*]+\.ps1$' -and $path -notmatch '[ .]\\|\\\\') {return $path}
}

function Get-RoleIdentity($Task) {
    if ($Task.Actions.Count -ne 1 -or $Task.Principal.RunLevel -ne 'Limited' -or
        ($Task.TaskPath + $Task.TaskName) -match '[*?\[\]]') {return}
    $sid = Get-PrincipalSid $Task
    if (!$sid -or !(Get-LocalUser | Where-Object { $_.SID.Value -eq $sid -and $_.Enabled }) -or
        (Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.SID.Value -eq $sid })) {return}
    $xml = Export-ScheduledTask -TaskName $Task.TaskName -TaskPath $Task.TaskPath
    $hash = [Security.Cryptography.SHA256]::Create()
    try { $signature = [BitConverter]::ToString($hash.ComputeHash([Text.Encoding]::UTF8.GetBytes($xml))).Replace('-','').ToLowerInvariant() }
    finally { $hash.Dispose() }
    $out = [ordered]@{name=$Task.TaskName;path=$Task.TaskPath;signature=$signature;sid=$sid;workingDirectory=[string]$Task.Actions[0].WorkingDirectory}
    $action = $Task.Actions[0]
    if ($action.Execute.Trim('"') -ne $node) {
        $wrapper = Get-LauncherPath $action
        if (!$wrapper) {return}
        $digest = & $dotnet $helper launcher-digest $wrapper 2>$null
        if ($LASTEXITCODE -or $digest -cnotmatch '^[a-f0-9]{64}$') {return}
        $out.wrapper = $wrapper
        $out.launcher = $digest
    }
    return [pscustomobject]$out
}

function Invoke-RoleStep($Expected,$Step) {
    if (!$admin -or !$Expected.name -or !$Expected.path) { throw 'local-admin-required' }
    # Filter exact strings. User-provided task names never act as wildcards.
    $tasks = @(Get-ScheduledTask | Where-Object { $_.TaskName -ceq $Expected.name -and $_.TaskPath -ceq $Expected.path })
    if ($tasks.Count -ne 1) {throw 'task-unavailable'}
    $task = $tasks[0]
    $actual = Get-RoleIdentity $task
    if (!$actual -or $actual.sid -ne $Expected.sid -or $actual.signature -cne $Expected.signature) {throw 'task-changed'}
    if ($actual.wrapper -cne $Expected.wrapper -or $actual.launcher -cne $Expected.launcher) {throw 'launcher-changed'}
    if ($Step -eq 'stop-role' -and $task.State -ne 'Ready') {
        Stop-ScheduledTask -InputObject $task | Out-Null
        for ($i=0; $i -lt 40; $i++) {
            $task = Get-ScheduledTask -TaskName $actual.name -TaskPath $actual.path
            if ($task.State -eq 'Ready') {break}
            Start-Sleep -Milliseconds 250
        }
        if ($task.State -ne 'Ready') {throw 'task-stop-timeout'}
    }
    if ($Step -eq 'start-role' -and $task.State -ne 'Running') {
        if ($task.State -ne 'Ready') {throw 'task-unavailable'}
        Start-ScheduledTask -InputObject $task | Out-Null
    }
    Write-Reply @{ok=$true}
}

function Test-ActionProcess($Action,$Process) {
    if (!$Process -or !$Process.CommandLine -or !$Process.ExecutablePath) {return $false}
    $exe=$Action.Execute.Trim('"')
    if ($exe -ne $Process.ExecutablePath -and $exe -ne $Process.Name -and $exe -ne [IO.Path]::GetFileNameWithoutExtension($Process.Name)) {return $false}
    $arguments=$Process.CommandLine -replace '^\s*(?:"[^"]+"|\S+)\s+', ''
    return $arguments.Trim() -ceq $Action.Arguments.Trim()
}

function Get-DiskBuild($Root) {
    if (!$admin -or ($Root -replace '\\[^\\]+$','') -ne $env:ProgramFiles) {return}
    try {
        $id = & $dotnet $helper package-build $Root 2>$null
        if (!$LASTEXITCODE -and $id -cmatch '^[a-f0-9]{16}$') {return $id}
    } catch {return}
}

function Get-Inventory {
    $complete = $admin
    $roles = @()
    $registered = @()
    $parents = @{}
    $children = @{}
    $tasks = @()
    try {
        foreach ($task in (Get-ScheduledTask)) {
            if ($task.Actions.Count -ne 1) {continue}
            $action=$task.Actions[0]
            if (!$action.Execute -or !$action.Arguments) {continue}
            if ($action.Arguments -match '(?:^|[\\/" ])bin[\\/]runporter(?:\.ts)?[" ]+.*?\b(online|windows-builder|windows-worker)\b') {
                $registered += [pscustomobject]@{ role=$Matches[1]; name=$task.TaskName; state=[string]$task.State }
            }
            if ($task.State -eq 'Running') {$tasks += $task}
        }
    } catch { $complete=$false }
    try {
        $processes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe' OR Name='powershell.exe' OR Name='pwsh.exe' OR Name='dotnet.exe'")
        foreach ($p in $processes) {
            if ($p.Name -in @('powershell.exe','pwsh.exe')) {$parents[$p.ProcessId]=$p}
            if ($p.Name -eq 'dotnet.exe' -and $p.CommandLine -match '"?([A-Z]:\\[^"]*?)\\windows\\out\\RunPorter\.Windows\.dll"? (?:--loaded-version=([0-9a-z.+-]{1,48}) )?(worker|builder|pair-server|bridge|home) ') {
                $child = [pscustomobject]@{root=$Matches[1];version=$Matches[2];created=$p.CreationDate}
                $children[$p.ParentProcessId]=@($children[$p.ParentProcessId]) + $child
            }
        }
        foreach ($proc in $processes) {
            if ($proc.Name -ne 'node.exe') {continue}
            $line = $proc.CommandLine
            if (!$line) { $complete=$false; continue }
            $line=$line -replace '^\s*(?:"[^"]+"|\S+)\s+', ''
            if ($line -notmatch '^"?((?:[A-Z]:[\\/][^"]*?[\\/]|\.[\\/])?bin[\\/]runporter(?:\.ts)?)[" ]+(?:--service-home[" ]+[\w-]+[" ]+|--scheduled-worker[" ]+)?(online|windows-builder|windows-worker)(?=[" ]|$)') { continue }
            $source=$Matches[1].Replace('/','\')
            $role=$Matches[2].ToLowerInvariant()
            $sid=$null
            try { $sid=(Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid).Sid } catch { $complete=$false }
            if (!$sid) {$complete=$false}
            $helpers = @($children[$proc.ProcessId] | Where-Object { $_ -and $_.created -ge $proc.CreationDate })
            $roots = @($helpers | ForEach-Object { $_.root } | Sort-Object -Unique)
            $versions = @($helpers | Where-Object { $_.version } | ForEach-Object { $_.version } | Sort-Object -Unique)
            $version=if($versions.Count -eq 1){$versions[0]}else{$null}
            $parent=$parents[$proc.ParentProcessId]
            $kind='direct-or-unknown'
            $matched=@()
            foreach ($t in $tasks) {
                $a=$t.Actions[0]
                if (Test-ActionProcess $a $proc) { $matched += $t; continue }
                if ($parent -and $parent.CreationDate -le $proc.CreationDate -and (Test-ActionProcess $a $parent) -and (Get-LauncherPath $a)) { $matched += $t }
            }
            $identity=$null
            if ($matched.Count -eq 1) {
                $a=$matched[0].Actions[0]
                $wrapper=Get-LauncherPath $a
                $kind=if($wrapper){'scheduled-wrapper'}else{'scheduled'}
                if ($admin -and $proc.ExecutablePath -eq $node) {
                    try {
                        $candidate=Get-RoleIdentity $matched[0]
                        if ($candidate -and $candidate.sid -eq $sid -and (!$wrapper -or
                            ($parent.ExecutablePath -in @("$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe","$env:ProgramFiles\PowerShell\7\pwsh.exe") -and
                            (Invoke-CimMethod -InputObject $parent -MethodName GetOwnerSid).Sid -eq $sid))) { $identity=$candidate }
                    } catch { $identity=$null }
                }
            }
            # An old CLI using a relative path can still be located through
            # its active native child. Never guess the working directory.
            $resolved = if ($roots.Count -eq 1) { $roots[0] + '\bin\runporter' } else {$null}
            if ($resolved -and $source -notmatch '^[a-z]:\\') {
                if ($identity -and $kind -eq 'scheduled' -and $a.WorkingDirectory -ne $roots[0]) {$identity=$null}
                $source=$resolved
            }
            if (!$resolved -or $source -ne $resolved -or $versions.Count -gt 1) { $identity=$null }
            $onDisk = if ($resolved -and $source -eq $resolved) {Get-DiskBuild $roots[0]} else {$null}
            $roles += [pscustomobject]@{ role=$role; pid=$proc.ProcessId; sid=$sid; source=$source; current=($source -eq $entry); version=$version; onDisk=$onDisk; entry=$kind; task=$identity }
        }
    } catch { $complete=$false }
    Write-Reply @{admin=$admin; complete=$complete; roles=$roles; registered=$registered}
}
