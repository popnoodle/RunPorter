# Linux 命令和隔离任务

[实施计划](runporter-plan.md) · [身份与审批](runporter-access.md) · [文件预检](runporter-files.md) · [权限矩阵](runporter-permissions.md#权限验收矩阵)

本文适用于 Linux 设备。macOS 设备见 [macOS 命令和隔离任务](runporter-macos.md)。服务端和调用者通过已有的本地身份与隧道操作设备。命令功能默认关闭。先在隔离测试环境配置独立执行账号，确认工作区内没有需要排除的凭据，再启用命令。

## 选择执行范围

| 设备授权 | 普通命令 `exec` | 登记任务 `run` |
| --- | --- | --- |
| `read-only` | 拒绝启动 | 拒绝启动 |
| `workspace` | 在临时工作副本中运行，禁网，按文件授权回写 | 在临时工作副本中运行，禁网，只回写指定产物 |
| `off` | 需要执行账号也允许 `off`。在真实目录执行，可以直接读写该账号能访问的文件并使用账号网络 | 仍强制使用隔离副本，只回写指定产物 |

Manual 默认逐次审批。Auto 默认审批普通命令，可直接运行已匹配且隔离就绪的登记任务。Bypass 省去交互，但保留硬拒绝。具体以两端[策略](../apps/runporter/src/policy.ts)和显式规则为准。命令和任务当前只接受单次批准或拒绝。批准命令不会自动批准其产物。

**启用 `off` 前确认风险。** 真实目录上的命令有执行账号的系统权限，可读取项目外文件、运行脚本或联网。结构化文件规则无法逐条拦截该进程内部的文件访问。失败、取消或断线也不能撤回已发生的修改或外发。不要让该账号拥有管理凭据、免密提权或宿主登录目录的读取权限。

## 接入

1. 按[启动文件执行器](runporter-access.md#启动文件执行器)准备服务、设备与执行账号。使用 Linux、Python 3、`libseccomp.so.2`，并确认内核允许非特权用户命名空间、私有挂载、PID、IPC、UTS 和网络命名空间、`openat2`、seccomp 及 Landlock ABI 5 以上。沙箱需要本地可信的 `/usr/bin` 与 `/usr/lib`。当前验收平台为 Debian x86_64。
2. 以执行账号启动 [POSIX 执行器](../apps/runporter/src/posix-files.py)。标准输入配置增加 `commands`，例如下方的 `workspace`。省略该字段时只提供文件服务。仅在所有者明确接受上表风险时使用 `off`。
3. 两端可信启动进程分别将相同的命令配置作为 [filePolicy](../apps/runporter/src/file-policy.ts) 的第五个参数。Linux 可省略平台，也可在两端同时指定 `platform: 'linux'`。命令配置参与连接能力摘要，变更时关闭旧连接、递增策略版本并重新装配。不能由调用者传入任务定义。

```json
{
  "socket": "/run/runporter/worker/worker.sock",
  "brokerUid": 2200,
  "roots": ["/srv/demo"],
  "commands": "workspace"
}
```

下面假设 `demo` 已登记，`/usr/bin/dash` 是系统所有的普通 ELF 文件，工作区中已有 `test.sh`。只有设置 `exec: true` 才能执行普通命令。仅开放登记任务时设为 `false`。任务脚本能执行仓库代码，仍须审查其输入、运行时和输出范围。

```ts
const policy = filePolicy(scope, grant, roots, revision, {
  exec: true,
  tasks: {
    'unit-tests': {
      workspace: 'demo',
      program: '/usr/bin/dash',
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

## 调用与审批

调用账号使用 Node 24 的[命令行入口](../apps/runporter/bin/runporter.ts)。从源码运行时，可将下列命令中的 `runporter` 换为 `node apps/runporter/bin/runporter.ts`。设备参数可使用设备 ID 或当前在线别名。服务端在内核身份验证后只返回该入口绑定的设备和工作区。环境变量用于选择入口，不能声明调用身份。

```sh
export RUNPORTER_SERVICE_UID=2100
export RUNPORTER_SOCKET=/run/runporter/project-bot/request.sock

runporter exec dev-linux demo -- uname -s
printf 'frozen input' | runporter exec dev-linux demo --stdin -- cat
runporter exec dev-linux demo --cwd src -- dash -c 'pwd && ls'
runporter run dev-linux demo unit-tests
```

- 可执行文件只接受 `/usr/bin` 里的普通系统 ELF 文件，禁止程序路径链接、用户可写程序及 setuid、setgid 文件。短程序名只映射到 `/usr/bin`，不会从工作区搜索。参数按数组传递。只有显式选择 Shell 才会解释脚本。
- 默认工作目录为工作区根。隔离命令只接受该工作区内的目录，临时副本映射到 `/work`。额外只读根仍供结构化文件接口使用，工作区外的根不挂进命令环境。关闭沙箱时可将登记的其他目录作为初始目录。
- `--stdin` 先冻结最多 1 MiB 输入。无输入时使用空标准输入。当前拒绝实时输入和 PTY，包含 `bypass + off`。任务只按 ID 运行，不能覆盖参数、网络、输出位置或资源限制。
- 需要人工批准时，以独立审批账号运行 [runporter approvals](runporter-access.md#启动服务并审批)。核对设备、实际执行 UID、程序、参数、工作目录、输入、网络和输出范围。命令运行期间 CLI 在标准错误中报告请求 ID，完成后返回分开的标准输出和标准错误。终端控制字符会转义，管道保留原始字节。
- 通过[本机调用协议](runporter-access.md#本机调用协议)可提交下列消息。收到 `pending` 时等待审批，收到 `running` 时可用原连接按该 ID 取消，其他连接不能代为取消。断线或丢失回执后可用同一授权查询原 ID，禁止自动重发。审批、运行和每个产物的请求 ID 要分别核对。

```jsonl
{"type":"command","operation":{"action":"exec","program":"uname","args":["-s"]}}
{"type":"command","operation":{"action":"exec","program":"cat","args":[],"input":"snapshot"},"data":"b2sK"}
{"type":"command","operation":{"action":"run","task":"unit-tests"}}
```

## 隔离与回写

- [预检](../apps/runporter/src/commands.ts)通过已验证的执行账号按文件规则逐级读取快照。拒绝链接、特殊文件、不可信的多硬链接以及不安全挂载。明确禁止读取的路径不复制。先探测隔离环境，审批时绑定输入摘要、可执行文件版本、目录及副本清单。执行前再次核对源对象，隔离失败不降级。
- [Linux 执行器](../apps/runporter/src/linux-command.py)只映射执行账号自己的非零 UID 和 GID。工作区模式使用临时文件系统、只读系统运行时、私有环境和 [Landlock 文件规则](https://docs.kernel.org/userspace-api/landlock.html)。独立[网络命名空间](https://man7.org/linux/man-pages/man7/network_namespaces.7.html)不接入宿主网络，seccomp 额外拒绝创建套接字。命令不继承服务连接、SSH Agent 或宿主环境。
- 每条命令独占一个 [PID 命名空间](https://man7.org/linux/man-pages/man7/pid_namespaces.7.html)，主程序退出或被终止后由内核回收其余子进程。执行器在清理后才检查产物。超时、取消、断线和撤销都会触发回收，无法确认时服务端保留 `unknown`。
- 只有隔离命令退出码为 0 时才收集文件差异。普通命令支持已有目录下普通文件的新建、内容替换和删除。拒绝目录结构变更及不安全产物。任务只收集 `outputs` 指定的文件，空数组丢弃全部产物。仅修改权限不会回写。
- [回写](../apps/runporter/src/file-frames.ts)重新走双方的文件权限、原始版本和审批流程。每个文件独立登记请求，冲突或拒绝时停止，已完成的写入不会回滚。命令退出码与回写结果分别见 `info.exitCode` 和 `info.writes`。CLI 遇到回写错误返回非零状态。审计不保存参数原文、输入、输出或文件内容。
- 普通命令默认 15 秒、每进程 256 MiB 地址空间。任务可配置 1–120 秒、每进程 64–1024 MiB。每个执行器同时只运行一棵进程树，使用 `RLIMIT_NPROC=32`、文件描述符和文件大小限制。这些限制不提供整个进程树的内存总额保证。
- 快照默认最多遍历 256 项，文件合计 4 MiB，单个输入文件 1 MiB。[登记任务](runporter-workspaces.md#构建快照和任务日志)可单独选择输入并设置更大的受限预算。普通命令标准输出和标准错误分别限制在 64 KiB，登记任务采用滚动日志。最多回写 32 项，产物 Base64 和路径预算合计 384 KiB。Linux 临时文件系统为 64 MiB。

## 验收

在 Google Cloud 临时 Linux 命名空间内运行[隔离检查](../apps/runporter/test/isolated/linux.py)、[模式对照](../apps/runporter/test/isolated/modes.ts)和[多账号隧道测试](../apps/runporter/test/isolated/accounts.py)。隔离检查以映射 UID 3 运行，另外两类由多账号测试入口组织。平台隔离要求见[测试环境](runporter-access.md#审批与留存边界)。所有联网对照都在测试命名空间的回环网络内完成。

覆盖 TCP、UDP、DNS、Unix 控制套接字、凭据样本、独立工作副本、命令行、冻结输入、固定任务、产物审批与冲突、拒绝降级、输出上限、超时、后台进程、取消和撤销。[独立安装的无界面进程](runporter-headless.md)支持显式发送 `SIGHUP` 重载策略。尚未集成系统服务管理器，Linux arm64 和 Windows 命令后端仍待验收。
