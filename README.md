# RunPorter

简体中文 · [English](README.en.md) · [RunPorter v2（推荐）](#runporter-v2推荐--轻量实用版) · [快速开始](#快速开始) · [平台支持](#平台支持) · [接入 MCP](#接入-mcp) · [Codex Skill](#codex-skill) · [SSH 开发](#ssh-开发模式) · [多项目切换](#多项目切换) · [权限与安全](#权限与安全)

**让终端、CI 和 AI 助手按授权访问不同设备上的项目，使用目标设备已有的工具链构建和测试。**

## RunPorter v2（推荐 · 轻量实用版）

如果你是个人或小团队在可信设备间（例如 Mac / VPS ↔ Windows 开发机）让 Codex、Antigravity、Claude Code 远程写代码、跑编译和测试，**优先使用 [`apps/runporter-v2/`](apps/runporter-v2/)**——沿用原版 [CC Desk Tunnel](docs/ccdt.md) 的轻量化思路，单账号开箱即用，已实测通过 Mac ↔ Windows 真机闭环。

```text
Codex / Antigravity / Claude Code / CLI
  → 本机 HTTP API (127.0.0.1:19451)
  → RunPorter v2 服务端
  ← TLS 证书指纹固定 WSS (19450)
  ← Windows / macOS / Linux 设备（主动回连，无需端口映射）
```

### 相比 v1（`apps/runporter/`）的核心区别

| 维度 | RunPorter v2（推荐，`apps/runporter-v2/`） | RunPorter v1（严格多账号模式，`apps/runporter/`） |
| --- | --- | --- |
| 运行依赖 | **Node ≥ 20** + 纯 JS 依赖（`ws` / `zod` / `diff`），零编译 | Node 24 + Windows C# 原生助手（`RunPorter.Windows.dll`） |
| 账号模型 | **单账号直接运行**，解压 zip 即用 | 强制拆分多个互不信任的 OS UID / SID 与命名管道 |
| MCP 并发 | 无状态 HTTP 桥接，**多 Agent 会话与 CLI 可同时并发** | 单连接独占代理锁（SSH 开发模式） |
| 核心工具 | 13 个工具：`devices`、`list`、`stat`、`read`、`search`、`write`、`patch`、`delete`、`exec`、`job_start`/`status`/`log`/`cancel` | 偏只读检索、隔离草稿与预登记固定任务 |
| 权限控制 | 二维模型：`sandbox`（`off` / `workspace` / `read-only`）× `approvalMode`（`bypass` / `auto` / `manual`）；默认 `off + bypass` 仍常驻**配置目录保护、危险删除拦截、`denyPaths`/`denyCommands`、双边 JSONL 审计** | 强沙箱 + 策略修订锁 + 双端审批 |
| 远程更新 | **支持连接时自动更新 & `runporter update <device>` 推送**（SHA-256 校验、暂存 `--help` 冒烟、崩溃自动回滚） | 需本地候选包与管理员交互切换 |

### 3 步快速开始

完整配置说明见 **[RunPorter v2 快速上手](apps/runporter-v2/docs/QUICKSTART.md)**。

```sh
# 1. 在 Mac / VPS 上打包、初始化并启动服务端
npm run package:runporter-v2
node dist/runporter-v2/bin/runporter.js server init --host <YOUR_SERVER_IP> --port 19450 --api-port 19451
node dist/runporter-v2/bin/runporter.js device add win --alias windows,dev
node dist/runporter-v2/bin/runporter.js server start
```

```powershell
# 2. 把 dist/runporter-v2.zip 拷到 Windows 解压（无需 npm install），执行上一步打印的 join 命令后上线
node bin/runporter.js device join --url wss://<YOUR_SERVER_IP>:19450/ws --fingerprint <FINGERPRINT> --token <TOKEN> --name win --workspace project=D:\Work\MyProject --sandbox off --approval bypass
node bin/runporter.js online
```

```sh
# 3. 在 Mac / VPS 验证 CLI，并按需推送后续更新
node dist/runporter-v2/bin/runporter.js devices
node dist/runporter-v2/bin/runporter.js exec win -- "whoami; Get-Location"
node dist/runporter-v2/bin/runporter.js update win
```

MCP 接入（可同时接入多个宿主，互不阻塞）：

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

---

## RunPorter v1（严格多账号受限模式，`apps/runporter/`）

> 以下文档保留用于需要严格多系统账号隔离、只读 NTFS 工作区或预登记固定任务的场景。

RunPorter 是一个跨设备开发工具。你可以从笔记本检索工作站上的代码，也可以让 CI 在装好 SDK 的构建机上跑测试。设备所有者为每个工作区指定可读文件、可运行的任务，以及哪些操作需要人工确认。

| 我想做什么 | 怎么用 |
| --- | --- |
| 查另一台设备上的代码 | [搜索并返回上下文](docs/runporter-workspaces.md#按行读取与搜索)，按行或批量读取文件。 |
| 在指定环境里跑构建和测试 | 提前登记任务，按名称运行。用 [`task-log`](docs/runporter-workspaces.md#构建快照和任务日志) 筛选错误或查看末尾几行。 |
| 让 AI 尝试修复错误 | 允许它对指定文件提交[隔离补丁](docs/runporter-workspaces.md#隔离补丁)，用草稿重新构建，再由设备所有者[审阅和应用](docs/runporter-workspaces.md#本地审阅与交付)。 |
| 在脚本中传输文件 | 单独授权 CLI [下载、上传或更新文件](docs/runporter-files.md)，写入时可核对原文件摘要。 |
| 查已有实验或临时排障 | [使用指南](docs/runporter-diagnostics.md)介绍只读查询已发布结果，以及限时 SSH 跨目录排障。 |
| 在独立开发机上直接使用 Git 和编译器 | [SSH 开发模式](#ssh-开发模式)使用独立账号和任务，适合可丢弃的开发副本。 |

## 受限模式的工作方式

```text
终端 / CI / MCP 宿主 → 本机请求套接字 → RunPorter 服务 ← 加密连接 ← 设备端 → 授权工作区
```

**调用端**通过 CLI 或 MCP 发起请求。**服务端**核验调用账号、设备和工作区。**设备端**主动连接服务，再按本机策略检查每次操作。CLI 和 MCP 进程通过本机套接字访问服务。服务可部署在个人电脑、工作站或云主机上，无需桌面应用或模型 SDK。

## 快速开始

安装 Node.js 24 和 npm，在仓库根目录执行以下命令。下面的本机自测会启动临时 MCP 客户端，检查默认工具和授权限制，无需登记设备或登录模型账号。

```sh
npm ci --ignore-scripts
node apps/runporter/bin/runporter.ts --help
node --test apps/runporter/test/mcp.test.ts
```

连接受限工作区时，按以下顺序配置。只用 SSH 时，直接看 [SSH 开发模式](#ssh-开发模式)。

1. 在 Linux 或 macOS 上运行 `npm run package:runporter`，使用 `dist/` 下的归档和校验文件在两端安装同一版本。
2. 根据下表选择配置指南，分配账号、登记设备并核对两端策略。通用步骤见[安装与登记](docs/runporter-headless.md)。
3. 启动 `runporter serve`，建立可信转发，再启动设备执行器和 `runporter online`。设备状态应为 `verified`。

### 平台支持

| 平台 | 可运行的角色 | 设备端能力 | 配置指南 |
| --- | --- | --- | --- |
| Linux x86_64 | 服务端、CLI / MCP、设备端 | 文件读写、隔离补丁、构建与测试 | [多账号配置](docs/runporter-headless.md#登记与启动) · [任务隔离](docs/runporter-linux.md) |
| macOS arm64 | 服务端、CLI / MCP、设备端 | 文件读写、隔离补丁、构建与测试 | [构建与修复全流程](docs/runporter-build-guide.md) · [任务隔离](docs/runporter-macos.md) |
| Windows x64 | 原生设备端，默认只读 | 独立 NTFS 工作区、可选隔离草稿、实验性固定构建和[经确认的窗口共享](docs/runporter-views.md) | [连接 Linux 服务](docs/runporter-windows.md) · [连接 macOS 服务](docs/runporter-mac-windows.md) |

Windows 文件账号始终只读。另一标准账号通过后台任务运行隔离构建。已实测 Go、MSVC、Node、离线 .NET 8 和 [Unity C# 脚本编译](docs/runporter-workflows.md#csharp)。支持从自定义编辑器目录导入引用。已用 Unity 2022.3.12f1 和 C# 9.0 在真实模块的隔离副本验证修改、编译、查错和多文件交付。其他平台可通过可信远程会话使用服务主机上的 CLI 或 MCP。

### Windows 上的 Unity 项目

1. 所有者按[程序集配置](docs/runporter-workflows.md#unity-modules)选择 `asmdef`、`asmref`、目标平台、宏和受信任的 DLL。构建器使用固定 Roslyn，按依赖顺序编译，复用未变化的中间程序集。
2. 需要跨连接保留草稿和日志时，单独启用[加密恢复与变更集](docs/runporter-workflows.md#recovery)。Codex 只能给指定文件打补丁，开发者在独立 Git 副本审阅和撤回整组改动。
3. [EditMode 测试与 Windows Player](docs/runporter-workflows.md#unity-editor)是独立的实验任务。需要受保护的编辑器、离线模板和构建账号可用的许可。已验证许可失败时的超时回收，实际测试通过和 Player 生成仍待验收。

## 后台任务与设备管理

[跨设备配置与验收](docs/runporter-workflows.md)覆盖安装、升级、回滚、自启、多工作区、设备直连和本地交付。此分支使用文件能力版本 12，服务和设备要配套升级。保留只读策略即可沿用现有权限。

| 需求 | 入口 |
| --- | --- |
| 查看设备、版本和授权 | `runporter fleet`，随后用 `--profile` 选定项目 |
| 运行固定后台任务 | `mcp --task compile --background`，用 `job_start`、`job_status`、`job_log` 和 `job_cancel`。编辑需另加 `--allow-patch` |
| 拉取产物和观察变化 | CLI 用 `fetch` 分块下载和续传，`watch` 轮询文件版本 |
| 查看开发服务 | `preview` 仅请求已登记且绑定证书指纹的本地 HTTPS 路由 |

## 用 CLI 操作项目

首次使用时，在调用账号下将请求入口保存为 `app`。替换示例中的服务账号和套接字路径。

```sh
runporter profile add app "$(id -u rp-service)" /run/runporter/app/request.sock
runporter --profile app devices
```

假设返回的设备别名是 `dev`，工作区是 `demo`。使用实际返回的名称和项目内路径继续。

```sh
runporter --profile app list dev demo .
runporter --profile app search dev demo src 'timeout' --context 2
runporter --profile app read dev demo src/main.c --offset 20 --limit 10
```

最后一条读取第 21 至 30 行。若项目已登记 `build` 任务并开启日志归档，可用任务回执里的 `logId` 查找错误，无需重复构建。

```sh
runporter --profile app run dev demo build --tail 20
runporter --profile app task-log dev demo build LOG_ID --filter 'error:' --tail 5
```

## 接入 MCP

在支持 stdio 的宿主中，将启动命令设为 `runporter --profile app mcp`。默认提供设备查询、目录列表、文件元数据、按行读取、上下文搜索和批量读取六个只读工具。

以 [Codex](docs/runporter-build-guide.md#接入-codex) 为例，在调用账号的 `config.toml` 中填入实际安装路径和项目名。

```toml
[mcp_servers.runporter]
command = "/opt/runporter/bin/runporter"
args = ["--profile", "app", "mcp"]
```

需要构建时可追加 `--task build`，需要隔离补丁时可追加 `--allow-patch`。两端都须授权。MCP 不提供通用 Shell、整文件覆写或删除工具。

## Codex Skill

独立包提供 [`$runporter`](apps/runporter/skills/runporter/SKILL.md)。用 Codex 的调用账号为每个允许的 profile 配置项目。以下示例假定 `app` 工作区有 `src` 和 `docs`。

```sh
runporter skill install
runporter skill bind app --alias 工作机 --alias office --root src --project 文档=docs
```

默认安装到 `~/.codex/skills/runporter`，也支持 `$CODEX_HOME/skills/runporter`。遇到同名目录会停止。升级时先把旧 Skill 移到扫描目录外，保留本地修改。

在 Codex 的 `config.toml` 中用下列配置替换上文的普通 MCP 示例。只注册一个名为 `runporter` 的受信入口，移除同一授权的旧入口。`--skill` 后是明确允许的 profile 名单。不要同时给该会话开放其他能直接读取工作区的工具。

```toml
[mcp_servers.runporter]
command = "/opt/runporter/bin/runporter"
args = ["mcp", "--skill", "app"]
tool_timeout_sec = 110
```

请将调用端、服务端和设备端一起升级。每次请求都会核对设备、工作区、策略版本、策略摘要和连接代次。收到 `upgrade-peers` 时先升级，再重新选择项目。切换项目、列举设备或提交无效选择都会撤销上次选择并取消进行中的预览。

新开 Codex 会话试用以下请求。

```text
$runporter devices
$runporter 工作机 在当前项目里查找 *.cs，忽略 Library 和 Temp
$runporter office 文档 列出两层目录树
$runporter app 查看 logs/build.log 最后 20 条含 error 的日志
$runporter 工作机 查看 images/icon.png
```

### 用已配对设备远程开发

保留原来的设备配对、profile、昵称和项目映射。升级 RunPorter 和 Skill 后，在现有 `runporter` 入口的参数末尾追加 `--paired-dev`，重新打开会话。无需配置 SSH 开发账号、UID 或 `broker.sock`。

```toml
args = ["mcp", "--skill", "app", "--paired-dev"]
```

先用 `runporter --profile app doctor --codex` 检查现有部署。`verified` 表示设备已连接，`--paired-dev` 只显示已有授权。若仍为 `read-only` 且没有任务，按[已配对设备首次授权](docs/runporter-paired-dev.md)在 Windows 本机和 Mac 管理端各确认一次。默认只准备隔离编译自检，业务任务需在首次授权时明确列出。确认过的自动任务可直接复用，逐次审批任务仍会请求审批。

若 Windows 已安装新版但仍运行旧进程，先按[程序切换与回退指南](docs/runporter-paired-dev.md#旧程序仍在运行时)在两端预览 `upgrade-paired --plan`。切换后仍保持只读。首次授权前用 `enable-dev --plan` 检查公共组权限风险。

开关作用于名单中的所有 profile。若使用 `enabled_tools`，按需加入 `runporter_doctor`、`runporter_apply_patch`、`runporter_run`、`runporter_task_log`、`runporter_self_test`。先试 `$runporter 工作机 查看远程开发权限和可用任务`。选择设备后，`development` 显示补丁开关、可用任务和任务不可用的原因。

- **改代码**。服务端和设备端须已配置[隔离补丁](docs/runporter-workspaces.md#隔离补丁)。只能编辑当前项目下列入 `patchPaths` 的文件。改动留在共享草稿中，由所有者审阅后应用。
- **编译与测试**。任务和日志可能涉及整个工作区，仅在已授权并选中根目录 `.` 时开放。上例的 `src` 子目录仍可编辑获准的文件。若提示 `upgrade-service`，请升级并重启服务。任务名以两端登记的清单为准，仍需通过原有审批。
- **示例**。对于已绑定整个工作区、允许修改 `src/main.c` 并登记了 `build` 和 `test` 的设备，可以说 `$runporter 工作机 修复 src/main.c 的编译错误，用草稿运行 build 和 test，展示结果`。

### 只读工具

| 需求 | MCP 工具和限制 |
| --- | --- |
| 选择与读取 | `runporter_devices`、`list`、`stat`、`read`、`search`、`batch_read`。以下工具也都有 `runporter_` 前缀。 |
| 文件名和目录树 | `find` 支持 `*`、`?`，`tree` 默认两层。`depth` 最大 16，`exclude` 按名称排除。分页时保留原参数，传回一次性 `cursor`。单目录仍受执行器 1024 项限制。 |
| 文件尾部 | `tail` 从末尾最多扫描 256 KiB，先按 `filter` 过滤再取 `lines` 行，默认 50，最多 1000。`partialScan` 表示未扫描整个文件。 |
| 图片 | `image` 读取授权的 PNG（非交错）和 JPEG，原图最多 1 MiB、800 万像素。设备端独立进程在无宿主接口的 WebAssembly 环境中解码，`image` 只传回最多 44,000 字节的 JPEG 缩略图，MCP 响应仍限 64 KiB。 |
| 设备信息 | `info` 默认只显示连接信息。在两端的 `policy.views` 设置 `{"info":true}` 并递增授权版本后，返回系统、架构、Node 版本、内存和可用的磁盘容量。 |
| 已有实验 | `runporter_results` 列出当前项目已发布的摘要，按 `id` 查看指标。无需构建授权，查询不会启动任务。 |
| Git | `git_status` 和 `git_diff` 对照本地审阅的提交基线，仅比较指定文件和当前工作区。不会读取远端索引、执行钩子或开放 `.git`。 |
| Git 导出快照 | 基线导出时可选 `--metadata`。`git_branch`、`git_history`、`git_changes` 分别查看导出时的分支、选定文件的历史和授权范围内的变更。 |
| macOS 与 Linux 桌面 | `present-screen` 需要登录用户在本机确认截取与发送，详见[桌面确认](docs/runporter-workflows.md#5-远程辅助)。 |
| Windows 桌面 | `windows`、`window_capture` 和 `screenshot` 需要额外授权，详见[窗口共享](docs/runporter-views.md)。 |

桌面排查时，`runporter_info.desktop` 返回 `caller-disabled` 表示未启用 `--desktop`，`workspace-disabled` 表示工作区未声明共享。即使已配置，截图仍要校验项目并在设备上预览确认。

### Git 基线

由项目所有者在受信仓库根目录中导出明确批准的 HEAD 文件。用真实的安装路径和 Git 绝对路径。将输出放在项目外的私有目录，审阅后通过可信渠道交给调用账号。

```sh
umask 077
node /opt/runporter/bin/git-base.js /usr/bin/git --policy "$HOME/policy.json" --root src main.c util.c > "$HOME/reviewed-base.json"
runporter skill bind-base app --alias 工作机 --root src --project 文档=docs < "$HOME/reviewed-base.json"
```

此例假设仓库根对应工作区的 `src`。`policy.json` 只包含设备当前启用的 `policy` 对象，由所有者提供。不要复制整份设备配置、配对凭据或私钥。导出时核对当前目录与策略中的实际路径，并逐文件检查 `stat` 和 `read`。绑定时设备须在线。设备、工作区、根目录或策略发生变化后，需要重新导出和绑定。校验和用于检查文件完整性，仍须通过可信渠道核实来源。旧版基线要先 `unbind` 再重新绑定。

基线包含源码，限 16 个 UTF-8 文件、每个 128 KiB、总计 512 KiB。每次查询仍要通过当前文件的授权。仅换行符不同会单列。更换提交后需重新导出。普通 `bind` 或 `unbind` 会移除基线。设备撤权不会删除已交给调用账号的资料。

## SSH 开发模式

需要看工程外日志或非 Git 源码时，参阅[临时 SSH 排障](docs/runporter-diagnostics.md#临时-ssh-排障)。所有者预览后用 `dev-host <策略> --diagnose 30` 现场授权，调用端用 `runporter_dev_inspect` 查询。只看实验结果可用 `runporter --profile win results --project 全部`，沿用已配对的只读文件通路。

在**独立开发副本**上运行选定的 Git、编译和测试操作。正式只读项目继续用 `runporter`。只读会话不要注册 `runporter_dev`，也不要共享开发账号、维护连接或管理权限。

```text
Codex → 本机 Unix 套接字 → 独立持钥代理 → SSH 子系统 runporter-dev-v1 → 固定任务和 Git 副本
```

**升级须重新配对。** 旧版 `--ssh-dev lab`、原始 `command`、通用标准输入和普通 SSH Shell 入口已移除。先停止旧进程，撤下旧登录公钥并终止旧会话。使用新的私有目录和密钥，别把新公钥追加进系统 SSH 的 authorized_keys。两端安装同一版[独立包](docs/runporter-headless.md)，Windows 按[原生安装指南](docs/runporter-windows.md)编译辅助程序。

### 1. 分离账号并生成登录密钥

- macOS 或 Linux 上分别使用 Codex 账号（示例 UID 501）和独立代理账号（示例 UID 502）。两个 UID 都须非 root 且互不相同。用 `id -u` 核实各自的 UID。由管理员创建代理拥有的套接字目录，例如 `/var/run/rp-dev`，权限 `0711`。不要让 Codex 写入安装目录、切换到代理身份或使用管理员 SSH 连接。
- 在**代理账号**的终端设置 `export RUNPORTER_HOME="$HOME/.runporter-dev"`，执行 `runporter dev init lab`。代理私有目录权限为 `0700`，持久化登录私钥为 `0600`。只把 `publicKey` 交给设备所有者，之后可用 `runporter dev public lab` 查看。
- 设备端用专用标准账号和可丢弃的独立 Git 仓库。先检查它不能访问正式项目、其他用户目录或签名凭据。不同信任等级必须分账号和运行环境。构建和测试仍能运行项目代码，须使用隔离虚拟机或等效系统限制。SSH 任务不继承受限隧道的沙箱、审批、日志和快照。

### 2. 在设备上登记固定任务

由管理员在工程外创建只读的 `dev-host.json`。以下例子假定两个已有 HEAD 的干净 Git 仓库，.NET 的生成目录已在可信基线中忽略。用实际 SID、规范绝对路径和登录公钥替换示例值。Windows 文件及目录应由管理员控制，开发账号仅需读取配置。使用 `windows-doctor` 验证标准账号。程序路径不能位于项目中。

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

在 Windows 开发账号终端从安装目录启动。

```powershell
$env:RUNPORTER_HOME = Join-Path $env:USERPROFILE '.runporter-dev'
node bin/runporter windows-doctor
node bin/runporter dev-host 'C:\Program Files\RunPorterDev\dev-host.json'
```

Linux 和 macOS 把 `account` 改成设备账号的数字 UID，改用当地 Git 和程序的绝对物理路径。在专用账号下设置 `RUNPORTER_HOME`，执行 `runporter dev-host /etc/runporter/dev-host.json`。策略文件及父目录应由 root 管理且不可由组或其他用户写入。

默认只监听回环。跨设备可将 `listen` 设为明确的局域网或私网 IPv4，或通过单独管理的可信回环转发接入。无需修改系统 SSH 服务。端点仅接收专用子系统，拒绝普通命令、Shell、PTY、其他子系统和 SSH 转发。记录启动输出的主机公钥并独立核实。Windows 主机私钥使用当前用户 DPAPI 保护。

### 3. 配对并启动代理

在代理账号下复制审阅后的设备配置作为 `reviewed.json`，保持 `account` 和 `projects` 一致。删除 `loginKey` 和 `listen`，添加 `"host":"127.0.0.1"`、`"hostKey":"ssh-ed25519 已核实的设备主机公钥内容"`、`"aliases":["测试机","lab-win"]`。填入代理实际可达的地址和端口。主机公钥和登录公钥不能混用。

```sh
runporter dev pair lab < reviewed.json
runporter dev list
runporter dev serve 501 /var/run/rp-dev/broker.sock lab
```

配对需要设备在线。代理核对主机密钥、账号、任务清单和实际工作区身份，固定 Git HEAD。多设备可使用 `lab,other` 名单。拒绝别名冲突、重复或嵌套根、链接和工作区替换。项目选择只在代理已登记的范围内生效。

### 4. 用 CLI 或 Codex 验收

在 **Codex 账号**下执行。先将 `VERSION` 设为读取结果中的 `version`。补丁只接受 UTF-8 的 `@@` 区块，末尾换行，最多 32 KiB，不带文件头或路径。目标文件由任务指定。

```sh
runporter dev doctor 502 /var/run/rp-dev/broker.sock 测试机 计算器
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 计算器 read
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 计算器 patch --stdin "$VERSION" < change.hunk
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 计算器 build
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 计算器 test
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 计算器 diff
runporter dev run 502 /var/run/rp-dev/broker.sock 测试机 工具 status
```

代理一次只接收一个调用端。完成 CLI 验收后再打开 Codex。安装新版 Skill，在独立开发会话使用以下入口。

```toml
[mcp_servers.runporter_dev]
command = "/opt/runporter/bin/runporter"
args = ["mcp", "--ssh-dev", "502", "/var/run/rp-dev/broker.sock"]
tool_timeout_sec = 160
```

```text
$runporter SSH 开发 列出设备
$runporter SSH 开发 测试机 计算器 编译，修复报错，运行测试并展示全部差异
$runporter SSH 开发 测试机 工具 查看 Git 状态
```

- `runporter_dev_projects` 空参数只列举。选择须同时给出设备和项目，切换或空闲五分钟后旧选择失效。任务执行中禁止切换。`runporter_dev_doctor` 检查项目和工具，`runporter_dev_run` 只接受登记任务。没有命令文本参数，固定程序以参数数组启动，工作目录独立传递。
- Windows 任务仅继承白名单内的环境变量。使用 .NET 时，在专用账号下验证 SDK 和 NuGet 还原。首次验收可用不依赖外部包的项目，在受保护的 `NuGet.Config` 中设置 `<packageSources><clear /></packageSources>`，确认能离线编译。不要向该账号复制个人 NuGet 凭据。
- 每个 `patch` 必须配套相同文件的 `read` 和全项目 `diff`。只编辑已跟踪的普通非可执行文本。保护常见构建入口和任务参数中的文件。出现范围外修改、已暂存变更、新增非忽略文件或删除时返回 `dev-review-required`，由所有者在本机检查，不能视为无差异。Git 忽略项和仓库外文件不在差异报告中。任务输出仅返回有界尾部，检查 `exitCode`、`stderr` 和 `truncated`。
- 执行超时默认 120 秒，最多 900 秒。断线、超时或撤权后远端进程可能仍在运行。若结果未知，保留 `dev-pending.json` 并暂停后续操作，重启也不自动重试。所有者停止相关进程，核对远端进程、完整 Git 状态和产物，确认安全后在有标记的一端执行 `runporter dev resolve`（代理）或 `runporter dev-host --resolve`（设备），再启动服务。
- 配置、工具或 HEAD 变化后核实原因，重启设备端，用 `runporter dev update lab < reviewed.json` 重新核对，再重启代理。更换主机或账号须重新配对。撤销时先停止设备端和代理，移除设备策略中的授权，再用 `runporter dev remove lab` 删除代理本地配置和密钥，最后移除 Codex 入口。

## 多项目切换

`runporter profile list` 查看本机绑定，`runporter profile use app` 设置 CLI 默认值。`--profile` 只影响一次调用，也可以[按本地目录选择](docs/runporter-workspaces.md#按项目选择入口)。

- **同一工作区**　每次绑定都要用 `--root` 指定默认目录，`--project 名称=路径` 均从工作区根起算。支持中文和英文别名。`bind` 整体替换该 profile 的映射。只有明确希望访问整个工作区时才配置 `.`。
- **跨工作区**　为另一个已授权 profile 执行 `runporter skill bind api --root src`，将启动参数改为 `["mcp", "--skill", "app,api"]` 并重开会话。随后用 `$runporter api 列出文件` 和 `$runporter app 搜索 timeout` 切换。无需修改 CLI 默认值。
- **选择有效期**　`devices({})` 只列出入口。用 `{"target":"工作机","project":"文档"}` 选择唯一已验证的入口。文件调用必须同时提交返回的 `selection` 和带 `root` 前缀的工作区相对路径。重新发现、切换、超过五分钟、重连或变更配置后需重新选择。出现歧义、入口不可用、映射丢失或解绑时停止选择，不回退到工作区根。
- **隔离**　配置保存在调用账号私有的 `RUNPORTER_HOME`（默认 `~/.runporter`），每次操作复核。`runporter skill unbind app` 撤下映射，长期移除须同步更新启动名单。删除再创建 profile 需要重新绑定并重启 MCP。`--skill` 默认禁用任务和补丁，按需[启用远程开发](#用已配对设备远程开发)。独立账号和服务端、设备端授权仍是跨项目隔离的基础，项目别名不能撤销其他客户端已有的权限。

## 权限与安全

- **先用合成数据验证。** 当前版本用于受控环境。服务默认只监听回环地址。跨机可使用可信转发或显式配置固定证书指纹的 WSS 直连。调用账号只使用请求入口，审批、管理与设备凭据分开保管。详见[身份隔离](docs/runporter-access.md)与[权限矩阵](docs/runporter-permissions.md)。
- **按数据敏感度授权。** 宿主可能把读取的文件和任务输出发送给模型服务。MCP 单次响应上限为 64 KiB，允许读取的内容可以分次取回。
- **断开前保留草稿。** 同一入口的会话共享内存草稿。默认情况下，断线、下线或重载授权会丢弃草稿，设备所有者应提前审阅或导出。启用[加密恢复](docs/runporter-workflows.md#recovery)后还需检查本地保留期限。SSH 开发副本中的改动会直接留在磁盘上。设备丢失时可[撤销登记](docs/runporter-headless.md#调用降权与撤销)。

## 项目来源与许可

RunPorter 基于 [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) 开发，使用独立的 `runporter/1` 协议。原版客户端与部署说明见 [CC Desk Tunnel 指南](docs/ccdt.md)。

[v2 源码](apps/runporter-v2/) · [v2 快速上手](apps/runporter-v2/docs/QUICKSTART.md) · [v1 源码](apps/runporter/) · [测试与实施计划](docs/runporter-plan.md) · [Apache License 2.0](LICENSE) · [第三方声明](NOTICE)
