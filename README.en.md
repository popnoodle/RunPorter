# RunPorter

[简体中文](README.md) · English · [Quick start](#quick-start) · [Platform support](#platform-support) · [Connect via MCP](#connect-via-mcp) · [Switch projects](#switch-projects) · [Security](#security)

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
| Windows x64 | Native read-only device | Search, read and download files from one local NTFS project | [Linux service](docs/runporter-windows.md) · [macOS service](docs/runporter-mac-windows.md) |

These are the tested roles and capabilities. Windows devices do not support writes, patches or task execution. Clients on other platforms can use a trusted remote session to access the CLI or MCP process on the service host. The build walkthrough is available in English. The other setup guides are in Chinese.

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

## Switch projects

Each profile records a device, workspace and request endpoint. Once you add other projects with `profile add`, list your bindings and choose a default.

```sh
runporter profile list
runporter profile use app
```

`--profile` selects a project for one invocation. You can also [select by local project directory](docs/runporter-workspaces.md#按项目选择入口). MCP binds a project at startup, so open a new session after switching. Use separate caller accounts and grants when projects need access isolation.

## Security

- **Start with synthetic data.** This version is for controlled environments. The service listens only on loopback and needs trusted forwarding across machines. Give callers only the request endpoint. Keep approvals, administration and device credentials separate. See [account isolation](docs/runporter-access.md) and the [permission matrix](docs/runporter-permissions.md).
- **Limit access to sensitive data.** A host may send file contents and task output to a model provider. MCP caps each response at 64 KiB. Repeated requests can still retrieve an entire authorized file.
- **Save drafts before disconnecting.** Sessions sharing an endpoint share the in-memory draft. Disconnecting, going offline or reloading permissions discards it. The device owner should review or export changes first. If a device is lost, [revoke its enrollment](docs/runporter-headless.md#调用降权与撤销).

## Origins and license

RunPorter builds on [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) and uses the independent `runporter/1` protocol. See the [CC Desk Tunnel guide](docs/ccdt.en.md) for the original client and deployment instructions.

[Source](apps/runporter/) · [Tests and roadmap](docs/runporter-plan.md) · [Apache License 2.0](LICENSE) · [Third-party notices](NOTICE)
