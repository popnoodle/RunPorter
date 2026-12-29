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

## 隔离补丁

设备所有者可以在两端的 `policy.commands` 中登记 `patchPaths`，让调用者修改已存在的指定文件。设备在内存里保留被修改的副本。读取、搜索、按行续读和登记任务使用同一份内容。任务仍在一次性快照中编译，主目录、Git 工作树和索引都不会被写入。设备下线、连接断开或授权重载会丢弃补丁。需要保留成果时，由设备所有者在断线前[审阅或导出累计补丁](#本地审阅与交付)。

以下为 Mac 上的完整 `commands` 示例。先按[工作树要求](#macos-工作树和工具链)配置专用链接工作树和设备账号。独立执行账号也可以用隔离补丁，此时省略 `darwinWorktree`。Linux 选择 `platform: "linux"`，改用设备上登记的 `/usr/bin` 程序并去掉 `toolchain`。

```json
{
  "platform": "darwin",
  "darwinWorktree": true,
  "exec": false,
  "patchPaths": ["src/main.c"],
  "protectedPaths": ["ci", "tools/check-project"],
  "tasks": {
    "build": {
      "workspace": "app",
      "program": "/bin/sh",
      "entryPaths": "inline",
      "args": ["-c", "set -e; \"$CC\" -fintegrated-cc1 -isysroot \"$SDKROOT\" -c src/main.c -o main.o; test -s main.o; echo compiled"],
      "cwd": ".",
      "isolation": "required",
      "network": "none",
      "outputs": [],
      "timeoutSeconds": 60,
      "memoryMiB": 512,
      "toolchain": "command-line-tools",
      "snapshot": { "inputs": ["src"], "maxMiB": 16 },
      "diskLogs": true
    }
  }
}
```

- 只允许 `sandbox: "workspace"` 配合 `auto` 或 `manual`。禁止额外读取根、外部写入根、普通命令及任务产物回写。所有登记任务都要使用 `outputs: []`。开启后，同一授权下的 CLI 也不能执行原地补丁、创建、覆盖、删除或移动。
- `patchPaths` 接受 1–64 个精确相对路径。两端仍检查 `read`、`patch` 和 `write` 规则，任一拒绝都有效。需要审批时只接受单次批准。受保护目录、链接、目录和缺失目标不能用作补丁目标。
- 两端在启动时检查[构建文件保护规则](../apps/runporter/src/file-policy.ts)。常见构建文件（如 `Makefile`、`CMakeLists.txt`、`package.json`）、Shell 脚本和常见测试包装脚本不能放入 `patchPaths`。已知解释器的直接文件参数也会检查。冲突报 `protected-build-input`，大小写或 Unicode 规范化后重复的编辑路径报 `duplicate-patch-path`。保护仅限制隔离补丁，构建快照仍按读取授权选择输入。
- 同时启用隔离补丁和固定任务时，逐个核对任务的 `entryPaths`。把任务入口、配置和间接加载的脚本列为相对工作区根的路径，例如 `"entryPaths": ["ci/driver", "compiler.rules"]`。仅当启动逻辑都在固定命令里，没有额外的项目入口时才填 `"inline"`。只有已知解释器直接接受单一普通文件参数时可省略声明。其他任务漏填会报 `task-entry-required`。
- 两端根据快照的 `cwd` 检查直接参数、Linux 的 `/work/` 路径、常见文件选项和构建工具的 `-C` 参数。声明不能解除自动保护。任意 Shell 片段、动态加载和构建依赖仍需所有者核实。把允许修改的源码和测试视为不可信代码，保持断网与任务隔离。
- `protectedPaths` 对整个工作区生效，各任务的入口也会合并保护。两种列表均接受 1–64 个相对路径，按文件或整个子树匹配，不展开通配符。任一声明变更都会改变授权摘要。远端补丁命中保护规则、未列入白名单或被策略拒绝时，响应和状态查询统一给出 `patch-disabled`，具体原因保留在本地审计。
- 普通入口用 `runporter mcp --allow-patch --task build` 同时启用补丁与构建工具。已绑定的 Skill 可用 [`--paired-dev`](../README.md#用已配对设备远程开发) 复用配对。单独的启动选项不能扩大设备授权。所有共享同一入口的调用者都能在授权范围内看到该工作区当前连接的修改。需互相隔离时使用不同主体和工作区。
- 使用 `runporter_read` 或 `runporter_stat` 返回的 `version`。给 `runporter_apply_patch` 传 `device`、`workspace`、`path`、`version` 和 `diff`，例如 `"@@ -1 +1 @@\n-#define N 0\n+#define N 7\n"`。成功回执包含 `info.isolated: true`、新版本 `info.version` 和修改后全文的 SHA-256。下一次补丁必须绑定新版本。查询时的窗口摘要不能替代版本。
- 单文件修改前后各最多 8 MiB，隔离补丁最多 64 KiB。MCP 请求还要给 JSON 编码留出空间。设备每个工作区最多保留 16 MiB 修改后的文件，所有工作区共 64 MiB。构建另计快照预算，大于 1 MiB 的输入要配置 `snapshot`。补丁不执行外部程序，要求 UTF-8、非空文本以 LF 结尾、单文件、行号和上下文精确匹配。
- `info.version` 绑定单个文件，`info.draftRevision` 绑定当前工作区的整份内存副本。每次成功修改或清空都会生成新的副本版本。在修改后调用 `runporter_run` 必须传 `draftRevision`，可从补丁回执或 `runporter_stat` 的 `info` 中取得。缺失时返回 `draft-revision-required`，版本不匹配时返回 `conflict`。设备在快照建立前后及启动任务前核对版本。当前入口的其他会话仍能读取该副本，核对内容后再提交构建。
- 同时修改同一文件版本只有一次可以成功。遇到 `conflict` 先核对修改。如本地源文件也变了，可通过根目录的 `stat` 查询副本版本，导出需要保留的成果后用 CLI 清空该工作区副本。清空会丢弃同一入口的所有未发布修改，并使仍待提交的旧补丁失效。两端对全部 `patchPaths` 核对权限，MCP 不提供清空工具。操作不清除历史任务日志。设备重连会清空此设备各工作区的修改和任务日志。

CLI 使用同一隔离副本。先从第一条命令取得 `info.version`，再将其作为 `VERSION` 传给第二条。示例假设源文件首行是 `#define N 0`。

```sh
runporter read mac app src/main.c --limit 10 --json
printf '%s\n' '@@ -1 +1 @@' '-#define N 0' '+#define N 7' |
  runporter apply-patch mac app src/main.c --version "$VERSION" --input -
# 用上一步 info.draftRevision 设置 DRAFT_REVISION
runporter run mac app build --draft-revision "$DRAFT_REVISION" --tail 10
runporter task-log mac app build "$LOG_ID" --filter 'error:' --tail 20
```

如需单独清空当前副本，先运行 `runporter stat mac app .` 核对副本版本，再运行 `runporter discard-draft mac app --draft-revision "$DRAFT_REVISION"`。

## 本地审阅与交付

在**设备管理账号**的终端操作，使用上线时的 `RUNPORTER_HOME`。命令只需工作区名，通过同 UID 的私有 `control.sock` 访问已验证的在线设备，不经过请求套接字，不接受调用方的 `--profile`。控制端核对整组工作区的授权摘要，单次只允许读取指定工作区中已有的草稿。断线、重载、撤销或版本变化后，重新查询状态。

```sh
runporter draft-status app
# 从上一步复制 draftRevision，核对文件名和前后摘要
REV='替换为副本版本'
runporter draft-diff app --draft-revision "$REV"
runporter draft-export app --draft-revision "$REV" --output "$HOME/change.patch"

# 选择一项。确认应用后草稿仍在，撤销则会生成新版本
runporter draft-apply app src/main.c --draft-revision "$REV" --target "$HOME/review-copy"
runporter draft-restore app src/main.c --draft-revision "$REV"
```

| 命令 | 行为 |
| --- | --- |
| `draft-status` | 给出当前副本版本和有补丁的文件，附单文件版本、原始与当前 SHA-256 和字节数。两个摘要相同表示已经改回原内容。 |
| `draft-diff` | 显示相对物理基线的累计差异，跳过无净变化的文件。可在工作区名后加单个相对路径。省略版本时以本次开始的版本为准。 |
| `draft-export` | 同样支持单文件或全部文件。仅新建独占的 `0600` 文件，使用绝对路径和 `.patch` 或 `.diff` 后缀。导出目录应由本人所有，位于设备私有目录与所有授权根之外。命令成功后可在目标仓库先运行 `git apply --check "$HOME/change.patch"`。补丁包含源码，按源码的敏感级别保管。 |
| `draft-restore` | 丢弃指定文件的隔离修改，保留其他文件及历史任务日志，使之前准备的补丁失效。该操作不会撤销已导出或已应用的结果。 |
| `draft-apply` | 一次应用一个文件。指定已存在、本人所有、与设备状态目录及所有授权根均不重叠的 Git 工作区绝对路径。目标文件必须与原始内容一致。逐页审阅，按提示输入确认短语，其他输入取消。无终端、过期版本、链接、共享可写目录、目标内容变化都会拒绝。不会暂存、提交、推送或自动合并。 |

设备端分段传输基线和当前内容，逐文件核对原始版本与摘要。差异由设备的 `/usr/bin/git` 从两个私有命名管道读取生成，禁用外部差异程序及文本转换。审阅过程不把两份完整源码写入临时文件。单次累计差异最多 64 MiB，超限时按文件导出。远端 MCP 的 64 KiB 限制不变。

- **导出**会固定输出目录的物理身份，先在同一目录内独占新建 `0600` 临时文件。写完并同步后再核对目标，以禁止覆盖的原子重命名发布。写入失败或同名文件被抢先创建时，原目标保持不变。
- **审阅**显示目标目录、分支及完整提交 ID。分离头状态显示 `branch: null`。支持普通仓库、已核对回链的链接工作树、松散引用和不超过 4 MiB 的 `packed-refs`。目标须已有提交。无法解析的引用或不受支持的存储格式会被拒绝。确认后复查草稿和原文，再在替换前复查分支、提交、目标文件和目录身份。切换到内容相同的分支或在原分支新增空提交也需要重新审阅。
- **应用**要求工作区根和文件途经的各级目录归本人所有且不可由其他账号写入。只替换本人可写、单链接的常规文件，保留原组和普通权限位。遇到特殊权限、额外 ACL、无法保留的扩展属性或无法恢复组归属时拒绝发布。macOS 系统生成的 `com.apple.provenance` 除外。出现 `target-conflict` 时先核对工作区状态和元数据，也可以单独导出审阅。

所有者操作不经过远端审批通道，远端任务仍为零回写。请独占维护目标工作区。文件的原子替换无法锁住同时运行的 Git 或同账号下的其他程序。多文件交付可先导出统一补丁并审阅，逐文件应用不提供跨文件事务。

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

输入和排除项都是相对工作区的精确路径或整个目录，排除优先。快照包含必要的上级目录、工作目录和已登记的输出路径，原有文件读取规则仍然生效。选择输入可以跳过大型依赖目录和未授权的缓存。未配置时保持默认 256 项、4 MiB 合计、单文件 1 MiB。配置后最多 8192 项、64 MiB 合计，大文件也按块读取。同一设备进程中所有预检、待审批和执行中的快照按各自上限合计预留最多 64 MiB，序列化和执行器另占内存。快照在设备上生成，隧道只传任务参数和结果。改变任何配置都要两端同步递增 `policy.revision`。产物回写仍逐项校验并单独授权。

```sh
runporter run mac app build --tail 80
runporter task-log mac app build "$LOG_ID" --filter 'error:' --tail 20
```

CLI 在标准错误输出 `logId` 和截断状态。MCP 用 `runporter --profile app mcp --task build` 启动后才提供 `runporter_run` 和 `runporter_task_log`，后者传入同一 `task` 和 `logId`。两个入口都先按字面量筛选每个输出流，再保留末尾 1–1000 行。日志查询仍按原任务规则授权，可触发审批，只回看已结束任务，不能重新执行或回写产物。

Windows 后台构建的日志限制和配置见[跨设备开发与运维](runporter-workflows.md)。以下描述 POSIX 执行器。

每个登记任务的 stdout 和 stderr 在设备内存各保留最近 256 KiB。任一流累计超过 32 MiB 时立即终止进程树，返回 `failure: "output-limit"`、退出码 125、`truncated: true` 和可回看的 `logId`，丢弃全部产物。普通 `exec` 仍在任一输出流超过 64 KiB 时终止。成功读取日志时，MCP 返回原任务退出码，CLI 将其写在标准错误中，查询本身按成功处理。任务和日志记录分开审计。固定任务返回 `manifest`，开启隔离补丁时还返回 `draftRevision`。历史日志保留原构建对应的两个值，查询时仅提供原任务及日志 ID 和所需的视图参数。归档过滤暂时不可用时，先保留真实退出码和原始日志，再尝试筛选内存末尾，返回 `viewError: "archive-unavailable"` 和 `truncated: true`。可用原 `logId` 再查，无需重复构建。

默认只保留内存缓存。两端可在需要长日志的固定任务里加 `"diskLogs": true`。执行器在沙箱外创建立即解除目录链接的私有临时文件，子进程不持有这些描述符。每个流循环保存最近 8 MiB，单任务最多 16 MiB，每个工作区执行器最多保留两份任务归档，含在写任务合计最多 32 MiB。旧归档被淘汰后仍可查内存中的末尾。执行器临时目录所在的文件系统可能是内存盘。该配额仅覆盖捕获的标准输出和错误，不限制工具自行生成的文件。

每个工作区最多保存 16 条记录，10 分钟过期，断线失效。设备按失效记录批量回收归档，遇到繁忙等错误时最多尝试 5 次。执行器用单调时钟独立执行 10 分钟过期清理，空闲时也会关闭描述符。筛选时先从归档向前查找匹配行，每流最多取最近 256 KiB 匹配内容，再按行数和字节截取。两流共享 59 KiB 的双层 JSON 字节预算。普通尾部查询直接使用内存。被轮转丢弃的内容无法恢复。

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
- 文件能力摘要已升级到第 8 版。同步升级服务端与设备端，核对使用隔离补丁的每个固定任务的 `entryPaths`，递增两端策略版本并重启。旧版摘要会被拒绝。独立文件执行器的握手仍为第 6 版，未增加发布操作。

握手验证完整授权集合，顺序不同可以连接，缺少或改变任一项会拒绝配对。每次操作仍校验独立的工作区授权和连接代次。管理员撤销和设备断线作用于整台设备。单独移除项目时两端更新数组并递增整组版本，重载会重新建立隧道。

## macOS 工作树和工具链

默认保留独立执行 UID。若需要本地用户的目录访问能力，先用该用户创建专用的 Git 链接工作树，例如 `git worktree add --detach "$HOME/rp-app" HEAD`。两端将 `roots.workspace` 指向这个目录，在 `policy.commands` 同时设置 `platform: "darwin"`、`darwinWorktree: true`、`exec: false`，在设备端将 `account` 设为 `{"mode":"darwin-worktree"}`。此模式只支持 `workspace` 沙箱，禁止 `bypass`、外部根、通用命令、直接修改工作树和任务产物回写。可另行登记[隔离补丁](#隔离补丁)。需要任务时使用 `outputs: []`。配置不匹配或独立账号连接失败不会自动切换。

执行器检查工作树属主、权限和 `.git` 中的绝对路径，核对管理目录的 `gitdir` 回链、`commondir`、`HEAD` 和公共仓库结构。执行器固定目录身份，在后续文件访问和任务启动前复查。主仓库移动、关联失效或目录被替换时，修复关联后再重新启动。检查过程不运行仓库脚本。目录由设备所有者选定并维护，关联完整不能证明代码可信。受保护目录与 Git 元数据对远端不可见。构建只改一次性快照和临时缓存，退出后清理。已登记的内存副本可供后续构建继续使用。同 UID 设备管理进程和文件执行器互相信任，无法提供独立账号的本地进程隔离。不要将登录凭据、签名材料或个人目录放进授权副本。

登记的编译任务使用系统安装路径下的 Clang、链接器和 SDK，设置 `CC`、`CXX`、`LD`、`SDKROOT`、`DEVELOPER_DIR` 与临时模块缓存。不会导入登录 Shell、SSH Agent 或 Keychain。Seatbelt 仍禁止网络、Mach 服务查找和 `posix_spawn`。Clang 使用 `-fintegrated-cc1` 在进程内编译，链接时可由固定脚本另行调用 `"$LD"`。验证覆盖 arm64 的 C 编译和链接。依赖 GUI、签名、模拟器或 Xcode 后台服务的构建仍需单独验证。

## 2026 年 12 月 27 日验收

### 第 8 版

- 本机 macOS arm64 上 128 项 RunPorter 测试通过。全仓测试 1,619 项通过、42 项跳过、0 项失败。[回归用例](../apps/runporter/test/handoff.test.ts)覆盖入口声明、快照绝对路径、选项参数、链接工作树、分离头、打包引用和审阅期间切换分支或推进提交。
- [发布测试](../apps/runporter/test/isolated/publication.py)核对私有管道、共享中间目录、文件组和权限、只读及带额外属性的文件。模拟同步失败和同名文件抢先创建，确认没有发布半份补丁或覆盖既有文件。[传输测试](../apps/runporter/test/file-transport.test.ts)同时检查派发前的拒绝、设备回复和状态回执。
- Google Cloud Linux x86_64 定向测试 92 项通过，跳过 1 项 macOS 专属检查和 6 项依赖 Git 的交付检查。在独立挂载命名空间临时提供 Git 2.47.3 后，10 项交付回归全部通过，包含上述 6 项。独立安装、多账号和沙箱验收 21 组通过。
- [跨机验收](runporter-macos.md#第-8-版验收)包含无模型对照、本机 Codex 和 Google VPS Codex。每轮核对 14 条请求、两个受保护构建输入、编译修复和所有者确认边界。

### 第 7 版

- macOS arm64 上 123 项 RunPorter 测试通过。[草稿交付回归](../apps/runporter/test/handoff.test.ts)覆盖构建输入保护、工作区绑定、过期版本、多文件累计导出、链接拒绝、审阅期间本地变动和大文件应用。
- Google Cloud Linux x86_64 定向测试 89 项通过，跳过一项 macOS 专属检查和四项依赖 Git 的交付用例。另在临时挂载命名空间提供 Git 2.47.3，六项草稿交付回归全部通过，覆盖上述四项。独立安装、多账号和沙箱验收共 21 组通过。
- [跨机验收](runporter-macos.md#第-7-版验收)覆盖无模型对照、本机 Codex 与 Google VPS Codex。三轮均独立验证补丁、编译、筛选诊断、修复、重编译、策略拒绝和本地交付。最终写入由测试程序在伪终端模拟所有者确认，模型只能修改内存副本。

### 第 6 版

- macOS arm64 上 117 项 RunPorter 测试全部通过。Google Cloud Linux x86_64 上 77 项定向测试通过，跳过 1 项 macOS 专属检查。Linux 独立安装、多账号、挂载与命令沙箱验收通过。登录账号的默认文件创建掩码允许组写时，测试工作目录显式设为私有，组可写父目录仍拒绝写入。
- [审批测试](../apps/runporter/test/file-transport.test.ts)核对了 65 字节补丁中相距 1,001 行的两处修改、跨页 Unicode 文本和显式读取审批。Linux 另由独立审批 UID 验证缺页拒绝和两次单独确认。补丁读取授权仅用于生成该版本的变更预览，不授予后续构建读取权限。
- [日志测试](../apps/runporter/test/task-logs.test.ts)以缩短的归档期限验证空闲执行器关闭文件，并注入执行器繁忙故障验证重试、断线失效及输出超限回执。[macOS 任务测试](../apps/runporter/test/darwin.test.ts)核对了过滤失败时的真实退出码、历史版本和两端审计。
- [本机和 Google VPS 的 Codex](runporter-macos.md#隔离补丁与编译验收)各用独立登记，经 Linux 服务修改 Mac 的临时副本、读取构建诊断并完成 Clang 修复闭环。未指定版本、过期版本、受限路径和白名单外补丁均被拒绝，工作树和主仓库未改变。

### 第 5 版

- macOS arm64 的 107 项 RunPorter 测试通过。大于 5 MiB 的源码经小补丁修改后在快照中完成 Clang 编译。修改前的待执行构建因版本冲突被拒。并发补丁、单次审批、断线清除、配额回收和禁止回写均有回归用例。
- Google Cloud Linux x86_64 的 64 项针对性测试通过，跳过一项 macOS 专属测试。多账号、挂载、进程隔离与独立安装验收通过。独立 CLI 修改了大于 5 MiB 的文件，整文件下载仍被拒绝。两个平台均验证任务输出超限和日志轮转。
- [两台机器的 Codex](runporter-macos.md#隔离补丁与编译验收)分别完成写代码、编译失败、查询历史诊断、修复和再编译。服务端与设备端回执符合预期，任务无产物回写。

### 第 4 版

- 本机 macOS arm64 使用 Node 24.24.0。RunPorter 95 项测试通过。Xcode 工具链在含 300 多项和一个 5 MiB 输入的快照中完成编译及链接，独立 Command Line Tools 编译通过。工作树模式下对副本的写入没有落入源仓库或工作树。错误反向关联、错误公共目录、对象目录缺失和主仓库移动均触发拒绝。
- 第 4 版在 Google Cloud Linux 复跑 39 项针对性测试及独立安装、[多账号](../apps/runporter/test/isolated/accounts.py)和命令沙箱验收。执行 UID 3 与 7 互相无法读取对方的私有样本。临时挂载命名空间中，[同目录、子目录、读取根和设备状态目录的挂载别名](../apps/runporter/test/isolated/mounts.ts)都在拨号前被拒绝。
- [异常回执测试](../apps/runporter/test/file-transport.test.ts)覆盖错误版本、游标、缺项、乱序、越界上下文、错误日志 ID 和非法回写。整份产物清单通过检查前不会发出第一项写请求。[文本测试](../apps/runporter/test/views.test.ts)检查长行和转义字符的编码预算、跨块匹配、并发满额以及失败后的名额回收。
- Google Cloud Linux x86_64 使用独立安装包和 Node 24.22.2。在临时用户与网络命名空间验证多 UID、同设备双工作区、不同入口的读写权限、断线重连、降权和撤销。CLI 和 MCP 均在超过 1 MiB 的样本上验证行窗口、搜索上下文与批量读取。另验证了长日志尾部、筛选和已结束任务的日志查询。
- 本机和 VPS 的 Codex 分别通过临时入口读取本机随机样本，执行固定离线任务，核对拒绝路径和两端回执。随后用 VPS 上的 Codex 单独验证[链接工作树与实际 C 编译](runporter-macos.md#从-linux-宿主操作-mac)。设备端未收到被拒绝的读取，撤销后旧凭据不能重连。未在开发机上创建系统账号或变更 TCC、Keychain 权限。
- 本机 WSS 和 SSH 隧道经回环代理，每个方向增加 30 毫秒转发延迟。三个小文件各有三行，命中位于第二行。三次实测的中位数分别为串行列目录、搜索、读取三次共 1493 毫秒，一次 `context=1` 搜索 289 毫秒，已知路径时一次批量读取 257 毫秒。这组数值用于比较调用次数，公网时延取决于实际链路。
