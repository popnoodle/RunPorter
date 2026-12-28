# RunPorter

简体中文 · [English](README.en.md) · [快速开始](#快速开始) · [平台支持](#平台支持) · [接入 MCP](#接入-mcp) · [多项目切换](#多项目切换) · [权限与安全](#权限与安全)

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
| Windows x64 | 原生只读设备端 | 单个本地 NTFS 项目的检索、读取和下载 | [连接 Linux 服务](docs/runporter-windows.md) · [连接 macOS 服务](docs/runporter-mac-windows.md) |

表中列出已实测的角色和能力。Windows 设备端尚未开放写入、补丁或任务执行。其他平台上的客户端可以通过受信的远程会话使用服务主机上的 CLI 或 MCP。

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

## 多项目切换

每个 profile 记录设备、工作区和请求入口。用 `profile add` 添加其他项目后，可以列出所有绑定并设置默认项目。

```sh
runporter profile list
runporter profile use app
```

`--profile` 只影响单次调用。也可以[按本地项目目录自动选择](docs/runporter-workspaces.md#按项目选择入口)。MCP 启动时绑定项目，切换后需新开会话。需要隔离访问权限时，给不同项目分配独立调用账号和授权。

## 权限与安全

- **先用合成数据验证。** 当前版本用于受控环境。服务只监听回环地址，跨机连接需可信转发。调用账号只使用请求入口，审批、管理与设备凭据分开保管。详见[身份隔离](docs/runporter-access.md)与[权限矩阵](docs/runporter-permissions.md)。
- **按数据敏感度授权。** 宿主可能把读取的文件和任务输出发送给模型服务。MCP 单次响应上限为 64 KiB，允许读取的内容可以分次取回。
- **断开前保留草稿。** 同一入口的会话共享内存草稿。断线、下线或重载授权会丢弃草稿，设备所有者应提前审阅或导出。设备丢失时可[撤销登记](docs/runporter-headless.md#调用降权与撤销)。

## 项目来源与许可

RunPorter 基于 [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) 开发，使用独立的 `runporter/1` 协议。原版客户端与部署说明见 [CC Desk Tunnel 指南](docs/ccdt.md)。

[源码](apps/runporter/) · [测试与实施计划](docs/runporter-plan.md) · [Apache License 2.0](LICENSE) · [第三方声明](NOTICE)
