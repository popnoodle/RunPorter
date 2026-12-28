# 阶段 2 文件接口

[返回计划](runporter-plan.md) · [权限与沙箱](runporter-permissions.md) · [跨端调用测试](../apps/runporter/test/file-transport.test.ts)

当前版本供可信进程在隔离环境调用。默认连接只开放固定探针。服务端和设备端都为同一授权显式启用文件能力后，才能调用文件接口。本地主体通过[独立套接字、执行账号和审批端](runporter-access.md)使用文件服务。实际命令见[文件 CLI 与回执核对](runporter-headless.md#调用降权与撤销)。

## 接入与调用

1. 两端各自从可信配置调用 [`filePolicy(scope, grant, roots, revision)`](../apps/runporter/src/file-policy.ts)。`scope` 包含已确定的 `subject`、`deviceId`、`workspace`、设备权限上限和可引用的只读根 ID。`grant` 使用[授权格式](runporter-permissions.md#配置示例)。`roots.workspace` 为设备端工作区绝对路径，`roots.readRoots` 从 ID 映射到设备目录，`roots.outside` 可登记关闭沙箱时允许接触的其他本地目录。使用物理路径，避免根路径本身包含链接。
2. 服务端创建 [`fileJournal(serviceState, policy)`](../apps/runporter/src/file-journal.ts)，传给 `listenTransport(registry, tls, journal, access)`。设备端先启动独立文件执行器，再创建 [`await openFiles(policy, deviceState, account)`](../apps/runporter/src/files.ts)，传给 `connectDevice(config, enrollment, env, files)`。状态目录分别由各自账号独占，放在导出目录之外。设备端状态目录的父目录应已存在。
3. 当前每个文件接口绑定一个调用者、设备和工作区。两端分别检查本机配置信任的授权，握手核对包含路径映射和策略版本的摘要。配置不一致时拒绝配对。权限变更时关闭旧连接和执行器，递增版本，重新创建两端绑定。
4. 启用 `access` 后，通过[本机调用协议](runporter-access.md#本机调用协议)发起请求。仅供可信进程测试时可省略 `access`，由服务端直接调用 `service.file(deviceId, request, bytes?)`。普通请求独占一个 SSH 通道，待审请求分预检和决策两个通道。返回 `{ requestId, info, data }`，只有读取和下载带文件内容。关闭时调用 `link.close()`、`await service.close()`、`await files.close()`、`journal.close()`，最后关闭设备注册表。

下例为省略 `access` 的进程内测试，假设双方已完成绑定、策略直接允许操作，设备端已存在 `src` 目录。

```ts
const path = 'src/样本 01.txt';
const created = await service.file(deviceId, { action: 'create', path }, Buffer.from('one\n'));
const read = await service.file(deviceId, { action: 'read', path });
if (read.info.kind === 'content') {
  const patch = Buffer.from('@@ -1 +1 @@\n-one\n+two\n');
  await service.file(deviceId, { action: 'patch', path, ifMatch: read.info.sha256 }, patch);
}
const status = await service.fileStatus(deviceId, created.requestId);
```

## 操作约定

每个请求都需要 `action` 和 `path`。相对路径从登记工作区开始，`.` 表示工作区根。绝对路径按设备端登记的目录映射。请求不能附带身份、审批结论、沙箱、实际目标或隔离状态。

| 操作 | 输入和结果 |
| --- | --- |
| `stat`、`list` | 查询类型、大小、对象版本，或列出一层目录的可见名称。对象版本与文件内容的 SHA-256 分开使用。 |
| `read`、`download` | 默认返回原始字节、长度和 SHA-256。带行参数的 `read` 返回[文本窗口](runporter-workspaces.md#按行读取与搜索)。下载不在调用机自动创建文件。 |
| `search` | `query` 为单行字面量。搜索文件或目录树，跳过检测到的二进制文件，返回路径和从 1 开始的行号。可选 `context` 合并相邻行块。 |
| `create`、`write`、`upload` | 第三个参数为完整字节，空文件传空 Buffer。`create` 要求目标不存在。`write` 和 `upload` 可新建或替换普通文件，可用 `ifMatch` 指定原内容 SHA-256。 |
| `patch` | 需要 `ifMatch` 和单文件 unified diff。按精确位置核对上下文，只支持 UTF-8 及以 LF 结束的非空文本。文件头不能指定新目标，不启动外部补丁程序。 |
| `apply_patch` | 仅作用于[隔离副本](runporter-workspaces.md#隔离补丁)。需要已登记的文件相对路径、对象 `version` 和统一差异。成功后返回 `patched`、单文件 `version` 和整个副本的 `draftRevision`。 |
| `discard_draft` | 仅通过请求接口或 CLI 清空当前工作区的内存副本。路径固定为 `.`，必须给出匹配的 `draftRevision`，对全部登记目标核对读、补丁和写入权限。不清空其他工作区，不发布到磁盘。 |
| `digest` | 按读取权限在设备计算完整内容的 SHA-256，供 CLI 补丁绑定。最多 8 MiB，不发送文件正文。 |
| `move` | `to` 指定未占用的目标。仅支持同文件系统内的普通文件。分别检查源删除、读取和目标写入权限。 |
| `delete` | 默认只删除单文件。`recursive: true` 仅用于目录，先预检完整清单，再从叶节点向上删除。中途发生冲突会停止并报告已删除数量，不回滚已完成的删除。 |

[本地草稿管理](runporter-workspaces.md#本地审阅与交付)只在设备管理账号使用，不属于上表的请求接口。远端调用方不能要求设备导出、单文件撤销或应用到其他目录。

## 实现边界

- **权限。** 无可用审批端时，需要询问的操作直接拒绝。额外只读根与可写范围重叠时只读优先。默认文件执行器与设备管理进程使用不同的非 root UID，双方先核对内核返回的对端身份。即使 `sandbox: off` 也仅接受登记的工作区和 `outside` 目录。尚未放开其他本地绝对路径。
- **路径。** [POSIX 执行器](../apps/runporter/src/posix-files.py)使用固定的 `/usr/bin/python3`，通过验证对端身份的 Unix 套接字接收结构化操作。登记时固定根目录句柄。逐级核对内核挂载表，拒绝网络路径、自动挂载、根下新增挂载、符号链接、特殊文件和不明确的路径分量。Linux 使用 `openat2`，macOS 在本地 APFS 上核验打开对象的路径拼写。[Windows x64 文件执行器](runporter-windows.md)只支持本地固定 NTFS 卷的只读操作，使用独立 SID 和本机命名管道。当前没有网络共享授权流程。
- **读写。** 未证明安全的多硬链接文件不提供内容。独立写入可以原子替换其中一个名称，不会就地截断共享对象。变更目标及其父目录须归执行账号所有，父目录不可由组或其他用户写入。新文件默认权限为 `0600`，替换原有可执行文件时保留所有者执行位。不会复制原有 ACL、扩展属性等元数据。
- **冲突。** 提交前核对父目录、对象版本和新建位置。新建和移动采用禁止覆盖的原子操作。已有文件替换与删除的最后一次校验和系统调用之间仍存在竞争窗口，当前仅用于受控工作区。不要在不可信进程可并发改名或替换目标的目录中部署。
- **上限。** 整文件输入和输出各不超过 1 MiB，帧头上限 32 KiB。设备端补丁的原文件和结果文件各不超过 8 MiB。只要有一方超过 1 MiB，CLI 差异上限就为 64 KiB。大文件按 64 KiB 分块核对，独立执行器仅接收变更区间，核对原文及结果摘要后原子替换。单次文件遍历最多 1,024 个子项，文本请求最多扫描 32 MiB，搜索每页最多 512 个匹配行。文本视图按返回预算分页。普通设备预检有效期为 30 秒，待审操作最长暂存 120 秒。超限会失败，不截断后提交。
- **断线。** 两端分别登记请求，不持久化文件内容。派发后缺失回执会抛出带 `requestId` 的 `FileFault`，状态为 `unknown`。重连后用 `service.fileStatus(deviceId, requestId)` 核对设备记录。只有原授权、策略版本和原连接代次相符的终态才会更新服务端。无法确认时保留 `unknown`，不自动重发。
