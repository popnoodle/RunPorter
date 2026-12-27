# 阶段 2 的本地身份、文件执行账号与审批

[实施计划](runporter-plan.md) · [文件操作](runporter-files.md) · [权限决策](runporter-permissions.md) · [Linux 多账号验收](../apps/runporter/test/isolated/accounts.py)

每个[工作区](runporter-workspaces.md)提供一份绑定授权的本机接口、`runporter approvals` 和可选的 [Linux](runporter-linux.md) 和 [macOS](runporter-macos.md) 命令及登记任务。服务与设备由可信启动进程装配。仅在受控工作区启用这套接口。独立安装、无界面进程和受限 MCP 见[运行说明](runporter-headless.md)。

## 身份与入口

这里用示例 UID 说明各进程的权限。实际部署由所有者指定不同的普通账号。若设备与服务位于同一台机器，也要避免两端角色重用账号。

| 进程 | 示例 UID | 可使用的入口 |
| --- | --- | --- |
| 服务 | 2100 | 持有设备注册表、服务端审计和三个本机监听入口 |
| 调用者 | 2101 | `request.sock` 接受授权内的文件、命令、任务、绑定查询、状态查询和按 ID 取消 |
| 审批者 | 2102 | `approvals.sock` 仅接受查看和决策，不能执行文件请求或修改永久策略 |
| 管理员 | 2103 | `management.sock` 可查看当前设备连接状态或撤销该设备 |
| 设备管理进程 | 2200 | 持有设备上线凭据和设备端审计，连接文件执行器 |
| 文件执行器 | 2201 | `worker.sock` 仅接受预设设备管理 UID，并核对登记根目录 |

[服务入口](../apps/runporter/src/local.ts)在读取请求前用[内核凭据](../apps/runporter/src/peer-id.py)确定对端 UID。Linux 使用 `SO_PEERCRED`，macOS 使用 `getpeereid`。客户端也应使用 [connectAccount](../apps/runporter/src/peer.ts) 核验套接字所有者和服务端实际 UID。套接字的可连接权限不授予任何角色。拒绝 root、未映射的默认 UID 65534、角色重叠及身份读取失败。请求体不能指定身份、设备、会话、审批模式或审批结果。

每个本机请求入口绑定一份 `subject + deviceId + workspace` 授权。调用 UID 的所有会话使用同一份基础权限。需要不同权限时使用不同 UID。同 UID 未启用按挂载命名空间区分授权的功能。运维侧应只给这类会话配置共同的最小授权，不能把审批者的终端、套接字描述符或登录环境转交给调用者。

## 启动文件执行器

执行账号仅拥有登记的工作区和自己的套接字目录。不要给它管理账号的组权限、登录目录、认证代理或凭据。执行器代码和 Python 解释器应置于执行账号不可写的目录，且不在文件授权根下。由账号所有者预建 `/run/runporter/worker`，属主为 UID 2201，权限可设为 `0711`。上层目录归系统或执行账号所有，不能由其他用户替换其中的目录。

以 UID 2201、专用非 root 主组、无额外附属组、无 Linux capabilities 的身份从受信任安装目录运行以下命令。示例只登记一个工作区，默认不启用命令。需要命令时按 [Linux 接入](runporter-linux.md#接入)或 [macOS 接入](runporter-macos.md#接入)显式配置。每次从标准输入读取一行配置。

```sh
printf '%s\n' '{"socket":"/run/runporter/worker/worker.sock","brokerUid":2200,"roots":["/srv/demo"]}' |
  env -i PATH=/usr/bin:/bin /usr/bin/python3 -I -S -B -X utf8 apps/runporter/src/posix-files.py --listen
```

执行器输出 `ready` 后，以 UID 2200 启动设备。两端各自使用[文件授权配置](runporter-files.md#接入与调用)生成 `policy`。执行账号提供的 `roots` 必须与 `policy.roots` 顺序和内容完全相同。状态目录在授权根以外，各自归服务或设备管理账号所有，权限为 `0700`。

```ts
const files = await openFiles(policy, deviceState, {
  uid: 2201,
  socket: '/run/runporter/worker/worker.sock',
});
const link = await connectDevice(config, enrollment, {}, files);
```

执行器只服务一个已验证的管理连接。连接关闭时退出并删除套接字。断开隧道后如需关闭执行器，调用 `await files.close()`。重建时先启动新的执行器。拒绝同 UID、错误属主、策略不一致和执行账号不可访问的目标，连接失败时不借用管理权限。macOS 另有两端显式登记的[受限同账号工作树](runporter-workspaces.md#macos-工作树和工具链)入口，使用独立管道，禁止通用命令和持久写入。

## 启动服务并审批

以 UID 2100 预建仅由该账号控制的 `/run/runporter/project-bot`，权限可设为 `0711`。服务端按下例装配[传输层](../apps/runporter/src/transport.ts)。`subject` 必须与文件授权一致。省略 `approverUid` 时不创建审批入口。

```ts
const journal = fileJournal(serviceState, policy);
const service = await listenTransport(registry, tls, journal, {
  directory: '/run/runporter/project-bot',
  subject: 'project-bot',
  callerUid: 2101,
  approverUid: 2102,
  adminUid: 2103,
});
```

配置本机入口后，服务拒绝直接调用进程内的 `service.file`、`service.command` 和 `service.fileStatus`。在审批账号的终端中，用 Node 24 启动[审批 CLI](../apps/runporter/bin/runporter.ts)并保持在线。第一个参数是服务 UID。安装工作区命令后也可使用 `runporter approvals`。

```sh
node apps/runporter/bin/runporter.ts approvals 2100 /run/runporter/project-bot/approvals.sock
```

| 命令 | 作用 |
| --- | --- |
| `list` | 查看当前待审请求的 ID、来源、操作、路径和截止时间 |
| `show <请求 ID> [页码]` | 查看调用与执行 UID、设备、工作区、规则原因、目标版本、输入摘要、变更预览和复用资格 |
| `once <请求 ID>` | 仅允许这次预检的操作 |
| `session <请求 ID>` | 允许本次及同一连接内符合条件的后续同类写入 |
| `deny <请求 ID>` | 拒绝本次操作 |
| `quit` | 关闭审批连接，取消待审请求并清空会话许可 |

审批端仅允许一条活跃连接。先用 `show` 核对实际目标和变更。文本预览每段最多 4,096 个 UTF-16 代码单元，超出部分标为 `truncated`。二进制显示长度和摘要。没有原文件读取授权时省略旧内容及差异。递归删除提供根路径、清单摘要和数量。不能确认内容时应拒绝请求。

补丁审批的 `patch` 字段列出变更块数、新增行数和删除行数。用 `show <请求 ID>` 查看原始统一差异的第一页，再按 `diff.pages` 依次执行 `show <请求 ID> 2` 等命令。页码从 1 开始。每页 `diff.text` 最多 4,096 个 UTF-16 代码单元，按页拼接可恢复冻结的完整补丁。每页都绑定相同请求和输入摘要。大文件首尾预览可能截断，审核时以完整差异为准。还有未打开的页时，`once` 返回 `incomplete-review`，`deny` 随时可用。

若目标的 `read` 规则是 `ask`，审批端会先收到 `readGate: true` 的读取申请。此时只检查目标元数据，尚未读取文件内容。单次同意仅允许对该版本生成补丁预览。写入申请使用新的审批 ID 和一次性凭据，须另行查看并批准。目标变更、断线、过期和拒绝都会终止本次操作。两次审批均不能复用。

## 本机调用协议

使用 Unix 流套接字，UTF-8 JSON 每行一条，单行含换行最多 2 MiB。先等 `{"ready":"request"}`，一次提交一个操作，等终态后再发下一条。文件内容使用标准 Base64，空文件使用空字符串，无输入的操作省略 `data`。以下各行是独立示例。

```jsonl
{"type":"file","operation":{"action":"read","path":"note.txt"}}
{"type":"file","operation":{"action":"write","path":"note.txt"},"data":"b2sK"}
{"type":"status","requestId":"00000000-0000-4000-8000-000000000001"}
{"type":"cancel","requestId":"00000000-0000-4000-8000-000000000001"}
```

待审时先收到 `{"pending":"<请求 ID>"}`，原连接随后收到 `{"result":...}` 或 `{"error":"...","requestId":"..."}`。可以另开同一授权的请求连接查询状态。只有原连接可以取消自己的待审 ID 或正在执行的命令 ID，取消将关闭该连接。已派发的变更不保证可撤回，缺少回执时按[断线处理](runporter-files.md#实现边界)查询，不要重发。

管理入口握手为 `{"ready":"management"}`，只接受 `{"type":"status"}` 和 `{"type":"revoke"}`。撤销会停用当前设备凭据并断开该代隧道。无界面进程支持[按版本重载](runporter-headless.md#调用降权与撤销)。所有者递增版本并向两端发送 `SIGHUP`，先停用旧授权再装配新配置。管理套接字不能改写策略。

## 审批与留存边界

- 两端核对授权摘要。设备先按执行账号权限预检，对快照、对象、父目录和删除清单进行绑定。后续决策通道只携带本代一次性凭据和决策，不能重传路径或输入。执行时重新核验对象。目标变化时失败，旧审批不能重播。
- 无在线审批者或 `onAsk: "deny"` 时只拒绝需要询问的动作。硬拒绝不能被批准。Bypass 不创建审批单。普通手动写入或上传只在同一调用连接、设备代次、授权版本、执行 UID、规范路径和动作下可复用，最长 5 分钟。首笔写入及两端记录均确认成功后才会记住决定。不复用删除、移动、补丁、带版本前提的写入、受保护路径、外部目标或显式 `ask`。
- 每次人工等待最长 90 秒，每阶段设备预检暂存最长 120 秒，每个执行器最多暂存 16 个请求。审批者或调用者断开、设备连接失效、授权撤销后许可失效。断网时由设备租约和暂存期限清理。服务重启后未提交的待审请求标为取消，未确认的运行记录标为未知。
- 两端以请求 ID 对照 SQLite 记录。服务端记录调用 UID、动作、相对路径、字节数、授权版本、模式、沙箱、决策原因和时间。人工决策附审批 UID 与执行 UID。隔离补丁成功时记录原文件版本、补丁摘要、结果摘要和副本版本。固定任务和日志回看记录构建输入清单摘要及适用的副本版本。归档视图失败记为 `viewError`，首次清理失败在设备审计中标记 `cleanupError`。内存中的预览、文件字节、一次性凭据均不写入审计。
- 在记录完成和确认审批前，服务端核对窗口版本与游标、批量路径顺序与数量、搜索范围与上下文、日志 ID 和整份产物清单。只读查询收到与请求不符的结果时记为 `failed`。已经派发且可能发生变更的请求若无法确认则记为 `unknown`，用请求 ID 核对，避免重复执行。产物清单校验失败时不开始回写。
- Linux 验收在独立用户、挂载和网络命名空间内进行。测试入口要求 UID、GID 各映射 16 个连续从属 ID，首个宿主 ID 至少为 65536，网络仅有回环。用命名空间内的 UID 0 运行 `python3 -I -B -S apps/runporter/test/isolated/accounts.py /绝对路径/node`，各进程切换为不同的非零身份。勿在宿主 root 环境执行。测试源和 Node 24 需可被这些身份读取，测试目录需支持 Unix 套接字和 `openat2`。
