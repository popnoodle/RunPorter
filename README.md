# RunPorter

简体中文 · [English](README.en.md) · [快速上手](apps/runporter-v2/docs/QUICKSTART.md)

**轻量、跨平台的远程开发通道**：让本机 Mac、无界面 VPS 或 Windows 上的 AI Agent（Codex、Antigravity、Claude Code）和终端，通过单账号 WSS 隧道安全控制 Windows / macOS / Linux 开发机读写代码、执行命令、跑测试并支持远程自动更新。

```text
Codex / Antigravity / Claude Code / CLI
  → 本机 HTTP API (127.0.0.1:19451)
  → RunPorter 服务端
  ← TLS 证书指纹固定 WSS (19450)
  ← Windows / macOS / Linux 设备（主动回连，无需端口映射）
```

## 特点

- **极简部署**：只需 **Node ≥ 20** + 3 个纯 JS 依赖（`ws`、`zod`、`diff`）。无 C# 原生助手、无 Electron、无强制多 OS 账号隔离；打包为单个 `dist/runporter-v2.zip`，Windows 解压即用。
- **并发无锁**：MCP 服务采用无状态 HTTP 桥接，多个 Agent 会话与 CLI 可同时并发调用同一设备。
- **零依赖 TLS（含 Windows 服务端）**：`server init` 自动探测 `openssl`（Windows 下含 Git 自带 `openssl.exe`），缺失时自动回退至纯 Node X.509 v3 自签证书生成；也支持 `--cert` / `--key` 导入现成证书。
- **务实权限与安全护栏**：二维模型 `sandbox`（`off` / `workspace` / `read-only`）× `approvalMode`（`bypass` / `auto` / `manual`），服务端与设备端取最严格值。默认 `off + bypass` 下仍始终开启：
  - TLS 证书 SHA-256 指纹固定 + 设备 Token 认证（`device revoke` 自动触发热重载并立即踢下线）
  - 禁止访问或删除/移动 RunPorter 自身配置目录（`~/.runporter-v2`）及其祖先目录
  - `list` / `search` / `find` / `copy` / `move` 遍历剪枝执行 `denyPaths` 与配置目录保护
  - 根目录 / 系统目录 / 用户主目录 / 工作区根目录防删，以及危险命令拦截
  - TCP 端口转发纳入策略审批（`read-only` 收紧时立即关闭活跃转发）与双端 JSONL 审计日志（不记录 Token 与文件正文）
- **可靠重连与安全热更新**：双向心跳看门狗（15s ping / 35s 超时）、`online.lock` 单实例锁与替换关闭码（防双开互踢）；打包写入 `runporterBuild` 哈希，支持连接时自动拉取更新及 `runporter update <device>` 推送（SHA-256 校验、暂存 `--help` 冒烟、5s 内启动崩溃自动回滚、有运行中后台任务时默认延迟更新，可加 `--force` 强制）。

## 26 个 MCP 工具

| 类别 | 工具 |
| --- | --- |
| 设备 | `runporter_devices` |
| 文件检索与读取 | `runporter_list`、`runporter_stat`、`runporter_read`（分页/流式读大文件/base64）、`runporter_batch_read`、`runporter_read_image`（原生 MCP `image` 块）、`runporter_search`（异步）、`runporter_find`（异步 glob） |
| 文件编辑与传输 | `runporter_write`（SHA-256 冲突检测）、`runporter_patch`（精确替换 / unified diff）、`runporter_mkdir`、`runporter_move`、`runporter_copy`、`runporter_delete`、`runporter_upload`、`runporter_download`（512 KiB 原子分块传输 + SHA-256 校验） |
| 命令与后台任务 | `runporter_exec`（Windows 自动识别 `pwsh` / PowerShell 5.1 / `cmd` / Git Bash，避开 WSL shim）、`runporter_job_start`、`runporter_job_status`、`runporter_job_log`、`runporter_job_list`、`runporter_job_wait`、`runporter_job_cancel`（磁盘轮转日志 + POSIX 孤儿清理） |
| 端口转发 | `runporter_forward_list`、`runporter_forward_add`、`runporter_forward_remove`（WSS TCP 转发，含背压与连接上限） |

## 3 步快速开始

完整说明见 [QUICKSTART.md](apps/runporter-v2/docs/QUICKSTART.md)。

```sh
# 1. 在 Mac / VPS / Windows 上打包、初始化并启动服务端
#    （Windows 无 openssl 时自动回退纯 Node X.509；也可用 --cert <pem> --key <pem> 导入现有证书）
npm ci --ignore-scripts
npm run package:runporter-v2
node dist/runporter-v2/bin/runporter.js server init --host <YOUR_SERVER_IP> --port 19450 --api-port 19451
node dist/runporter-v2/bin/runporter.js device add win --alias windows,dev
node dist/runporter-v2/bin/runporter.js server start
```

```powershell
# 2. 把 dist/runporter-v2.zip 拷到 Windows 解压（无需 npm install），执行打印出的 join 命令并上线
node bin/runporter.js device join --url wss://<YOUR_SERVER_IP>:19450/ws --fingerprint <FINGERPRINT> --token <TOKEN> --name win --workspace project=D:\Work\MyProject --sandbox off --approval bypass
node bin/runporter.js online
# 如需后台开机自启（macOS LaunchAgent / Linux systemd --user / Windows 隐藏计划任务）：
node bin/runporter.js service install online
```

```sh
# 3. 在控制端验证 CLI
node dist/runporter-v2/bin/runporter.js devices
node dist/runporter-v2/bin/runporter.js ping win --count 2
node dist/runporter-v2/bin/runporter.js exec win -- "whoami; Get-Location"
```

## 常用运维与进阶 CLI

```sh
# 诊断与审计
runporter doctor
runporter ping win --count 3
runporter audit --device win --tail 30

# 大文件传输与后台任务
runporter upload win ./local.bin temp/local.bin --workspace project
runporter download win temp/local.bin ./out.bin --workspace project
runporter jobs win
runporter job-wait win <jobIdOrName> --timeout 300

# 端口转发
runporter forward add win 13000 127.0.0.1:3000 --name dev-server
runporter forward list
runporter forward remove <id>

# 配置热重载、工作区管理、吊销与远程更新
runporter workspace add game D:\Work\Game          # 设备端（online 自动热重载并上报）
runporter device config --deny-path "**/*.key"     # 设备端策略调整（无参数为只读查看）
runporter server reload                            # 服务端热重载
runporter device revoke <name-or-id>               # 自动触发热重载并踢下线
runporter update win                               # 推送更新（有运行中任务默认延迟，可加 --force）
runporter service install|status|uninstall <server|online>
```

## 接入 Agent（MCP）

```toml
# Codex (~/.codex/config.toml)
[mcp_servers.runporter_v2]
command = "node"
args = ["/path/to/runporter-v2/bin/runporter.js", "mcp"]
```

```json
// Antigravity / Claude Code（标准 stdio MCP）
{
  "mcpServers": {
    "runporter-v2": {
      "command": "node",
      "args": ["/path/to/runporter-v2/bin/runporter.js", "mcp"]
    }
  }
}
```

## 开发与校验

```sh
npm run check
npm run typecheck
npm test
npm run package:runporter-v2
```

## 致谢与许可

基于 [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) 的设计思路重写精简。

[源码](apps/runporter-v2/) · [快速上手](apps/runporter-v2/docs/QUICKSTART.md) · [Apache License 2.0](LICENSE) · [第三方声明](NOTICE)
