# RunPorter

[简体中文](README.md) · English · [RunPorter v2 (Recommended)](#runporter-v2-recommended--lightweight) · [Quick start](#quick-start) · [Platform support](#platform-support) · [Connect via MCP](#connect-via-mcp) · [Codex Skill](#codex-skill) · [SSH development](#ssh-development) · [Switch projects](#switch-projects) · [Security](#security)

**Give your CLI, CI jobs and AI assistants access to selected projects across devices. Build and test with the tools already installed on each device.**

## RunPorter v2 (Recommended · Lightweight)

For personal or small-team remote development across trusted machines (for example, Mac / VPS ↔ Windows dev box) using Codex, Antigravity, or Claude Code, **start with [`apps/runporter-v2/`](apps/runporter-v2/)**. It follows the original [CC Desk Tunnel](docs/ccdt.en.md) design: single-account, outbound WSS, zero C# native helpers, and live-verified Mac ↔ Windows end to end.

```text
Codex / Antigravity / Claude Code / CLI
  → local HTTP API (127.0.0.1:19451)
  → RunPorter v2 server
  ← certificate-pinned WSS (19450)
  ← Windows / macOS / Linux device (outbound dial, no port forwarding)
```

### How v2 compares to v1 (`apps/runporter/`)

| Aspect | RunPorter v2 (Recommended, `apps/runporter-v2/`) | RunPorter v1 (Strict multi-account, `apps/runporter/`) |
| --- | --- | --- |
| Runtime | **Node ≥ 20** + pure JS deps (`ws` / `zod` / `diff`), zero native build | Node 24 + Windows C# native helper (`RunPorter.Windows.dll`) |
| Accounts | **Single-account out of the box**, unzip & run | Requires multiple isolated OS UIDs / SIDs and named pipes |
| MCP concurrency | Stateless HTTP bridge, **multiple agents & CLI run concurrently** | Single-connection exclusive broker lock (SSH dev mode) |
| Tools | 13 tools: `devices`, `list`, `stat`, `read`, `search`, `write`, `patch`, `delete`, `exec`, `job_start`/`status`/`log`/`cancel` | Mostly read-only search, isolated drafts, and pre-registered tasks |
| Permissions | 2D policy: `sandbox` (`off` / `workspace` / `read-only`) × `approvalMode` (`bypass` / `auto` / `manual`); default `off + bypass` still enforces **config-dir protection, critical-path deletion guard, `denyPaths`/`denyCommands`, and dual JSONL audit logs** | Strict sandbox + revision lock + two-sided approvals |
| Remote updates | **Auto-update on connect & `runporter update <device>` push** (SHA-256 check, staged `--help` smoke test, auto-rollback on crash) | Local candidate package + interactive admin switch |

### 3-step quick start

See **[RunPorter v2 Quickstart](apps/runporter-v2/docs/QUICKSTART.md)** (Chinese) for full details.

```sh
# 1. On Mac / VPS: build the portable bundle, initialize, and start the server
npm run package:runporter-v2
node dist/runporter-v2/bin/runporter.js server init --host <YOUR_SERVER_IP> --port 19450 --api-port 19451
node dist/runporter-v2/bin/runporter.js device add win --alias windows,dev
node dist/runporter-v2/bin/runporter.js server start
```

```powershell
# 2. Unzip dist/runporter-v2.zip on Windows (no npm install), run the printed join command, and go online
node bin/runporter.js device join --url wss://<YOUR_SERVER_IP>:19450/ws --fingerprint <FINGERPRINT> --token <TOKEN> --name win --workspace project=D:\Work\MyProject --sandbox off --approval bypass
node bin/runporter.js online
```

```sh
# 3. Verify from Mac / VPS and push future updates anytime
node dist/runporter-v2/bin/runporter.js devices
node dist/runporter-v2/bin/runporter.js exec win -- "whoami; Get-Location"
node dist/runporter-v2/bin/runporter.js update win
```

MCP configuration (supports multiple concurrent hosts):

```toml
# Codex (~/.codex/config.toml)
[mcp_servers.runporter_v2]
command = "node"
args = ["/path/to/runporter-v2/bin/runporter.js", "mcp"]
```

```json
// Antigravity / Claude Code (standard stdio MCP)
{
  "mcpServers": {
    "runporter-v2": {
      "command": "node",
      "args": ["/path/to/runporter-v2/bin/runporter.js", "mcp"]
    }
  }
}
```

---

## RunPorter v1 (Strict multi-account restricted mode, `apps/runporter/`)

> Kept below for deployments that require strict multi-account OS isolation, read-only NTFS workers, or pre-registered fixed tasks.

Use RunPorter to search a workstation’s source tree from your laptop or have CI run tests on a build machine with the right SDK. For each workspace, the device owner chooses which files callers can read, which tasks they can run and which actions need approval.

| Goal | How it works |
| --- | --- |
| Explore a remote codebase | [Search with context](docs/runporter-workspaces.md#按行读取与搜索), read a range of lines or fetch several files at once. |
| Build and test in a specific environment | Register a task and run it by name. Use [`task-log`](docs/runporter-workspaces.md#构建快照和任务日志) to filter errors or read the last few lines. |
| Let an AI assistant try a fix | Allow [draft patches](docs/runporter-workspaces.md#隔离补丁) to selected files. Rebuild from the draft, then [review and apply](docs/runporter-workspaces.md#本地审阅与交付) the changes on the device. |
| Transfer files from a script | Authorize [CLI downloads, uploads or updates](docs/runporter-files.md) separately. Check the original file’s digest before writing. |
| Query existing experiments or troubleshoot across directories | [Setup guide in Chinese](docs/runporter-diagnostics.md) covers published results and temporary SSH access. |
| Use Git and compilers on a development machine | [SSH development](#ssh-development) uses a separate account and tasks for a disposable checkout. |

## How restricted mode works

```text
Terminal / CI / MCP host → local socket → RunPorter service ← encrypted connection ← device → workspace
```

The **caller** sends a request through the CLI or MCP. The **service** checks the caller’s account, device and workspace. The **device** initiates the connection and checks each operation against its own policy. The CLI and MCP processes use a local socket on the service host, which can be a personal computer, workstation or cloud instance. The standalone package requires no desktop app or model SDK.

## Quick start

Install Node.js 24 and npm, then run these commands from the repository root. The local test starts a temporary MCP client and checks the default tools and permission limits. It requires no enrolled device or model account.

```sh
npm ci --ignore-scripts
node apps/runporter/bin/runporter.ts --help
node --test apps/runporter/test/mcp.test.ts
```

For SSH only, skip to [SSH development](#ssh-development). For a restricted workspace, follow these steps.

1. Run `npm run package:runporter` on Linux or macOS. Use the archive and checksum in `dist/` to install the same version at both ends.
2. Choose a guide below, assign accounts, enroll the device and review the policy on both sides. See [installation and enrollment](docs/runporter-headless.md) for the common steps.
3. Start `runporter serve`, set up trusted forwarding, then start the device worker and `runporter online`. Check that the device reaches `verified`.

### Platform support

| Platform | Roles | Device capabilities | Setup guides |
| --- | --- | --- | --- |
| Linux x86_64 | Service, CLI / MCP, device | File reads and writes, draft patches, builds and tests | [Separate accounts](docs/runporter-headless.md#登记与启动) · [Task isolation](docs/runporter-linux.md) |
| macOS arm64 | Service, CLI / MCP, device | File reads and writes, draft patches, builds and tests | [Build and fix walkthrough](docs/runporter-build-guide.en.md) · [Task isolation](docs/runporter-macos.md) |
| Windows x64 | Native device, read-only by default | Independent NTFS workspaces, optional drafts, experimental fixed builds and [approved window sharing](docs/runporter-views.en.md) | [Linux service](docs/runporter-windows.md) · [macOS service](docs/runporter-mac-windows.md) |

The Windows file worker stays read-only. A separate standard account runs isolated builds. Go, MSVC, Node, offline .NET 8 and [Unity C# script compilation](docs/runporter-workflows.en.md#csharp) have been tested. With Unity 2022.3.12f1 references and C# 9.0, Codex edited a copy of a real module, diagnosed a compiler error and delivered two reviewed changes. Other platforms can use the CLI or MCP on a service host through a trusted remote session.

### Unity projects on Windows

1. The owner selects assembly definitions, assembly references, platform symbols and approved DLLs in the [module plan](docs/runporter-workflows.en.md#unity-modules). Pinned Roslyn builds dependencies in order and reuses unchanged intermediate assemblies.
2. Enable [encrypted recovery and change sets](docs/runporter-workflows.en.md#recovery) to retain drafts and logs across connections. Codex can patch only authorized files. Developers review and reverse a group of changes in a separate Git copy.
3. [EditMode tests and Windows Player builds](docs/runporter-workflows.en.md#unity-editor) are separate experimental tasks. They require a protected Editor, offline template and a license available to the builder. Timeout cleanup after licensing failure has been tested. Passing real tests and producing a Player still need validation.

## Background jobs and devices

The [operations guide](docs/runporter-workflows.en.md) covers installation, upgrades, rollback, startup, multiple workspaces, direct connections and local handoff. This branch uses file capability version 12. Upgrade the device and service together. Keep existing read-only grants to preserve access.

| Goal | Entry point |
| --- | --- |
| List devices, versions and capabilities | `runporter fleet`, then select a project with `--profile` |
| Run a fixed background task | `mcp --task compile --background` exposes `job_start`, `job_status`, `job_log` and `job_cancel`. Editing separately requires `--allow-patch` |
| Download artifacts and watch changes | Use CLI `fetch` for resumable downloads and `watch` to poll a file version |
| Inspect a development service | `preview` requires a registered local HTTPS route and a pinned certificate |

## Use the CLI

As the caller, save the request endpoint as `app` once. Substitute your service account and socket path.

```sh
runporter profile add app "$(id -u rp-service)" /run/runporter/app/request.sock
runporter --profile app devices
```

The examples below assume a device alias of `dev` and a workspace named `demo`. Use the names returned above and paths within your project.

```sh
runporter --profile app list dev demo .
runporter --profile app search dev demo src 'timeout' --context 2
runporter --profile app read dev demo src/main.c --offset 20 --limit 10
```

The last command reads lines 21 through 30. If the project has a registered `build` task and log archiving enabled, replace `LOG_ID` with the `logId` from the task receipt to find errors without rebuilding.

```sh
runporter --profile app run dev demo build --tail 20
runporter --profile app task-log dev demo build LOG_ID --filter 'error:' --tail 5
```

## Connect via MCP

Configure any stdio MCP host to launch `runporter --profile app mcp`. The six default tools are read-only. They discover the device, list directories, inspect metadata, read line ranges, search with context and read files in batches.

For example, add this entry to the caller’s [Codex](docs/runporter-build-guide.en.md#connect-codex) `config.toml`. Adjust the installation path and profile name.

```toml
[mcp_servers.runporter]
command = "/opt/runporter/bin/runporter"
args = ["--profile", "app", "mcp"]
```

Append `--task build` to expose one registered task or `--allow-patch` to enable draft patches. Both ends must authorize these operations. MCP exposes no general shell, whole-file overwrite or delete tools.

## Codex Skill

The standalone archive includes [`$runporter`](apps/runporter/skills/runporter/SKILL.md). Configure each permitted profile as the Codex user. This example assumes the `app` workspace contains `src` and `docs`.

```sh
runporter skill install
runporter skill bind app --alias 工作机 --alias office --root src --project 文档=docs
```

The installer uses `$CODEX_HOME/skills/runporter`, defaulting to `~/.codex/skills/runporter`. It refuses to overwrite an existing directory. Move the old Skill outside the discovery paths and preserve local changes before upgrading.

Replace the basic MCP example above in Codex `config.toml` with one trusted server named `runporter`. Remove duplicate endpoints for the same grant. List the allowed profiles explicitly after `--skill`. Keep other tools with direct access to those workspaces out of the same session.

```toml
[mcp_servers.runporter]
command = "/opt/runporter/bin/runporter"
args = ["mcp", "--skill", "app"]
tool_timeout_sec = 110
```

Upgrade the caller, service and device together. Each request checks the device, workspace, policy revision, policy digest and connection generation. If you see `upgrade-peers`, upgrade and reselect. Listing devices, switching projects or submitting an invalid selection invalidates the previous choice and cancels pending previews.

Start a new Codex session and try these prompts.

```text
$runporter devices
$runporter 工作机 Find *.cs in the project, excluding Library and Temp
$runporter office 文档 Show two levels of the directory tree
$runporter app Show the last 20 lines containing error in logs/build.log
$runporter 工作机 Preview images/icon.png
```

### Develop on a paired device

Keep your existing pairing, profiles, aliases and project mappings. After updating RunPorter and the Skill, append `--paired-dev` to the existing `runporter` entry and start a new session. No SSH development account, UID or `broker.sock` is needed.

```toml
args = ["mcp", "--skill", "app", "--paired-dev"]
```

Check the existing deployment with `runporter --profile app doctor --codex`. A verified connection proves pairing. The flag exposes existing grants only. For a read-only Windows workspace follow the [owner setup guide](docs/runporter-paired-dev.md) to confirm the same plan once on Windows and once on the Mac management account. The default plan grants a compiler probe only. Include business tasks at setup to reuse automatic grants. Prompted tasks still need review each time.

If Windows still runs an older installation, [preview the upgrade on both hosts](docs/runporter-paired-dev.md#旧程序仍在运行时) with `upgrade-paired --plan`. A successful program switch preserves read-only access. Use `enable-dev --plan` to check for broad group permissions before granting build access.

This applies to all listed profiles. If using `enabled_tools`, include the tools you need from `runporter_doctor`, `runporter_apply_patch`, `runporter_run`, `runporter_task_log` and `runporter_self_test`. Try `$runporter 工作机 Show available development permissions and tasks`. After selection, `development` reports patch support, available tasks and any reason tasks are unavailable.

- Both peers must grant [isolated patches](docs/runporter-workspaces.md#隔离补丁). Edits are limited to files in `patchPaths` inside the selected project. The owner reviews and applies the shared draft.
- Tasks and logs can span the workspace, so they require an authorized selection at root `.`. The `src` example above still permits approved draft edits. For `upgrade-service`, update and restart the service. Only tasks registered on both peers can run, subject to existing approvals.
- With a workspace root binding, permission to patch `src/main.c` and registered tasks named `build` and `test`, try `$runporter 工作机 Fix the compiler error in src/main.c, run build and test on the draft and show the results`.

### Read-only tools

| Purpose | MCP tools and limits |
| --- | --- |
| Selection and reads | `runporter_devices`, `list`, `stat`, `read`, `search` and `batch_read`. All names here use the `runporter_` prefix. |
| Names and directories | `find` accepts `*` and `?`. `tree` defaults to two levels. `depth` is at most 16 and `exclude` matches names. Repeat the same options with the single-use `cursor` to continue. The worker still limits each directory to 1,024 entries. |
| Log tail | `tail` scans up to 256 KiB from EOF, applies a literal `filter` and returns the last `lines` matches, default 50, maximum 1,000. `partialScan` indicates a bounded suffix. |
| Images | `image` reads non-interlaced PNG and JPEG files up to 1 MiB and 8 megapixels. The device decodes the file in a disposable process using WebAssembly without host access. Only the JPEG thumbnail (at most 44,000 bytes) travels through the tunnel for this tool. Each MCP response still fits in 64 KiB. |
| Device information | `info` shares connection facts by default. Set `policy.views` to `{"info":true}` on both peers and increment the policy revision to report OS, architecture, Node version, memory and available disk figures. |
| Experiments | `runporter_results` lists local producer summaries for the selected project. Supply `id` to read metrics. Queries never launch or repeat a job. |
| Git | `git_status` and `git_diff` compare selected live files to an owner-reviewed commit baseline. Remote requests cannot inspect the index, invoke hooks or open `.git`. |
| Git snapshots | Optional `--metadata` exports branch, selected commit history and authorized changes for `git_branch`, `git_history` and `git_changes`. Results describe the time of export. |
| macOS and Linux desktops | `present-screen` requires separate local capture and sharing consent. See [remote assistance](docs/runporter-workflows.en.md#remote-assistance). |
| Windows desktop | `windows`, `window_capture` and `screenshot` require [additional sharing permissions](docs/runporter-views.en.md). |

For desktop diagnostics, `runporter_info.desktop` reports `caller-disabled` when `--desktop` is absent or `workspace-disabled` when sharing is unavailable. A configured workspace still requires a project check and local preview for each capture.

### Git baseline

The owner exports explicitly approved HEAD files from a trusted repository root. Supply absolute paths to the installed helper and Git. Write to a private directory outside the project, review the output and transfer it securely to the caller.

```sh
umask 077
node /opt/runporter/bin/git-base.js /usr/bin/git --policy "$HOME/policy.json" --root src main.c util.c > "$HOME/reviewed-base.json"
runporter skill bind-base app --alias 工作机 --root src --project 文档=docs < "$HOME/reviewed-base.json"
```

Here the repository root maps to `src` in the workspace. The owner supplies `policy.json` containing only the device’s active `policy` object. Keep the full device configuration, pairing credentials and keys private. Export checks the physical repository path and each file’s `stat` and `read` grants. Bind while the device is online. Re-export and rebind after a device, workspace, repository path or policy change. The checksum checks integrity. Verify provenance through a trusted channel. For legacy baselines, run `unbind` before binding again.

The baseline contains source text. It accepts up to 16 UTF-8 files, 128 KiB each and 512 KiB total. Live file permissions still apply. Line-ending-only changes are reported separately. Re-export after changing commits. Plain `bind` or `unbind` removes the stored baseline. Revocation cannot erase copies already shared with a caller.

## SSH development

For previously published experiments, run `runporter --profile win results --project 全部` on the existing read-only pairing. For temporary access to non-Git trees, the owner reviews `dev-host <policy> --plan` and opens a timed session with `--diagnose 30`. Use `runporter_dev_inspect` with a status query first. Type `revoke` on the host to end access. See the [examples](docs/runporter-diagnostics.md).

Run approved Git, build and test operations in a **separate development checkout**. Keep production read-only projects on `runporter`. Keep `runporter_dev`, its accounts, maintenance sessions and administrative privileges out of read-only sessions.

```text
Codex → local Unix socket → dedicated key broker → SSH subsystem runporter-dev-v1 → approved tasks and Git checkout
```

**Pair again when upgrading.** The old `--ssh-dev lab` syntax, free-form `command`, general stdin and ordinary SSH shell endpoint have been removed. Stop the old processes, revoke the old login key and terminate existing sessions. Use a new private home and key. Keep the new public key out of system SSH authorized_keys. Install the same [standalone package](docs/runporter-headless.md) on both sides. On Windows build the helper using the [native setup guide](docs/runporter-windows.md).

### 1. Separate identities and generate a login key

- On macOS or Linux run Codex (example UID 501) and the broker (example UID 502) under different non-root accounts. Check each UID with `id -u`. Have an administrator create a broker-owned socket directory such as `/var/run/rp-dev` with mode `0711`. Codex must be unable to modify the installation, switch to the broker account or use administrative SSH connections.
- As the **broker account**, set `export RUNPORTER_HOME="$HOME/.runporter-dev"` and run `runporter dev init lab`. Its private directory uses mode `0700` and the persistent login key uses `0600`. Give only the returned `publicKey` to the device owner. Retrieve it again with `runporter dev public lab`.
- Use a dedicated standard device account and disposable independent Git repositories. Verify that the account cannot access production projects, other users’ directories or signing credentials. Use separate accounts and environments for different trust levels. Builds and tests can execute project code. Use an isolated VM or equivalent OS controls. SSH tasks do not inherit the restricted tunnel’s sandbox, approvals, logs or snapshots.

### 2. Register device tasks

Have an administrator place a read-only `dev-host.json` outside the checkout. This example assumes two clean repositories with committed HEADs and a trusted ignore list for .NET outputs. Substitute the real SID, canonical absolute paths and login public key. On Windows the policy file and directory must be administrator-controlled. The development account only needs read access. Check its standard account status with `windows-doctor`. Keep executables outside all checkouts.

```json
{
  "loginKey": "ssh-ed25519 REPLACE_WITH_BROKER_PUBLIC_KEY",
  "listen": "127.0.0.1",
  "port": 40222,
  "account": "S-1-5-21-111-222-333-1001",
  "projects": [
    {
      "name": "计算器",
      "root": "D:\\Lab\\Calc",
      "git": "C:\\Program Files\\Git\\cmd\\git.exe",
      "instructions": "Read Program.cs, build, fix, rebuild, run tests and review the complete diff.",
      "tasks": [
        {"name":"read","action":"read","path":"Program.cs"},
        {"name":"patch","action":"patch","path":"Program.cs"},
        {"name":"build","action":"run","program":"C:\\Program Files\\dotnet\\dotnet.exe","args":["build","--nologo"],"timeout":120},
        {"name":"test","action":"run","program":"C:\\Program Files\\dotnet\\dotnet.exe","args":["run","--no-build"]},
        {"name":"diff","action":"diff"}
      ]
    },
    {
      "name": "工具",
      "root": "D:\\Lab\\Tools",
      "git": "C:\\Program Files\\Git\\cmd\\git.exe",
      "tasks": [{"name":"status","action":"diff"}]
    }
  ]
}
```

Run from the installation directory as the Windows development account.

```powershell
$env:RUNPORTER_HOME = Join-Path $env:USERPROFILE '.runporter-dev'
node bin/runporter windows-doctor
node bin/runporter dev-host 'C:\Program Files\RunPorterDev\dev-host.json'
```

For Linux and macOS set `account` to the device account’s numeric UID and use absolute physical paths to Git and executables. Set `RUNPORTER_HOME` under the dedicated account and run `runporter dev-host /etc/runporter/dev-host.json`. The policy file and its directory must be root-owned without group or other write access.

The endpoint binds to loopback by default. For remote access specify a LAN or private IPv4 address in `listen` or use an independently managed trusted loopback forward. No system SSH changes are needed. Only the dedicated subsystem is accepted. Ordinary commands, shells, PTYs, other subsystems and SSH forwarding are denied. Verify the host public key printed at startup through a trusted channel. Windows uses current-user DPAPI for the host private key.

### 3. Pair and start the broker

As the broker account, copy the reviewed device manifest to `reviewed.json`. Keep `account` and `projects` identical. Remove `loginKey` and `listen`. Add `"host":"127.0.0.1"`, `"hostKey":"ssh-ed25519 VERIFIED_HOST_KEY_BASE64"` and `"aliases":["测试机","lab-win"]`. Use the actual address and port reachable from the broker. The host key is distinct from the login key.

```sh
runporter dev pair lab < reviewed.json
runporter dev list
runporter dev serve 501 /var/run/rp-dev/broker.sock lab
```

Pairing requires an online device. The broker verifies the host key, account, tasks and physical checkout identities and pins Git HEAD. For several devices use a list such as `lab,other`. Alias collisions, duplicate or nested roots, links and replaced workspaces are rejected. Selection is scoped to the broker’s configured profiles.

### 4. Verify with the CLI or Codex

Run as the **Codex account**. Set `VERSION` to the `version` returned by read. A patch takes only UTF-8 `@@` hunks with a trailing newline and a 32 KiB limit. Omit paths and file headers. The task pins the target.

```sh
runporter dev doctor 502 /var/run/rp-dev/broker.sock 测试机 计算器
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 计算器 read
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 计算器 patch --stdin "$VERSION" < change.hunk
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 计算器 build
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 计算器 test
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 计算器 diff
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 工具 status
```

The broker serves one client at a time. Finish the CLI checks before opening Codex. Install the updated Skill and register this entry in a separate development session.

```toml
[mcp_servers.runporter_dev]
command = "/opt/runporter/bin/runporter"
args = ["mcp", "--ssh-dev", "502", "/var/run/rp-dev/broker.sock"]
tool_timeout_sec = 160
```

```text
$runporter SSH development list devices
$runporter SSH development lab-win 计算器 build, fix the error, run tests and review all changes
$runporter SSH development lab-win 工具 check Git status
```

- Empty `runporter_dev_projects` arguments only list devices. Supply both device and project to select. Switching or five minutes of inactivity invalidates the old selection. Switching during a task is refused. `runporter_dev_doctor` checks the checkout and tools. `runporter_dev_run` takes only registered tasks. Executables use fixed argument arrays and a separate working directory without shell interpolation.
- Windows tasks inherit only allowlisted environment variables. Verify the .NET SDK and NuGet restore under the dedicated account. For an initial offline build, use a project without external packages and set `<packageSources><clear /></packageSources>` in a protected `NuGet.Config`. Keep personal NuGet credentials out of this account.
- Every `patch` requires a matching `read` and a project-wide `diff`. Only tracked, regular non-executable text files can be edited. Common build entry points and files named in task arguments are protected. Unexpected changes, staged edits, new non-ignored files or deletions produce `dev-review-required`. The owner must inspect them locally. Never report a clean diff after a refusal. Git-ignored files and paths outside the checkout are outside the report. Task output retains bounded tails. Check `exitCode`, `stderr` and `truncated`.
- Tasks default to 120 seconds with a maximum of 900. A remote process can survive disconnect, timeout or revocation. Unknown outcomes leave `dev-pending.json` and block further work across restarts. The owner must stop the affected services and verify processes, the entire Git status and artifacts. Only then use `runporter dev resolve` on the broker or `runporter dev-host --resolve` on the device where a marker exists. Restart the services without replaying writes.
- Investigate changes to policy, tools or HEAD. Restart the endpoint, run `runporter dev update lab < reviewed.json` and restart the broker. A different host or account needs fresh pairing. To revoke, stop the endpoint and broker, remove the device grant, run `runporter dev remove lab` to delete broker settings and the private key, then remove the Codex entry.

## Switch projects

`runporter profile list` shows local bindings. `runporter profile use app` changes the CLI default. `--profile` selects one invocation. You can also [select by local directory](docs/runporter-workspaces.md#按项目选择入口).

- **One workspace**. Each binding requires an explicit `--root` for the default directory. Each `--project NAME=PATH` starts at the workspace root. Chinese and English names are supported. `bind` replaces the entire mapping. Choose `.` only when the entire workspace is intended.
- **Multiple workspaces**. For another authorized profile run `runporter skill bind api --root src`, change the arguments to `["mcp", "--skill", "app,api"]` and open a new session. Switch with `$runporter api List files` and `$runporter app Search for timeout` without changing the CLI default.
- **Selection lifetime**. `devices({})` lists endpoints only. Select a single verified match with `{"target":"工作机","project":"文档"}`. Send its `selection` and workspace-relative paths including `root` on file calls. Reselect after discovery, project changes, five minutes, reconnection or configuration changes. Ambiguity, unavailable endpoints and missing or removed mappings prevent selection. There is no fallback to the workspace root.
- **Isolation**. Every operation rechecks private settings in the caller’s `RUNPORTER_HOME` (default `~/.runporter`). `runporter skill unbind app` clears the mapping. Also update the startup list when removing an endpoint permanently. A recreated profile needs a fresh binding and MCP restart. The `--skill` entry excludes tasks and patches unless you [enable paired development](#develop-on-a-paired-device). Separate accounts and grants on both peers enforce isolation between projects. Aliases cannot revoke other clients’ existing permissions.

## Security

- **Start with synthetic data.** This version is for controlled environments. The service defaults to loopback. Use trusted forwarding or explicitly opt in to direct, certificate-pinned WSS. Give callers only the request endpoint. Keep approvals, administration and device credentials separate. See [account isolation](docs/runporter-access.md) and the [permission matrix](docs/runporter-permissions.md).
- **Limit access to sensitive data.** A host may send file contents and task output to a model provider. MCP caps each response at 64 KiB. Repeated requests can still retrieve an entire authorized file.
- **Save drafts before disconnecting.** Sessions sharing an endpoint share the in-memory draft. By default, disconnecting, going offline or reloading permissions discards it. The device owner should review or export changes first. Check local retention when using [encrypted recovery](docs/runporter-workflows.en.md#recovery). SSH edits persist directly in the development copy. If a device is lost, [revoke its enrollment](docs/runporter-headless.md#调用降权与撤销).

## Origins and license

RunPorter builds on [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) and uses the independent `runporter/1` protocol. See the [CC Desk Tunnel guide](docs/ccdt.en.md) for the original client and deployment instructions.

[v2 source](apps/runporter-v2/) · [v2 quickstart](apps/runporter-v2/docs/QUICKSTART.md) · [v1 source](apps/runporter/) · [Tests and roadmap](docs/runporter-plan.md) · [Apache License 2.0](LICENSE) · [Third-party notices](NOTICE)
