# Cross-device development and operations

[中文](runporter-workflows.md) · [Overview](../README.en.md) · [Windows setup](runporter-windows.md) · [Build walkthrough](runporter-build-guide.en.md)

This branch uses file capability version 12. Upgrade the service and device together, including all slots. Rehearse on a disposable project, keep a backup of each installation and preserve existing read-only grants. Installing the package does not grant patches, tasks, desktop access or public ingress. For a non-loopback connection, proxy or legacy HTTP preview, update both configurations as described below and increment the shared revision.

For a paired Windows device, start with [doctor and enable-dev](runporter-paired-dev.md). The wizard preserves enrollment and synchronizes approved tasks. The manual workflow below also supports custom deployments.

## Install and operate

Build with Node 24. Run `npm ci --ignore-scripts` and `npm run package:runporter` from the repository root. Verify the archive SHA-256 through a trusted, independent build channel. Use an administrator-owned installation separate from every account's private state. Windows x64 requires system Node, npm and the .NET 8 SDK. Install directly under `C:\Program Files`. The package reuses [Install.ps1](../apps/runporter/windows/Install.ps1).

```sh
node apps/runporter/bin/manage.mjs install /opt/runporter /absolute/runporter-0.0.0.tar.gz "$SHA256"
node /opt/runporter/bin/runporter --help
```

The same utility accepts `upgrade DIRECTORY ARCHIVE SHA256`, `rollback DIRECTORY` or `uninstall DIRECTORY`. Stop affected processes first. Upgrade checks the candidate before swapping directories and retains the last program tree. This utility accepts only installations with its own release marker. Keep private configuration, credentials and local customizations outside the program tree. Preserve any additional deployment-specific deny rules on both peers. Disable startup and revoke the device separately before decommissioning. Uninstall removes only the managed current and previous program trees.

Prepare distinct identities, TLS, approvals, private `RUNPORTER_HOME`, `server.json` and `device.json` using the [setup guide](runporter-mac-windows.md). Each runtime account needs read-only program access. Start file and build workers before the device. The examples assume `runporter` is on PATH.

```sh
runporter service plan online
runporter service onboard online < /private/one-time-registration
runporter service status online
runporter service restart online
runporter service disable online
```

`onboard online` checks the device ID against the reviewed device configuration, registers from stdin and enables the current account's user service. Keep credentials out of arguments and shell history. If already registered or only startup failed, use `service enable online`. Use `service enable serve` for the service account. These commands use the standalone bundle, systemd user units, macOS LaunchAgents or Windows logon tasks. For unattended Linux startup, configure user lingering independently. A macOS service without a GUI login still requires a system LaunchDaemon. A disconnected device retries automatically. Resolve grant mismatches and revocation locally.

For unattended Windows startup, run the packaged `windows\Startup.ps1` once per role from an administrator session. Preview with `-Plan`, then run without it. Enter the matching account's credentials only at the local system prompt. Task Scheduler stores logon credentials and uses a limited principal. Provision the standard accounts, user profiles, DPAPI and batch logon rights separately. Use one startup mechanism per role. Omit the builder for a read-only setup. Substitute the actual profile directory of the device account. Its `RUNPORTER_HOME` must be an immediate child named `.runporter` or `.runporter-NAME`.

```powershell
.\windows\Startup.ps1 -Name demo -Role windows-worker -Account rp-files -Location D:\Demo -Pipe runporter-files-demo -DeviceSid $deviceSid
.\windows\Startup.ps1 -Name demo -Role windows-builder -Account rp-build -Location C:\Policies\demo.json -Pipe runporter-build-demo -DeviceSid $deviceSid
.\windows\Startup.ps1 -Name demo -Role online -Account rp-device -Location C:\Users\rp-device\.runporter-demo
```

Use `Get-ScheduledTask` to inspect the exact returned names. Stop and unregister only those tasks before removal.

## Windows drafts and fixed builds

1. Use a separate test enrollment, port and service. Create `D:\Demo\a.go` with `package demo` and `func Value() int { return 1 }` on separate lines. Follow the read-only setup first. Deny the device account direct project access. Grant the file worker read-only access. A third standard builder account must have no direct access to the project, device state, signing keys or other workspaces. Keep the toolchain and local task policy administrator-owned.
2. Increment `policy.revision` on both sides. Set `scope.minSandbox` and `grant.sandbox` to `workspace`. Keep `approvalMode: "auto"` and existing denials, with no extra roots. For manual approval use `manual` and a separate approver. Compute the digest with `(Get-FileHash 'C:\Program Files\Go\pkg\tool\windows_amd64\compile.exe').Hash.ToLowerInvariant()`. Add the following `policy.commands` on both sides. Replace the digest and workspace name. Give the builder a read-only copy of the **policy object** at `C:\Policies\demo.json`.

```json
{
  "platform": "win32",
  "exec": false,
  "patchPaths": ["a.go"],
  "tasks": {
    "compile": {
      "workspace": "demo",
      "entryPaths": "inline",
      "program": "/C/Program Files/Go/pkg/tool/windows_amd64/compile.exe",
      "programSha256": "REPLACE_WITH_LOWERCASE_SHA256",
      "args": ["-o", "a.o", "a.go"],
      "cwd": ".",
      "isolation": "required",
      "network": "none",
      "outputs": [],
      "snapshot": { "inputs": ["a.go"], "maxEntries": 256, "maxMiB": 8 },
      "timeoutSeconds": 60,
      "memoryMiB": 2048
    }
  }
}
```

3. Keep `account.mode` set to `windows-readonly` with the file worker SID and pipe. Add `"builder":{"sid":"FULL_BUILDER_SID","pipe":"runporter-build-demo"}` under `account` on the device. Use the scheduled tasks in section 1. Start the file and build workers before the device. The builder needs its own noninteractive logon. Preflight rejects an interactive station or one that belongs to a different logon session.

4. Launch `runporter --profile demo mcp --allow-patch --task compile --background` separately from the read-only Skill. Read the file and version, then use `apply_patch` to replace `return 1` with `return`. Start `job_start` using the latest `draftRevision`. Poll `job_log` and `job_status`, use `task_log` for the compiler diagnostic, patch to `return 2` and rerun. Expect exit 0 and an unchanged original. Test stale versions, wrong task arguments, protected build inputs and paths outside the grant. Declare script and configuration paths in `entryPaths`. Use `inline` only for fixed arguments without an entry script.
5. By default drafts live in memory for a single connection. Every run builds a fresh snapshot from approved files and accumulated edits. No build outputs are written back. The Windows worker verifies the pipe peer, local manifest and executable hash. The build runs in an AppContainer with no network capabilities and a bounded Job Object. Restrict builder account permissions separately.

The builder loads its own policy. The device, subject, workspace, revision, policy digest, task name and command must match before the pipe carries a snapshot. The builder checks the manifest digest, input paths, exclusions and quotas. Restart that builder when the policy changes. Approval and both build journals identify the builder by its full SID.

For a native build smoke test, restart the test builder on `runporter-build-test-demo`. From the synthetic device account run `node windows/verify-build.mjs C:\Policies\demo.json runporter-build-test-demo $builderSid` with a readable test policy. Use only a disposable environment. The test checks manifest mismatch, compiler errors, repair, progress and cancellation. There is no unsandboxed fallback.

<a id="csharp"></a>

### C# and Unity scripts

Use a disposable workspace. Keep existing read-only grants, the Skill and production projects unchanged. Install matching service and device packages and republish the Windows helper. Use the scheduled task in section 1 for the **separate batch logon**. An interactive builder will fail preflight.

1. Put this file at `D:\Demo\Unit.cs` in a synthetic project. Only the file worker should have read access to the workspace among the three accounts. Use an administrator-installed .NET 8 SDK and a verified editor distribution. This example uses Unity 2022.3.12f1 and C# 9.0.

```csharp
using UnityEngine;
public sealed class Unit : MonoBehaviour
{
    private readonly Vector3 origin = new(0f, 1f, 2f);
    public bool Ready(object value) => value is not null;
}
```

2. As the installer administrator, run the following PowerShell from a protected RunPorter installation under `C:\Program Files`. Substitute the installed SDK, editor version, builder account and editor directory. Use the canonical absolute path to the directory containing `Unity.exe` and `Data` on a fixed local NTFS volume. Network shares, junctions and symbolic links are rejected.

```powershell
$dotnet = 'C:\Program Files\dotnet\dotnet.exe'
$helper = '.\windows\out\RunPorter.Windows.dll'
$builderSid = (Get-LocalUser -Name 'rp-build').SID.Value
& $dotnet $helper csharp-plan 8.0.408 unity 2022.3.12f1 `
    --unity-root 'D:\Toolchains\CustomEditor' --builder-sid $builderSid --lang-version 9.0
if ($LASTEXITCODE -ne 0) { throw 'Unity reference import failed' }
```

3. The command checks the product version of `Unity.exe` and imports four Mono 4.7.1 API references and the UnityEngine modules from `Data\Managed\UnityEngine`. It never launches the editor or imports UnityEditor, Cecil, project analyzers or source generators. Verify the distribution before import. Hashes detect later changes. The copy under `windows\out\unity-*` grants maintenance rights to SYSTEM and administrators, and read access to the selected builder. Keep that account off the source directory. Each preflight and execution verifies the imported bytes. Only disposable copies are supplied to the compiler.
4. Merge the printed JSON fields into the `compile` task above. Keep the entire `csharp` object including `langVersion`, `referenceSet` and `sha256`. Retain `args: []`, `entryPaths: "inline"`, `cwd: "."`, mandatory isolation, no network, empty outputs and resource limits. Set both `commands.patchPaths` and `tasks.compile.snapshot.inputs` to `["Unit.cs"]`. For larger projects restrict inputs to a subtree such as `["Assets/Scripts"]` and enumerate each patchable file. Increment the revision and review the same policy independently on the service, device and builder. The shared task contains neither the local editor path nor its builder SID. MCP cannot override either. Reimport and review the policy when the installation, SDK, editor or builder changes. The copy never follows source updates automatically.
5. Use the separate task MCP above. Have Codex read `Unit.cs`, add a fourth argument to `Vector3` and call `job_start` with the latest draft revision. Inspect `job_status` and `task_log`, fix the constructor to use three arguments, rebuild and read the draft. Local Codex and Windows x64 returned `CS1729` and exit 1, then exit 0 after the fix. The original file hash stayed unchanged. C# 7.3 rejected the new syntax. C# 9.0 rejected a C# 10 file-scoped namespace.

**Other configurations.** For the default Unity Hub path omit both `--unity-root` and `--builder-sid`. New Unity plans accept `7.3`, `8.0` or `9.0`. The default is 9.0 for version years starting in 2022 and 7.3 for earlier versions. Legacy grants without the field retain 7.3. For plain C# run `& $dotnet $helper csharp-plan 8.0.408 net8.0 8.0.15` with the installed reference pack version as the final argument. This mode uses C# 12. Test it with a file that has no Unity dependency.

**Scope.** By default pinned Roslyn builds selected C# sources as one temporary library. The builder generates the response file and ignores project-provided response files, analyzers, MSBuild scripts and binary references. Assembly planning and Editor tasks require separate configuration. Use `verify-build.mjs` with a task named `compile` and inputs including `Unit.cs`. Add `Scripts`, `test.rsp` and `test.dll` to test unusual filenames and rejection of non-source data. In a disposable installation, administrators can run the repository test `apps/runporter/test/windows/unity.ps1` with `-Helper $helper -Editor 'D:\Toolchains\CustomEditor' -BuilderSid $builderSid` to check import.

<a id="unity-modules"></a>

### Build an assembly graph

Prepare an isolated source copy and keep the main repository read-only. Save an owner-reviewed list of assembly definitions, references and nested exclusion boundaries in `C:\Policies\modules.json`. Here `Game` depends on `Core` and an approved external assembly called `Support`. The `Core.asmref` file adds `Extra` to `Core`. Substitute the actual files and keep each definition's adjacent `.meta`. Generate the plan from a trusted, stationary copy. Store grants outside project-writable directories.

```json
{
  "target": "Game",
  "platform": "WindowsStandalone64",
  "defines": ["UNITY_STANDALONE_WIN", "UNITY_2022_3_OR_NEWER"],
  "files": ["Core/Core.asmdef", "Extra/Core.asmref", "Game/Game.asmdef"],
  "external": { "Support": "Support.dll" }
}
```

```powershell
$modules = node windows/unity-plan.mjs 'D:\Demo' 'C:\Policies\modules.json' | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Assembly selection failed' }
$task = & $dotnet $helper csharp-plan 8.0.408 unity 2022.3.12f1 `
    --unity-root 'D:\Toolchains\CustomEditor' --builder-sid $builderSid `
    --api unity-4.8 --lang-version 9.0 --libraries 'C:\Policies\ApprovedDlls' | ConvertFrom-Json
if ($LASTEXITCODE) { throw 'Import failed' }
$task.csharp | Add-Member -NotePropertyName graph -NotePropertyValue $modules.graph
$task | Add-Member -NotePropertyName snapshot -NotePropertyValue $modules.snapshot
$task | ConvertTo-Json -Depth 16
```

- Merge the result into `compile`, replacing the old `snapshot`. Include the isolation, resource and network settings from the earlier example. Review assembly names, roots, dependencies, `unsafe`, `noEngine`, libraries and symbols in `graph.modules`. Set `patchPaths` separately. Increment the revision and update the three grants. The plan pins paths and hashes of included assembly definitions, adjacent `.meta` files and `.asmref` files. The device verifies them locally. Only scripts reach the builder. Missing, changed or newly nested definitions trigger `assembly-drift`. Regenerate and review all three grants, including when migrating older graphs.
- Choose the API by inspecting the references actually used by the project. `--api unity-4.8` selects `Data\UnityReferenceAssemblies\unity-4.8-api`. The default is `mono-4.7.1`. The `TargetFrameworkVersion` alone can be misleading. Omit `--libraries` and `external` when unused. Put only independently reviewed DLLs in that directory. The digest covers their contents. Only libraries explicitly listed per module are passed to the compiler.
- The planner resolves names, GUIDs, assembly references, platform inclusion and exclusion, define constraints and precompiled references. Package resolution, `versionDefines` and arbitrary MSBuild targets are outside its scope. Missing dependencies, cycles and incompatible platforms stop planning. Use up to 64 assemblies and 64 input roots, including dependencies. Snapshots remain limited to 8192 entries and 64 MiB. Split oversized builds or have the owner precompile and approve stable dependencies.
- The builder caches successful intermediate DLLs by grant, source content and dependency hashes. Limits are 64 entries, 64 MiB total and 16 MiB each. The final target always recompiles. Process exit clears the cache. A real module copy exercised a `CS0117` reference failure, API correction, two-file changes with `CS0029` repair, rebuilding after restart and reversing the Git changes.

**Version 12 verification**

- Local Codex applied two patches to an isolated copy of a real Windows module over a temporary MCP connection. The first fixed task reported `CS0029`. Codex inspected `task_log`, repaired the draft and obtained exit code 0. Restarting the device and file processes preserved the draft and historical logs, and the next build passed. A separate job with 4,000 warnings retained searchable diagnostics at both ends.
- Noninteractive Codex may cancel calls that require an approval dialog. The test granted session-only approval to `runporter_apply_patch` and `runporter_job_start` on the temporary MCP server. The production read-only Skill was unchanged. Configure approvals separately for ongoing use.
- Native tests used three synthetic assemblies and simulated compiler outputs to check cache invalidation. The real module test covered one target assembly. Application and reversal used an independent Git checkout. No changes were published to the source project.

<a id="unity-editor"></a>

### Separate Editor tasks (experimental)

The Editor can execute project code. Approve these tasks only for a separate test workspace. Use an administrator-protected installation under `C:\Program Files` and a dedicated standard builder. Verify that licensing works offline during noninteractive batch logon. Never copy personal licenses, profiles, tokens or signing credentials. User-writable import locations cannot serve as Editor executables.

The installer prepares a small reviewed offline template in `windows\out\EditorProject` with `Assets`, `Packages\manifest.json`, `ProjectSettings\ProjectVersion.txt`, test assemblies, offline packages and enabled build scenes as applicable. The first version line must match. Exclude `Library`, links, dotfiles and credentials. The template limit is 8192 entries and 64 MiB. Reserve `Assets/RunPorter` for isolated script input.

```powershell
$exe = 'C:\Program Files\Unity\Hub\Editor\2022.3.12f1\Editor\Unity.exe'
& $dotnet $helper editor-plan $exe 2022.3.12f1 editmode
& $dotnet $helper editor-plan $exe 2022.3.12f1 player
```

For EditMode, add `RunPorterTests.txt` in the template root. List one expected XML `test-case` full name (`fullname`, e.g. `Demo.Tests.MathTests.Add`) per UTF-8 line. The template digest includes this list. The generated project omits it. Regenerate the plan after changing the list. Pre-generate required asset metadata and package locks. Source, template and settings are read-only. Writes are limited to temporary storage, output and the project's `Library`, `Temp`, `Logs`, `obj` and `UserSettings`. Disable the task if the Editor requires modifying protected inputs.

Merge each result into its own fixed task with `snapshot.inputs` set to `["Assets/RunPorter"]`. Keep `args: []`, `outputs: []`, `network: "none"` and mandatory isolation. Only `.cs` inputs are transferred. Preflight and execution check the template and executable hashes. MCP cannot supply methods, flags or output paths. Apply a separate OS quota for temporary storage.

- `editmode` uses BatchMode and EditMode. Success requires exit code 0, an exact match to the nonempty case list, consistent totals and all cases passing. Inspect the count and XML digest in `editorReport`. This field is separate from stdout. The XML remains project-generated.
- `player` targets Windows x64. The builder verifies x64 PE types, output scope and `Game_Data/globalgamemanagers`. It checks cancellation and timeout again after sandbox cleanup before publishing. Read the ZIP name and digest from `editorReport`. The ZIP is stored under its private `%USERPROFILE%\.rp-player-exports`. The spool limit is 1 GiB, with 512 MiB reserved per job and a 500 MiB input cap. The local owner checks the reported ZIP hash before manual handoff. Treat outputs as untrusted code.
- Missing or invalid results return 126. Confirmed timeout cleanup returns 124. The protected Editor timed out because the isolated builder lacked a usable license. Synthetic tests cover reports, ZIP validation and rejection of malformed results. A real passing EditMode run and Player build remain unverified.

<a id="recovery"></a>

### Encrypted recovery and multi-file review

For an isolated Windows workspace, set `"recovery": true` in `commands` and separately enable `"diskLogs": true` in each applicable fixed task. Update all three grants. Both options default off. User-scoped DPAPI protects the key. The device encrypts drafts and logs in a pinned `recovery.sqlite` bound to the policy, physical root and worker identities. In-memory drafts and checkpoints expire 24 hours after the latest save. Reconnecting or restarting preserves that deadline. All assemblies share the task log rings, including cache and build markers. Logs retain the last 8 MiB per stream per task, up to 16 records and 32 MiB total for up to 24 hours. Older records are evicted first. Recovery must respect authorization and base-file conflicts.

After reconnection use the original `jobId` with `job-status`. The server keeps up to 128 mappings for 24 hours. `recovered: true` indicates historical status. Use the returned `logId` with `task-log` to filter archived logs. Historical jobs cannot be cancelled. Check receipts when results are unknown. Jobs never replay automatically.

```powershell
node bin/runporter draft-status demo
node bin/runporter draft-export demo --draft-revision $revision --output "$env:RUNPORTER_HOME\changes.patch"
```

Omit the path to export the full revision. Limits are 32 files, 48 MiB of diffs and 32 MiB of original files during review. The developer verifies the transfer digest and runs `review-patch` as shown below. Inspect the entire diff in a clean, independent Git copy before a single confirmation. The index is locked and published once. The Windows helper holds exclusive write access to all target files. Rollback only restores files still matching this operation’s writes. On `check-review-pending`, stop and compare the checkout and index against the commit and hashes in `.git/runporter-review.pending`. Preserve unrelated edits and remove the marker only after verifying recovery. Physical files change sequentially, so a power failure can interrupt the operation. Avoid concurrent editing. Use `--reverse` with the same patch to undo the group.

**Other native tasks.** Go, single-file MSVC compilation, Node scripts and offline `dotnet build` without external dependencies have passed. For Node scripts use owner-reviewed fixed arguments `--preserve-symlinks-main --preserve-symlinks` and list the script in `entryPaths`. Full project builds can execute project-defined steps and require a separate reviewed task. Keep user credentials, interactive desktops and networking out of the builder. Timeouts return 124 with bounded logs after the process tree has stopped.

## Jobs, logs and handoff

```sh
runporter --profile demo job-start desk demo compile "$DRAFT_REVISION"
runporter --profile demo job-status desk demo compile "$JOB_ID"
runporter --profile demo job-log desk demo compile "$JOB_ID"
runporter --profile demo job-cancel desk demo compile "$JOB_ID"
runporter --profile demo task-log desk demo compile "$LOG_ID" --tail 50
```

After `job-cancel`, poll `job-status`. The state `cancelling` means the request is pending. Windows confirms `cancelled` after the job has no active processes, its streams have drained and AppContainer cleanup has succeeded. Missing confirmation leaves the state `unknown`. Check the request ID against the journal before retrying.

Omit the revision for an unedited workspace. Background execution accepts only fixed tasks without writeback. Poll `job-log` for up to 4 KiB per stream. Use `jobId` during execution and `logId` for final logs. Each caller endpoint admits at most two outstanding requests and retains up to 16 jobs for ten minutes after completion. Individual workers can report busy earlier. By default IDs expire on reconnect, revocation or service restart. Jobs are never automatically replayed.

Fixed task ceilings are 3600 seconds, 8192 MiB of memory and snapshots of up to 8192 entries or 64 MiB. Aggregate snapshot reservations remain 64 MiB. Windows retains a 256 KiB tail per stream and stops at 16 MiB per stream. Windows accepts `diskLogs` with the recovery grant above. Provide an OS-level quota for temporary output created by tools.

As the device owner use `draft-status demo`, `draft-diff demo a.go`, `draft-restore demo a.go --draft-revision UUID` or `draft-export demo a.go --draft-revision UUID --output C:\Users\rp-device\.runporter-demo\fix.patch`. Export creates a new file only in the protected device home. Hand the change set, independently checked digest and reviewed credential-free device configuration to the developer through a trusted channel. In a separate, clean, trusted Git clone with a regular `.git` directory, review the branch, commit, hashes and complete diff before confirming. Application stages the change. Append `--reverse` to undo it immediately. Remote callers cannot trigger publication. Specify a path to export a single file. Check the device, workspace, policy revision, policy digest and draft UUID in the header. Re-export older patches. The current file must match the indexed bytes. A temporary Git index verifies the mode and candidate bytes. If publishing the index fails, the tool attempts to restore all affected files. After power loss or disk failure, check both the working tree and index manually. For Git outside the default directory the local reviewer can supply a trusted absolute path with `--git D:\Tools\Git\cmd\git.exe`.

```powershell
node bin/runporter review-patch C:\Review\device.json demo D:\ReviewCopy C:\Review\fix.patch $sha
```

## Devices and connections

- `runporter fleet` probes the caller's registered profiles and shows connection state, versions, generation, sandbox and configured capabilities. Every operation is independently authorized. System details require `views.info`. Switch with `runporter profile use demo` or `--profile demo`.
- Configure top-level `workspaces` on both sides. Each additional entry contains `{policy,access}` on the service and `{policy,account}` on the device. Up to 16 slots share a device ID, revision and platform. Use distinct workspace names, non-overlapping physical roots, request socket directories, worker SIDs, builder SIDs and pipe names. Register each profile separately. Aliases only select an endpoint.
- Loopback remains the default. Existing SSH forwarding and Tailscale continue to work. For direct WSS, explicitly set `"publicListen":"192.0.2.10","port":19445` on the service, replacing the example IP with a real local interface address. Set `"service":{"public":true,"url":"wss://build.example.org:19445/ws","fingerprint":"CERTIFICATE_SHA256","network":{"mode":"direct"}}` on the device. Verify DNS, ingress restrictions, the certificate fingerprint and reachability. Only WSS listens externally. Request, approval and management sockets remain local. Public Internet deployment has not been tested. Direct connections outside a literal loopback IP require `public` and a certificate pin, including hostnames. A mandatory POSIX proxy also requires a pin. Keep `network.mode=proxy` and omit `public` for that route. Increment the revision when changing the external endpoint, proxy or pin. Pending connections count from TCP acceptance, with four per address and 64 overall. TLS and HTTP upgrade share a ten-second deadline followed by five seconds for authentication.
- Register a fixed HTTPS GET on both sides in `policy.views.services`, for example `[{"name":"health","project":".","port":8080,"route":"/health","fingerprint":"REPLACE_WITH_CERTIFICATE_SHA256"}]`. Independently verify the certificate SHA-256 as 64 hex digits or colon-separated bytes. Dedicate a port and certificate to each project. Keep the key on the development service. Multiple routes may share the same project, port and pin together. Use `runporter preview desk demo . health`. The device connects only to `127.0.0.1` and verifies the pin on the same TLS socket before sending the request. Plain HTTP, mismatched pins, redirects, credentials and custom headers are rejected. The limit is 5 seconds and 24,000 bytes. Register only read-only routes without sensitive data or side effects.

## Remote assistance

- `runporter fetch desk demo artifacts/build.zip /absolute/new.zip [SHA256]` checks `stat`, `download` and `read`, then downloads files up to 8 GiB in 64 KiB chunks. Use a trusted caller-owned destination directory. Repeat the same command after disconnection. The CLI verifies the partial file and source version and never overwrites the destination. Abrupt termination or power loss may leave an unusable partial file. Publish artifacts in an approved directory first. Upload grants and limits are unchanged.
- `runporter watch desk demo src/main.go 3` polls approved metadata every three seconds and reports the initial version and changes. Stop with Ctrl+C. Missing files, grant changes and disconnects stop polling.
- Add `--metadata` after `--root PATH` and before the file list in the [baseline export](../README.en.md#git-baseline). Review branch names, commit subjects, staged and untracked paths before binding. `git_branch`, `git_history` (32 commits for selected files) and paginated `git_changes` (up to 2048 approved entries) describe an owner-exported snapshot with a timestamp. Re-export to refresh. Only `git_status` and `git_diff` compare selected live files. No remote access to `.git` is granted. Status entries require directory listing, read and stat access through the path hierarchy. Re-export and rebind after a policy change.
- On macOS and Linux add `policy.views.presenter` on both sides, for example `{"uid":502,"socket":"/private/var/rp-view/view.sock","project":"src"}`. Use a desktop UID distinct from the broker. The desktop user owns the directory and permits traversal by the broker without write access. Same-UID worktree mode is excluded. The logged-in desktop owner runs `runporter present-screen /private/var/rp-view/view.sock 501 DEVICE_UUID demo src`, where 501 is the broker UID. Select `src` with `mcp --skill demo --desktop`, then explicitly request `screenshot`. Type a random code locally to capture, close the preview and enter a second code to share exactly once. The prompt expires in 90 seconds. macOS uses screen recording permission, the main display and Quick Look. Linux requires GNOME Screenshot and ImageMagick for manual region selection. Failure cancels sharing. Positive graphical desktop testing is pending.
