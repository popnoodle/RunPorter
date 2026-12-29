# 已配对 Windows 设备的开发授权

适用于已经能从 Mac 读取 Windows 文件的设备。保留原登记、设备密钥、文件账号、项目映射、拒绝规则和审批方式。日常仍用 `mcp --skill … --paired-dev`，无需维护 SSH、开发代理或服务账号密码。Windows 管理员负责本机资源，Mac 侧由原先配置的管理账号确认同一方案。调用账号和 MCP 都不能批准或扩大授权。

## 先看现状

Mac 调用账号运行只读检查，示例中的 `win` 和 `全部` 需要替换成已绑定的名称。

```sh
runporter --profile win doctor --codex --project 全部
```

`doctor` 可检查全部本机 profile。`--codex` 另读 `codex mcp get runporter --json` 的启动参数和工具过滤项，仅输出相关开关、是否选中该 profile 和可见工具。宿主不会自动告诉子进程哪些工具对当前会话可见。可加 `--visible-tools runporter_run,runporter_task_log` 提供实际清单，旧会话完全没有开发工具时填 `--visible-tools ''`。若返回 `refresh-session`，重新打开会话。未提供清单时保留未核对状态。在会话里用 `runporter_devices` 选择项目，再用只读 `runporter_doctor` 看当前进程加载的开关和授权。

Windows 在可信的独立包目录运行 `node bin/runporter doctor`。核对运行中的 online、windows-worker、windows-builder、计划任务和程序来源。`--local` 才展示本机路径、PID 和账号详情，不要转发。普通账号可能看不到其他账号的进程。旧进程没有版本标记时只能报未知。未发现活动进程或已登记任务也不能证明磁盘上没有另一份安装。先核查原启动入口，避免重复安装。

| 看到的结果 | 处理方法 |
| --- | --- |
| `verified`、`pinnedTasks=true` | 已核对设备身份，服务支持绑定派发。再看工作区权限和任务。 |
| `workspace-read-only`、`no-tasks`、`builder-unconfigured` | 只读配对可以继续使用。需要编译时再做首次授权。 |
| `not-visible`、`registered-inactive`、`different-installation` | 分别核实当前账号的可见范围、已登记的启动任务和正在运行的程序目录。 |
| `version-mismatch`、`upgrade-service-or-connect` | 检查原连接和实际加载的包。单独解压新包不会切换旧进程。 |
| `workspace-root-required` | 构建及日志可涉及整个工作区。只从 `rootProjects` 中明确选择已授权的根项目。子目录不会自动扩为 `.`。 |
| `builder-unavailable`、`builder-busy`、`builder-unknown` | 分别检查计划任务、进行中的构建、设备本机可见范围。管道可用仍需实测编译。 |
| `caller-read-only`、`tool-filtered` | 核对已有入口的 `--paired-dev` 和工具白名单，配置变更后新开会话。 |

## 一次准备和两处确认

先确认两端活动进程来自同一构建，Windows 使用受保护的 `C:\Program Files` 直接子目录、系统 Node 24、.NET 8 x64 SDK 和引用包。旧版按[部署说明](runporter-workflows.md)单独升级程序，保留原状态目录。先结束在途任务并保存待审草稿。切换策略会让设备重连，旧选择和内存草稿可能失效。向导支持从所有工作区均只读的配对中选定一个工作区。若已有构建授权，向导会停止，避免使其他构建进程固定的策略失效。

**Windows 管理员**在原程序目录预览并确认。以下示例将既有 `src/Example.cs` 加入可编辑草稿清单，并配置名为 `build` 的固定 .NET 8 类库编译任务。可重复指定 `--source`，只列出确实要授权的工作区相对路径。只想验证管道时去掉 `--csharp`、`--source` 和 `--auto`。

```powershell
node bin/runporter enable-dev --plan --csharp build --source src/Example.cs --auto build
node bin/runporter enable-dev --csharp build --source src/Example.cs --auto build
```

- 多个服务或工作区需要显式传入 `--pid 数字`、`--workspace 名称`。`--plan` 只预览。默认选择本机最高的 .NET 8 SDK 和引用包，必要时用 `--sdk 8.0.408 --runtime 8.0.15` 固定。两次命令分别以实际显示的方案为准。
- 可用 `--commands 本机文件.json` 代替 `--csharp`，内容为[固定任务示例](runporter-workflows.md#2-windows-隔离修改和固定任务)中的整个 `commands` 对象。只需在 Windows 提供一次。不得开启 `exec`、写回、网络或草稿持久化。向导会追加保留任务 `runporter-probe` 和文件 `Probe.cs`。
- `--auto 任务名` 为指定任务添加允许规则，`--ask 任务名` 要求逐次确认。未指定的任务沿用既有审批模式，默认只读模板为 `auto`，授权的隔离任务通常可直接运行。原有拒绝及强制审批优先。如果上限为 `manual`、`onAsk=deny` 或缺少审批账号，冲突方案会被拒绝。向导不会改动这些约束。任务与补丁分别判断。
- 输入 `YES` 后，向导在工作区根创建保留的合成文件 `Probe.cs`。已有文件只接受完全一致的内容，绝不覆盖。用专用普通账号、批处理登录权、私有策略目录和有限权限 S4U 计划任务启动构建进程。构建账号必须无法列出原工作区或读取探针。向导不会修改原项目的访问权限。请保持该账号无法访问其他工作区、凭据或签名材料。
- 原设备进程通过仅限本机管理员的管道受理，校验各任务的构建授权、工具摘要和隔离预检。候选通过原配对的加密连接发往服务。两端各自从已固定的本地基线生成策略，独立保留本机身份和路径。审批前原只读策略继续有效。

**Mac 管理账号**使用既有 `management.sock`。可预先设置 `RUNPORTER_MANAGEMENT_SOCKET` 并省略路径。只查看时加 `--review`。

```sh
runporter enable-dev /absolute/path/to/management.sock
```

确认两端的摘要一致，核对工作区、源文件、补丁、固定命令、审批方式和回退修订后输入 `YES`。无需复制策略、密钥或账号标识。等待重连后从调用账号复查。管理角色独立于普通调用角色，不通过 MCP 提供。

## 验收和日常使用

```sh
runporter --profile win doctor --project 全部
runporter --profile win self-test --project 全部
```

自检需要明确授权。它检查越界、参数替换、未知任务和写回在策略层均被拒绝，不发送真实破坏性请求。然后走正常审批和审计通路，编译保留文件，在隔离草稿中故意制造 C# 语法错误，核对编译诊断，恢复该文件后再编译，并检查原文件版本和字节。不会清空其他草稿。失败时根据 `side`、`stage`、`requestId` 检查结果。不确定时不要重发或丢弃整个草稿。自检通过只说明合成样例可用，业务任务另行验证。

在原入口保留 profile 名单，追加 `--paired-dev`。使用白名单时按需放行 `runporter_devices`、`runporter_doctor`、`runporter_self_test`、`runporter_apply_patch`、`runporter_run`、`runporter_task_log` 和原有读工具。新开会话后可说「用 RunPorter 工作机的全部项目运行 build」。无需每次重复授权。草稿发布仍需所有者另行审阅。

## 续做与回退

同一方案中断后在 Windows 重跑原命令，向导会检查已准备的资源或显示当前阶段。等待管理端确认的方案 30 分钟后失效。批准后各端切换阶段超时为 120 秒。未进入切换的拒绝保留原修订。已可能切换时按预先核对的更高修订恢复只读。掉线期间两端可能暂时不同步，恢复连接后用 `doctor` 检查，独立更新过的更高修订不会被覆盖。

- Mac 管理端用 `runporter enable-dev /absolute/path/to/management.sock --rollback`，或在 Windows 用 `node bin/runporter enable-dev --rollback` 撤销。
- 回退保留审计、本机策略目录、探针文件和专用资源。只读重连后可在 Windows 用 `node bin/runporter enable-dev --cleanup` 显式停用匹配的计划任务和账号。不会删除账号、文件或原配对。准备阶段若未成功提交，先核对本机状态，按原方案续做。
