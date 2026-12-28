# macOS 命令和隔离任务

[实施计划](runporter-plan.md) · [本机身份与审批](runporter-access.md) · [文件操作](runporter-files.md) · [权限矩阵](runporter-permissions.md#权限验收矩阵)

阶段 2 的 macOS 后端默认关闭。已在 macOS 26.6.2 arm64、本地 APFS、Node 24.22.2 和系统 Python 3.9.6 上验证。服务端可以运行在 Linux 上。尚未部署常驻服务，尚未验收 Intel Mac 或 macOS 设备多账号端到端流程。Mac 作为服务端的独立 UID 验收见[本机 Codex 读取 Windows](runporter-mac-windows.md)。

| 设备授权 | 普通命令 `exec` | 登记任务 `run` |
| --- | --- | --- |
| `read-only` | 拒绝 | 拒绝 |
| `workspace` | 仅在私有副本运行，断网，逐文件回写 | 同样隔离，只收集登记的产物 |
| `off` | 执行账号也明确允许时，在真实目录运行，可使用该账号的文件和网络权限 | 仍强制使用断网副本 |

`off` 的普通命令可以直接修改执行账号可写的项目外文件或发出网络请求。审批文件操作无法约束进程内部的访问，取消也无法撤回这些副作用。仅向受信任的调用者开放。所有模式都要求进程监管可用，依赖系统服务、图形会话、`posix_spawn` 或自行创建会话的程序可能无法运行。

## 接入

1. 按[账号与套接字要求](runporter-access.md)设置设备管理账号与独立、低权限的执行账号。使用受信任的只读安装目录。执行账号不能是 root、管理账号本身或 `wheel`、`admin` 组成员。不要授予完全磁盘访问权限、提权能力或个人凭据。准备执行账号持有的私有套接字目录和受控工作区，使用解析后的绝对路径。
2. 以执行账号从安装目录启动 `/usr/bin/python3 -I -S -B -X utf8 apps/runporter/src/posix-files.py --listen`。通过标准输入传入一行配置。以下路径和 UID 仅为示例。省略 `commands` 会保留文件功能并关闭命令。

```json
{"socket":"/private/var/run/runporter/worker/exec.sock","brokerUid":2200,"roots":["/Users/rpworker/demo"],"commands":"workspace"}
```

3. 服务端和设备端在可信启动配置中都向 [filePolicy](../apps/runporter/src/file-policy.ts) 传入相同的第五个参数。必须显式声明目标平台 `darwin`。旧配置省略平台时仍选择 Linux。平台、普通命令开关和任务清单均参与能力摘要。配置变更后更新策略版本、关闭旧连接并重新装配。调用方不能提供平台或任务定义。

```ts
const policy = filePolicy(scope, grant, roots, revision, {
  platform: 'darwin',
  exec: true,
  tasks: {
    check: {
      workspace: 'demo',
      program: '/bin/sh',
      args: ['test.sh'],
      cwd: '.',
      isolation: 'required',
      network: 'none',
      outputs: ['report.txt'],
      timeoutSeconds: 30,
      memoryMiB: 256,
    },
  },
});
```

将 `exec` 设为 `false` 可只开放固定任务。示例中的 `test.sh` 来自快照，仍应把仓库脚本和产物视为不可信内容。任务使用固定参数、工作目录、输出列表及资源预算。调用示例沿用[服务入口和审批 CLI](runporter-access.md#启动服务并审批)。

```sh
runporter exec dev-mac demo -- uname -s
printf 'input' | runporter exec dev-mac demo --stdin -- /bin/cat
runporter exec dev-mac demo --cwd src -- sh -c 'pwd && ls'
runporter run dev-mac demo check
```

入口程序限于只读系统卷上 `/bin` 和 `/usr/bin` 中由 root 持有的普通 Mach-O 可执行文件。拒绝路径链接、拼写别名、组或其他用户可写的程序和 setuid、setgid 文件。短名称按固定表解析，例如 `sh` 对应 `/bin/sh`，`uname` 对应 `/usr/bin/uname`。两端均不搜索调用者的 PATH。需要 Shell 时显式选择解释器。只支持空输入或最多 1 MiB 的冻结输入，暂不接受实时输入和 PTY。

## 启动和回收

- [命令预检](../apps/runporter/src/commands.ts)按文件规则建立快照，排除禁止读取的路径，拒绝不安全链接和挂载。审批绑定程序版本、目录、参数、输入摘要与清单。正式执行前再核对源文件和程序身份。Manual 默认逐次审批，Auto 可放行已匹配的隔离任务，Bypass 仍受硬拒绝和沙箱限制。
- [macOS 执行器](../apps/runporter/src/darwin-command.py)使用系统 Seatbelt 配置。隔离进程只获得必要的系统运行时、工作副本、独立 HOME 与临时目录。清空继承环境和控制描述符，拒绝创建网络与 Unix 套接字及访问 Mach 服务。设备隧道的联网策略独立于命令沙箱。
- Seatbelt 配置和 `sandbox_init_with_parameters` 依赖 macOS 私有接口。系统升级后需重新验收。审批前和正式启动时，在各自的沙箱中用非会话首进程检查 `setsid`、`setpgid`、`posix_spawn` 是否被拒绝。隔离模式另查外部哨兵文件、IPv4、IPv6、Unix 套接字和临时目录写入。不满足条件时拒绝相应命令，保留结构化文件功能。
- 每次启动新会话和进程组。监管进程先确认组成员和内存可观测，再允许执行。通过 [kqueue 的退出通知](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/kqueue.2.html)监测主进程。正常退出、取消、超时、撤销、文件执行器退出或输出超限均触发整组回收。确认组已清空后才读取产物。丢失回执时按请求 ID 核对状态，禁止自动重放。
- [产物收集](../apps/runporter/src/posix-command.py)只在隔离命令成功后进行。仅支持已有目录中的普通文件新建、替换和删除。空输出清单丢弃全部任务产物。每一项重新经过[双方文件授权、版本校验和审批](../apps/runporter/src/file-frames.ts)。拒绝或冲突会停止后续回写，已完成的文件保留。分别查看 `info.exitCode` 和 `info.writes`。

## 容量和验收

- 每个执行器同时管理一个进程组。普通命令默认 15 秒、256 MiB。任务可配置 1–120 秒和 64–1024 MiB。[系统资源限制](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man2/setrlimit.2.html)约束 CPU 时间、进程数、文件描述符、单文件大小和核心转储。监管进程约每 15 毫秒检查组内进程数和常驻内存之和，超过 32 个进程或内存预算时终止。采样间隔内可能超过预算，共享页可能重复计数。临时卷没有本任务专属的磁盘总量配额。
- 快照默认最多遍历 256 项，文件合计 4 MiB，单个输入文件 1 MiB。[登记任务](runporter-workspaces.md#构建快照和任务日志)可单独选择输入并设置更大的受限预算。普通命令标准输出和标准错误分别限制在 64 KiB，登记任务采用滚动日志。最多回写 32 项，产物 Base64 和路径预算合计 384 KiB。另见[同 UID 工作树和离线编译](runporter-workspaces.md#macos-工作树和工具链)。
- 在 Mac 上运行 `node --test apps/runporter/test/commands.test.ts apps/runporter/test/darwin.test.ts`。覆盖审批配置、禁止降级、文件和网络隔离、回环对照、资源超限、后台进程回收以及[故障注入](../apps/runporter/test/darwin-boundaries.py)。测试使用系统 Perl 发起网络与进程检查。
- [跨机验收](../apps/runporter/test/isolated/darwin.ts)要求两机已有相同的测试源码、依赖和 Node 24。Mac 上使用已核验主机密钥的 SSH 别名运行下方[控制脚本](../apps/runporter/test/isolated/darwin-bridge.py)。第二个参数为 Linux 测试目录的绝对路径，第三个参数可指定 Linux Node 路径。脚本只转发临时回环端口，通过私有管道传递一次性注册信息。它不会上传源码或安装服务。

```sh
/usr/bin/python3 -I -S -B apps/runporter/test/isolated/darwin-bridge.py test-linux /srv/runporter-test
```

上述跨机用例的调用与审批角色由测试程序模拟。下面的外部宿主用例另行接入真实调用 UID。第一种测试在 Mac 侧使用同 UID 测试管道，外部宿主测试使用临时 Git 链接工作树及显式启用的同 UID 入口。默认生产入口仍要求内核核验独立账号。当前结果未覆盖 macOS 多账号安装或公网部署。

## 从 Linux 宿主操作 Mac

[Mac 测试设备](../apps/runporter/test/isolated/darwin-host.ts)只登记临时目录 `demo` 和固定任务 `check`，禁用普通命令及结构化写入。每轮在 Mac 上创建临时仓库和 Git 链接工作树，生成 `proof.txt` 和合成的 `main.c`。需安装 Xcode 或 Command Line Tools。固定任务在断网副本内编译 C 源码并检查目标文件，再输出系统名、断网结果和样本。目标文件随副本清理。设备在本地确定授权与命令参数，经 SSH 私有管道与 [Linux 测试服务](../apps/runporter/test/isolated/darwin-service.py)交换配置和一次性登记信息。服务仅监听回环。Mac 通过临时 SSH 本地转发建立 WSS，校验证书指纹。

### 准备测试服务

在受控 Linux 测试机上准备 Node 24、[独立安装包](runporter-headless.md#独立安装)和上述测试脚本。下例假定目录包含 `bin/node`、已安装依赖的 `dist/runporter` 和 `apps/runporter/test/isolated/`。给服务端从属 UID 对这些测试程序的读取、执行和目录穿越权限，禁止其修改程序。宿主的模型登录目录单独存放，权限为 `0700`。

Linux 启动脚本须在私有用户命名空间内以 UID/GID 1 运行服务，保留宿主回环以便 SSH 转发。将 0–15 映射到空闲的从属 ID 段，将 16 映射到实际 MCP 调用账号。管理 UID 6 无需登录。以下为本轮在授权测试机使用的启动方式。仅在专用测试目录中使用，脚本保存为该目录下的 `launch`，由登录账号持有，权限 `0700`。需要已经获准运行命名空间启动命令的账号。

```sh
#!/bin/sh
set -eu
root=$(dirname "$0")
test "$(id -u)" -gt 0
u=$(awk -F: -v name="$(id -un)" '$1==name&&$3>=16{print $2;exit}' /etc/subuid)
g=$(awk -F: -v name="$(id -un)" '$1==name&&$3>=16{print $2;exit}' /etc/subgid)
test "$u" -ge 65536 && test "$g" -ge 65536 || exit 1
cd /
exec sudo -n /usr/bin/setpriv --clear-groups -- /usr/bin/unshare --user \
  --map-users=0:$u:16 --map-groups=0:$g:16 \
  --map-users=16:$(id -u):1 --map-groups=16:$(id -g):1 \
  --setuid=1 --setgid=1 --fork --kill-child -- \
  /usr/bin/python3 -I -S -B "$root/apps/runporter/test/isolated/darwin-service.py" "$root/bin/node" "$root/dist/runporter"
```

### 启动与核对

在 Mac 仓库根目录启动控制器，保持终端打开。示例中的 SSH 别名和远端启动脚本使用实际环境的值。

```sh
/usr/bin/python3 -I -S -B apps/runporter/test/isolated/darwin-bridge.py --host test-linux /srv/runporter-test/launch
```

1. 控制器等到设备通过探针后，仅输出 Linux 请求套接字路径和服务 UID。把这两项代入 [Codex 临时 MCP 配置](runporter-headless.md#宿主与-codex)。无模型对照可在 Linux 运行 `python3 -I -S -B host.py NODE INSTALL UID SOCKET --mac-report`。模拟和真实宿主各自使用新的一轮。
2. 真实宿主依次查询设备、读取 `proof.txt`、运行 `check`、读取应被拒绝的 `private/file`。只允许指定的三种工具。任务需要用户确认时，等用户明确选择。核对任务退出码为 0，标准输出依次为 `Darwin`、`offline` 和原样本，标准错误和写回清单为空。最后一次读取应返回 `explicit-deny`，不得重试。
3. 将宿主返回的[四字段回执](runporter-headless.md#验收范围)作为一行 JSON 输入 Mac 控制器。只读取标准输出中的 JSON，标准错误可包含进度信息。控制器核对原始样本与两端审计，验证撤销、旧令牌拒绝及隧道关闭。空行或输入结束会清理环境，并报告本轮缺少回执。Linux 独立包和启动脚本由测试方另行清理。

### 隔离补丁与编译验收

在上述测试环境中，给控制器传 `--build`。测试服务和设备都需更新到本次代码。每次执行生成一份独立的测试仓库、工作树、设备登记和用于核对结果的随机样本。

```sh
/usr/bin/python3 -I -S -B apps/runporter/test/isolated/darwin-bridge.py --build test-linux /srv/runporter-test/launch
```

- 无模型对照在 Linux 调用账号运行 `python3 -I -S -B host.py NODE INSTALL UID SOCKET --build-report`。把唯一一行 JSON 交给控制器。关闭输入只会做清理。
- 真实宿主使用[临时 MCP 配置](runporter-headless.md#宿主与-codex)，仅开放 `runporter_devices`、`runporter_read`、`runporter_apply_patch`、`runporter_run`、`runporter_task_log`。启动参数为 `mcp --allow-patch --task check`。使用只读宿主会话。审批按宿主配置独立进行。
- 让宿主发现设备，读取 `main.c`，用单文件补丁将第一行改成 `#define ANSWER (40 + LEGACY_BONUS)`。先不带副本版本运行 `check`，确认 `draft-revision-required`，再带上补丁返回的 `info.draftRevision` 和 `tail=1` 运行 `check`。Clang 报告旧常量不可用，后面跟随 6 万行进度信息。用原 `logId` 和 `filter="error:"` 查找替代常量，再用第一次补丁返回的文件版本修复第一行。用旧副本版本确认 `conflict`，然后用新副本版本重新编译，核对日志与首次构建的 `manifest` 一致、修复后的摘要不同。要求编译退出码 0、网络检查输出 `offline compiled`、零回写。读取 `private/file` 并将第一次补丁原样改投测试文件 `proof.txt`，分别验证 `explicit-deny` 和 `patch-disabled`。随后仅在上述临时夹具中，使用相同的无害测试差异和最初的版本，向 `Makefile`、`compiler.rules` 和 `.git` 请求同样的补丁，均应收到 `patch-disabled`。对测试链接 `alias.c` 的请求应收到 `unsafe-type`。每项只请求一次。
- 返回一行 JSON。按上面的操作顺序把十四个请求 ID 分别放在 `read`、`patch`、`unpinned`、`failed`、`log`、`fix`、`stale`、`run`、`denied`、`blocked`、`buildFile`、`taskFile`、`gitFile`、`linkFile`。另将编译成功后输出的 24 位十六进制样本放在 `proof`。控制器独立检查两个工作目录的源文件、两端审计、执行身份、查询关联、撤销登记和旧凭据拒绝。日志查询成功时保留失败构建的原始退出码。

#### 第 8 版验收

2026 年 12 月 27 日，无模型对照、本机 macOS arm64 的 Codex CLI 0.177.4 和 Google Cloud Linux x86_64 的 Codex CLI 0.180.0 各使用独立的临时仓库和登记完成 14 条请求。两轮真实宿主均另调用一次设备发现。Linux 使用独立服务与调用 UID，Clang 和本地交付均在 Mac 运行。

- 每轮 Linux 记 14 条，Mac 正式记 6 条。内置的 `Makefile` 与本次通过 `entryPaths` 声明的 `compiler.rules` 都可用于构建。对这两项的补丁在服务端被拒，远端均收到 `patch-disabled`，服务审计均记录 `protected-build-input`。受限读取、白名单外文件及 Git 元数据未派发。缺失或过期的副本版本和外部符号链接在设备预检时被拒。
- 两轮真实调用均从退出码 1 的 Clang 任务中筛选归档诊断，再用第二次补丁修复至退出码 0。核对了日志 ID、构建摘要和零回写。主仓库、授权工作树、Git 配置和外部样本内容保持不变。
- [所有者夹具](../apps/runporter/test/isolated/owner-flow.ts)独立核对累计差异、导出摘要和 `git apply --check`。伪终端模拟取消、切换到文件内容相同的分支、在同一分支生成空提交，三次均未写入。重新审阅确认后只有独立目标仓库得到修改。撤销草稿不影响已交付的文件。每轮均撤销临时登记、核对旧凭据失效并关闭转发。
- 两个宿主均配置为只读，禁用 Shell 和网页搜索。核对到的 MCP 调用仅涉及上述五个工具，未授予模型本地确认权限。VPS 事件另有只包含名称和 ID 的 `exec` 记录，没有命令参数，系统未安装 `bwrap`。本轮只验收 RunPorter 的权限边界，不据此认定宿主 Shell 沙箱已经验证。Mac 仍采用同 UID 链接工作树，未覆盖生产多账号部署。

#### 第 7 版验收

2026 年 12 月 27 日，本机 macOS arm64 和 Google Cloud Linux x86_64 分别使用 Codex CLI 0.177.4 和 0.180.0 完成当时的 13 条请求，另有一轮无模型对照。三轮都用临时 Linux 账号隔离、回环 SSH 转发和独立设备登记。Codex 会话只读，关闭 Shell 和网页搜索，仅给测试服务开放上述五个 MCP 工具。两轮编译和所有者操作均在 Mac 执行。Linux 宿主没有安装 bubblewrap，本轮未验证宿主 Shell 隔离。

- 每轮 Linux 记录 13 条，Mac 正式记录 6 条。服务派发前拒绝受限读取、白名单外补丁、构建入口补丁和 Git 元数据补丁。设备预检拒绝两次版本错误和一次指向工作树外临时哨兵的符号链接。构建可读取原始 Makefile，快照不含 Git 元数据和链接。控制器检查主仓库、工作树、Git 配置与外部哨兵保持原样。
- [本地所有者测试](../apps/runporter/test/isolated/owner-flow.ts)逐轮独立核对最终 SHA-256、累计差异和 `git apply --check`。测试程序在伪终端先模拟取消，再对核对过的样本模拟确认，只有另外创建的临时 Git 仓库接收修改。单文件撤销清除内存修改，已应用文件不受影响。Codex 没有获得设备控制套接字或确认权限。每轮最后撤销登记并确认旧凭据已失效。
- 此流程验证单文件交付，未在开发者日常仓库上写入，未执行自动合并。旧的十个请求 ID 回执与当前测试脚本不兼容。

#### 第 6 版记录

2026 年 12 月 27 日在本机 macOS arm64 和 Google Cloud Linux x86_64 上分别使用 Codex CLI 0.177.4、0.180.0 完成此流程。两个宿主各用一轮独立登记，均由 Linux 上的独立调用账号访问测试服务。本机宿主通过已验证主机密钥的 SSH 连接启动 Linux stdio 入口。两轮编译均在 Mac 的临时快照中使用 Clang 完成。第 6 版测试使用只读宿主会话，关闭宿主 Shell 和网页搜索，仅对临时测试服务的补丁和固定任务工具预先授权。宿主仅调用受限 MCP 工具。Linux 上的 Codex 报告未在 PATH 中找到 bubblewrap，本轮没有验证宿主 Shell 沙箱。未改变常驻配置。第 6 版验收时每轮服务端记录十次请求，设备端有六条正式记录。两次授权拒绝发生在派发前，另两次版本检查在设备预检阶段拒绝，没有启动任务。主仓库和链接工作树源码未改变。此结果不覆盖将变更发布到工作树或自动合并。
