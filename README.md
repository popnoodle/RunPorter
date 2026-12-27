# RunPorter

**通过命令行或 MCP，在授权设备上读写文件、运行任务。**

简体中文 · [English](README.en.md) · [安装与配置](docs/runporter-headless.md) · [权限与沙箱](docs/runporter-permissions.md) · [验收记录](docs/runporter-headless.md#codex-交互验收记录)

RunPorter 是一个无界面的远程执行服务。例如，Linux 服务器上的 Codex 可以读取 Mac 工作区里的文件，交给你确认后，在 Mac 上运行预先登记的测试任务。源代码和工具链可以留在 Mac 上。调用方会收到授权读取的内容和任务输出。

普通终端和 CI 可以直接使用 CLI，无需模型账号。接入 Codex 时，登录、会话和工具确认由 Codex 管理。

> [!IMPORTANT]
> 当前版本用于受控测试。每个服务实例连接一台设备，最多可登记 16 个独立授权的工作区。调用端可用[项目配置](docs/runporter-workspaces.md)切换设备和工作区。服务只监听回环地址，跨机使用时需另行配置可信转发。请先使用临时目录和合成数据验证权限。

## 工作方式

```text
调用端      终端 / CI / Codex
              │ CLI 或受限 MCP
              ▼
Linux 服务  核验调用账号、检查授权、处理审批、记录回执
              ▲
              │ 设备主动建立 WSS 连接，SSH 通道承载请求
              │
目标设备    设备管理进程 ── 独立执行账号 ── 授权工作区
```

| 入口 | 可用操作 |
| --- | --- |
| 文件 CLI | 列目录、查看元数据、搜索、读取、下载、创建、写入、上传、应用单文件补丁、移动、删除。整文件上限 1 MiB，较大文本可按行分段或批量读取。 |
| 命令 CLI | `run` 执行登记任务，`task-log` 按行筛选并回看日志。显式启用普通命令后，可用 `exec` 提交程序和参数。 |
| MCP | 默认提供设备查询、目录、元数据、带上下文的搜索、UTF-8 文本窗口和批量读取。单次响应上限 64 KiB。可选一个固定任务和日志。双方明确授权后，可用 [`--allow-patch`](docs/runporter-workspaces.md#隔离补丁) 修改隔离副本。 |
| [设备所有者 CLI](docs/runporter-workspaces.md#本地审阅与交付) | 查看累计差异、导出 Git 补丁、单文件撤销。所有者可在本机逐文件确认后应用到另一份 Git 工作区。 |
| 审批与管理 | 独立账号处理单次批准、有限会话授权、拒绝和撤销。断线后可按请求 ID 核对结果，已派发操作不会自动重放。 |

## 快速开始

### 从源码构建

在仓库根目录使用 Node.js 24 和 npm。POSIX 执行器需要 `/usr/bin/python3`。测试依赖与平台要求见[本地检查](docs/runporter-plan.md#基线检查)。

```sh
npm ci
node apps/runporter/bin/runporter.ts --help
npm run test:runporter
npm run package:runporter
```

构建会在新目录验证精简依赖安装，并在 `dist/` 生成独立的 `runporter-*.tar.gz` 和 SHA-256 校验文件。独立包无需 Electron 或模型 SDK。

### 连接第一台设备

1. 按[安装说明](docs/runporter-headless.md#独立安装)解包，并按[身份与入口](docs/runporter-access.md#身份与入口)分配独立账号。
2. 通过私有管道把服务端 `enroll` 的一次性输出交给设备端 `register`。两端分别审核工作区、任务和权限配置。
3. 按[登记与启动](docs/runporter-headless.md#登记与启动)启动 `runporter serve` 和设备执行器，核对证书指纹后运行 `runporter online`。
4. 在服务端的调用账号中执行下面的示例。示例沿用安装说明中的服务 UID、套接字、文件和任务，请按实际配置替换。

```sh
export RUNPORTER_SERVICE_UID=2100
export RUNPORTER_SOCKET=/run/runporter/service/request.sock
runporter devices
runporter list dev-linux demo
runporter read dev-linux demo proof.txt
runporter run dev-linux demo check
```

接入 Codex 时，将[受限 MCP 入口](docs/runporter-headless.md#宿主与-codex)配置在调用账号下。只向宿主提供请求套接字。宿主确认和 RunPorter 的设备授权分别生效。

## 安全须知

- **分开设置审批和沙箱。** 对只需查看文件的调用者选择 `read-only`。需要运行任务时，可从 `workspace`、固定任务和禁止普通命令开始。关闭沙箱会扩大可访问范围。
- **核对构建入口。** 同时启用隔离补丁和固定任务时，在两端按任务登记 [`entryPaths`](docs/runporter-workspaces.md#隔离补丁)。审阅时核对目标分支和提交 ID。远端不能代替所有者确认应用。
- **限制数据返回。** 只开放可以交给调用方的文件和任务。模型宿主可能将工具返回的内容发送给模型服务。请将账号凭据、密钥和服务状态目录放在工作区以外。
- **保护登记信息。** 默认状态目录为 `~/.runporter`。不要把登记输出、真实配置、认证文件、套接字或审计数据库提交到仓库。测试结束后撤销临时设备，并核对旧令牌已失效。

## 已验证的范围

| 环境 | 验收结果 |
| --- | --- |
| [Linux x86_64](docs/runporter-linux.md) | 独立安装、多账号、文件操作、任务隔离、审批、重连、降权和撤销。 |
| [macOS arm64](docs/runporter-macos.md) | 隔离快照、可选的同 UID Git 工作树、离线 Clang 编译与链接、进程回收。生产多账号部署待验证。 |
| [Codex 跨机测试](docs/runporter-headless.md#google-cloud-到本机-mac) | Linux 上的真实 Codex 读取 Mac 合成样本，经单次确认执行断网任务。受保护路径在服务端被拒，两端回执一致。 |
| [Codex 隔离写入](docs/runporter-macos.md#隔离补丁与编译验收) | 本机与 Google VPS 的 Codex 均完成两轮补丁、Clang 编译、日志诊断与修复。设备端另在临时 Git 工作区验证本地审阅和应用。 |

Windows 执行后端、macOS 生产多账号部署和公网部署尚未验收。详见[实施计划](docs/runporter-plan.md)、[文件接口](docs/runporter-files.md)和[权限决策表](docs/runporter-permissions.md)。

## 项目来源与许可

RunPorter 基于 [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) 开发。新服务位于 [apps/runporter](apps/runporter/)，使用独立的 `runporter/1` 协议。仓库仍保留上游客户端和服务端，原有 `ccdt` 命令、桌面下载与部署步骤见 [CC Desk Tunnel 使用说明](docs/ccdt.md)。

[Apache License 2.0](LICENSE) · [第三方声明](NOTICE)
