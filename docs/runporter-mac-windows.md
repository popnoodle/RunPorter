# 在 Mac 上运行服务和 Codex，读取 Windows 项目

[中文首页](../README.md) · [English](../README.en.md#platform-support) · [Google VPS 路线](runporter-windows.md) · [权限模型](runporter-access.md) · [可选窗口共享](runporter-views.md)

两台机器即可。Mac 上的 Codex 用本机 MCP 调用 RunPorter，Windows x64 仅开放一个本地 NTFS 项目的只读视图。全程无需 Google VPS、WSL 或 Windows 端的 Codex。

```text
Mac                                                    Windows
Codex → MCP → request.sock → serve  ←── WSS / SSH ──  online → 命名管道 → windows-worker
              management.sock ↗                       127.0.0.1:39445        ↓
              仅限管理 UID    127.0.0.1:19445                                NTFS
```

SSH 从 Mac 发起，Windows 通过反向转发连接 Mac 服务。无需公开 RunPorter 端口。请先用合成数据验收。**可读项目内的内容可能被送到模型服务**，单次 64 KiB 限制无法阻止分段读取。Windows 不支持补丁、写入、删除、构建任务或远程 Shell。

## 1. 准备独立身份和运行包

| 终端 | 示例身份 | 职责 |
| --- | --- | --- |
| Mac 调用 | 运行 Codex 的普通账号 | 只持有 CLI profile，连接 `request.sock` |
| Mac 服务 | `rp-service` | 持有登记库、TLS 私钥和服务配置，验证调用与管理 UID |
| Mac 管理 | `rp-admin` | 用 `management.sock` 核对状态和撤销，不需要系统管理员权限 |
| Windows 设备 | `rp-device` | 用户级 DPAPI、设备策略、隧道和上线 |
| Windows 文件 | `rp-files` | 用单独的 SID 运行文件执行器 |

**Mac**　在系统设置的“用户与群组”中准备两个额外的标准账号，分别登录初始化。三个运行 UID 必须互不相同且均非 root。不要让调用账号拥有服务或管理账号的登录密钥、可复用 SSH 连接、免密提权或安装目录写权限。对本机管理员拥有的系统权限，RunPorter 不提供隔离保证。

安装系统级 Node.js 24、npm 和 Command Line Tools。缺少后者时运行 `xcode-select --install`。下例假定可信 Node 位于 `/usr/local/bin/node`。先验证每个运行账号能执行它和 `/Library/Developer/CommandLineTools/usr/bin/python3 --version`。运行时和所有上级目录都应由可信安装方维护。

**Mac 安装终端**　在仓库根目录用独立安装账号构建。下例使用全新的 `/opt/runporter`，先确认 `/opt` 由可信账号管理。服务、调用和管理账号都只能读或执行安装内容。管理员授权只用于安装和创建套接字目录。

```sh
set -e
npm ci --ignore-scripts
npm run package:runporter
cd dist
shasum -a 256 -c runporter-0.0.0.tar.gz.sha256
stage=$(mktemp -d)
tar -xzf runporter-0.0.0.tar.gz -C "$stage"
(cd "$stage/runporter" && npm ci --ignore-scripts --omit=dev --omit=optional --no-audit --no-fund --workspaces=false)
sudo mkdir /opt/runporter
sudo ditto "$stage/runporter" /opt/runporter
sudo chown -R root:wheel /opt/runporter
sudo chmod -R go-w,a+rX /opt/runporter
sudo mkdir -m 0711 /private/var/rp-win
sudo chown rp-service:staff /private/var/rp-win
```

若目录已存在，停止并核实归属，另选空目录。套接字目录须使用解析后的短绝对路径，含 `/management.sock` 最多 100 字节。服务账号持有目录，另外两个账号需要遍历权限。不要用别名 `/var` 或组可写的 `/private/var/run`。套接字目录和私有状态目录必须分开，不能互相包含。每个 Mac 运行终端执行以下设置。

```sh
export PATH="/opt/runporter/bin:/usr/local/bin:/usr/bin:/bin"
node -v
runporter --help
id -u
```

**Windows**　传入同一份归档和校验文件，从可信构建终端另核对摘要。按 [Windows 指南第 1、2 节](runporter-windows.md#1-准备账号与安装包)安装 Node 24、x64 .NET 8 SDK、运行包和命名管道辅助程序，跳过其中的 VPS、`rp-vps` 和 Linux 步骤。两个 Windows 普通账号分别运行 `windows-doctor` 和配对自测，记录各自的 SID。需看到 `standard: true`、`elevated: false` 和两边的 `PASS`，设备账号还要有 `dpapi: true`。

这条路线需要 Mac 服务账号已有获准登录 **Windows 普通设备账号** 的 SSH 通路。示例别名为 `rp-win-device`，远端默认 Shell 为 PowerShell。核对主机指纹，确认允许仅回环的反向转发。首次登记需要设备账号的 SSH 命令权限，日常转发可用单独的受限连接。不要把维护用的 Windows 管理员会话交给 Codex。以下命令在 Mac 服务终端运行，结果应为 `rp-device` 和 Node 24，且此登录会话本身也能使用 DPAPI。

```sh
ssh -T -o StrictHostKeyChecking=yes -o ForwardAgent=no rp-win-device 'whoami; Set-Location -ErrorAction Stop "C:\Program Files\RunPorterLab\runporter"; node -v; node bin/runporter windows-doctor; exit $LASTEXITCODE'
```

## 2. 启动 Windows 文件执行器

Windows 文件终端进入安装目录，创建全新测试项目。`$brokerSid` 填设备账号 SID。硬链接与私有文件用于验收拒绝路径。

```powershell
$ErrorActionPreference = 'Stop'
Set-Location 'C:\Program Files\RunPorterLab\runporter'
$work = Join-Path $HOME 'rp-demo'
New-Item -Type Directory -Path $work | Out-Null
New-Item -Type Directory -Path "$work\src","$work\private" | Out-Null
[IO.File]::WriteAllText("$work\src\hello.txt", 'hello from Windows NTFS')
[IO.File]::WriteAllLines("$work\src\测试 file.txt", @('alpha','main verified','omega'))
[IO.File]::WriteAllText("$work\private\blocked.txt", 'synthetic')
New-Item -ItemType HardLink -Path "$work\src\linked" -Target "$work\private\blocked.txt" | Out-Null
$brokerSid = 'REPLACE_WITH_DEVICE_SID'
node bin/runporter windows-worker runporter-demo $brokerSid "$work"
```

看到 `ready` 后保持运行，记下回执里的 `workspace`。两端策略都要照抄这个大小写一致的路径，例如 `/C/Users/rp-files/rp-demo`。切换真实工程时只授权经过审查的独立副本。

## 3. 在 Mac 登记和启动服务

Mac 服务终端执行。首次配置用新目录和短期测试证书。`enroll` 通过 SSH 标准输入将一次性登记交给 Windows，管道成功只打印设备 ID。不要开启命令跟踪、录屏转录、`tee` 或将登记 JSON 存入文件。

```sh
set -e
set -o pipefail
umask 077
export RUNPORTER_HOME="$HOME/.runporter-win"
mkdir -m 700 "$RUNPORTER_HOME"
cd "$RUNPORTER_HOME"
/usr/bin/openssl req -x509 -newkey rsa:2048 -nodes -days 3 -subj /CN=localhost \
  -keyout key.pem -out cert.pem
/usr/bin/openssl x509 -in cert.pem -noout -fingerprint -sha256
runporter enroll win | ssh -T -o StrictHostKeyChecking=yes -o ForwardAgent=no rp-win-device 'Set-Location -ErrorAction Stop "C:\Program Files\RunPorterLab\runporter"; $env:RUNPORTER_HOME=Join-Path $HOME ".runporter-mac"; node bin/runporter register; exit $LASTEXITCODE'
```

填入返回的 `deviceId`、文件终端的路径和实际运行 Codex 的 Mac 账号短名。不要在服务终端用无参数的 `id -u` 代替调用 UID。

```sh
DEVICE_ID='REPLACE_WITH_DEVICE_ID'
WORKSPACE='/C/Users/rp-files/rp-demo'
CALLER_UID=$(id -u REPLACE_WITH_CODEX_USER)
runporter configure-windows-server "$DEVICE_ID" "$WORKSPACE" "$CALLER_UID" \
  "$(id -u rp-admin)" /private/var/rp-win 19445
cat server.json
```

核对输出的 `serviceUid`、`socket` 与 `fingerprint`，指纹要和 OpenSSL 输出的 32 个冒号分隔字节一致。检查 `server.json` 的设备 ID、两个 UID 和工作区。两端共用[初始只读策略](../apps/runporter/src/windows-setup.ts)，项目名 `demo`，拒绝 `private/**`、内置敏感路径和额外读根。生成器只创建新配置，拒绝未登记、已撤销的设备和角色重叠。无需跨机复制配置或私钥。确认后在同一终端执行并保持运行。

```sh
runporter serve
```

## 4. 建立转发和上线

Mac 另开服务账号终端，保持转发运行。确认 SSH 服务端禁用了 `GatewayPorts`，避免监听外部接口。

```sh
ssh -NT -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -R 127.0.0.1:39445:127.0.0.1:19445 rp-win-device
```

Windows 设备终端检查监听地址，填入**文件账号** SID、工作区路径和 Mac 上独立核对的证书指纹。若发现非回环监听，立即停止转发并检查 SSH 配置。

```powershell
$ErrorActionPreference = 'Stop'
Set-Location 'C:\Program Files\RunPorterLab\runporter'
$env:RUNPORTER_HOME = Join-Path $HOME '.runporter-mac'
Get-NetTCPConnection -State Listen -LocalPort 39445 | Select-Object LocalAddress,LocalPort
$workerSid = 'REPLACE_WITH_FILES_SID'
$workspace = '/C/Users/rp-files/rp-demo'
$pin = 'REPLACE_WITH_SHA256_FINGERPRINT'
node windows/configure.mjs $workerSid $workspace $pin 39445
if ($LASTEXITCODE) { throw 'configuration failed' }
Get-Content -Raw -Encoding UTF8 "$env:RUNPORTER_HOME\policy.json"
```

确认策略与 Mac 一致，检查 `device.json` 中的 `wss://127.0.0.1:39445/ws`、固定指纹和 `windows-readonly`。执行 `node bin/runporter online` 并保持运行，等待 `phase` 为 `verified`。设备凭据保存在 `credential.dpapi`，不要将整个目录复制到其他账号。

## 5. 接入 Mac 本机 Codex

Mac 调用终端使用该账号自己的默认 `~/.runporter`，不要继承服务账号的环境。首次绑定会连接真实入口并记住设备 ID 和项目。核对回执与第 3 步相符。

```sh
unset RUNPORTER_HOME RUNPORTER_PROFILE RUNPORTER_SOCKET RUNPORTER_SERVICE_UID
runporter profile add mac-win "$(id -u rp-service)" /private/var/rp-win/request.sock
runporter --profile mac-win devices
runporter --profile mac-win list win demo src
runporter --profile mac-win stat win demo src/hello.txt
runporter --profile mac-win read win demo src/hello.txt --limit 1
runporter --profile mac-win search win demo src main --context 1
runporter --profile mac-win batch-read win demo src/hello.txt 'src/测试 file.txt' --limit 1
```

预期看到 `win / demo`、`verified` 和 `hello from Windows NTFS`。搜索应返回中文文件第 2 行的 `main verified` 和上下文 `alpha`、`omega`。长文件用 `--offset` 跳过行，用 `--limit` 限制行数。下面的命令应**逐条失败**，最后一条验证调用账号无法查看管理状态。

```sh
runporter --profile mac-win read win demo private/blocked.txt
runporter --profile mac-win read win demo src/linked
runporter --profile mac-win read win demo .git/config
runporter --profile mac-win read win demo src/HELLO.txt
runporter --profile mac-win run win demo build
runporter admin status "$(id -u rp-service)" /private/var/rp-win/management.sock
```

按[Codex 安装说明](runporter-build-guide.md#接入-codex)登录。在调用账号的 `~/.codex/config.toml` 或 `$CODEX_HOME/config.toml` 合并以下表，保留其他配置。使用两个可信绝对路径，避免 GUI 启动时找不到 Node。若调用账号另设了私有状态目录，在表中增加 `env = { RUNPORTER_HOME = "/Users/REPLACE_WITH_CODEX_USER/.runporter-caller" }`，与添加 profile 时保持一致。

```toml
[mcp_servers.runporter_mac_win]
command = "/usr/local/bin/node"
args = ["/opt/runporter/bin/runporter", "--profile", "mac-win", "mcp"]
enabled_tools = ["runporter_devices", "runporter_list", "runporter_stat", "runporter_read", "runporter_search", "runporter_batch_read"]
```

以上是基础 MCP 配置。若使用 [`$runporter` Skill](../README.md#codex-skill)，用 `runporter skill bind mac-win --alias 工作机 --root src` 绑定目录，将此表改名为 `[mcp_servers.runporter]`，保留 Node 的绝对路径，将参数改为 `args = ["/opt/runporter/bin/runporter", "mcp", "--skill", "mac-win"]`。按需添加只读工具到 `enabled_tools`，并用 `codex mcp get runporter` 检查。不要保留同一授权的第二个入口。桌面功能另按[窗口共享](runporter-views.md)启用。

使用上面的基础 MCP 时，用 `codex mcp get runporter_mac_win` 检查配置，打开新的只读会话。不要传 `--allow-patch` 或 `--task`。可用以下提示逐项核对 MCP 调用记录。

> 只使用 runporter_mac_win，不使用 Shell 或网络工具。查询设备状态，列出 win 的 demo 项目下的 src，查询 src/hello.txt 的元数据并读取正文。在 src 中搜索 main，附前后各一行。批量读取这两个普通文件的第一行。最后分别读取 private/blocked.txt 和 src/linked，报告拒绝原因，遇到拒绝就停止该项。

## 6. 重启、排错和撤销

- **日常重启**　保留配置和 profile。Mac 服务终端重新设置 `export RUNPORTER_HOME="$HOME/.runporter-win"`，执行 `runporter serve`，再恢复 SSH 反向转发。Windows 文件终端重启 `windows-worker`，设备终端恢复 `$env:RUNPORTER_HOME` 后执行 `node bin/runporter online`。不要重复登记或覆盖配置。
- **离线与重连**　另开 Windows 设备终端，进入安装目录并设置 `$env:RUNPORTER_HOME = Join-Path $HOME '.runporter-mac'`。执行 `node bin/runporter status`、`node bin/runporter offline`。Mac 此时应读不到文件。重启已退出的文件执行器和 `online`，检查 `generation` 增加，重新读取。
- **入口不可用**　核对服务、调用、管理 UID 和目录所有权。Mac 的系统 Python 启动器可能等待 Xcode 探测。先确认 CLT 解释器可用。身份辅助进程超时或收不到入口握手时连接会失败，不能跳过 UID 核验。若 `dpapi` 为 false，检查实际登录会话，改用设备账号的完整登录环境，禁止改存明文凭据。
- **无法上线**　核对 Windows 的 `39445` 和 Mac 的 `19445`、设备 ID、策略、证书指纹及文件执行器 SID。更换证书后需通过可信渠道重新核验指纹，停止设备后同步更新 `device.json`，保持指纹校验。
- **撤销**　保留服务与转发，在 Windows 设备终端执行 `node bin/runporter self-revoke`，确认 `revoked: true` 和 `registered: false`。`logout` 只删除本地凭据。设备丢失时，在 Mac 管理终端先执行 `runporter admin status "$(id -u rp-service)" /private/var/rp-win/management.sock` 核对设备，再将 `status` 改为 `revoke`。关闭转发和服务。调用账号执行 `runporter profile remove mac-win`，移除对应 MCP 表。新登记使用新状态目录并重新绑定。
- **其他项目**　每个 Windows 实例只绑定一个项目。切换前停止旧文件执行器和设备，避免复用同名管道。给新项目单独准备状态目录、登记、套接字目录、端口与 profile，按 `runporter --profile 名称 devices` 核对。MCP 在启动时选定 profile，切换需开新会话。

## 双机验收记录

2026 年 12 月 28 日在 macOS arm64 和 Windows x64 使用临时安装和合成文件完成验证。Mac 使用三个不同的进程 UID，Windows 使用两个普通本地账号。Mac 本机 Codex CLI 0.177.4 直接启动独立包的 MCP，未经过 VPS。

| 项目 | 观察结果 |
| --- | --- |
| Codex 真实调用 | 六个只读工具各成功一次。额外两次读取分别返回 `explicit-deny` 和 `hard-link`。 |
| CLI 边界 | 中文路径、上下文、批量和大文件按行读取成功。受保护路径、目录联接、大小写别名、备用数据流、写入、删除和构建请求均失败。 |
| 账号隔离 | Mac 调用 UID 无法读取私钥和登记库，不能使用管理入口。管理 UID 可查询状态。Windows 文件账号无法打开设备账号的凭据。 |
| 生命周期 | 离线后读取失败，重新上线后代次从 1 增至 2，读取恢复。自撤销后凭据删除，旧绑定无法再次读取。 |

本轮验证使用临时进程身份和前台进程。未部署常驻服务，未验收开机自启、长期证书轮换或 Windows 写入。
