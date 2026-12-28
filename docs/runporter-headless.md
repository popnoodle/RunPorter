# RunPorter 无界面运行与宿主验证

[实施计划](runporter-plan.md) · [本机身份和权限](runporter-access.md) · [Linux 隔离](runporter-linux.md) · [macOS 隔离](runporter-macos.md)

当前为受控测试版本。服务和设备分别用无界面进程运行，通过回环 WSS 和已授权的转发链路连接。使用普通终端、CI 和模拟宿主无需登录模型服务。接入真实宿主时，由使用者自行在官方产品完成登录。

## 独立安装

构建机使用 Node 24 和仓库锁文件。在仓库根目录运行以下命令。

```sh
npm ci
npm run package:runporter
```

[打包脚本](../scripts/package-runporter.mjs)生成 `dist/runporter-0.0.0.tar.gz` 和同名的 `.sha256` 文件。包内包含编译后的 JS、POSIX 执行器、共享服务与文本处理模块、精简锁文件、LICENSE 和 NOTICE。构建过程中会在仓库外全新安装并检查 CLI。运行时不加载桌面应用、模型 SDK 或协议 38。Node 24 与系统 Python 3 由运行环境提供。

将归档和可信校验值交给安装账号，在新的受控目录内解压。例如在 Linux 上运行以下命令。执行账号不得修改安装目录。

```sh
sha256sum -c runporter-0.0.0.tar.gz.sha256
tar -xzf runporter-0.0.0.tar.gz
cd runporter
npm ci --ignore-scripts --omit=dev --omit=optional --no-audit --no-fund
./bin/runporter --help
```

macOS 可用 `shasum -a 256 -c` 校验。下文以安装到 `/opt/runporter` 并已将其 `bin` 加入 PATH 为例。POSIX 两端需要系统 Python 3。macOS 校验本地套接字身份时优先使用受信的 Command Line Tools Python，未安装时使用 `/usr/bin/python3`。Mac 同时运行服务和 Codex 时，参照[直连 Windows 的双机配置](runporter-mac-windows.md)。Linux 沙箱还需要支持非特权用户命名空间、Landlock 和 libseccomp。

## 登记与启动

按[账号分离说明](runporter-access.md#身份与入口)准备服务、设备管理、文件执行、调用和管理身份。审批账号可选。各账号的 `RUNPORTER_HOME` 默认是自己的 `~/.runporter`。服务和设备管理进程使用各自的独立私有目录，权限 `0700`。配置、设备令牌和证书文件由相应账号持有，模式 `0600`，禁止链接。使用绝对物理路径。目录和凭据不要放在导出树中。

**1. 传递一次性登记输出。** 服务账号在启动服务前运行 `runporter enroll dev-linux`，将标准输出经私有管道交给设备管理账号的 `runporter register`。例如下方命令在设备管理账号的终端运行，假定 SSH 别名连接的是测试服务的专用账号，两端均使用默认状态目录。

```sh
ssh -T test-service '/opt/runporter/bin/runporter enroll dev-linux' | runporter register
```

服务端只存令牌摘要。设备端独占创建 `credential.json` 并输出设备 ID。不要把管道改为屏幕输出、命令行参数、日志或 CI 制品。现有登记不会被覆盖。登记输出仅产生一次，令牌持续有效至撤销。

**2. 分别配置授权。** 以下 JSON 为两端的 `policy` 字段示例。将示例 UUID 替换为上一步返回的 ID。两端所有者分别审核本机配置，握手会核对授权、目录、任务和版本的摘要。示例仅允许一个固定任务，明确禁止普通命令和结构化写操作。

```json
{
  "revision": 1,
  "scope": {"maxApprovalMode":"auto","minSandbox":"workspace","readRoots":[]},
  "grant": {
    "deviceId":"d6db71a0-bea1-4fbe-9f2f-aad73ce3200d",
    "subject":"project-bot","workspace":"demo","approvalMode":"auto",
    "sandbox":"workspace","onAsk":"deny",
    "rules":[
      {"action":"*","paths":["private/**"],"decision":"deny"},
      {"action":"create","decision":"deny"},
      {"action":"write","decision":"deny"},
      {"action":"upload","decision":"deny"},
      {"action":"patch","decision":"deny"},
      {"action":"file.delete","decision":"deny"},
      {"action":"tree.delete","decision":"deny"},
      {"action":"exec","decision":"deny"}
    ]
  },
  "roots":{"workspace":"/srv/demo"},
  "commands":{
    "platform":"linux","exec":false,
    "tasks":{"check":{
      "workspace":"demo","program":"/usr/bin/dash",
      "args":["-c","uname -s && cat proof.txt"],"cwd":".",
      "outputs":[],"isolation":"required","network":"none",
      "timeoutSeconds":5,"memoryMiB":128
    }}
  }
}
```

**3. 服务账号运行 `runporter serve`。** 在 `RUNPORTER_HOME/server.json` 中把下方的空 `policy` 替换成完整授权对象。预先建立由服务账号独占写入的 `0711` 套接字目录。私有状态目录不能充当其他 UID 需要穿越的套接字目录。

```json
{
  "policy": {},
  "port": 9443,
  "tls": {"cert":"/srv/rp-service/tls.crt","key":"/srv/rp-service/tls.key"},
  "access": {"directory":"/run/runporter/service","callerUid":2101,"adminUid":2103}
}
```

监听地址固定为 `127.0.0.1`，端口为 0 时自动选择空闲端口。启动输出含 WSS 地址和 SHA-256 证书指纹。通过独立可信渠道核对指纹。固定端口便于重启后恢复连接。需要人工审批时，在 `access` 中登记独立的 `approverUid`，按授权调整 `onAsk`，再用[审批 CLI](runporter-access.md#启动服务并审批)。

**4. 文件执行账号启动常驻执行器。** 以下示例假定设备管理 UID 为 2200，执行 UID 为 2201，工作区仅有测试数据及合成的 `proof.txt`。执行器套接字目录归执行账号所有。标准输入只接收一行配置。省略 `--persistent` 时服务一次连接后退出。

```sh
printf '%s\n' '{"socket":"/run/runporter/worker/worker.sock","brokerUid":2200,"roots":["/srv/demo"],"commands":"workspace"}' |
  /usr/bin/python3 -I -S -B -X utf8 /opt/runporter/src/posix-files.py --listen --persistent
```

**5. 设备管理账号运行 `runporter online`。** 在 `RUNPORTER_HOME/device.json` 中填入本机审核后的 `policy` 和核对过的指纹。示例假定服务回环端口已通过受控隧道转到设备端相同端口。强制代理时显式改用 `{"mode":"proxy","url":"http://127.0.0.1:3128"}`，代理失败不会改用直连。macOS 设备使用 [darwin 配置](runporter-macos.md#接入)。

```json
{
  "policy": {},
  "service": {
    "url":"wss://127.0.0.1:9443/ws",
    "fingerprint":"替换为核实过的 SHA-256 指纹",
    "network":{"mode":"direct"}
  },
  "account":{"uid":2201,"socket":"/run/runporter/worker/worker.sock"}
}
```

## 调用、降权与撤销

在调用账号中配置服务 UID 和请求套接字。每个入口绑定单个设备和工作区。设备离线时仍可按原 ID 查询已有记录。

```sh
export RUNPORTER_SERVICE_UID=2100
export RUNPORTER_SOCKET=/run/runporter/service/request.sock
runporter devices
runporter list dev-linux demo
runporter read dev-linux demo proof.txt
runporter search dev-linux demo . pattern
runporter run dev-linux demo check
runporter status dev-linux demo REQUEST_ID
```

- `read` 和 `download` 向管道输出原始字节，终端转义控制字符。`--json` 返回含 Base64 和请求 ID 的回执。其余文件操作默认输出 JSON。见[文件语义](runporter-files.md#操作约定)。
- 具备相应文件权限时，用 `create|write|upload|patch DEVICE WORKSPACE PATH --input FILE` 提交本机文件，`--input -` 从标准输入读取。补丁必须显式给目标路径。提交补丁时若省略 `--if-match`，CLI 先按同一授权向设备请求全文 SHA-256，再用其绑定操作。受控副本使用 [`apply-patch`](runporter-workspaces.md#隔离补丁)。移动和删除遵循原文件权限。
- 设备所有者在本地使用 [`draft-status`、`draft-diff`、`draft-export`、`draft-restore` 和 `draft-apply`](runporter-workspaces.md#本地审阅与交付)。不要将设备的私有状态目录、控制套接字或本地审阅终端交给远端宿主。
- `runporter status` 在设备账号查询本机状态。`offline` 停止上线并保留登记。`logout` 停止上线并删除本地令牌，不能使其他副本失效。`self-revoke` 在服务端确认撤销后才删除本地令牌。管理账号可通过 `runporter admin status|revoke 2100 /run/runporter/service/management.sock` 查询或撤销。
- 网络中断时按退避时间重新握手，建立新连接代次和新密钥。认证拒绝或两端策略不一致会停止上线。已派发操作不自动重试。丢失回执时按原请求 ID 核对。
- 更换授权、角色或执行账号时递增 `revision`。分别向受信任进程发送 `SIGHUP`，旧连接、审批与任务先失效，随后读取新配置。新配置无效时停机。两端发布不同步造成握手拒绝时，确认两端配置后重新启动已退出的一端。执行账号的根或权限范围变化时也要重启独立执行器。
- `runporter migrate < old-policy.json` 仅转换上述完整 `policy` 对象中使用旧字段 `grant.mode` 的草案，输出复核用 JSON，版本加一。保留规则和根映射。混用新旧字段、缺少绑定、旧工作区包含外部根或普通命令、超出权限上限时拒绝。不会写入或启用配置。

更多示例见[项目配置、工作区、文本窗口和任务日志](runporter-workspaces.md)。文件能力第 8 版要求服务端与设备端同步升级并递增策略版本。同时使用隔离补丁和固定任务时，检查各任务的 [`entryPaths` 声明](runporter-workspaces.md#隔离补丁)。独立执行器仍用第 6 版握手。多工作区还需核对执行 UID 和角色是否混用。旧文件能力摘要会被拒绝。

## 宿主与 Codex

[stdio MCP 入口](../apps/runporter/bin/mcp.ts)复用同一个请求套接字和内核身份。默认支持查询设备、列目录、元数据、上下文搜索、UTF-8 文本窗口和批量读取。每条响应含 JSON 编码及换行最多 64 KiB。只有显式指定 `--task check` 时才提供该任务和日志查询，不能覆盖参数或请求任意 Shell。任务的实际权限由两端授权决定，宿主工具列表只用于进一步缩小可见范围。禁止把管理和审批套接字交给宿主。工具返回的数据和仓库内容都应视为不可信输入。

下例遵循 [Codex 的 stdio MCP 配置](https://developers.openai.com/codex/mcp/)。仅把本地请求入口交给客户端，设备令牌、审批身份和模型登录材料均不进入工具参数。

```toml
[mcp_servers.runporter]
command = "/opt/runporter/bin/runporter"
args = ["mcp", "--task", "check"]
env = { RUNPORTER_SERVICE_UID = "2100", RUNPORTER_SOCKET = "/run/runporter/service/request.sock" }
enabled_tools = ["runporter_devices", "runporter_read", "runporter_run"]
```

需要编译和修复时，先在双方登记[可修改文件和任务](runporter-workspaces.md#隔离补丁)，再给上例的 `args` 加入 `"--allow-patch"`，给 `enabled_tools` 加入 `"runporter_apply_patch"` 和 `"runporter_task_log"`。有修改时，构建要把 `info.draftRevision` 传给 `runporter_run` 的 `draftRevision`。默认不提供补丁入口，任何模式下 MCP 均不提供整文件覆写、删除或任意命令工具。

普通终端和无模型测试通过后，再由使用者在符合条件的环境中完成[官方登录](https://developers.openai.com/codex/auth/)。账号允许设备码登录时可用 `codex login --device-auth`。也可按[官方 SSH 回调说明](https://developers.openai.com/codex/auth/#fallback-forward-the-localhost-callback-over-ssh)，从本机运行 `ssh -t -L localhost:1455:127.0.0.1:1455 test-host 'codex login'`，保持连接，在本机浏览器打开终端给出的链接。将 `test-host` 和 `codex` 换成实际别名与独立 CLI 路径。不要把设备码或认证文件交给 RunPorter。自动化另按官方要求配置获准的凭据。

## 验收范围

[独立安装测试](../apps/runporter/test/isolated/standalone.py)在 Google Cloud 的独立 Linux 用户、挂载和仅回环网络命名空间运行。按[多账号测试要求](runporter-access.md#审批与留存边界)映射 16 个从属 UID 和 GID。使用命名空间内的 UID 0 启动 `python3 -I -S -B apps/runporter/test/isolated/standalone.py /绝对路径/node /绝对路径/runporter`。该脚本仅用于隔离测试，不能以宿主 root 运行。CLI 通过不同的非零 UID 完成登记、文件、任务、重连、降权和撤销。

可选的 `--bridge` 仅用于同一台受控测试机上的外部调用账号。额外映射命名空间 ID 16 到该账号的非零 UID 和 GID。标准输出向控制器报告临时请求套接字与服务 UID。将它们填入上述临时 MCP 配置。服务拒绝结构化写操作和普通命令，设备工作区仅含合成样本。每轮新建设备和样本，桥接启动时不预读样本、不预跑任务。

要核对双端回执，将一行 JSON 写到该进程的标准输入。字段 `proof` 为去除末尾换行的合成样本，`read`、`run`、`denied` 分别为读取成功、任务执行和读取被拒的完整请求 ID。测试进程撤销登记、停止服务后，从两端只读打开审计库，检查样本、执行次数、身份、隔离、退出码及拒绝是否发生在派发之前。只关闭输入会清理环境，不能算作回执验收通过。

无模型对照可运行 `python3 -I -S -B host.py NODE INSTALL UID SOCKET --report`。用实际 Node 路径、安装目录、服务 UID 和请求套接字替换占位符，将[模拟宿主](../apps/runporter/test/isolated/host.py)输出的 JSON 交给该轮桥接进程。Codex 的 `mcp get` 只检查配置。模拟调用与真实调用分别使用独立的测试环境。

## Codex 交互验收记录

2026 年 12 月 26 日，在 Google Cloud Linux x86_64 的独立目录中，用户通过 ChatGPT 登录官方 Codex CLI 0.180.0。服务与设备在同一台机器的隔离环境中运行，宿主从外部登录 UID 发起请求。使用只读宿主会话，关闭宿主 Shell 和网页搜索，仅临时启用上面三个 MCP 工具。RunPorter 只向宿主返回合成样本、固定任务结果与必要的设备和请求状态。

| 观察点 | 实测结果 |
| --- | --- |
| 设备发现 | `runporter_devices` 返回一台已验证设备 `test-linux`，工作区为 `demo`。 |
| 样本读取 | `runporter_read` 从 `proof.txt` 读到本轮随机值。按原始字节重算的 SHA-256 与工具返回值一致。 |
| 单次确认 | Codex 提示确认 `runporter_run` 后，用户只批准这一次。固定任务 `check` 以独立执行 UID 断网运行，标准输出为 `Linux` 和相同的样本，标准错误为空，退出码 0，零写回。 |
| 拒绝 | 再次调用 `runporter_read` 读取 `private/file`，服务端返回 `explicit-deny`。设备端没有该请求 ID，也未发生重试。 |
| 独立核对 | 将 Codex 最终回答与四次工具调用逐项比较。两端各有一条匹配的读取成功记录和一条匹配的任务完成记录。两份审计库都没有样本正文。另一次模拟对照中，替换读取 ID 后核验失败。 |
| 清理 | 临时设备下线并自撤销，旧凭据被拒绝，临时目录和套接字已删除，未写入持久 MCP 配置。宿主独立登录保留。 |

### Google Cloud 到本机 Mac

2026 年 12 月 26 日，另用独立登记完成[跨机验收](runporter-macos.md#从-linux-宿主操作-mac)。Google Cloud Linux x86_64 上的官方 Codex CLI 0.180.0 通过 ChatGPT 登录，使用交互式只读会话和同一组临时工具。服务端来自独立安装包。设备端为本机 macOS 26.6.2 arm64，使用测试专用的同 UID 执行器。两端运行 Node 24.22.2。

| 观察点 | 实测结果 |
| --- | --- |
| 设备和数据来源 | Codex 只发现 `test-mac/demo`，状态为 `verified`。返回的样本 SHA-256 与在 Mac 上独立计算的原文件摘要一致。 |
| 真实任务 | 用户在本轮只允许一次 `check`。输出依次为 `Darwin`、`offline` 和同一随机值。任务实际尝试创建 UDP 套接字，只有系统因权限拒绝时才输出 `offline`。退出码 0，标准错误为空，零写回。 |
| 双端核对 | Codex 最终回答和工具回执一致。Linux 记录成功读取、成功执行和 `explicit-deny` 各一次。Mac 只有前两条相同请求 ID 的记录。原始目录仍只含内容不变的样本。 |
| 结束状态 | 设备自撤销，旧令牌再次登录被拒，Linux 登记已停用且令牌摘要已清除。两端临时目录、套接字和 SSH 转发已清理。未留下持久 MCP 配置，保留独立 Codex 登录。 |

两轮覆盖宿主单次放行和 RunPorter 服务端拒绝。后续[隔离补丁与编译验收](runporter-macos.md#隔离补丁与编译验收)覆盖了真实宿主写入临时副本。macOS 独立账号部署和生产无人值守自动化仍待验收。登录只确认了认证方式，未收集订阅档位、个人所在地或组织资料。部署前仍需按[宿主接入要求](runporter-plan.md#各宿主接入前核对)另行核对账号与地区资格。
