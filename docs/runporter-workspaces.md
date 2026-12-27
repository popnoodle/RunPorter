# RunPorter 多项目与构建任务

[安装与基础配置](runporter-headless.md) · [本地账号](runporter-access.md) · [文件权限](runporter-files.md)

先在服务端和设备端同时更新安装包。原来只配置一个工作区的 JSON 仍然有效。文件能力摘要已升级，旧端与新端连接时会报告 `Incompatible file policy`。普通读取、任务和审批继续通过原有的固定 SSH 入口。

## 按行读取与搜索

以下命令使用已授权的设备别名 `mac` 和工作区 `app`。调用端可以用环境变量或下文的项目配置选择请求套接字。

```sh
runporter read mac app build.log --offset 79999 --limit 40 --json
runporter search mac app src 'compile error' --context 3 --limit 20
runporter batch-read mac app src/main.c src/util.c --limit 80
runporter list mac app src --offset 20 --limit 20
```

| 操作 | 参数和返回值 |
| --- | --- |
| `read` / `runporter_read` | `offset` 为已跳过的行数，从 0 开始。`limit` 是读取行数，范围 1–65536。保留原始换行符。MCP 默认从头开始读一个窗口。CLI 不带窗口参数时仍返回完整字节，整文件上限 1 MiB。 |
| `batch-read` / `runporter_batch_read` | MCP 传 `paths` 数组，每次 1–16 个文件，共用行参数并平分返回预算。`info.files` 按原顺序给出 `path` 与 `window`。两端逐个核对权限。需要单独确认的文件请单独读，任一路径被拒绝时整批失败。 |
| `search` / `runporter_search` | 单行字面量匹配。`info.matches` 保留路径与从 1 开始的行号。可选 `context` 为 0–20，0 只带命中行。重叠或相邻的区间合并到 `info.blocks`，每块含 `path`、起始行号 `start` 与 `lines`。省略参数只返回位置。`offset` 跳过命中数，每页最多 512 个。 |
| `list` / `runporter_list` | `offset` 跳过可见条目，`limit` 控制返回条数。列表和搜索按目录排序。两次调用之间有编辑时，分页位置可能变化。 |

读取第 80000 行时传 `offset=79999`。返回 `truncated: true` 时，把 `nextOffset` 作为下一次的 `offset`。若有 `nextColumn`，还要将其作为 `column` 传入，单位是这一行内的 UTF-8 字节。续读单个文件时同时传入上次的 `version`，防止把不同版本拼在一起。遇到 `conflict` 重新开始。窗口的 `sha256` 只校验当前片段，不能直接用作修改整文件的前置条件。CLI 的纯文本输出把续读信息写到标准错误，`--json` 把窗口放在 `info` 中。MCP 单文件读取直接返回 `text` 和续读字段。

设备按 64 KiB 分块读取，每次都核对文件版本、路径和链接数。每个文本请求合计最多扫描 32 MiB，偏移之前的字节也计入。目录树最多遍历 1024 项。超过扫描预算时缩小范围。单行无法放入上下文时可省略 `context`，取得行号后分段读取。MCP 每条响应最多 64 KiB，含双层 JSON 转义、请求 ID 和换行。这个限制控制单次传输量，允许读取的文件仍可能通过多次请求被完整读出。

所有工作区在同一个设备进程里共享 8 个并发名额，覆盖列目录、搜索、窗口和批量读取。满额时返回 `busy`。搜索按实际转义字节累计开销，最多缓存 20 行、60 KiB 的前文。超出预算的长行仍可按位置命中。若首个命中所需的前文或命中行放不下，返回 `context-too-large`，可以省略上下文重新搜索。

## 构建快照和任务日志

两端在同一任务中声明 `snapshot`。下面的例子适用于 Mac 上安装了 Xcode 的设备，`commands.platform` 为 `darwin`。只需 Command Line Tools 时可将 `toolchain` 改为 `command-line-tools`。Linux 任务省略 `toolchain` 并使用已登记的 `/usr/bin` 程序。

```json
{
  "workspace": "app",
  "program": "/bin/sh",
  "args": [
    "-c",
    "set -e; \"$CC\" -fintegrated-cc1 -isysroot \"$SDKROOT\" -c src/main.c -o main.o; test -s main.o; echo compiled"
  ],
  "cwd": ".",
  "isolation": "required",
  "network": "none",
  "outputs": [],
  "timeoutSeconds": 60,
  "memoryMiB": 512,
  "toolchain": "xcode",
  "snapshot": {
    "inputs": ["src", "include"],
    "exclude": ["src/cache", "src/generated"],
    "maxEntries": 4096,
    "maxMiB": 16
  }
}
```

输入和排除项都是相对工作区的精确路径或整个目录，排除优先。快照包含必要的上级目录、工作目录和已登记的输出路径，原有文件读取规则仍然生效。选择输入可以跳过大型依赖目录和未授权的缓存。未配置时保持默认 256 项、4 MiB 合计、单文件 1 MiB。配置后最多 8192 项、32 MiB 合计，大文件也按块读取。同一设备进程中所有预检、待审批和执行中的快照按各自上限合计预留最多 64 MiB，序列化和执行器另占内存。快照在设备上生成，隧道只传任务参数和结果。改变任何配置都要两端同步递增 `policy.revision`。产物回写仍逐项校验并单独授权。

```sh
runporter run mac app build --tail 80
runporter task-log mac app build "$LOG_ID" --filter 'error:' --tail 20
```

CLI 在标准错误输出 `logId` 和截断状态。MCP 用 `runporter --profile app mcp --task build` 启动后才提供 `runporter_run` 和 `runporter_task_log`，后者传入同一 `task` 和 `logId`。两个入口都先按字面量筛选每个输出流，再保留末尾 1–1000 行。日志查询仍按原任务规则授权，可触发审批，只回看已结束任务，不能重新执行或回写产物。

每个登记任务的 stdout 和 stderr 各保留最近 256 KiB，单流累计超过 32 MiB 时终止。每个工作区最多保存 16 条任务记录，10 分钟过期。日志只存设备内存，断线后失效。两个输出流共享 59 KiB 的双层 JSON 字节预算，小流未用完的部分可供另一流使用。较早的行可能已被滚动丢弃，筛选只覆盖仍在缓存中的内容。普通 `exec` 仍在任一输出流超过 64 KiB 时终止。

## 按项目选择入口

```sh
runporter profile add app 2100 /run/runporter/app/request.sock "$HOME/projects/app"
runporter profile add docs 2100 /run/runporter/docs/request.sock
runporter profile list
runporter profile use docs
runporter --profile app devices
runporter --profile app read mac app README.md --limit 20
runporter --profile app mcp --task build
runporter profile remove docs
```

添加时检查服务 UID、请求角色、设备 UUID 和工作区。用 `-` 代替名称可自动生成别名。配置保存在调用账号的 `$RUNPORTER_HOME/profiles.json`，默认位于 `~/.runporter`，权限为 `0600`。文件只保存入口与绑定，不含令牌。已登记的本地目录按真实路径最长前缀匹配，不读取项目仓库中的配置。

选择优先级从高到低为 `--profile`、`RUNPORTER_PROFILE`、显式 `RUNPORTER_SOCKET` 与 `RUNPORTER_SERVICE_UID`、本地目录、当前默认项目。MCP 启动时固定入口，运行中切换默认项目不会改变已有会话。每次连接重新核对绑定。不同设备可分别运行服务与隧道，再在同一调用账号下选择对应的配置。

## 一台设备挂接多个工作区

原有顶层 `policy`、服务端 `access` 和设备端 `account` 保留。在 `server.json` 新增 `workspaces` 数组，每个元素包含完整的 `policy` 与 `access`。在 `device.json` 新增对应数组，每项为相同的 `policy` 和本机 `account`。下面是一个额外工作区的服务端数组元素，设备 UUID 需替换为实际登记值。

```json
{
  "policy": {
    "revision": 2,
    "scope": { "maxApprovalMode": "auto", "minSandbox": "workspace", "readRoots": [] },
    "grant": {
      "deviceId": "00000000-0000-4000-8000-000000000001",
      "subject": "developer",
      "workspace": "docs",
      "approvalMode": "auto",
      "sandbox": "read-only",
      "onAsk": "deny"
    },
    "roots": { "workspace": "/srv/projects/docs" }
  },
  "access": { "directory": "/run/runporter/docs", "callerUid": 2101, "adminUid": 2103 }
}
```

在设备端把示例的 `access` 字段换为 `"account": {"uid": 2202, "socket": "/run/runporter/docs-worker/worker.sock"}`，按[执行器安装步骤](runporter-access.md)为这个根目录另启一个执行器。示例中主工作区执行 UID 为 2201。主工作区和附加项使用同一设备和版本号，名称唯一，最多 16 个。多工作区禁用 `sandbox: off`。

- 服务端在监听前统一核对所有入口。调用、审批、管理和服务账号之间不能混用 UID。一个调用 UID 只能代表同一主体，并能使用授权给它的所有入口。需要相互隔离的调用者应使用不同 UID。
- 设备端要求各工作区使用不同执行 UID 和不同执行器套接字。同一设备进程最多可配置一个下述 macOS 同 UID 工作树。升级原有共享执行 UID 的部署时，需要拆分账号、调整目录归属并递增两端的整组版本。
- 设备拨号前核对已打开目录的文件系统和 inode 祖先链。Linux 还通过目录句柄的挂载 ID 和挂载表定位文件系统内的真实子树。工作区之间、额外读取根与其他工作区之间，以及任何授权根与设备状态目录之间都不能重叠。无法确认目录身份时拒绝启动。
- 文件能力摘要已升级至第 4 版。升级服务端、设备端和独立文件执行器并重启。旧执行器缺少目录身份信息，无法通过初始化。

握手验证完整授权集合，顺序不同可以连接，缺少或改变任一项会拒绝配对。每次操作仍校验独立的工作区授权和连接代次。管理员撤销和设备断线作用于整台设备。单独移除项目时两端更新数组并递增整组版本，重载会重新建立隧道。

## macOS 工作树和工具链

默认保留独立执行 UID。若需要本地用户的目录访问能力，先用该用户创建专用的 Git 链接工作树，例如 `git worktree add --detach "$HOME/rp-app" HEAD`。两端将 `roots.workspace` 指向这个目录，在 `policy.commands` 同时设置 `platform: "darwin"`、`darwinWorktree: true`、`exec: false`，在设备端将 `account` 设为 `{"mode":"darwin-worktree"}`。此模式只支持 `workspace` 沙箱，禁止 `bypass`、外部根、通用命令、结构化写入和任务产物回写。需要任务时使用 `outputs: []`。配置不匹配或独立账号连接失败不会自动切换。

执行器检查工作树属主、权限和 `.git` 中的绝对路径，核对管理目录的 `gitdir` 回链、`commondir`、`HEAD` 和公共仓库结构。执行器固定目录身份，在后续文件访问和任务启动前复查。主仓库移动、关联失效或目录被替换时，修复关联后再重新启动。检查过程不运行仓库脚本。目录由设备所有者选定并维护，关联完整不能证明代码可信。受保护目录与 Git 元数据对远端不可见。构建只改一次性快照和临时缓存，退出后清理。同 UID 设备管理进程和文件执行器互相信任，无法提供独立账号的本地进程隔离。不要将登录凭据、签名材料或个人目录放进授权副本。

登记的编译任务使用系统安装路径下的 Clang、链接器和 SDK，设置 `CC`、`CXX`、`LD`、`SDKROOT`、`DEVELOPER_DIR` 与临时模块缓存。不会导入登录 Shell、SSH Agent 或 Keychain。Seatbelt 仍禁止网络、Mach 服务查找和 `posix_spawn`。Clang 使用 `-fintegrated-cc1` 在进程内编译，链接时可由固定脚本另行调用 `"$LD"`。验证覆盖 arm64 的 C 编译和链接。依赖 GUI、签名、模拟器或 Xcode 后台服务的构建仍需单独验证。

## 2026 年 12 月 27 日验收

- 本机 macOS arm64 使用 Node 24.24.0。RunPorter 95 项测试通过。Xcode 工具链在含 300 多项和一个 5 MiB 输入的快照中完成编译及链接，独立 Command Line Tools 编译通过。工作树模式下对副本的写入没有落入源仓库或工作树。错误反向关联、错误公共目录、对象目录缺失和主仓库移动均触发拒绝。
- 第 4 版在 Google Cloud Linux 复跑 39 项针对性测试及独立安装、[多账号](../apps/runporter/test/isolated/accounts.py)和命令沙箱验收。执行 UID 3 与 7 互相无法读取对方的私有样本。临时挂载命名空间中，[同目录、子目录、读取根和设备状态目录的挂载别名](../apps/runporter/test/isolated/mounts.ts)都在拨号前被拒绝。
- [异常回执测试](../apps/runporter/test/file-transport.test.ts)覆盖错误版本、游标、缺项、乱序、越界上下文、错误日志 ID 和非法回写。整份产物清单通过检查前不会发出第一项写请求。[文本测试](../apps/runporter/test/views.test.ts)检查长行和转义字符的编码预算、跨块匹配、并发满额以及失败后的名额回收。
- Google Cloud Linux x86_64 使用独立安装包和 Node 24.22.2。在临时用户与网络命名空间验证多 UID、同设备双工作区、不同入口的读写权限、断线重连、降权和撤销。CLI 和 MCP 均在超过 1 MiB 的样本上验证行窗口、搜索上下文与批量读取。另验证了长日志尾部、筛选和已结束任务的日志查询。
- 本机和 VPS 的 Codex 分别通过临时入口读取本机随机样本，执行固定离线任务，核对拒绝路径和两端回执。随后用 VPS 上的 Codex 单独验证[链接工作树与实际 C 编译](runporter-macos.md#从-linux-宿主操作-mac)。设备端未收到被拒绝的读取，撤销后旧凭据不能重连。未在开发机上创建系统账号或变更 TCC、Keychain 权限。
- 本机 WSS 和 SSH 隧道经回环代理，每个方向增加 30 毫秒转发延迟。三个小文件各有三行，命中位于第二行。三次实测的中位数分别为串行列目录、搜索、读取三次共 1493 毫秒，一次 `context=1` 搜索 289 毫秒，已知路径时一次批量读取 257 毫秒。这组数值用于比较调用次数，公网时延取决于实际链路。
