# RunPorter v2 快速上手（Mac ↔ Windows）

沿用原版 CCDT 的轻量化思路：**单账号直接运行、设备主动 WSS 回连、TLS SHA-256 指纹固定、零 C# 原生助手、零多 UID/SID 强制隔离**。

默认权限为 `off + bypass`（可信自用机），同时始终保留：
- TLS 证书 SHA-256 指纹校验 + 设备 Token 认证
- 禁止远程读写 RunPorter 自身配置目录（`~/.runporter-v2`）
- 危险删除拦截（根目录、系统目录、用户主目录、工作区根目录）
- 可配置的 `denyPaths` / `denyCommands` 规则
- 服务端 & 设备端双边 JSONL 审计日志

---

## 1. 在 Mac 上初始化并启动服务端

假设本机局域网 / Tailscale IP 为 `<YOUR_SERVER_IP>`：

```sh
# 打包免安装产物（同时生成 dist/runporter-v2.tar.gz 和 dist/runporter-v2.zip）
npm run package:runporter-v2

# 初始化服务端配置（生成自签 TLS 证书 + 指纹 + API Token，保存在 ~/.runporter-v2/）
# Windows 无 openssl 时自动回退纯 Node X.509 生成；也可通过 --cert/--key 导入现有证书
node dist/runporter-v2/bin/runporter.js server init --host <YOUR_SERVER_IP> --port 19450 --api-port 19451

# 注册你的 Windows 开发机，终端会打印一条可直接粘贴到 Windows 的 join 命令
node dist/runporter-v2/bin/runporter.js device add win --alias windows,dev

# 启动服务端
node dist/runporter-v2/bin/runporter.js server start
```

---

## 2. 在 Windows 上接入

1. 把 Mac 上生成的 `dist/runporter-v2.zip` 复制到 Windows 并解压（需要 Node.js >= 20，**无需 `npm install`、无需编译任何 C# 助手、无需建新账号**）。
2. 在解压后的 `runporter-v2` 目录里打开 PowerShell，粘贴第 1 步打印的 `join` 命令（可追加 `--workspace project=D:\Work\MyProject` 绑定常用项目）：

```powershell
node bin/runporter.js device join --url wss://<YOUR_SERVER_IP>:19450/ws --fingerprint <FINGERPRINT> --token <TOKEN> --name win --workspace project=D:\Work\MyProject --sandbox off --approval bypass
node bin/runporter.js online
```

---

## 3. 在 Mac 上用 CLI 验证

```sh
node dist/runporter-v2/bin/runporter.js devices
node dist/runporter-v2/bin/runporter.js exec win -- "whoami; Get-Location"
node dist/runporter-v2/bin/runporter.js list win . --workspace project
node dist/runporter-v2/bin/runporter.js read win README.md --workspace project --limit 20
node dist/runporter-v2/bin/runporter.js upload win ./local.txt temp/local.txt --workspace project
```

---

## 4. 接入 Codex / Antigravity / Claude Code（MCP）

MCP 服务是无状态 HTTP 桥接，**支持多个 Agent 会话与 CLI 同时并发使用**，不会出现单连接独占锁死。

### Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.runporter_v2]
command = "node"
args = ["/path/to/runporter-v2/bin/runporter.js", "mcp"]
```

### Antigravity / Claude Code（标准 stdio MCP）

```json
{
  "mcpServers": {
    "runporter-v2": {
      "command": "node",
      "args": ["/path/to/runporter-v2/bin/runporter.js", "mcp"]
    }
  }
}
```

提供的 26 个工具：`runporter_devices`、`runporter_list`、`runporter_stat`、`runporter_read`、`runporter_batch_read`、`runporter_read_image`、`runporter_search`、`runporter_find`、`runporter_write`、`runporter_patch`、`runporter_mkdir`、`runporter_move`、`runporter_copy`、`runporter_delete`、`runporter_upload`、`runporter_download`、`runporter_exec`、`runporter_job_start`、`runporter_job_status`、`runporter_job_log`、`runporter_job_list`、`runporter_job_wait`、`runporter_job_cancel`、`runporter_forward_list`、`runporter_forward_add`、`runporter_forward_remove`。

### 进阶 CLI（文件管理、热重载、诊断与开机自启）

```sh
# 按文件名通配符查找 & 目录/移动/复制
node dist/runporter-v2/bin/runporter.js find win "*.cs" --workspace project --max-depth 5
node dist/runporter-v2/bin/runporter.js mkdir win temp/out --workspace project
node dist/runporter-v2/bin/runporter.js cp win README.md temp/out/README.md --workspace project
node dist/runporter-v2/bin/runporter.js mv win temp/out/README.md temp/out/README.bak --workspace project

# 列出/阻塞等待后台任务
node dist/runporter-v2/bin/runporter.js jobs win
node dist/runporter-v2/bin/runporter.js job-wait win <jobIdOrName> --timeout 300

# 运维诊断与热重载
node dist/runporter-v2/bin/runporter.js ping win --count 3
node dist/runporter-v2/bin/runporter.js audit --device win --tail 30
node dist/runporter-v2/bin/runporter.js doctor
node dist/runporter-v2/bin/runporter.js server reload

# 设备端动态管理工作区与策略（online 会自动热重载并上报服务端）
node bin/runporter.js workspace add game D:\Work\Game
node bin/runporter.js device config --deny-path "**/*.key"

# TCP 端口转发（把 Windows 的 127.0.0.1:3000 映射到本地 127.0.0.1:13000）
node dist/runporter-v2/bin/runporter.js forward add win 13000 127.0.0.1:3000 --name dev-server
node dist/runporter-v2/bin/runporter.js forward list
node dist/runporter-v2/bin/runporter.js forward remove <id>

# 跨平台开机自启（Windows 隐藏计划任务 / macOS LaunchAgent / Linux systemd --user）
node bin/runporter.js service install online
node bin/runporter.js service status online
```

---

## 5. 按需收紧权限

两端配置各自生效，取**最严格**结果：

| 模式 | `sandbox` | `approvalMode` | 说明 |
| --- | --- | --- | --- |
| 可信开发机（默认） | `off` | `bypass` | 自由读写/执行，仍保留危险删除、配置目录保护和 `denyPaths`/`denyCommands` |
| 项目内开发 | `workspace` | `auto` | 读写与命令限制在工作区内，任意 `exec` 需审批，固定 `tasks` 自动放行 |
| 严格审阅 | `workspace` | `manual` | 所有写/删/命令均需在服务端运行 `runporter approvals` 逐次确认 |
| 纯只读 | `read-only` | 任意 | 仅允许工作区与 `readRoots` 内读取，禁止写删与执行 |

---

## 6. 远程自动更新（无需手工再拷 zip）

只要两端运行的是打包产物 `dist/runporter-v2/`，且运行时依赖（`ws`/`zod`/`diff`）未变化：

- **连接时自动更新**（默认开启，可用 `--no-auto-update` 关闭）：服务端更新并重启后，设备重连时会自动比对 `runporterBuild`、经现有 TLS 指纹固定隧道拉取新包、做 SHA-256 校验与 `--help` 冒烟测试，备份旧版到 `.update-prev` 后自动重启加载新版。新版若在 5 秒内启动崩溃，监督进程会自动回滚到上一版本。
- **从 Mac 主动推送更新**：

```sh
npm run package:runporter-v2
node dist/runporter-v2/bin/runporter.js update win
# 若远端有正在运行的后台任务，默认会延迟更新以免强杀构建；确认需要强更时加 --force：
node dist/runporter-v2/bin/runporter.js update win --force
```

- **吊销设备即时生效**：

```sh
node dist/runporter-v2/bin/runporter.js device revoke win
# 会自动通知运行中的服务端热重载并立即断开已在线连接（也可手动执行 server reload）
```

> 仅当新增或升级 `dependencies` 时，才需要重新拷贝一次 `runporter-v2.zip`。
