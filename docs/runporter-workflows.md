# 跨设备开发与运维

[English](runporter-workflows.en.md) · [首页](../README.md) · [账号隔离](runporter-access.md) · [Windows 只读起步](runporter-windows.md)

这一版的文件能力版本为 11。服务、设备和其他工作区必须使用配套版本。先在独立目录演练，备份旧程序和配置，再同时升级两端。回环直连的只读配置可以原样保留。升级程序不会自动授权补丁、构建、桌面或对外监听。以下示例使用合成项目。 非回环直连、代理或旧版 HTTP 预览配置需按第 4 节迁移并在两端递增同一修订号。

## 1. 安装、登记与自启

使用 Node.js 24。在源码根目录运行 `npm ci --ignore-scripts` 和 `npm run package:runporter`。从可信构建渠道独立核对 SHA-256，禁止只相信与归档一起下载的摘要。由安装管理员把程序与各账号的状态目录分开保存。Windows x64 安装系统 Node、npm 和 .NET 8 SDK，使用 `C:\Program Files` 下的直接子目录。安装脚本沿用 [Windows 安装流程](../apps/runporter/windows/Install.ps1)。

```sh
node apps/runporter/bin/manage.mjs install /opt/runporter /absolute/runporter-0.0.0.tar.gz "$SHA256"
node /opt/runporter/bin/runporter --help
```

同一脚本接受 `upgrade 目录 归档 摘要`、`rollback 目录` 和 `uninstall 目录`。升级前停止受影响的服务和工作进程。先安装、校验候选包，成功后交换目录，保留上一版。仅管理本工具标记的安装，拒绝接管旧式手工目录。卸载前先禁用自启，按需独立撤销设备并安全处置状态目录。卸载只删除受管的当前和上一版程序目录。定制版有独立保护规则时，应把规则纳入两端配置并验证后再换包。

按[生产配置指南](runporter-mac-windows.md)准备身份、证书、审批端、`server.json`、`device.json` 与私有 `RUNPORTER_HOME`。调用者不能读取服务或设备状态。运行进程的账号都不能改程序。每个角色独立安装自启，先启动文件和构建进程，再启动设备。以下命令假定 `runporter` 已加入 PATH。

```sh
runporter service plan online
runporter service onboard online < /private/one-time-registration
runporter service status online
runporter service restart online
runporter service disable online
```

`onboard online` 使用已经审阅的设备配置，核对登记包的设备 ID，从标准输入登记并启用当前账号的服务。凭据不要放在参数或命令历史里。若已登记或仅自启失败，使用 `service enable online`。服务端使用 `service enable serve`。这些命令仅用于独立安装包。Linux 使用 systemd 用户单元，macOS 使用登录会话 LaunchAgent，Windows 使用当前账号的登录任务。无人登录自启需要相应系统配置。Linux 需提前启用该账号的用户服务常驻，Mac 无登录服务继续使用管理员维护的 LaunchDaemon。断线后设备重试，撤权或策略不匹配需人工处理。

Windows 无人登录场景使用包内 `windows\Startup.ps1`，每个账号单独运行一次。先加 `-Plan` 核对，再由管理员执行并在系统提示中处理凭据。任务以最低权限运行，凭据由任务计划程序保管。脚本不会创建账号或分配登录权限。需预先允许指定标准账号作为批处理作业登录，初始化用户配置文件，并确认设备账号能使用 DPAPI。不要为同一角色叠加两个自启入口。 将示例中的用户目录换成运行设备进程的账号实际配置文件目录。`RUNPORTER_HOME` 必须是该目录下的直接子目录，名称为 `.runporter` 或 `.runporter-名称`。

```powershell
.\windows\Startup.ps1 -Name demo -Role windows-worker -Account rp-files -Location D:\Demo -Pipe runporter-files-demo -DeviceSid $deviceSid
.\windows\Startup.ps1 -Name demo -Role windows-builder -Account rp-build -Location C:\Policies\demo.json -Pipe runporter-build-demo -DeviceSid $deviceSid
.\windows\Startup.ps1 -Name demo -Role online -Account rp-device -Location C:\Users\rp-device\.runporter-demo
```

用 `Get-ScheduledTask` 查看返回的确切任务名。卸载前仅对这些任务执行 `Stop-ScheduledTask` 和 `Unregister-ScheduledTask`。只读场景跳过 builder。

## 2. Windows 隔离修改和固定任务

1. 新建单独的 `D:\Demo`，只放 `a.go`，内容为 `package demo` 和下一行 `func Value() int { return 1 }`。按只读指南准备服务、两个普通账号与文件管道。设备账号不能访问项目，文件账号只能读。另建普通构建账号，不能访问原项目、设备凭据、签名工具或其他工作区。锁定工具链及策略目录的 ACL，仅管理员能改。使用独立的测试服务、设备 ID 和端口。
2. 在两端的同一 `policy` 中递增 `revision`，把 `scope.minSandbox` 和 `grant.sandbox` 都设为 `workspace`，保留 `approvalMode: "auto"`、禁止额外根及原拒绝规则。需要人工审批时改用 `manual` 并启动独立审批端。用 `(Get-FileHash 'C:\Program Files\Go\pkg\tool\windows_amd64\compile.exe').Hash.ToLowerInvariant()` 获取工具摘要。把下列对象作为 `policy.commands`，替换摘要与实际工作区名。保存同一份 **policy 对象** 到只允许构建账号读取的 `C:\Policies\demo.json`。

```json
{
  "platform": "win32",
  "exec": false,
  "patchPaths": ["a.go"],
  "tasks": {
    "compile": {
      "workspace": "demo",
      "entryPaths": "inline",
      "program": "/C/Program Files/Go/pkg/tool/windows_amd64/compile.exe",
      "programSha256": "REPLACE_WITH_LOWERCASE_SHA256",
      "args": ["-o", "a.o", "a.go"],
      "cwd": ".",
      "isolation": "required",
      "network": "none",
      "outputs": [],
      "snapshot": { "inputs": ["a.go"], "maxEntries": 256, "maxMiB": 8 },
      "timeoutSeconds": 60,
      "memoryMiB": 2048
    }
  }
}
```

3. 设备端 `account` 保留 `mode: "windows-readonly"`、文件 SID 和管道名，增加 `"builder": {"sid":"构建账号完整 SID","pipe":"runporter-build-demo"}`。文件进程始终只读。使用第 1 节的计划任务，先启动文件和构建进程，再启动设备。构建账号需要独立的非交互登录。若窗口站属于交互桌面或其他登录会话，预检会拒绝构建。

4. 同一服务的调用账号使用 `runporter --profile demo mcp --allow-patch --task compile --background`。不要追加到 `mcp --skill`。先读取文件和 `version`，用 `apply_patch` 传入匹配版本与单文件差异，把 `return 1` 改为 `return`。用刚返回的 `draftRevision` 启动 `job_start`，查看 `job_log` 和 `job_status`，失败后用 `task_log` 读取诊断。补丁修回 `return 2`，用新修订号重跑，确认退出码 0 和源文件仍为 `return 1`。篡改参数、错误版本、越界路径和构建入口应拒绝。命名脚本或配置必须放进 `entryPaths`，只有无脚本入口的固定参数才使用 `inline`。
5. 草稿仅保存在当前设备连接的内存里。切换连接会失效。每轮从授权输入和当前草稿创建新副本。任务不回写输出。Windows 使用独立 SID、双向校验的本机管道、固定程序哈希、无网络能力的 AppContainer 及受限 Job Object。不能给构建账号额外的工作区或密钥访问权。不要把账号权限、工具自身的安全性和沙箱视为等价保障。

构建账号独立加载本地策略。设备、调用主体、工作区、修订号、策略摘要、任务名和完整命令必须一致，管道才会传送快照。构建端再次检查文件清单摘要、输入路径、排除项及配额。更新策略后重启对应构建进程。审批和两端构建审计记录的是构建账号的完整 SID。

**独立构建验收。** 使用专用 `runporter-build-test-demo` 管道重启测试 builder，然后在模拟设备账号执行 `node windows/verify-build.mjs C:\Policies\demo.json runporter-build-test-demo $builderSid`。仅在一次性测试环境使用，测试程序需有测试策略的只读权限。它检查不匹配的任务、错误诊断、修复后重新编译、进度和取消。不会自动切到无沙箱运行。

<a id="csharp"></a>

### C# 和 Unity 脚本

本例只给一个新建的测试工作区授权。已有只读配置、Skill 和正式项目保持原样。使用与服务和设备配套的安装包，重新发布 Windows 辅助程序。构建账号必须以独立的**批处理登录**运行。按第 1 节创建计划任务，登录到桌面后手动启动的 builder 无法通过构建预检。

1. 在合成项目 `D:\Demo\Unit.cs` 保存以下代码。文件账号只读，设备和构建账号均不能直接读取工作区。使用管理员维护的系统 .NET 8 SDK 和经过核验的 Unity 安装。本例采用 Unity 2022.3.12f1 和 C# 9.0。

```csharp
using UnityEngine;
public sealed class Unit : MonoBehaviour
{
    private readonly Vector3 origin = new(0f, 1f, 2f);
    public bool Ready(object value) => value is not null;
}
```

2. 安装管理员在 `C:\Program Files` 下受保护的 RunPorter 安装目录运行以下 PowerShell。替换 SDK、版本、构建账号和编辑器目录。路径应直接包含 `Unity.exe` 和 `Data`，使用本地固定 NTFS 卷上的规范绝对路径。不要传入项目根、网络共享、目录联接或符号链接。

```powershell
$dotnet = 'C:\Program Files\dotnet\dotnet.exe'
$helper = '.\windows\out\RunPorter.Windows.dll'
$builderSid = (Get-LocalUser -Name 'rp-build').SID.Value
& $dotnet $helper csharp-plan 8.0.408 unity 2022.3.12f1 `
    --unity-root 'D:\Toolchains\CustomEditor' --builder-sid $builderSid --lang-version 9.0
if ($LASTEXITCODE -ne 0) { throw 'Unity reference import failed' }
```

3. 命令读取 `Unity.exe` 的产品版本，导入 Mono 4.7.1 API 的四个框架引用和 `Data\Managed\UnityEngine` 下的 UnityEngine 模块。它不会启动编辑器，也不会导入 UnityEditor、Cecil、项目分析器或生成器。导入前独立核实来源和版本。摘要校验只能检测内容变化。导入的副本保存在 `windows\out\unity-*`，只允许系统和管理员维护，指定构建账号只读。无需给构建账号授予源目录访问权。每次预检及执行时均重新校验，只在本次任务的临时目录中向编译器提供这些引用。
4. 按上文的 `compile` 模板，将打印的 JSON 字段合入任务，完整保留 `csharp` 对象中的 `langVersion`、`referenceSet` 和 `sha256`。保留 `args: []`、`entryPaths: "inline"`、`cwd: "."`、强制隔离、禁网、空输出和资源上限。将 `commands.patchPaths` 和 `tasks.compile.snapshot.inputs` 分别设为 `["Unit.cs"]`。多文件编译可用 `["Assets/Scripts"]` 限制输入，补丁仍须逐文件列举。递增修订号，在服务、设备和构建账号分别审阅同一策略。自定义路径和 SID 不进入共享的任务配置，也不接受 MCP 传参。更换安装、SDK、编辑器或构建账号后重新导入并核对三处策略。导入副本不会自动跟随源目录变化。
5. 使用上文独立的任务 MCP。让 Codex 读取 `Unit.cs` 后给 `Vector3` 增加第四个参数，按最新草稿修订号调用 `job_start`，用 `job_status` 和 `task_log` 查看诊断。修为三个参数后再次编译并回读。Windows x64 和本机 Codex 实测首次报 `CS1729`、退出码 1，修复后为 0，物理源文件摘要未变。C# 7.3 拒绝示例中的新语法。C# 9.0 拒绝 C# 10 的文件范围命名空间。

**其他配置。** 默认 Unity Hub 路径可省略 `--unity-root` 和 `--builder-sid` 两项。新生成的 Unity 策略支持显式 `7.3`、`8.0` 或 `9.0`，默认按版本年份从 2022 起选 9.0，之前选 7.3。旧策略缺少该字段时保持 7.3。普通 C# 使用 `& $dotnet $helper csharp-plan 8.0.408 net8.0 8.0.15`，最后一个参数为本机引用包版本。普通模式使用 C# 12，测试时换成不依赖 Unity 的源码。

**构建范围。** 固定 Roslyn 将选中的 C# 源文件编译成单个临时类库。构建器自行生成响应文件，忽略项目提供的响应文件、分析器、MSBuild 脚本和二进制引用。它不解析 asmdef、包依赖或平台宏，不启动 Editor 或打包 Player。完整 Editor 的许可和导出流程需另行验收。独立回归可使用 `verify-build.mjs`，任务名为 `compile`，输入包含 `Unit.cs`，额外加入 `Scripts`、`test.rsp` 和 `test.dll` 可验证特殊文件名和非源码拒绝。管理员可以在一次性安装中用源码仓库的 `apps/runporter/test/windows/unity.ps1` 测试导入，参数为 `-Helper $helper -Editor 'D:\Toolchains\CustomEditor' -BuilderSid $builderSid`。

**其他原生任务。** 已实测 Go、MSVC 单文件编译、Node 脚本和无外部依赖的离线 `dotnet build`。Node 主脚本可在所有者审阅的固定参数中使用 `--preserve-symlinks-main --preserve-symlinks`，脚本路径必须列入 `entryPaths`。完整项目构建可能执行项目定义的步骤，应作为独立任务审批。不要给构建账号复制登录凭据、开放用户桌面或网络。已确认进程树退出的超时任务返回 124，并保留受限日志。

## 3. 后台、日志与本地交付

```sh
runporter --profile demo job-start desk demo compile "$DRAFT_REVISION"
runporter --profile demo job-status desk demo compile "$JOB_ID"
runporter --profile demo job-log desk demo compile "$JOB_ID"
runporter --profile demo job-cancel desk demo compile "$JOB_ID"
runporter --profile demo task-log desk demo compile "$LOG_ID" --tail 50
```

发出 `job-cancel` 后查看 `job-status`。`cancelling` 表示正在等待设备回执。Windows 构建端等待 Job Object 中的进程全部退出、输出流结束和 AppContainer 清理成功后，才确认 `cancelled`。没有可靠回执时显示 `unknown`。用请求 ID 核对审计记录，避免重复运行。

没有草稿时省略修订号。只允许没有回写产物的固定任务。`job-log` 每流最多 4 KiB，适合轮询。`jobId` 用于当前任务，`logId` 用于最终日志。每个调用入口最多两个未结束请求，保留最近 16 个任务，完成十分钟后过期。执行器可能更早返回忙。重连、撤权、服务重启后旧 ID 不可继续使用，任务不自动重放。固定任务配置上限为 3600 秒、8192 MiB，快照最多 8192 项、64 MiB，所有工作区合计预留 64 MiB。Windows 每流保留最后 256 KiB，累计超过 16 MiB 终止，不支持 `diskLogs`。这些限制不包含工具自行写入临时盘的文件，重型工程要另设系统配额。

在设备账号本地执行 `draft-status demo`、`draft-diff demo a.go`、`draft-restore demo a.go --draft-revision UUID` 或 `draft-export demo a.go --draft-revision UUID --output C:\Users\rp-device\.runporter-demo\fix.patch`。Windows 导出只能在受保护的设备状态目录独占创建新文件。通过可信交接把单文件补丁、摘要及不包含凭据的已核对设备配置交给开发者。开发者在独立、干净、可信的 Git 副本执行下列命令，核对分支、提交、文件摘要和完整差异后在终端确认。目标须使用普通 `.git` 目录，没有链接或其他修改。应用会暂存。立即撤回可追加 `--reverse`。跨机工具无权触发本地应用。 每次导出一个文件。核对补丁头的设备、工作区、策略修订号、策略摘要及草稿 UUID。旧格式请重新导出。应用前会在临时 Git 索引中确认文件模式和内容摘要，工作区与原索引必须逐字节一致。若索引发布失败，会尝试恢复文件。遇到断电或磁盘故障应先人工核对工作区和暂存区。Git 不在默认安装目录时可由本地审阅者加 `--git D:\Tools\Git\cmd\git.exe` 指定受信任的绝对路径。

```powershell
node bin/runporter review-patch C:\Review\device.json demo D:\ReviewCopy C:\Review\fix.patch $sha
```

## 4. 设备、工作区与连接

- `runporter fleet` 逐个检查调用账号已登记的 profile，列出状态、版本、连接代次、沙箱和已配置能力。权限仍按每次请求核对。系统信息受 `views.info` 约束。通过 `runporter profile use demo` 或 `--profile demo` 切换。
- 在两端配置顶层 `workspaces` 数组。服务端的每项为 `{policy,access}`，设备端为 `{policy,account}`。一个设备最多 16 个工作区，设备 ID、修订号和平台相同，工作区名、无重叠的物理根、调用套接字目录、文件 SID、构建 SID 与管道独立。为各套接字分别登记 profile。别名只负责选择。
- 默认仍监听回环。已有 SSH 转发和 Tailscale 可继续用。选择直接 WSS 时，服务端显式设置 `"publicListen":"192.0.2.10","port":19445`，把示例 IP 换成机器实际拥有的监听地址。设备使用 `"service":{"public":true,"url":"wss://build.example.org:19445/ws","fingerprint":"证书 SHA-256","network":{"mode":"direct"}}`。确认 DNS、入站策略、证书指纹及可达性。仅开放 WSS，管理、审批和请求套接字始终留在服务主机。未在真实公网开放测试。 除回环 IP 外，直连必须显式开启 `public` 并固定指纹，主机名也按非回环处理。POSIX 强制代理必须固定指纹，保留 `network.mode=proxy`，不设 `public`。更换外部地址、代理或指纹时递增修订号。网关从 TCP 接入开始计入未认证额度，每个地址最多 4 条、全局 64 条。TLS 与 HTTP 升级合计限 10 秒，升级后认证另限 5 秒。
- 两端在 `policy.views.services` 登记固定 HTTPS GET，例如 `[{"name":"health","project":".","port":8080,"route":"/health","fingerprint":"REPLACE_WITH_CERTIFICATE_SHA256"}]`。指纹使用独立核对的证书 SHA-256，支持 64 位十六进制或冒号分隔的字节。为每个项目使用专用端口和证书，私钥留在开发服务端。仅同一项目、端口和指纹可以共享多条路由。运行 `runporter preview desk demo . health`。设备只连 `127.0.0.1`，在同一条 TLS 连接上校验指纹后才发送请求。明文 HTTP、指纹不符、重定向、凭据和自定义头均不支持。限 5 秒和 24000 字节。只登记没有副作用和敏感信息的只读路由。

## 5. 远程辅助

- `runporter fetch desk demo artifacts/build.zip /absolute/new.zip [SHA256]` 通过 `stat`、`download` 与 `read` 授权，以 64 KiB 分块下载，最大 8 GiB。使用可信、调用者拥有的目标目录。连接中断后以相同参数重试，校验本地断点与源版本，独占发布，禁止覆盖。强制杀进程或断电可能留下无法续传的私有部分文件。适用于已发布到授权目录的产物。上传权限与上限不变。
- `runporter watch desk demo src/main.go 3` 每三秒轮询一次授权元数据，输出首次和版本变化，按 Ctrl+C 结束。文件丢失、切换授权或断线时停止。
- 在[基线导出](../README.md#git-基线)命令的 `--root 路径` 后、文件列表前增加 `--metadata`。审阅分支名、提交标题、索引和未跟踪路径后再绑定。新增 `git_branch`、`git_history`（选定文件最近 32 条）和分页 `git_changes`（导出时授权范围内最多 2048 条）。均带导出时间，不能据此宣布当前仓库干净。重新导出才能更新。`git_status` 与 `git_diff` 仍核对授权文件的实时内容。禁止远程读取 `.git`。 状态快照会过滤没有目录枚举权限或缺少读取、元数据权限的路径，包括受限父目录下的子项。更新策略后重新导出并绑定。
- Mac 或 Linux 两端加 `policy.views.presenter`，例如 `{"uid":502,"socket":"/private/var/rp-view/view.sock","project":"src"}`。需独立于设备账号的桌面 UID，套接字目录由桌面用户持有，设备账号只能穿越，不能改目录。禁止与同 UID 工作树模式混用。桌面用户在登录终端运行 `runporter present-screen /private/var/rp-view/view.sock 501 DEVICE_UUID demo src`，其中 501 是设备 UID。调用端使用 `mcp --skill demo --desktop` 选择 `src` 后明确请求 `screenshot`。先在本地输入随机码同意截取，关闭预览后再输入第二个随机码确认发送。每次只处理一张，90 秒到期。Mac 使用系统录屏授权、主屏幕与 Quick Look，Linux 需 GNOME Screenshot 和 ImageMagick，手动选区。任一步失败都不发送。图形桌面正向验收仍待完成。
