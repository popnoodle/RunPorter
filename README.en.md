# RunPorter

**Read and write files or run tasks on an authorized device from the command line or through MCP.**

[简体中文](README.md) · English · [Setup](docs/runporter-headless.md) · [Permissions](docs/runporter-permissions.md) · [Test results](docs/runporter-headless.md#codex-交互验收记录)

RunPorter is a headless remote execution service. For example, Codex on a Linux server can read a file from a Mac workspace and ask you to approve a registered test task on that Mac. The source tree and toolchain can stay on the Mac. The caller receives the contents it reads and the task output.

Terminals and CI can use the CLI without a model account. When you connect Codex, it manages its own login, conversations and tool confirmations.

> [!IMPORTANT]
> This build is for controlled testing. Each service instance binds one device and up to 16 independently authorized workspaces. Use [profiles](docs/runporter-workspaces.md) to switch projects. The service listens on loopback. Set up trusted forwarding for cross-machine use and verify access with synthetic data in a temporary directory first.

## How it works

```text
Caller          Terminal / CI / Codex
                    │ CLI or restricted MCP
                    ▼
Linux service   Caller identity, access checks, approvals and receipts
                    ▲
                    │ Device opens WSS connections carrying SSH channels
                    │
Target device   Device manager ── separate execution account ── workspace
```

| Interface | Operations |
| --- | --- |
| File CLI | List, inspect, search, read, download, create, write, upload, patch a single file, move and delete. Whole-file transfers are limited to 1 MiB. Larger text files support line windows and batch reads. |
| Command CLI | Use `run` for registered tasks and `task-log` to filter or tail their logs. When ordinary commands are explicitly enabled, use `exec` with a program and arguments. |
| [Device owner CLI](docs/runporter-workspaces.md#本地审阅与交付) | Review cumulative changes, export a Git patch, restore one file or confirm a change in a separate local checkout. |
| MCP | Discover the device, list entries, inspect metadata, search with context and read UTF-8 windows or batches. Responses are capped at 64 KiB. Optionally expose one task and its logs. With matching grants, [`--allow-patch`](docs/runporter-workspaces.md#隔离补丁) enables edits to an isolated copy of selected files. |
| Approvals and administration | Separate accounts handle one-time approvals, limited session grants, denials and revocations. Check a request ID after a disconnect. Reconnecting never replays dispatched operations. |

## Quick start

### Building from source

Run these commands at the repository root with Node.js 24 and npm. The POSIX worker requires `/usr/bin/python3`. See the [test prerequisites](docs/runporter-plan.md#基线检查) for platform dependencies. The detailed RunPorter guides are in Chinese.

```sh
npm ci
node apps/runporter/bin/runporter.ts --help
npm run test:runporter
npm run package:runporter
```

The build verifies a clean install with the runtime dependencies and writes a standalone `runporter-*.tar.gz` archive and a SHA-256 checksum to `dist/`. The standalone package runs without Electron or a model SDK.

### Connecting a device

1. [Install the archive](docs/runporter-headless.md#独立安装) and [assign separate accounts](docs/runporter-access.md#身份与入口).
2. Pipe the one-time output of `enroll` on the server privately to `register` on the device. Review the workspace, tasks and grants on each side.
3. Follow the [startup guide](docs/runporter-headless.md#登记与启动) to start `runporter serve` and the device worker. Verify the certificate fingerprint before starting `runporter online`.
4. As the caller on the server, substitute your service UID, request socket and registered names for the examples below.

```sh
export RUNPORTER_SERVICE_UID=2100
export RUNPORTER_SOCKET=/run/runporter/service/request.sock
runporter devices
runporter list dev-linux demo
runporter read dev-linux demo proof.txt
runporter run dev-linux demo check
```

For Codex, configure the [stdio MCP adapter](docs/runporter-headless.md#宿主与-codex) under the caller account. Give the host only the request socket. Host confirmations and RunPorter device permissions apply independently.

## Security

- **Choose approvals and isolation separately.** Use `read-only` for file inspection. For tasks, start with the `workspace` sandbox, a fixed task and ordinary commands disabled. Turning off isolation expands access.
- **Limit what leaves the device.** A model host may send tool results to a model provider. Only expose files and task outputs that the caller may receive. Keep credentials, keys and state directories outside the workspace.
- **Protect registration data.** The default state directory is `~/.runporter`. Keep enrollment output, live configuration, authentication files, sockets and audit databases out of version control. Revoke temporary devices after testing and verify that old tokens fail.

## Verified scope

| Environment | Coverage |
| --- | --- |
| [Linux x86_64](docs/runporter-linux.md) | Standalone installation, separate accounts, files, isolated tasks, approvals, reconnection, permission reduction and revocation. |
| [macOS arm64](docs/runporter-macos.md) | Isolated snapshots, opt-in same-UID Git worktrees, offline Clang compilation and linking, and process cleanup. A production deployment with separate accounts still needs testing. |
| [Codex from Linux to macOS](docs/runporter-headless.md#google-cloud-到本机-mac) | Codex read a synthetic sample on the Mac and ran one offline task after a one-time approval. The server denied a protected path. Both journals agreed on the dispatched requests. |
| [Isolated edits from Codex](docs/runporter-macos.md#隔离补丁与编译验收) | Live Codex sessions on the Mac and Google VPS edited a draft, read Clang diagnostics, fixed the error and rebuilt. A separate owner CLI test reviewed and applied the result in a disposable checkout. |

The Windows execution backend, production deployment with separate macOS accounts and public deployment remain unverified. See the [implementation plan](docs/runporter-plan.md), [file interface](docs/runporter-files.md) and [permission matrix](docs/runporter-permissions.md).

## Origins and license

RunPorter builds on [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel). The headless service lives in [apps/runporter](apps/runporter/) and uses the independent `runporter/1` protocol. The original client and server remain in this repository. See the [CC Desk Tunnel guide](docs/ccdt.en.md) for the original `ccdt` commands, desktop downloads and deployment instructions.

[Apache License 2.0](LICENSE) · [Third-party notices](NOTICE)
