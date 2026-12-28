# RunPorter — 通用跨平台远程设备执行服务

**已在受控环境完成跨机部署和验收。** [RunPorter](../README.md) 基于 CC Desk Tunnel（CCDT）裁剪，提供一套可独立安装的设备服务。普通终端、CI、Claude Code、Codex、Antigravity 等都通过相同的接口调用。调用方自行管理模型、登录和对话。RunPorter 管理设备、授权、执行、审计与撤销。无需模型账号、Agent SDK、桌面界面或特定会话管理器。

基线为 [上游 16cdf21](https://github.com/sun168567/cc-desk-tunnel/commit/16cdf217872f76bf4b316f58df5371b3ce59a935)，领先 v0.3.33 共 25 个提交。两者的协议常量均为 38，兼容性由实测确认。RunPorter 的 `main` 收录已合并的阶段成果，保留上游 LICENSE 和 NOTICE。

## 实施进度

[独立工作区](../apps/runporter/package.json)已完成阶段 1 的原版对照里程碑。阶段 2 已接入[结构化文件操作与路径预检](runporter-files.md)、[本地身份、执行账号与人工审批](runporter-access.md)以及 [Linux](runporter-linux.md) 和 [macOS](runporter-macos.md) 的命令与隔离任务。新协议默认只开放探针。阶段 3 的 POSIX 独立包、阶段 4 的 CLI 和受限 MCP 已可在测试环境运行。见[无界面安装、CLI 与 MCP](runporter-headless.md)。

| 范围 | 已验证 | 后续工作与限制 |
| --- | --- | --- |
| 阶段 0 | [网络策略](../apps/runporter/src/connection.ts)要求显式选择直连或 HTTP CONNECT。在发送 WebSocket 升级请求前校验证书或固定指纹。强制代理模式下，代理缺失、命中排除规则、代理拒绝或断线均不会回退直连。 | 面向实际部署拓扑的外网出口验收，以及远程任务的独立网络限制。 |
| 阶段 1 | [回环网关](../apps/runporter/src/gateway.ts)与[设备表](../apps/runporter/src/registry.ts)负责认证、限速、心跳、令牌哈希、授权版本和独占代次。[协议 38](../apps/runporter/test/compat.ts)只在测试中加载。 | 原版兼容入口始终留在测试目录。现有 CCDT 客户端和桌面端保持原样。 |
| 阶段 2 传输 | [runporter/1](../apps/runporter/src/transport.ts)分开报告控制在线、承载已配对和探针已验证。双方交换本代公钥，[内存 SSH](../apps/runporter/src/ssh.ts)每个请求使用独立通道，只接受固定执行入口，拒绝原始 Shell、SFTP 和端口转发。 | 无界面设备断线后退避重连，重新握手，不重放操作。文件与命令支持按 ID 核对断线结果。 |
| 阶段 2 权限 | [规则判断](../apps/runporter/src/policy.ts)与[用例](../apps/runporter/test/policy.test.ts)覆盖九种组合、四份示例授权、规则优先级和无人值守拒绝。批量请求采用最严格的决策。 | 每个入口绑定一个主体、一台设备和一个工作区。一条设备隧道可挂接[多个入口](runporter-workspaces.md)。已支持按新版本重载与旧授权草案预览。 |
| 阶段 2 身份和审批 | [本机入口](../apps/runporter/src/local.ts)分别验证请求、审批和管理 UID。文件操作交给独立执行 UID。[审批端](../apps/runporter/bin/runporter.ts)支持单次许可、有限会话复用和拒绝，断开或撤销会清除许可。 | 已验证 Linux 多账号流程。同 UID 只开放共同基础授权。[Mac 服务端](runporter-mac-windows.md)已验证临时独立 UID，macOS 设备多账号仍待验收。Windows 已验证两个普通账号的 SID 隔离。 |
| 阶段 2 文件 | [文件执行器](../apps/runporter/src/files.ts)支持结构化读写、搜索、单文件补丁、移动和删除，提交前检查输入摘要与对象版本。两端用[请求记录](../apps/runporter/src/file-journal.ts)核对断线结果。 | 已验证 macOS 和 Linux 隔离目录。整文件上限 1 MiB，另支持文本窗口和批量读取。[Windows x64](runporter-windows.md) 已实测只读 NTFS。Windows 写入、网络共享和对抗外部并发替换的能力尚未验收。 |
| 阶段 2 Linux 命令 | [命令预检](../apps/runporter/src/commands.ts)核对固定任务、工作副本和执行版本。[Linux 执行器](../apps/runporter/src/linux-command.py)使用 Landlock、命名空间和 seccomp，支持按请求取消、超时回收和逐文件审批回写。 | 验收覆盖 Debian x86_64。仅支持有界输入快照、系统运行时和已有目录内的文件产物。Linux arm64 与实时输入仍待验收。 |
| 阶段 2 macOS 命令 | [macOS 执行器](../apps/runporter/src/darwin-command.py)使用独立工作副本、Seatbelt 和进程组监管。预检和实际启动均验证隔离。普通命令与固定任务复用审批、取消和产物回写流程。 | 已验证 macOS 26.6.2 arm64。依赖私有接口，内存按组采样。同 UID 测试夹具未覆盖生产多账号，Intel Mac、Windows 和实时输入尚未验收。 |
| 阶段 3 无界面运行 | [服务与设备](../apps/runporter/src/runtime.ts)使用独立配置和凭据目录。[打包脚本](../scripts/package-runporter.mjs)生成可脱离仓库安装的运行包，含 Windows 只读设备源码，已在 Linux 完成多账号端到端测试。 | Mac、Windows 和 Google VPS 上的 Codex 已通过 [Windows x64 只读设备跨机验收](runporter-windows.md#windows-加固后验收记录)。保留原仓库的 Desktop 与兼容测试，独立包不依赖 Desktop。 |
| 阶段 4 CLI 与宿主 | [文件 CLI](../apps/runporter/bin/request.ts)和[受限 MCP](../apps/runporter/bin/mcp.ts)复用请求入口。模拟宿主及[真实 Codex 交互验收](runporter-headless.md#codex-交互验收记录)均通过。 | 真实调用覆盖 Linux 同机和 Linux 到 Mac 跨机读取、单次批准的固定任务及路径拒绝。本机和 Google VPS 上的 Codex 另已通过[隔离写入、Clang 编译与诊断修复](runporter-macos.md#隔离补丁与编译验收)。设备所有者另已在临时 Git 仓库通过[累计导出、撤销与本地应用](runporter-workspaces.md#本地审阅与交付)测试。macOS 生产多账号仍待验收。 |

### Codex Skill 与 Windows 只读验收

Mac 的 Codex 通过[单个受信 MCP 入口](../README.md#codex-skill)连接真实 Windows x64 项目。测试保留独立服务和管理 UID、两个 Windows 标准账号、NTFS 只读限制及额外路径拒绝。桌面测试使用单独的交互用户和[临时测试窗口](runporter-views.md)。

| 检查 | 结果 |
| --- | --- |
| 设备和项目 | 中文别名选择、切换两个子项目成功。旧选择、跨项目读取和含越界路径的批量读取被拒绝。 |
| 只读查询 | 目录树、按名查找、日志尾读、PNG 预览与授权后的设备信息返回成功。受保护路径继续拒绝。 |
| Git | 两个经批准的样本与导出的 HEAD 比对，均识别为仅换行符差异。未读取仓库索引。重新绑定到其他根目录、工作区或策略的测试被拒绝。 |
| 请求校验 | 同一条请求连接上，旧代次、旧版本、不同工作区和错误策略摘要均被拒绝，正确绑定可继续读取。无效的选择会撤销前一次选择。 |
| 图片隔离 | 两端独立包都能在设备侧处理 4000 × 2000 PNG。Windows 真实项目图片通过缩略图接口返回 JPEG。设备端和回执端均检查目录项的属性权限。 |
| 桌面 | 仅列出共享标签。客户端断开、MCP 取消和无效项目切换均将预览标为已取消。随后可再次查询窗口。首次预览超时未传图，用户再次请求并确认后，Codex 读出与蓝色测试窗口一致的随机数字。主屏幕请求被拒绝，未验收整屏传图。 |
| 恢复 | 关闭前台程序，撤下临时策略，恢复原服务和设备版本，递增策略版本。关闭测试用 SSH 会话后，Codex 通过正式入口重新选择项目，完成文件属性检查和文件尾读。 |

### 跨机验收记录

Linux x64 测试服务与 macOS arm64 设备均使用 Node 24.22.2。服务只监听回环，通过临时 SSH 转发连通两机。未开放公网监听，未部署常驻服务。两端使用临时目录和一次性设备身份，测试结束后撤销令牌、关闭连接并清理目录。

- **原版对照。** 未修改的 `ccdt login --no-save` 和 `online` 完成协议 38 握手。回显确认执行位置为 Mac。带中文与空格文件名的 524,289 字节二进制样本通过 SFTP 往返，SHA-256 一致，VPS 同名文件未变。只切断承载后，别名保持不变，连接代次更新，再次回显成功。
- **新协议。** macOS 测试子进程只获准连接转发到测试代理的回环端口。直连另一个监听端口被系统拒绝。16 次并发探针复用一组控制与承载连接。切断承载后离线请求立即失败，代理返回 502 时重连失败，恢复后以新代次重新验证。撤销中止在途探针，旧令牌无法再登录。服务收到的 5 条 WSS 连接均来自测试代理。
- **阶段 2 文件。** Linux 服务端通过新协议操作 Mac 临时工作区。524,289 字节的二进制样本往返摘要一致，VPS 同名文件未变。创建、读写、精确补丁、冲突拒绝、移动、搜索和递归删除通过。只读根禁止写入，软链接和未核实的多硬链接读取被拒绝。Mac 完成一次写入后在发送回执前断开连接，服务端记录 `unknown`。第 2 代连接按请求 ID 核对到第 1 代的 `completed`，设备端仅有一条写入记录。
- **阶段 2 macOS 命令。** Google Cloud Linux 服务通过[跨机测试](../apps/runporter/test/isolated/darwin-bridge.py)让 Mac 执行命令和固定任务。冻结输入包含中文和二进制字节。标准输出、标准错误和退出码符合预期。审批分别放行和拒绝两个产物，只有获批文件写入。固定任务返回 Darwin 且不能创建 UDP 套接字。调用方取消和设备撤销发生时，命令及其子进程已在运行，设备最终均记录 `cancelled`。
- **macOS 隔离对照。** [本机测试](../apps/runporter/test/darwin.test.ts)覆盖 TCP、UDP、DNS、控制套接字、禁读样本、独立副本、超时、输出与内存上限、后台进程回收。显式 `off` 可连接同一组回环端口和测试套接字。[模拟沙箱和监控故障](../apps/runporter/test/darwin-boundaries.py)时目标程序启动次数为零。仅测试夹具允许在 Mac 上以同一 UID 通过管道连接，生产入口要求独立执行账号。

- **阶段 4 真实 Codex。** [Google Cloud 到本机 Mac](runporter-headless.md#google-cloud-到本机-mac)经独立请求 UID、回环 WSS 和临时 SSH 转发完成样本读取和一次固定任务。Mac 返回 `Darwin`、断网检查结果与相同样本。受保护路径在 Linux 被拒，未派发到 Mac。两端审计、撤销及清理通过。

### Linux 多账号验收记录

Google Cloud Linux x64 测试机使用 Node 24.22.2，在临时用户、挂载和仅回环网络命名空间内运行[多账号用例](../apps/runporter/test/isolated/accounts.py)。服务、设备管理、文件执行、调用、审批、管理和未授权进程各自使用不同的从属 UID。未添加系统用户或常驻服务。

- 执行器拒绝冒名连接。即使使用 `bypass + off`，也不能读取、替换或删除管理账号专有样本。新建文件属主为执行账号。
- 真实隧道中，跨角色访问、伪造身份和自行批准均失败。审批端离线时写入被拒，允许的读取继续。审批 CLI 核对了输入预览、调用 UID 和执行 UID，并完成单次批准、拒绝和会话复用。同 UID 的第二条连接仍须审批。
- 调用方取消和管理员撤销均未写入待审目标。设备断开，套接字移除。SQLite 审计关联到三个参与 UID，未发现测试输入正文。Linux 回归中 macOS 专属的大小写卷和网络沙箱用例跳过，两项均在 macOS 单独通过。
- **Linux 命令。** [CLI 与多账号隧道](../apps/runporter/test/isolated/accounts.py)验证了执行身份、设备别名、冻结输入、独立标准输出和错误流、退出码、普通命令和固定任务。产物经再次审批才会回写。拒绝目标和发生版本冲突的文件保持不变。运行中取消或撤销后，设备记录 `cancelled`。
- **隔离对照。** [执行器检查](../apps/runporter/test/isolated/linux.py)验证工作区不能接触宿主样本、控制套接字、TCP、UDP 和 DNS，关闭沙箱的对照能连接同一测试回环端口。脱离会话的子进程、超时、输出超限和不安全产物检查通过。[模式检查](../apps/runporter/test/isolated/modes.ts)确认 `bypass + workspace` 仍在副本运行，`off` 下登记任务仍隔离，执行账号拒绝越过其允许的沙箱范围。
- **独立包。** [多账号 CLI 验收](../apps/runporter/test/isolated/standalone.py)在新目录安装精简依赖，验证登记、上线、查询、带中文与空格路径的 524,544 字节文件往返、摘要冲突、固定任务、重连、在线降权、离线、自撤销和旧凭据拒绝。
- **模拟宿主。** [无模型测试](../apps/runporter/test/isolated/host.py)从真实登录 UID 经 MCP 读取样本，核对固定断网任务输出，并验证受保护路径和未登记任务被拒。Codex CLI 的 `mcp get` 另行检查配置。
- **真实宿主。** 用户登录官方 Codex CLI 后，在新建的测试环境使用受限 MCP。Codex 发现设备、读取样本、经用户单次确认执行 `check`，最后收到受保护路径的拒绝。将 Codex 返回的请求 ID 与[两端审计](../apps/runporter/test/isolated/standalone.py)核对后，确认设备只执行一次读取和一次固定任务。测试后撤销登记并验证旧令牌失效。
- **验收范围。** 上述结果只覆盖隔离测试链路。新协议的 `verified` 表示固定探针往返成功，不能据此推断文件、命令或任务已获授权。外网部署前仍须按阶段 0 核实实际中转与服务端所见来源。

## 第一版交付边界

```text
普通终端 / CI / 任意 Agent
            │  CLI 或受限 MCP，后续可接 SDK
            ▼
RunPorter Server（认证、授权、审批、审计、取消）
            │  设备主动建立 WSS，HTTP/2 承载 SSH
            ▼
RunPorter Client（权限模式、文件操作、任务与命令执行）
```

- **设备端**运行无界面的 online 客户端。设备所有者在设备端维护本机 `workspace` 目录映射、额外只读根 `readRoots`、登记任务 `tasks` 与该设备允许的权限上限（最高 `approvalMode`、最低 `sandbox`）。Agent 不能修改这些设置。
- **服务端**由专用低权限身份运行，独占隧道、临时 SSH 身份和设备注册表。按本地调用者 `subject` 绑定设备、工作区、审批模式、沙箱、额外只读根 ID、规则与 `onAsk`。两端独立核验，取最严格结果。首版仅开放本机调用接口，后续跨主机 API 另行设计认证。
- **本地身份**由服务端按受控 Unix 套接字和 `SO_PEERCRED` 验证。请求、审批、管理分别鉴权。不同权限的调用者优先使用独立 UID。同 UID 仅在挂载命名空间隔离通过实际连接测试后才能分别授权，否则只开放共同最小权限。现有 [Landlock 脚本](../apps/server/src/landlock-run.py) 不能单独承担套接字隔离。
- **调用端**只提交结构化请求。CLI 负责参数和显示，MCP、SDK 与 Skill 可选。全部请求经同一授权路径，Agent 看不到私钥、复用套接字、通用 SSH 配置或其他设备清单。宿主原生文件和 Shell 工具仍默认操作本机。
- **审批端可选**。首版交付命令行审批入口 `runporter approvals`（经独立审批者套接字或设备端本地所有者 IPC 列举、查看预检详情与批准/拒绝），宿主界面须经审批者专属入口关联同一审批记录，调用者套接字不可自批；未接入任何审批端或配置 `onAsk: "deny"` 时待审请求直接拒绝。Manual 对变更逐次询问，Auto 放行常规工作，Bypass 不弹窗。三者在关闭沙箱时均默认允许读取账号可读的普通本地文件。详见 [权限决策表、配置示例与迁移](runporter-permissions.md)。

### 最短使用流程

先按[无界面运行说明](runporter-headless.md)登记设备、启动服务和执行器，并为调用账号设置服务 UID 与套接字。命令执行的限制见 [Linux 使用说明](runporter-linux.md)和 [macOS 使用说明](runporter-macos.md)。示例使用[日常开发配置](runporter-permissions.md#日常开发设备)。独立程序名采用 `runporter`，与原版 `ccdt` 共存。调用方的设备操作统一携带 `<device> <workspace>`。相对路径以设备端登记的工作区为基准，绝对路径按目标机实际位置与沙箱判断。`exec` 省略 `--cwd` 时默认在工作区根目录执行，显式指定时遵循相同的路径规则。

```sh
# 目标电脑，完成设备登记后运行
runporter online

# 调用方，示例设备 dev-mac 和工作区 demo
runporter devices
runporter list dev-mac demo
runporter read dev-mac demo src/main.ts
# 关闭沙箱时，三种模式均可免审批读取工作区外的普通本地文件
runporter read dev-mac demo /tmp/example.log
runporter patch dev-mac demo src/main.ts --input change.diff
runporter delete dev-mac demo src/obsolete.ts
runporter delete dev-mac demo build/cache --recursive
# 设备已登记 unit-tests 且隔离后端可用时才可运行
runporter run dev-mac demo unit-tests

# 普通命令按审批策略处理，沙箱约束依然生效
runporter exec dev-mac demo --cwd src -- uname -s

# 审批账号，经独立审批套接字处理待审请求
runporter approvals 2100 /run/runporter/service/approvals.sock
```

`read-only` 只开放授权范围内的 `list`、`stat`、`read`、搜索和 `download`，全程不启动命令。新建、`write`、`patch`、`upload`、`move` 和 `delete` 均需写权限。

### 审批模式和沙箱独立设置

新建授权推荐 `approvalMode: auto` 和 `sandbox: off`，创建时明示可读范围。设备所有者可以选择下列组合，未授权的身份仍无权访问。

| 审批模式 | 读取普通本地文件 | 工作区内增删改 | 工作区外写入、普通脚本 |
| --- | --- | --- | --- |
| `manual` 手动批准 | 允许 | 询问 | 询问 |
| `auto` 自动判断 | 允许 | 常规操作允许 | 无明确放行依据时询问 |
| `bypass` 免审批 | 允许 | 允许 | 允许 |

表中假设沙箱关闭、没有额外策略。Auto 使用结构化操作、实际目标路径、任务定义与隔离能力判断风险。首版不依赖模型。所有者可配置待审请求直接拒绝，适用于无人值守 CI。交互审批支持仅本次、本会话内有限复用或拒绝。

- `sandbox: off` 允许默认读取项目外普通文件。执行账号已有的系统权限仍是上限。工作区仅指定起始目录和自动判断范围。
- `sandbox: workspace` 限制到工作区和可选只读根，保护工作区根目录。命令必须在设备端隔离运行；目标机隔离后端未就绪时仅开放已验证的工作区文件操作并明确拒绝启动进程，不降级为无沙箱运行。
- `sandbox: read-only` 只允许授权目录内结构化读取，禁止写入和命令。

一键“全权限免审批”要求设备所有者已在本机允许 `maxApprovalMode: bypass` 和 `minSandbox: off`。服务端展示实际生效的 `bypass + off`、读写范围和保留的拒绝规则。超出设备上限时拒绝启用并说明原因。单独切换 Bypass 保留当前沙箱。旧草案的 `workspace` 不自动扩大读取范围。CLI、MCP、SDK 不能提升授权。

## 模型服务合规边界

RunPorter 只在设备所有者或获授权管理员授予的范围内操作文件和执行命令。接入 Agent 时，用户在官方客户端或受支持的接口完成模型认证，Agent 通过 CLI 或 MCP 调用 RunPorter。普通终端和 CI 无需模型账号即可独立使用。

- **账号与凭据。** RunPorter 不代理模型推理，不提供提取、代管、同步或转发模型服务 API Key、OAuth 令牌、Cookie 或登录会话的功能。禁止用它共享个人订阅、汇集或转售额度、轮换账号规避限额。RunPorter 的设备凭据和临时 SSH 密钥仅用于设备连接。
- **宿主与审批。** 适配器使用公开支持的接口，不修改官方客户端、登录流程或安全检查。`bypass` 只免去 RunPorter 自身的设备操作审批。宿主或组织策略禁止的动作不得改走其他工具重试。使用者及宿主仍须按适用政策落实监督和人工复核，参见 [Anthropic 的 Agent 使用要求](https://www.anthropic.com/legal/aup)、[OpenAI 使用政策](https://openai.com/policies/usage-policies/)及下表。设备侧约束见[凭据隔离与审批范围](runporter-permissions.md#凭据隔离与审批范围)。
- **中转与地区。** RunPorter 的中转配置仅作用于设备连接，用于设备连通、网络隔离和出口隐私保护。不得借此规避服务商的地区、身份、限额或安全限制。部署者按实际使用者、组织和所选产品核对资格。VPS、中转或目标设备的 IP 都不能单独证明使用者符合条件。

### 各宿主接入前核对

以下是 2026 年 12 月 26 日核对的公开规则。个人订阅、API 与企业合同的适用条件可能不同。新增宿主、改用托管或多人服务、更换认证方式时，重新核对当时生效的协议及组织授权。

| 宿主 | 接入与自动化 | 地区核对 |
| --- | --- | --- |
| Anthropic Claude Code | 用户自行登录未经修改的官方客户端。个人订阅的自动化访问限于明确许可的方式。若在产品中托管 Claude Code，须核对商业条款、逐用户认证和直接计费条件，禁止代用户转发订阅请求。见[消费者协议第 3 条](https://www.anthropic.com/legal/consumer-terms)和[官方集成要求](https://code.claude.com/docs/en/legal-and-compliance)。 | [支持地区政策](https://www.anthropic.com/legal/supported-regions)还涉及用户实际所在地、组织注册地、总部及所有权或控制关系。 |
| OpenAI Codex | 禁止[共享个人账号或规避使用限制](https://openai.com/policies/terms-of-use/)。程序化 CLI 工作流按[认证指南](https://learn.chatgpt.com/docs/auth)使用 API Key 或获准的企业自动化凭据。商业或托管服务不得使用 [Codex App Server 认证](https://learn.chatgpt.com/docs/app-server#auth-endpoints)。另行集成 [Sign in with ChatGPT](https://openai.com/policies/sign-in-with-chatgpt-terms/) 时须单独核对令牌存储和后台授权要求。 | 核对 [ChatGPT 与 API 支持地区](https://help.openai.com/en/articles/7947663-chatgpt-and-openai-api-supported-countries-and-territories)。 |
| Google Antigravity | [附加条款第 4、6、8 条](https://antigravity.google/terms/)允许通过受支持的 CLI、MCP 等接口调用原版运行时。禁止在运行时外直接使用其凭据、将其改成推理代理或共享个人额度。生产环境需适当监督，选择第三方模型还要核对对应条款。 | 分别核对 [Antigravity 可用地区](https://antigravity.google/docs/faq/)和 [Gemini API 可用地区](https://ai.google.dev/gemini-api/docs/available-regions)。 |

### 数据返回与跨境处理

设备读权限只说明执行账号能访问哪些内容。接入模型前，部署者还需确认哪些源码、日志、个人信息和客户资料允许发往 VPS、宿主和模型服务，核对接收方、处理地区、留存设置与保密要求。优先只返回任务所需的片段，无法确认授权时将数据排除在可读范围外。使用 [Gemini API](https://ai.google.dev/gemini-api/terms) 时还需区分付费与未付费服务的数据使用条件。

服务协议与适用法律需分别核对。涉及中国境内业务数据向境外传输时，按数据类型、接收方和适用的豁免条件评估出境要求。涉及个人信息时，核对告知、单独同意、影响评估等义务及个人或家庭事务的适用范围，参见[《个人信息保护法》第 38、39、55、72 条](https://www.cac.gov.cn/2021-08/20/c_1631050028355286.htm)和[《促进和规范数据跨境流动规定》](https://www.cac.gov.cn/2024-03/22/c_1712776611775634.htm)。

## 分阶段交付

### 0. 建立隔离基线，先验证网络出口

- 使用 Node 24、npm 锁文件和隔离的测试目录。先验证本机回环，不使用真实设备令牌或生产地址。保留现有桌面客户端、服务、钥匙串与配置。
- 原版 [目录选择](../apps/cli/src/config.mjs) 同时读取 CLI 和桌面路径。隔离 HOME、CCDT_CONFIG_DIR 及适用的 XDG_CONFIG_HOME、APPDATA。使用临时测试身份，通过原版 `login --no-save` 登记测试地址与证书指纹，再以一次性测试用 CCDT_TOKEN 启动 `online`。空目录只设令牌缺少服务记录。原版可能把环境传给子进程，测试后立即作废此令牌。
- 对照 [代理选择](../apps/cli/src/connection.mjs) 与 [HTTP CONNECT](../apps/desktop/electron/system-proxy.mjs)，将网络策略明确为直连或强制代理。强制代理覆盖首次登录、探活、控制、承载、重连及任何附加连接。无代理、排除规则、不支持的代理或认证、解析失败、断线均终止连接。不得回落直连。保留域名证书校验或固定 SHA-256 指纹。
- **外网验收前置条件**为隔离测试网络只允许访问中转，检查中转与服务端所见来源，模拟代理中断并验证无直连。原版对照客户端没有强制代理保护，只在回环或有网络层限制的环境运行。中转不透传来源地址，服务日志不记录完整来源 IP。远程任务的网络出口另行限制。
- **出口保护范围**限于 RunPorter 自身的连接。网络共享、远程命令和任务可能使用设备的真实出口。路径预检须在触发 DNS、自动挂载或远程认证前取得对应授权。若要求所有流量都经中转，还需在设备侧限制执行环境的网络出口，尤其是 `bypass + off`。

### 1. 提取隧道，隔离原版兼容测试

- 对照 [连接与握手](../apps/cli/src/connection.mjs)、[在线重连](../apps/cli/src/online.mjs)、[协议](../packages/protocol/src/index.ts) 和 [连接桥](../apps/desktop/electron/proxy-bridge.mjs)。从 [server.ts](../apps/server/src/server.ts) 提取认证、限速、设备注册、心跳和通道配对，复用 [tunnel.ts](../apps/server/src/tunnel.ts) 的 Tunnel 与 Door。仅在隔离的原版对照测试中生成 SSH 配置和密钥文件，临时目录仅测试服务账号可读，结束后清理。
- 协议 38 对照流程保留 `auth`、`device`、`ready`、`tunnel.offer`、`tunnel.credentials`、`tunnel.carrier`。响应逐帧满足原版 schema，`ready.adapter` 为 `claude-code`，探针通过后先广播设备就绪，再发 `tunnel.ready`。兼容处理原版随后发送的能力声明，含 `bg.offer`、`mcp.offer` 与 `forward.offer`，不据此启用额外能力。
- 移除上游版本轮询、自动升级、图形文件面板 `files.attach`、聊天、账号、额度、终端与会话数据库。用独立设备表原子更新设备 ID、凭据哈希、授权状态、唯一别名、凭据版本与连接代次。注册时核验令牌绑定的设备 ID，拒绝旧凭据、冒名和并发顶替。
- **首个里程碑**为原版 online 在一次性环境中完成命令回显、SFTP 样本往返校验、断线重连。确认 VPS 同名文件不变。以上验证只证明传输可用。原版允许执行任意命令，兼容入口不进入正式部署，所有模式拒绝协议降级。

### 2. 收紧执行与断线语义

- 实现[权限决策与验收用例](runporter-permissions.md)。生产协议只接受固定执行入口，替换上游 Shell 回显探针。新旧端能力不匹配时明确报错。按[操作生命周期](runporter-permissions.md#每次操作的生命周期)先检查本地边界，再按授权解析目标。待审输入冻结后，设备端须核实实际字节数和摘要，才能写入目标或启动进程。
- 三端先交付结构化文件操作。`workspace` 下的命令使用独立工作副本，按文件规则回写。Linux 先验证 Landlock 文件限制、进程隔离和独立网络隔离，macOS、Windows 按平台增量启用。任何必要能力缺失时拒绝相应命令或隔离任务，保留已验证的文件能力。
- 按 [SSH 执行入口](runporter-permissions.md#ssh-执行入口)为每个活跃隧道维护一条 `ssh2` 内存长连接，每个请求使用独立通道。强制 `hostVerifier` 校验经过认证的当前设备和连接代次对应的主机公钥，验证失败不得发布为可执行。生产版临时私钥只驻留内存，禁止在 `connections/<id>`、`devices/<id>`、`device-files/<id>` 等目录写入副本，禁用外部 SSH 复用套接字、`sessionSsh` 脚本和全局设备列表。断开、撤销、降权、替换及重启均使旧连接和密钥失效，清理监听与孤立资源。
- 将控制在线、承载就绪与可执行分开。握手期保留限时配对，运行中承载断开立刻标为不可执行。关闭 Door 离线队列和 Tunnel 的运行期配对队列，仅设 `holdMs = 0` 无法消除 `pairMs` 等待。连接代次失效后，旧回调不得重新发布设备或删除新连接目录。
- 测试仅切断承载通道、控制通道仍在线的场景。离线或未知设备立即失败。重连保留设备别名，重新探测，旧命令不排队、不重放、不在调用机执行。中途失联的写操作可查结果，无法确认时返回状态未知。

### 3. 拆出无界面设备端，移除 Desktop

- 提取 TLS、[承载连接](../apps/desktop/electron/tunnel-carrier.mjs)、代理、POSIX 与 Windows 运行时到共享包，迁移相关测试。移除桌面消息桥、Claude 专用文案、账户、升级和桌面配置依赖。设备注册、online、状态、退出及自撤销使用独立配置目录、凭据存储名称和设备 ID。
- 改造 [CLI 打包](../scripts/package-cli.mjs) 与 [运行时定位](../apps/cli/src/runtime.mjs)，拆开 package-desktop、Vite、桌面版本号和 vendor 路径。显式声明 ssh2。核心不依赖 Electron、React、Claude SDK、node-pty、xterm 或 MCP SDK。
- macOS 与 Linux 计划覆盖 arm64、x64，Windows 首期 x64。三端优先用内嵌 `ssh2`，由 `runporter online` 分派给常驻的低权限执行器。文件操作也使用执行账号，避免逐次启动 Shell。系统 sftp-server 只用于兼容测试，缺失时提示缺包。
- Windows 保留 [构建脚本](../scripts/prepare-windows.ps1)、[SSH 启动](../apps/desktop/electron/windows-ssh.mjs)、[配置生成](../apps/desktop/electron/prepare-ssh.ps1) 和 [进程管理](../apps/desktop/electron/component-host.ps1) 的独立 OpenSSH、PowerShell 打包能力，核对 DACL、Job Object 和无窗口启动。可选 OpenSSH 后端须满足相同的密钥与固定执行入口要求。
- 全新目录仅安装精简依赖并跑通生产端到端测试后，才删除 apps/desktop。同步更新工作区、锁文件、tsconfig、脚本、CI、发行目标与文档链接，保留许可证声明。

### 4. 验收通用接口，再适配宿主

- 先用普通终端和无人值守 CI 验收。同一请求在 CLI、可选 MCP 和 SDK 下必须获得相同决策。Skill 解释用法和目标路径，宿主 Hook 可额外收紧策略。
- 先验收 Linux 服务端与 macOS 设备，再覆盖 Linux 和 Windows 设备。验证同名设备、中文及空格路径、二进制、PowerShell 和多调用方并发。交叉验证三种审批模式和三种沙箱、无人值守、审批复用、旧配置迁移、降权、撤销和重连，按[权限验收矩阵](runporter-permissions.md#权限验收矩阵)留存结果。
- 接入具体宿主时，在部署验收记录中列出产品与账号类型、认证方式、[地区资格核对结果](#各宿主接入前核对)、允许返回的数据范围及复核日期。不采集精确位置、登录材料或完整来源 IP。按[宿主接入验收用例](runporter-permissions.md#宿主接入)验证凭据隔离和审批边界。
- **可选集成案例**由外部调度器启动用户自行认证的官方 Claude Code，再由 Claude Code 调用 RunPorter。接入前单独检查调度器的认证和会话隔离方式。独立部署 Node 24 和服务账号，保持现有运行时、SSH 配置和应用包不变。若多个宿主共用系统用户，只授予共同最小权限。需要区分会话时先建立隔离身份。核心验收可在没有调度器的环境独立完成。
- 回滚时停止新授权，撤销测试凭据、终止任务、关闭隧道，确认无遗留密钥、监听或子进程。只清理 RunPorter 自身的服务、代理规则及可选宿主配置。回滚不会自动撤销已经落盘的文件变更。

## 基线检查

在仓库根目录使用 Node 24 和 npm 锁文件。首次安装执行 `npm ci`。[RunPorter 测试](../apps/runporter/test/)默认在本机回环运行，无需 VPS、已登记的设备或模型账号。文件专项测试使用非 root 账号和 `/usr/bin/python3`，可单独运行 `node --test apps/runporter/test/file*.test.ts`。POSIX 原版对照需要 Bash、OpenSSL、OpenSSH 的 `ssh`、`sftp` 和 `sftp-server`。macOS 设备代理用例需要 `sandbox-exec`，命令隔离用例需要系统 Seatbelt、Python 和 Perl。其余平台按用例条件跳过。

```sh
npm run test:runporter
npm run package:runporter
npm run typecheck
npm run check
```

以下两行分别列出和执行裁剪前的 35 个基线测试文件。本轮 macOS 验收中，RunPorter 79 项通过，基线 281 项通过、28 项跳过。Google Cloud Linux 回归未包含原版 online 对照，71 项通过，7 项 macOS 专属用例跳过。另行通过 Linux 多账号和进程隔离验收。迁移时保留适用测试，补充新的权限和故障用例。[仓库检查脚本](../scripts/check.mjs)检查索引内文件、链接与秘密忽略规则。

```sh
npm run test:focus -- tunnel connections devices cli --unit --plan
npm run test:focus -- tunnel connections devices cli --unit
```
