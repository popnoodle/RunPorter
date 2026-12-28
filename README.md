# RunPorter

简体中文 · [English](README.en.md) · [快速开始](#快速开始) · [平台支持](#平台支持) · [接入 MCP](#接入-mcp) · [Codex Skill](#codex-skill) · [多项目切换](#多项目切换) · [权限与安全](#权限与安全)

**让终端、CI 和 AI 助手按授权访问不同设备上的项目，使用目标设备已有的工具链构建和测试。**

RunPorter 是一个跨设备开发工具。你可以从笔记本检索工作站上的代码，也可以让 CI 在装好 SDK 的构建机上跑测试。设备所有者为每个工作区指定可读文件、可运行的任务，以及哪些操作需要人工确认。

| 我想做什么 | 怎么用 |
| --- | --- |
| 查另一台设备上的代码 | [搜索并返回上下文](docs/runporter-workspaces.md#按行读取与搜索)，按行或批量读取文件。 |
| 在指定环境里跑构建和测试 | 提前登记任务，按名称运行。用 [`task-log`](docs/runporter-workspaces.md#构建快照和任务日志) 筛选错误或查看末尾几行。 |
| 让 AI 尝试修复错误 | 允许它对指定文件提交[隔离补丁](docs/runporter-workspaces.md#隔离补丁)，用草稿重新构建，再由设备所有者[审阅和应用](docs/runporter-workspaces.md#本地审阅与交付)。 |
| 在脚本中传输文件 | 单独授权 CLI [下载、上传或更新文件](docs/runporter-files.md)，写入时可核对原文件摘要。 |

## 工作方式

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

连接真实设备时，按以下顺序配置。

1. 在 Linux 或 macOS 上运行 `npm run package:runporter`，使用 `dist/` 下的归档和校验文件在两端安装同一版本。
2. 根据下表选择配置指南，分配账号、登记设备并核对两端策略。通用步骤见[安装与登记](docs/runporter-headless.md)。
3. 启动 `runporter serve`，建立可信转发，再启动设备执行器和 `runporter online`。设备状态应为 `verified`。

### 平台支持

| 平台 | 可运行的角色 | 设备端能力 | 配置指南 |
| --- | --- | --- | --- |
| Linux x86_64 | 服务端、CLI / MCP、设备端 | 文件读写、隔离补丁、构建与测试 | [多账号配置](docs/runporter-headless.md#登记与启动) · [任务隔离](docs/runporter-linux.md) |
| macOS arm64 | 服务端、CLI / MCP、设备端 | 文件读写、隔离补丁、构建与测试 | [构建与修复全流程](docs/runporter-build-guide.md) · [任务隔离](docs/runporter-macos.md) |
| Windows x64 | 原生设备端，默认只读 | 独立 NTFS 工作区、可选隔离草稿、实验性固定构建和[经确认的窗口共享](docs/runporter-views.md) | [连接 Linux 服务](docs/runporter-windows.md) · [连接 macOS 服务](docs/runporter-mac-windows.md) |

Windows 文件账号始终只读。另一标准账号通过后台任务运行隔离构建。已实测 Go、MSVC、Node、离线 .NET 8 和 [Unity C# 脚本编译](docs/runporter-workflows.md#csharp)。支持从自定义编辑器目录导入引用，已用 Unity 2022.3.12f1 和 C# 9.0 验证编译修复流程。完整 Editor 和 Player 打包尚未验收。其他平台可通过可信远程会话使用服务主机上的 CLI 或 MCP。

## 后台任务与设备管理

[跨设备配置与验收](docs/runporter-workflows.md)覆盖安装、升级、回滚、自启、多工作区、设备直连和本地交付。此分支使用文件能力版本 11，服务和设备要配套升级。保留只读策略即可沿用现有权限。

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

### 只读工具

| 需求 | MCP 工具和限制 |
| --- | --- |
| 选择与读取 | `runporter_devices`、`list`、`stat`、`read`、`search`、`batch_read`。以下工具也都有 `runporter_` 前缀。 |
| 文件名和目录树 | `find` 支持 `*`、`?`，`tree` 默认两层。`depth` 最大 16，`exclude` 按名称排除。分页时保留原参数，传回一次性 `cursor`。单目录仍受执行器 1024 项限制。 |
| 文件尾部 | `tail` 从末尾最多扫描 256 KiB，先按 `filter` 过滤再取 `lines` 行，默认 50，最多 1000。`partialScan` 表示未扫描整个文件。 |
| 图片 | `image` 读取授权的 PNG（非交错）和 JPEG，原图最多 1 MiB、800 万像素。设备端独立进程在无宿主接口的 WebAssembly 环境中解码，`image` 只传回最多 44,000 字节的 JPEG 缩略图，MCP 响应仍限 64 KiB。 |
| 设备信息 | `info` 默认只显示连接信息。在两端的 `policy.views` 设置 `{"info":true}` 并递增授权版本后，返回系统、架构、Node 版本、内存和可用的磁盘容量。 |
| Git | `git_status` 和 `git_diff` 对照本地审阅的提交基线，仅比较指定文件和当前工作区。不会读取远端索引、执行钩子或开放 `.git`。 |
| Git 导出快照 | 基线导出时可选 `--metadata`。`git_branch`、`git_history`、`git_changes` 分别查看导出时的分支、选定文件的历史和授权范围内的变更。 |
| macOS 与 Linux 桌面 | `present-screen` 需要登录用户在本机确认截取与发送，详见[桌面确认](docs/runporter-workflows.md#5-远程辅助)。 |
| Windows 桌面 | `windows`、`window_capture` 和 `screenshot` 需要额外授权，详见[窗口共享](docs/runporter-views.md)。 |

### Git 基线

由项目所有者在受信仓库根目录中导出明确批准的 HEAD 文件。用真实的安装路径和 Git 绝对路径。将输出放在项目外的私有目录，审阅后通过可信渠道交给调用账号。

```sh
umask 077
node /opt/runporter/bin/git-base.js /usr/bin/git --policy "$HOME/policy.json" --root src main.c util.c > "$HOME/reviewed-base.json"
runporter skill bind-base app --alias 工作机 --root src --project 文档=docs < "$HOME/reviewed-base.json"
```

此例假设仓库根对应工作区的 `src`。`policy.json` 只包含设备当前启用的 `policy` 对象，由所有者提供。不要复制整份设备配置、配对凭据或私钥。导出时核对当前目录与策略中的实际路径，并逐文件检查 `stat` 和 `read`。绑定时设备须在线。设备、工作区、根目录或策略发生变化后，需要重新导出和绑定。校验和用于检查文件完整性，仍须通过可信渠道核实来源。旧版基线要先 `unbind` 再重新绑定。

基线包含源码，限 16 个 UTF-8 文件、每个 128 KiB、总计 512 KiB。每次查询仍要通过当前文件的授权。仅换行符不同会单列。更换提交后需重新导出。普通 `bind` 或 `unbind` 会移除基线。设备撤权不会删除已交给调用账号的资料。

## 多项目切换

`runporter profile list` 查看本机绑定，`runporter profile use app` 设置 CLI 默认值。`--profile` 只影响一次调用，也可以[按本地目录选择](docs/runporter-workspaces.md#按项目选择入口)。

- **同一工作区**　每次绑定都要用 `--root` 指定默认目录，`--project 名称=路径` 均从工作区根起算。支持中文和英文别名。`bind` 整体替换该 profile 的映射。只有明确希望访问整个工作区时才配置 `.`。
- **跨工作区**　为另一个已授权 profile 执行 `runporter skill bind api --root src`，将启动参数改为 `["mcp", "--skill", "app,api"]` 并重开会话。随后用 `$runporter api 列出文件` 和 `$runporter app 搜索 timeout` 切换。无需修改 CLI 默认值。
- **选择有效期**　`devices({})` 只列出入口。用 `{"target":"工作机","project":"文档"}` 选择唯一已验证的入口。文件调用必须同时提交返回的 `selection` 和带 `root` 前缀的工作区相对路径。重新发现、切换、超过五分钟、重连或变更配置后需重新选择。出现歧义、入口不可用、映射丢失或解绑时停止选择，不回退到工作区根。
- **隔离**　配置保存在调用账号私有的 `RUNPORTER_HOME`（默认 `~/.runporter`），每次操作复核。`runporter skill unbind app` 撤下映射，长期移除须同步更新启动名单。删除再创建 profile 需要重新绑定并重启 MCP。Skill 模式禁用任务和补丁。独立账号和服务端、设备端授权仍是跨项目隔离的基础，项目别名不能撤销其他客户端已有的权限。

## 权限与安全

- **先用合成数据验证。** 当前版本用于受控环境。服务默认只监听回环地址。跨机可使用可信转发或显式配置固定证书指纹的 WSS 直连。调用账号只使用请求入口，审批、管理与设备凭据分开保管。详见[身份隔离](docs/runporter-access.md)与[权限矩阵](docs/runporter-permissions.md)。
- **按数据敏感度授权。** 宿主可能把读取的文件和任务输出发送给模型服务。MCP 单次响应上限为 64 KiB，允许读取的内容可以分次取回。
- **断开前保留草稿。** 同一入口的会话共享内存草稿。断线、下线或重载授权会丢弃草稿，设备所有者应提前审阅或导出。设备丢失时可[撤销登记](docs/runporter-headless.md#调用降权与撤销)。

## 项目来源与许可

RunPorter 基于 [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) 开发，使用独立的 `runporter/1` 协议。原版客户端与部署说明见 [CC Desk Tunnel 指南](docs/ccdt.md)。

[源码](apps/runporter/) · [测试与实施计划](docs/runporter-plan.md) · [Apache License 2.0](LICENSE) · [第三方声明](NOTICE)
