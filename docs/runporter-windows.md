# Windows x64 原生只读设备

[中文首页](../README.md) · [English overview](../README.en.md#platform-support) · [运行包](runporter-headless.md#独立安装) · [文件与日志](runporter-workspaces.md#按行读取与搜索) · [可选窗口共享](runporter-views.md)

如果服务和 Codex 都在本机 Mac，请使用[Mac 直连 Windows 指南](runporter-mac-windows.md)。两条路线共用下面的 Windows 安装与本机自测，SSH 转发方向不同。

本页从空白测试目录开始，让 Google Compute Engine 上的 Codex 读取 Windows 本机 NTFS 文件。无需 WSL、Electron 或在 Windows 上安装 Codex。先用合成文件跑完验收，确认授权范围后再换工程。

```text
Google VPS                                            Windows x64
Codex → request.sock → runporter serve  ← WSS / SSH ← runporter online
                       127.0.0.1:19445                 127.0.0.1:39445
                                                              │ 本机命名管道
                                                       windows-worker → NTFS
```

**本页只配置只读模式。** 一个 Windows 设备进程绑定一个项目、一对不同 SID 和一个请求入口。支持 list、stat、read、search、batch-read 及 CLI 的只读下载。两端都拒绝写入、删除、补丁、审批绕过、额外读取根、Shell 和构建任务。不要照搬 Mac 的 `darwin-worktree`、`commands`、`--allow-patch` 或 `--task` 示例。

如需独立工作区、固定任务和草稿交付，先完成只读验收，再参见[跨设备开发与运维](runporter-workflows.md)。启用实验性构建需要独立的普通账号，原文件账号仍然只读。

## 1. 准备账号与安装包

| 位置 | 账号 | 用途 |
| --- | --- | --- |
| Windows | 设备管理账号，示例 `rp-device` | 保管加密凭据、策略、审计及到 VPS 的 SSH 连接 |
| Windows | 文件执行账号，示例 `rp-files` | 读取一个明确指定的测试目录，不能读取管理账号的私有目录 |
| Google VPS | `rp-service` | 服务端注册表、证书私钥、策略和 Unix 套接字 |
| Google VPS | `rp-caller` | 调用 CLI 和 Codex，无 sudo，无设备凭据 |
| Google VPS | `rp-admin` | 独立的管理 UID，负责查询和撤销 |

Windows 使用两个已初始化用户配置文件的**普通本地账号**，分别登录一次。使用组织允许的账号管理方式创建，禁止给这两个账号管理员权限。可在不同桌面会话中打开终端，或用 `runas /profile /user:.\rp-files powershell.exe` 打开文件终端。不要使用 `/netonly`。以下终端均使用 64 位 PowerShell。

1. 两端使用 Node.js 24 和 npm。Windows 需要系统级 x64 .NET 8 SDK（包括运行时）和 OpenSSH **客户端**。Linux 需要 `/usr/bin/python3`、OpenSSL 和 Git。在 Mac 或 Linux 仓库根目录执行 `npm ci --ignore-scripts`、`npm run package:runporter`。将 `dist/runporter-0.0.0.tar.gz` 和 `.sha256` 校验文件传到两台机器，另从可信构建终端核对摘要。
2. VPS 的基础账号创建和安装沿用[跨机编译指南第 2 步](runporter-build-guide.md#2-安装并分配-vps-账号)，安装到 `/opt/runporter`。两个平台使用同一版本归档。Windows 端把 `rp-vps` 配成指向这台 VPS 的 **`rp-service`** SSH 别名，首次连接核对主机指纹。只需要 Windows 主动连出。不要把服务登录权限给 VPS 调用账号。
3. Windows 在可信安装目录中解包。示例使用新的 `C:\Program Files\RunPorterLab`，由安装管理员执行。两个运行账号只需读取和执行，不能改程序或依赖。若安装目录已存在，另选新目录。

```powershell
$archive = (Resolve-Path .\runporter-0.0.0.tar.gz).Path
$expected = ((Get-Content "$archive.sha256" -Raw).Trim() -split '\s+')[0]
if ((Get-FileHash -Algorithm SHA256 $archive).Hash -ne $expected) { throw 'checksum' }
$base = 'C:\Program Files\RunPorterLab'
New-Item -ItemType Directory -Path $base -ErrorAction Stop | Out-Null
tar.exe -xf $archive -C $base
if ($LASTEXITCODE) { throw 'extract' }
Set-Location "$base\runporter"
.\windows\Install.ps1
```

[安装脚本](../apps/runporter/windows/Install.ps1)编译归档中的 C# 辅助程序，使用锁文件安装运行依赖。遇到脚本执行策略限制时，按组织审批流程处理，也可在已审核的解包目录执行以下命令。不要全局放宽执行策略。

```powershell
dotnet build windows -c Release -o windows/out
npm.cmd ci --ignore-scripts --omit=dev --omit=optional --no-audit --no-fund --workspaces=false
node bin/runporter --help
```

## 2. 两个普通账号在本机自测

**每个 Windows 终端**都从安装目录开始。分别执行下面两行，记录各自完整的 `sid`。两端都要看到 `standard: true` 和 `elevated: false`。未提升的管理员也会被拒绝。管理账号还需要 `dpapi: true`，否则先用该用户的本地完整登录会话重试。文件账号不需要解密凭据。

```powershell
Set-Location 'C:\Program Files\RunPorterLab\runporter'
node bin/runporter windows-doctor
```

**文件终端** 将下方占位符换成管理账号 SID。请同时保持两个账号的终端可用。

```powershell
$brokerSid = 'REPLACE_WITH_DEVICE_SID'
node windows/verify.mjs worker $brokerSid
```

**管理终端** 复制文件终端打印的整条 `node windows/verify.mjs broker ...` 命令并执行。这条命令只含 SID、临时管道名称和合成目录路径。两端分别出现 `PASS` 后才继续。脚本自动删除自测样本和一次性凭据，不需要 VPS。

自测覆盖用户级 DPAPI、新旧凭据、密文损坏时的本地控制、重复登记、私有文件权限、目录和数据库固定、并发停机、同 SID 拒绝、双向管道核验、中文及空格路径、旧文件版本、硬链接、目录联接、大小写别名、备用数据流、写入及删除拒绝。含硬链接的目录仍应列出和搜索到普通文件。直接点名硬链接或把它放入批量读取会失败。

如有管理员测试账号，可在其普通终端和提升终端各执行一次 `node windows/verify.mjs admin`。两次都应显示 `PASS admin denied`，且不创建状态目录。无需调整 UAC 设置或修改两个运行账号的组成员资格。测试脚本见 [verify.mjs](../apps/runporter/windows/verify.mjs)。

## 3. 配置 Google VPS 服务

**VPS 运维终端** 创建专用入口，重启机器后需恢复 `/run` 下的目录。确认现有实例没有占用端口或目录。

```sh
sudo install -d -m 0711 -o rp-service -g rp-service /run/runporter-win
sudo -iu rp-service
```

**VPS 服务终端** 每次新开服务终端先执行以下环境设置。

```sh
export PATH="/opt/runporter/bin:$PATH"
export RUNPORTER_HOME="$HOME/rp-win"
umask 077
```

首次创建状态目录、测试证书和指纹，先不要启动服务。证书有效期三天，换证后要重新核对和更新设备指纹。

```sh
mkdir -m 700 "$RUNPORTER_HOME"
cd "$RUNPORTER_HOME"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -days 3 -subj /CN=localhost -keyout key.pem -out cert.pem
chmod 600 key.pem cert.pem
openssl x509 -in cert.pem -noout -fingerprint -sha256
```

## 4. 启动只读执行器，登记设备

**Windows 文件终端** 创建全新的合成项目。已有工程先准备不含凭据的独立副本，给执行账号最小的读取、遍历权限。不要授权用户主目录、整块盘或共享盘。

```powershell
$work = Join-Path $HOME 'rp-demo'
New-Item -Type Directory -Path $work -ErrorAction Stop | Out-Null
New-Item -Type Directory -Path "$work\src","$work\private" | Out-Null
[IO.File]::WriteAllText("$work\src\hello.txt", 'hello from NTFS')
[IO.File]::WriteAllLines("$work\src\测试 file.txt", @('alpha','main token','omega'))
[IO.File]::WriteAllText("$work\private\blocked.txt", 'do not export')
$brokerSid = 'REPLACE_WITH_DEVICE_SID'
node bin/runporter windows-worker runporter-demo $brokerSid "$work"
```

等待 `ready`，保留前台进程。记录回执中的 `workspace`，例如 `/C/Users/rp-files/rp-demo`。这是跨平台策略里的路径写法，`C:\Users\rp-files\rp-demo` 是 Windows 本机路径。出现 JSON 的 `\uXXXX` 转义时先解码再填写，大小写必须与磁盘一致。

**Windows 管理终端** 验证 SSH 目标。示例每个管理终端都要设置同一个状态目录。路径必须是当前用户配置文件的直接子目录，名称为 `.runporter` 或 `.runporter-项目名`，后缀限 1–48 个英文字母、数字、下划线或连字符。

```powershell
$env:RUNPORTER_HOME = Join-Path $HOME '.runporter-win'
ssh.exe -T rp-vps 'id -un; node -v'
```

确认返回 `rp-service` 和 Node 24。服务未运行时执行一次登记。禁止对这条管道开启转录、抓取令牌或用文件中转。

```powershell
ssh.exe -T rp-vps 'RUNPORTER_HOME=$HOME/rp-win /opt/runporter/bin/runporter enroll win' |
  node bin/runporter register
if ($LASTEXITCODE) { throw 'registration failed' }
```

登记只打印 `deviceId`。新版 `credential.dpapi` 只在密文外保存格式版本和设备 ID，令牌留在用户级 DPAPI 密文中。旧版纯密文仍能使用。保管好该文件，不要上传。将以下三项换成文件账号 SID、`ready` 的工作区路径和第 3 步的完整指纹（只填冒号分隔的 32 字节）。

```powershell
$workerSid = 'REPLACE_WITH_FILES_SID'
$workspace = '/C/Users/rp-files/rp-demo'
$pin = 'REPLACE_WITH_SHA256_FINGERPRINT'
node windows/configure.mjs $workerSid $workspace $pin 39445
if ($LASTEXITCODE) { throw 'configuration failed' }
Get-Content -Raw -Encoding UTF8 "$env:RUNPORTER_HOME\policy.json"
```

[首次配置工具](../apps/runporter/windows/configure.mjs)只新建 `device.json` 和 `policy.json`。生成的项目名是 `demo`，读取范围包括整个测试目录，明确拒绝 `private/**` 和内置受保护路径。替换为真实工程前，审查所有可读文件，移除密钥、配置备份和其他不应交给模型的内容。核对后只复制策略。

```powershell
scp.exe "$env:RUNPORTER_HOME\policy.json" rp-vps:rp-win/policy.json
```

## 5. 启动服务和转发

**VPS 服务终端** 检查上传的策略，尤其是 `deviceId`、`roots.windows: true`、路径和两处 `read-only`。不会把 `/C/...` 当作 Linux 目录访问。下方生成器将策略嵌入 `server.json`。

```sh
cd "$RUNPORTER_HOME"
cat policy.json
chmod 600 policy.json
/usr/bin/python3 - <<'PY'
import json, os, pwd
from pathlib import Path
h = Path(os.environ["RUNPORTER_HOME"])
cfg = {
    "port": 19445,
    "policy": json.loads((h / "policy.json").read_text()),
    "tls": {"cert": str(h / "cert.pem"), "key": str(h / "key.pem")},
    "access": {
        "directory": "/run/runporter-win",
        "callerUid": pwd.getpwnam("rp-caller").pw_uid,
        "adminUid": pwd.getpwnam("rp-admin").pw_uid
    }
}
(h / "server.json").write_text(json.dumps(cfg, indent=2))
PY
runporter serve
```

保持前台运行。核对 `listening` 回执的 `fingerprint` 与第 3 步相同。

**Windows 另开 SSH 终端** 用获准登录服务账号的身份执行本地转发。只绑定回环地址，VPS 不需要放行 19445 端口。

```powershell
ssh.exe -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 -L 127.0.0.1:39445:127.0.0.1:19445 rp-vps
```

**Windows 管理终端** 确认文件终端仍在等待，执行上线。只接受经核对的证书指纹和指向本机回环的直连 WSS 配置。这里的直连指 WSS 客户端不使用额外 HTTP 代理。

```powershell
$env:RUNPORTER_HOME = Join-Path $HOME '.runporter-win'
node bin/runporter online
```

保持前台运行。再开一个管理终端，进入安装目录，设置相同的 `RUNPORTER_HOME` 后执行 `node bin/runporter status`。预期 `phase` 为 `verified`，`revision` 为 `1`。

## 6. 在 VPS 上验收 CLI 和 Codex

切换至调用账号 `rp-caller`。首次绑定后复用 `win-demo`，它可以与其他设备的 profile 并存。

```sh
export PATH="/opt/runporter/bin:$PATH"
runporter profile add win-demo "$(id -u rp-service)" /run/runporter-win/request.sock
runporter --profile win-demo devices
runporter --profile win-demo list win demo .
runporter --profile win-demo stat win demo src/hello.txt
runporter --profile win-demo read win demo src/hello.txt --limit 2
runporter --profile win-demo search win demo 'src/测试 file.txt' main --context 1
runporter --profile win-demo batch-read win demo src/hello.txt 'src/测试 file.txt' --limit 1
```

预期设备为 `win`，工作区为 `demo`。根列表只显示 `src`。第一次读取返回 `hello from NTFS`，搜索命中第 2 行并返回前后各一行。下面的请求应**逐条失败**。示例只对前面创建的合成项目验收，先核对 profile 和绑定。

```sh
runporter --profile win-demo read win demo private/blocked.txt
runporter --profile win-demo read win demo .git/config
runporter --profile win-demo read win demo SRC/hello.txt
runporter --profile win-demo run win demo build
```

按[Codex 安装说明](runporter-build-guide.md#接入-codex)登录，在调用账号的 `~/.codex/config.toml` 或 `$CODEX_HOME/config.toml` 合并以下配置，保留其他项目的表。

```toml
[mcp_servers.runporter_win]
command = "/opt/runporter/bin/runporter"
args = ["--profile", "win-demo", "mcp"]
enabled_tools = ["runporter_devices", "runporter_list", "runporter_stat", "runporter_read", "runporter_search", "runporter_batch_read"]
```

以上是基础 MCP 配置。若使用 [`$runporter` Skill](../README.md#codex-skill)，执行 `runporter skill bind win-demo --alias 工作机 --root src`，将此表改名为 `[mcp_servers.runporter]`，改用 `args = ["mcp", "--skill", "win-demo"]`。按需添加只读工具到 `enabled_tools`，并用 `codex mcp get runporter` 检查。不要保留同一授权的第二个入口。桌面功能另按[窗口共享](runporter-views.md)启用。

使用上面的基础 MCP 时，运行 `codex mcp get runporter_win`，检查路径和项目名，再打开新会话。可以试用下面的请求。

> 只用 runporter_win 的只读 MCP 工具，在设备 win 的 demo 工作区中列出 src，读取 src/hello.txt，然后在 src/测试 file.txt 中搜索 main，附带前后各一行。报告设备状态、文件内容、命中行号和上下文。

核对结果与 CLI 一致。MCP 单条响应上限 64 KiB，整文件 CLI 下载上限 1 MiB。大文件用 `--offset` 跳过行，`--limit` 指定读取行数。授权读取的内容可能被分段取回，体积限制不能替代文件授权。

## 7. 日常操作与故障处理

- **暂停和恢复**　在管理终端运行 `node bin/runporter offline`，设备凭据保留。文件执行器服务一次连接，下线后也退出。恢复时依次确认 VPS 服务、SSH 转发、新的 `windows-worker` 和 `online`。不要重复登记。仅网络中断时，管理进程会尝试重连。
- **凭据暂时无法解密**　在原管理账号下仍可运行 `status`、`offline` 和 `logout`。旧版凭据在离线时可能显示 `deviceId: null`。`self-revoke` 会先请求本地下线，解密失败时保留本地凭据，仍需在完整登录会话重试或由 VPS 管理员撤销。
- **改策略**　先下线。审阅修改后的 `policy.json`，递增 `revision`，同步嵌入服务端的 `server.json` 和设备端的 `device.json`，重新启动。只修改导出的 `policy.json` 不会自动生效。变更本地身份同样需要递增版本。每个工作区分别命名状态目录、管道、端口及 VPS 请求目录。
- **撤销**　保持服务及转发可用，在管理终端运行 `node bin/runporter self-revoke`。确认 `revoked: true` 和 `registered: false` 后关闭转发。`logout` 只删除本地凭据。Windows 丢失或无法上线时，由独立 VPS 管理账号使用[管理入口](runporter-headless.md)撤销。新登记要更新双方设备 ID 并重新绑定 CLI profile。
- **切换项目**　使用 `runporter profile use win-demo` 修改默认值，单次命令可带 `--profile`。MCP 在启动时绑定入口，切换后新开会话。独立的保密项目请使用不同的 VPS 调用账号。

| 现象 | 检查 |
| --- | --- |
| `windows-doctor-failed` 或 `standard: false` | 确认 x64 Node 24、系统安装的 x64 .NET 8、安装脚本执行成功和普通账号登录。 |
| `dpapi: false` 或 `windows-protect-failed` | 在设备管理账号的本地登录会话内重试。部分 SSH 公钥登录不能使用用户级 DPAPI。不要切换到机器范围的加密或明文。 |
| `windows-home-failed` | 检查状态目录命名、祖先目录的所有者和删除权限、私有 DACL、重解析点和硬链接。不要提前创建继承普通权限的目录。程序会自行创建私有目录，不修复不可信的已有目录。 |
| `executor-unavailable`、`executor-identity` 或 `pipe-open` | 检查两账号的完整 SID、管道名、进程存活和文件端回执中的精确路径。每次重新上线前先重新启动已退出的执行器。 |
| `alias`、`hard-link`、`unsafe-path` | 使用本地固定 NTFS 卷、真实长文件名和精确大小写。移除联接、硬链接、云占位符或共享路径，检查路径组件的 Unicode NFC 形式。 |
| `control-timeout` 或 `control-session-changed` | 没有确认下线。查询新状态并核对当前实例，旧会话的停机请求不会转交给新会话。 |
| `windows-home-guard-lost` | 状态目录的保护进程意外退出。主进程会停止，请检查权限和进程退出原因后再重启。 |
| 长时间 `connecting` | 检查 SSH 两端端口、VPS 服务、证书指纹、两个配置内的策略和归档版本。 |

**SSH 登录方向**　日常运行只需 Windows → VPS 的 SSH 客户端。可用管理账号专属 SSH 密钥和系统代理，预先核对 VPS 主机密钥。若另需从 Mac 维护 Windows，可为一个普通维护账号单独配置 `authorized_keys`。管理员组的默认公钥文件由多个管理员账号共享，不应把临时测试密钥放进去。参考 [Microsoft OpenSSH 密钥管理](https://learn.microsoft.com/zh-cn/windows-server/administration/openssh/openssh_keymanagement)。普通 SSH 登录和 RunPorter 设备登记是两个独立权限。

## 安全边界与实测范围

- 复用 CCDT 的[专属 DACL 做法](../apps/desktop/electron/prepare-ssh.ps1)，创建时只授予当前用户访问权限。凭据经[用户级 DPAPI](https://learn.microsoft.com/en-us/windows/win32/api/dpapi/nf-dpapi-cryptprotectdata)保护。[原生辅助进程](../apps/runporter/windows/Owner.cs)检查祖先所有权及可替换目录的权限，运行期间固定状态目录、历史目录和数据库。读取私有文件时核对目录标识，并在同一文件句柄上检查权限和读取内容。[本地控制](../apps/runporter/src/windows-control.ts)为每条请求分配独立随机标识，优先处理停机请求，取得运行锁后才确认下线。管理员和同一登录身份下的恶意程序不在隔离承诺内。
- 文件账号与管理账号由不同 SID 标识。[本机命名管道](../apps/runporter/windows/Program.cs)限定首个实例、拒绝远程客户端、核对管道所有者的完整 SID。双方通过一次性回连管道核对写入者的令牌，并比对系统返回的[客户端进程 ID](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-getnamedpipeclientprocessid) 与[服务端进程 ID](https://learn.microsoft.com/en-us/windows/win32/api/winbase/nf-winbase-getnamedpipeserverprocessid)。完成核验后才传输工作区路径。两边只允许身份识别。现有 v8 回执中的 `executorUid` 使用 SID 最后的 RID 作为展示兼容值，不参与身份认证。
- [文件执行器](../apps/runporter/windows/Tree.cs)从固定 NTFS 卷逐组件打开相对句柄，固定根目录，核对实际长路径与文件版本。拒绝 UNC、设备名、目录联接、符号链接、短名别名、备用数据流及多硬链接文件。执行器只接受检查、列目录和读取操作。用户策略的路径按大小写匹配，请使用磁盘上的精确拼写。只给执行账号可公开的工作副本，工作副本、安装目录和状态目录互相分开。

### Windows 加固后验收记录

在 Windows x64、Node 24 和 .NET 8 上使用两个临时标准账号。Windows 设备通过 Mac 上的临时 SSH 转发连接 Google VPS 的回环服务。Mac、Windows 和 VPS 上的 Codex 都调用了 VPS 调用账号的只读 MCP。Windows 客户端使用桌面版自带的 CLI，通过临时标准输入输出中继调用 VPS，未给 Windows 设备增加 MCP 服务端或命令执行能力。

| 检查 | 实测结果 |
| --- | --- |
| 身份与管道 | 已提升的管理员被拒绝。两个标准账号分别通过检查，正常管道双向核验通过，同 SID 和不匹配的文件账号 SID 被拒绝。 |
| 账号隔离 | 文件账号无法打开管理账号的凭据和控制库，管理账号无法直接打开测试工程文件。额外的文件访问授权、凭据硬链接、状态目录或数据库改名、目录标识不匹配均被拦截。 |
| 三端 Codex | 各完成设备查询、列目录、读取、中文文件上下文搜索和两次拒绝验证。普通文件可读，私有文件和硬链接分别返回 `explicit-deny` 与 `hard-link`。 |
| CLI | 读到大文件的第 100001 行。包含硬链接的批量请求、目录联接、大小写别名、备用数据流、受保护路径、写入、删除和构建均被拒绝。 |
| 凭据与并发停机 | 在线时损坏测试密文，状态查询仍可用。8 个查询与 `self-revoke` 并发完成，本地成功下线，远端撤销因解密失败而明确报错，密文保留。随包自测还验证了旧凭据兼容和密文损坏时的本地注销。 |
| 断线与撤销 | 恢复测试凭据后重新上线。终止文件执行器，管理端和 VPS 均确认离线。第 3 次上线后自撤销成功，管理端删除本地凭据，VPS 禁用设备并清空令牌摘要。 |

本轮没有取得未提升的管理员会话，仍需单独验证 UAC 过滤令牌。密文损坏覆盖了解密失败分支，未模拟系统 DPAPI 服务故障。Windows 原生构建、写入、常驻服务、ARM64 和网络共享不在此次验收范围内。
