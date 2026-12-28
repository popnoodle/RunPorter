# RunPorter

[简体中文](README.md) · English · [Quick start](#quick-start) · [Platform support](#platform-support) · [Connect via MCP](#connect-via-mcp) · [Codex Skill](#codex-skill) · [Switch projects](#switch-projects) · [Security](#security)

**Give your CLI, CI jobs and AI assistants access to selected projects across devices. Build and test with the tools already installed on each device.**

Use RunPorter to search a workstation’s source tree from your laptop or have CI run tests on a build machine with the right SDK. For each workspace, the device owner chooses which files callers can read, which tasks they can run and which actions need approval.

| Goal | How it works |
| --- | --- |
| Explore a remote codebase | [Search with context](docs/runporter-workspaces.md#按行读取与搜索), read a range of lines or fetch several files at once. |
| Build and test in a specific environment | Register a task and run it by name. Use [`task-log`](docs/runporter-workspaces.md#构建快照和任务日志) to filter errors or read the last few lines. |
| Let an AI assistant try a fix | Allow [draft patches](docs/runporter-workspaces.md#隔离补丁) to selected files. Rebuild from the draft, then [review and apply](docs/runporter-workspaces.md#本地审阅与交付) the changes on the device. |
| Transfer files from a script | Authorize [CLI downloads, uploads or updates](docs/runporter-files.md) separately. Check the original file’s digest before writing. |

## How it works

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

To connect a device, follow these steps.

1. Run `npm run package:runporter` on Linux or macOS. Use the archive and checksum in `dist/` to install the same version at both ends.
2. Choose a guide below, assign accounts, enroll the device and review the policy on both sides. See [installation and enrollment](docs/runporter-headless.md) for the common steps.
3. Start `runporter serve`, set up trusted forwarding, then start the device worker and `runporter online`. Check that the device reaches `verified`.

### Platform support

| Platform | Roles | Device capabilities | Setup guides |
| --- | --- | --- | --- |
| Linux x86_64 | Service, CLI / MCP, device | File reads and writes, draft patches, builds and tests | [Separate accounts](docs/runporter-headless.md#登记与启动) · [Task isolation](docs/runporter-linux.md) |
| macOS arm64 | Service, CLI / MCP, device | File reads and writes, draft patches, builds and tests | [Build and fix walkthrough](docs/runporter-build-guide.en.md) · [Task isolation](docs/runporter-macos.md) |
| Windows x64 | Native device, read-only by default | Independent NTFS workspaces, optional drafts, experimental fixed builds and [approved window sharing](docs/runporter-views.en.md) | [Linux service](docs/runporter-windows.md) · [macOS service](docs/runporter-mac-windows.md) |

The Windows file worker stays read-only. A separate standard account runs isolated background builds. Go, MSVC, Node, offline .NET 8 and [Unity C# script compilation](docs/runporter-workflows.en.md#csharp) were tested. Custom editor directories are supported through a local reference import. Unity 2022.3.12f1 and C# 9.0 passed the compile and repair workflow. Full Editor and Player builds remain unverified. Other clients can use a trusted remote session on the service host.

## Background jobs and devices

The [operations guide](docs/runporter-workflows.en.md) covers installation, upgrades, rollback, startup, multiple workspaces, direct connections and local handoff. This branch uses file capability version 11. Upgrade the device and service together. Keep existing read-only grants to preserve access.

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

### Read-only tools

| Purpose | MCP tools and limits |
| --- | --- |
| Selection and reads | `runporter_devices`, `list`, `stat`, `read`, `search` and `batch_read`. All names here use the `runporter_` prefix. |
| Names and directories | `find` accepts `*` and `?`. `tree` defaults to two levels. `depth` is at most 16 and `exclude` matches names. Repeat the same options with the single-use `cursor` to continue. The worker still limits each directory to 1,024 entries. |
| Log tail | `tail` scans up to 256 KiB from EOF, applies a literal `filter` and returns the last `lines` matches, default 50, maximum 1,000. `partialScan` indicates a bounded suffix. |
| Images | `image` reads non-interlaced PNG and JPEG files up to 1 MiB and 8 megapixels. The device decodes the file in a disposable process using WebAssembly without host access. Only the JPEG thumbnail (at most 44,000 bytes) travels through the tunnel for this tool. Each MCP response still fits in 64 KiB. |
| Device information | `info` shares connection facts by default. Set `policy.views` to `{"info":true}` on both peers and increment the policy revision to report OS, architecture, Node version, memory and available disk figures. |
| Git | `git_status` and `git_diff` compare selected live files to an owner-reviewed commit baseline. Remote requests cannot inspect the index, invoke hooks or open `.git`. |
| Git snapshots | Optional `--metadata` exports branch, selected commit history and authorized changes for `git_branch`, `git_history` and `git_changes`. Results describe the time of export. |
| macOS and Linux desktops | `present-screen` requires separate local capture and sharing consent. See [remote assistance](docs/runporter-workflows.en.md#remote-assistance). |
| Windows desktop | `windows`, `window_capture` and `screenshot` require [additional sharing permissions](docs/runporter-views.en.md). |

### Git baseline

The owner exports explicitly approved HEAD files from a trusted repository root. Supply absolute paths to the installed helper and Git. Write to a private directory outside the project, review the output and transfer it securely to the caller.

```sh
umask 077
node /opt/runporter/bin/git-base.js /usr/bin/git --policy "$HOME/policy.json" --root src main.c util.c > "$HOME/reviewed-base.json"
runporter skill bind-base app --alias 工作机 --root src --project 文档=docs < "$HOME/reviewed-base.json"
```

Here the repository root maps to `src` in the workspace. The owner supplies `policy.json` containing only the device’s active `policy` object. Keep the full device configuration, pairing credentials and keys private. Export checks the physical repository path and each file’s `stat` and `read` grants. Bind while the device is online. Re-export and rebind after a device, workspace, repository path or policy change. The checksum checks integrity. Verify provenance through a trusted channel. For legacy baselines, run `unbind` before binding again.

The baseline contains source text. It accepts up to 16 UTF-8 files, 128 KiB each and 512 KiB total. Live file permissions still apply. Line-ending-only changes are reported separately. Re-export after changing commits. Plain `bind` or `unbind` removes the stored baseline. Revocation cannot erase copies already shared with a caller.

## Switch projects

`runporter profile list` shows local bindings. `runporter profile use app` changes the CLI default. `--profile` selects one invocation. You can also [select by local directory](docs/runporter-workspaces.md#按项目选择入口).

- **One workspace**. Each binding requires an explicit `--root` for the default directory. Each `--project NAME=PATH` starts at the workspace root. Chinese and English names are supported. `bind` replaces the entire mapping. Choose `.` only when the entire workspace is intended.
- **Multiple workspaces**. For another authorized profile run `runporter skill bind api --root src`, change the arguments to `["mcp", "--skill", "app,api"]` and open a new session. Switch with `$runporter api List files` and `$runporter app Search for timeout` without changing the CLI default.
- **Selection lifetime**. `devices({})` lists endpoints only. Select a single verified match with `{"target":"工作机","project":"文档"}`. Send its `selection` and workspace-relative paths including `root` on file calls. Reselect after discovery, project changes, five minutes, reconnection or configuration changes. Ambiguity, unavailable endpoints and missing or removed mappings prevent selection. There is no fallback to the workspace root.
- **Isolation**. Every operation rechecks private settings in the caller’s `RUNPORTER_HOME` (default `~/.runporter`). `runporter skill unbind app` clears the mapping. Also update the startup list when removing an endpoint permanently. A recreated profile needs a fresh binding and MCP restart. Skill mode excludes tasks and patches. Separate accounts and grants on both peers enforce isolation between projects. Aliases cannot revoke other clients’ existing permissions.

## Security

- **Start with synthetic data.** This version is for controlled environments. The service defaults to loopback. Use trusted forwarding or explicitly opt in to direct, certificate-pinned WSS. Give callers only the request endpoint. Keep approvals, administration and device credentials separate. See [account isolation](docs/runporter-access.md) and the [permission matrix](docs/runporter-permissions.md).
- **Limit access to sensitive data.** A host may send file contents and task output to a model provider. MCP caps each response at 64 KiB. Repeated requests can still retrieve an entire authorized file.
- **Save drafts before disconnecting.** Sessions sharing an endpoint share the in-memory draft. Disconnecting, going offline or reloading permissions discards it. The device owner should review or export changes first. If a device is lost, [revoke its enrollment](docs/runporter-headless.md#调用降权与撤销).

## Origins and license

RunPorter builds on [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) and uses the independent `runporter/1` protocol. See the [CC Desk Tunnel guide](docs/ccdt.en.md) for the original client and deployment instructions.

[Source](apps/runporter/) · [Tests and roadmap](docs/runporter-plan.md) · [Apache License 2.0](LICENSE) · [Third-party notices](NOTICE)
