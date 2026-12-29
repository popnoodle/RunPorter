# RunPorter

简体中文 · [English](README.en.md) · [快速上手](apps/runporter-v2/docs/QUICKSTART.md)

**轻量、跨平台的远程开发通道**：让本机 Mac 或无界面 VPS 上的 AI Agent（Codex、Antigravity、Claude Code）和终端，通过单账号 WSS 隧道安全控制 Windows / macOS / Linux 开发机读写代码、执行命令、跑测试并支持远程自动更新。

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
- **26 个开发工具**：`runporter_devices`、`list`、`stat`、`read`（分页/base64）、`batch_read`、`read_image`（原生 MCP `image` 块）、`search`、`find`（glob 查找）、`write`（SHA-256 冲突检测）、`patch`（精确替换 / unified diff）、`mkdir`、`move`、`copy`、`delete`、`upload` / `download`（512 KiB 原子分块传输 + SHA-256 校验）、`exec`（Windows 自动识别 `pwsh` / PowerShell / `cmd` / Git Bash，避开 WSL shim）、`job_start` / `status` / `log` / `list` / `wait` / `cancel`（磁盘轮转日志 + POSIX 孤儿清理）、`forward_list` / `add` / `remove`（WSS TCP 端口转发）。CLI 另支持 **`service install` 后台自启**、**配置热重载/吊销即时踢下线**（`server reload` / `workspace` / `device config`）、**运维诊断三件套**（`ping` / `audit` / `doctor`）以及 **Windows 零 `openssl` 依赖自签证书**（`server init --cert/--key` 也支持导入现成证书）。
- **务实权限控制**：二维模型 `sandbox`（`off` / `workspace` / `read-only`）× `approvalMode`（`bypass` / `auto` / `manual`），服务端与设备端取最严格值。默认 `off + bypass` 下仍始终开启：
  - TLS 证书 SHA-256 指纹固定 + 设备 Token 认证
  - 禁止访问 RunPorter 自身配置目录（`~/.runporter-v2`）
  - 根目录 / 系统目录 / 用户主目录 / 工作区根目录防删，及危险命令拦截
  - 可配置的 `denyPaths` / `denyCommands` 规则
  - 服务端 & 设备端双边 JSONL 审计日志（不记录 Token 与文件正文）
- **断线重连 & 远程自动更新**：双向心跳看门狗（15s ping / 35s 超时）与可靠重连；打包时写入 `runporterBuild` 哈希，支持连接时自动拉取更新及 `runporter update <device>` 主动推送（SHA-256 校验、暂存 `--help` 冒烟、5s 内启动崩溃自动回滚）。

## 3 步快速开始

完整说明见 [QUICKSTART.md](apps/runporter-v2/docs/QUICKSTART.md)。

```sh
# 1. 在 Mac / VPS 上打包、初始化并启动服务端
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
```

```sh
# 3. 在 Mac / VPS 验证 CLI，以及后续推送更新
node dist/runporter-v2/bin/runporter.js devices
node dist/runporter-v2/bin/runporter.js exec win -- "whoami; Get-Location"
node dist/runporter-v2/bin/runporter.js update win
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
