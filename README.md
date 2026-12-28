# RunPorter

简体中文 · [English](README.en.md) · [快速开始](#快速开始) · [Windows 原生设备](#windows-原生设备) · [接入 Codex](#接入-codex) · [多项目切换](#多项目切换) · [权限与沙箱](docs/runporter-permissions.md) · [跨机实测](docs/runporter-macos.md#第-8-版验收)

**在云端跑 Codex，用自己的 Mac 或 Linux 开发机编译和测试，也能只读检索 Windows 项目。**

RunPorter 是一个无界面的远程执行服务。Linux VPS 上的 Codex 可以通过 MCP 读取你授权的源码，用 Mac 上现成的 Clang 和 SDK 运行预先登记的构建任务，再根据报错修改代码。

**MCP 补丁只修改设备上的内存草稿。** 你可以在本机审阅累计差异，决定是否把改动应用到另一份 Git 工作区。

终端和 CI 也可以直接使用 CLI，无需模型账号。独立运行包不依赖 Electron 或模型 SDK。

> [!IMPORTANT]
> 当前版本用于受控测试。Mac 和 Linux 服务都只监听回环地址，跨机连接需要可信转发。请先用临时仓库和合成数据验证授权。调用者能看到获准读取的内容和任务输出，模型宿主可能把这些数据发送给模型服务。

## 一次跨机修复

在[跨机测试](docs/runporter-macos.md#第-8-版验收)里，第一版补丁故意引用了一个不可用的 C 常量。Clang 报错后，测试任务又输出了 **6 万行**进度信息。只看日志末尾，找不到真正的错误。

我们分别在 Mac 和 Google VPS 上运行 Codex，两次都由 Mac 负责编译。

| 步骤 | 发生了什么 |
| --- | --- |
| 读取与修改 | Codex 读取 `main.c`，用文件版本提交单文件补丁。修改保存在 Mac 内存中。 |
| 编译与诊断 | 构建在断网的临时副本中运行，退出码为 `1`。Codex 用 `logId` 查询原任务日志，筛选 `error:` 找到替代常量。 |
| 修复与复验 | Codex 在第一份草稿上修复错误。旧草稿版本被拒绝，新版本编译通过，退出码为 `0`。 |
| 本地交付 | 测试程序在本机终端模拟所有者审阅。切换分支或新增提交都会中止应用。重新确认后，只有另一份临时 Git 工作区收到修改。 |

原仓库和授权工作树保持原样。服务端拒绝了对 `Makefile`、自定义构建配置和 `.git` 的补丁，设备端拒绝了指向工作区外的符号链接。

## Windows 原生设备

Windows x64 可以将**一个本地 NTFS 项目**以只读方式接入 Mac 或 Linux 服务。支持列目录、查询元数据、按行读取、批量读取、上下文搜索和 CLI 下载。写入、补丁、构建任务和 Shell 均禁用。

1. **安装**　在 Mac 或 Linux 上按[打包步骤](#1-准备两台机器并打包)生成独立包。Windows 安装 Node.js 24 和 x64 .NET 8 SDK。校验归档的 SHA-256，解压到两个运行账号都无法修改的目录，再从解压后的 `runporter` 目录运行 `.\windows\Install.ps1`。
2. **验证两个普通账号**　分别运行 `node bin/runporter windows-doctor`。两边的 SID 必须不同，均需显示 `standard: true`，管理账号还需显示 `dpapi: true`。用文件账号运行 `node windows/verify.mjs worker <管理账号SID>`，再用管理账号执行脚本打印的命令，确认两边都显示 `PASS`。
3. **选择服务端**　两种方案选一种即可，使用各自独立的登记和端口。

- **本机 Mac + 本机 Codex**　按[无需 VPS 的双机指南](docs/runporter-mac-windows.md)在 Mac 上运行 `serve`，用 `configure-windows-server` 初始化只读策略。Codex 只连接本机请求套接字，Windows 通过 SSH 反向转发接入。已实测六个只读工具、拒绝访问、重连和撤销。
- **Google VPS + Codex**　按[Windows 配置指南](docs/runporter-windows.md#3-配置-google-vps-服务)登记设备、生成只读策略、设置 SSH 转发并核对 TLS 指纹。管理账号用用户级 DPAPI 保护令牌，文件账号通过双向核验身份的本机命名管道接收请求。VPS 上的 Codex 只需启用[六个只读 MCP 工具](docs/runporter-windows.md#6-在-vps-上验收-cli-和-codex)。

[三端实测](docs/runporter-windows.md#windows-加固后验收记录)中，Mac、Windows 和 Google VPS 上的 Codex 均能读取普通文件并搜索中文路径，访问私有文件和硬链接均被拒绝。已验证提升权限的管理员被拒绝，UAC 未提升管理员会话仍待实测。

## 快速开始

下面以 Google VPS 和 Mac 为例，用一个故意编译失败的 C 文件跑通全过程。先让 VPS 上的 CLI 看到错误，再让 Codex 修复，最后在 Mac 上审阅。只想本机试用，可以在第 1 步打包后停下。

[安装与账号](#2-安装并分配-vps-账号) · [选择项目](#3-选择项目和状态目录) · [设备登记](#4-登记-mac-并配置工作区) · [启动与转发](#5-启动服务和隧道) · [CLI 验证](#6-从-vps-读取文件和失败日志) · [本机审阅](#在-mac-上审阅和应用) · [更新与撤销](#策略更新与撤销) · [排错](#常见问题)

```text
Google VPS                                            Mac
Codex / CLI → request.sock → runporter serve  ←────── runporter online → Clang
                             127.0.0.1:19443  ← SSH ← 127.0.0.1:39443   (WSS)
```

| 在哪里操作 | 示例身份 | 持有的配置和数据 |
| --- | --- | --- |
| Mac | 当前开发者 | 设备凭据、`device.json`、工作树、内存草稿和本地审阅仓库 |
| Google VPS | 运维账号 `rp-ops`（SSH 别名） | 安装程序、建立账号和套接字目录 |
| Google VPS | `rp-service` | `server.json`、TLS 私钥、设备登记和会话 |
| Google VPS | `rp-caller` | 运行 CLI 和 Codex，通过 `request.sock` 访问项目 |
| Google VPS | `rp-admin` | 单独的管理 UID，可查询和撤销设备，示例中禁止登录 |

### 1. 准备两台机器并打包

- **Mac arm64** 安装 Git 和 Command Line Tools，缺少时运行 `xcode-select --install`。使用普通账号，确认 `~/rp-demo` 尚不存在。
- **Google VPS** 新建或使用已有的 [Compute Engine 实例](https://docs.cloud.google.com/compute/docs/instances/create-start-instance)，示例使用 Debian x86_64。准备可用 sudo 的运维账号和从 Mac 到 VPS 的 SSH 连接，先核对主机密钥。只需要 SSH 通路，无需向公网开放 RunPorter 端口。
- **两端** 安装 [Node.js 24 和 npm](https://nodejs.org/en/download)。VPS 上要让服务和调用账号在非交互环境也能找到 Node。分别检查版本，第一行应为 `v24.x`。新 VPS 如果缺少 Python，先运行第 2 步的基础工具安装命令。

```sh
node -v
npm -v
/usr/bin/python3 --version
```

**Mac** 检查工具链。已有源码时直接进入仓库根目录，跳过克隆。

```sh
xcode-select -p
xcrun --find clang
/usr/bin/git --version
```

```sh
git clone https://github.com/popnoodle/RunPorter.git
cd RunPorter
```

```sh
npm ci --ignore-scripts
node apps/runporter/bin/runporter.ts --help
node --test apps/runporter/test/handoff.test.ts
npm run package:runporter
(cd dist && shasum -a 256 -c runporter-*.tar.gz.sha256)
```

[交付测试](apps/runporter/test/handoff.test.ts)使用临时仓库，不需要模型账号。打包后应看到校验成功。完整测试见[基线检查](docs/runporter-plan.md#基线检查)。

### 2. 安装并分配 VPS 账号

**Mac** 在 `~/.ssh/config` 中合并以下条目，替换地址和运维用户名。先配置 `rp-ops`，第二个别名等创建服务账号并配置 SSH 公钥后再用。已有别名可直接替换下文命令中的名称。

```sshconfig
Host rp-ops
    HostName VPS_ADDRESS
    User OPS_USER
Host rp-vps
    HostName VPS_ADDRESS
    User rp-service
```

```sh
ssh rp-ops
```

**VPS 运维终端** 安装基础工具，仅在新主机上创建缺少的账号。已有账号时，替换下文对应名字，确保[各角色 UID 分离](docs/runporter-access.md#身份与入口)，调用账号不可使用 sudo。

```sh
sudo apt-get update
sudo apt-get install -y ca-certificates python3 openssl git
```

```sh
sudo useradd -U --create-home --shell /bin/bash rp-service
sudo useradd -U --create-home --shell /bin/bash rp-caller
sudo useradd --system --no-create-home --shell /usr/sbin/nologin rp-admin
id -u rp-service
id -u rp-caller
id -u rp-admin
```

按 VPS 的 SSH 登录策略，让 Mac 所有者能以 `rp-service` 登录并转发到 VPS 回环端口。使用本地账号时，将该所有者的 SSH **公钥**放入服务账号的 `~/.ssh/authorized_keys`，目录和文件分别设为 `0700` 和 `0600`，归属服务账号。若由 OS Login 管理，使用已获授权的独立账号并同步替换用户名。不要把服务账号的登录权限交给 Codex。

**Mac 仓库根目录** 安装本地包并将同一份归档和校验文件传到 VPS。

```sh
mkdir -m 700 "$HOME/rp-demo"
tar -xzf dist/runporter-0.0.0.tar.gz -C "$HOME/rp-demo"
(cd "$HOME/rp-demo/runporter" && npm ci --ignore-scripts --omit=dev --omit=optional --no-audit --no-fund)
"$HOME/rp-demo/runporter/bin/runporter" --help
ssh -T rp-ops 'mkdir -m 700 rp-install'
scp dist/runporter-0.0.0.tar.gz dist/runporter-0.0.0.tar.gz.sha256 rp-ops:rp-install/
```

**VPS 运维终端** 在新的安装路径中解包。先确认 `/opt/runporter` 不存在。任何一步失败都先停止并排查，避免混用旧版。

```sh
umask 022
cd "$HOME/rp-install"
sha256sum -c runporter-0.0.0.tar.gz.sha256
tar -xzf runporter-0.0.0.tar.gz
(cd runporter && npm ci --ignore-scripts --omit=dev --omit=optional --no-audit --no-fund)
test ! -e /opt/runporter && sudo cp -R runporter /opt/runporter &&
  sudo chown -R root:root /opt/runporter &&
  sudo chmod -R a+rX,go-w /opt/runporter
/opt/runporter/bin/runporter --help
```

**Mac** 验证非交互 SSH 返回服务用户名、Node 24 和 CLI 帮助。

```sh
ssh -T rp-vps 'id -un; node -v; /opt/runporter/bin/runporter --help'
```

### 3. 选择项目和状态目录

**每个新开的 Mac、VPS 运维和 VPS 服务终端**都先执行下面的选择块。第一个项目用 `app`。在运维终端中切换身份后要重新执行，因为 `HOME` 会改变。**VPS 调用终端跳过此块**，它要在同一份配置里管理所有项目。

```sh
export P=app
case "$P" in
  app) export PORT=19443 LOCAL_PORT=39443 ;;
  docs) export PORT=19444 LOCAL_PORT=39444 ;;
esac
umask 077
export LAB="$HOME/rp-demo/$P"
export RUNPORTER_HOME="$LAB/state"
export PATH="$HOME/rp-demo/runporter/bin:/opt/runporter/bin:$PATH"
```

两端的 `$LAB` 分别在各自账号下。`RUNPORTER_HOME` 保存私有状态，默认是 `~/.runporter`。示例每个项目单独设置，目录权限为 `0700`，配置和凭据为 `0600`。使用绝对物理路径，状态目录必须在授权工作树之外。

**VPS 运维终端** 创建入口目录。重启 VPS 后要重新创建 `/run` 下的目录。

```sh
sudo install -d -m 0711 -o rp-service -g rp-service "/run/runporter-$P"
```

**另开 VPS 运维终端**，切换到服务账号，再执行上面的选择块。

```sh
sudo -iu rp-service
```

**VPS 服务终端** 生成三天有效的测试证书，记下完整的 SHA-256 指纹。每个实例首次配置时生成一次。

```sh
mkdir -p "$RUNPORTER_HOME"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -days 3 -subj /CN=localhost -keyout "$RUNPORTER_HOME/key.pem" \
  -out "$RUNPORTER_HOME/cert.pem"
chmod 600 "$RUNPORTER_HOME/"*.pem
openssl x509 -in "$RUNPORTER_HOME/cert.pem" -noout -fingerprint -sha256
```

### 4. 登记 Mac 并配置工作区

**Mac** 在已选择项目的终端创建三个目录。`repo` 是原仓库，`work` 是供设备读取的 Git 链接工作树，`review` 是供你确认应用的独立克隆。只在新项目中运行一次。

```sh
mkdir -p "$LAB/repo/src"
printf '%s\n' "$P" > "$LAB/repo/project.txt"
printf '%s\n' '#define ANSWER 40' '_Static_assert(ANSWER == 42, "ANSWER must be 42");' > "$LAB/repo/src/main.c"
git -C "$LAB/repo" init -q
git -C "$LAB/repo" add project.txt src/main.c
git -C "$LAB/repo" -c user.name=Demo -c user.email=demo@example.invalid commit -qm demo
git -C "$LAB/repo" worktree add --detach "$LAB/work" HEAD
git clone --quiet --no-local "$LAB/repo" "$LAB/review"
```

在 VPS 服务尚未启动时，通过私有管道把一次性登记数据直接交给本机。先关闭 shell 跟踪，不要复制、记录或转发管道内容。`registration.json` 提供设备 ID，设备凭据留在 Mac 的状态目录。

```sh
set -o pipefail
ssh -T rp-vps "RUNPORTER_HOME=\$HOME/rp-demo/$P/state /opt/runporter/bin/runporter enroll mac" |
  runporter register > "$LAB/registration.json"
```

**Mac** 生成并检查本项目的 `policy.json`。这里允许读取示例工作树，拒绝 `private/**`，只有 `src/main.c` 能打草稿补丁。固定任务把 `src` 复制到断网快照，用 Clang 编译，不回写产物。`auto` 自动放行策略允许的操作，`onAsk: deny` 拒绝需要额外审批的请求。

```sh
/usr/bin/python3 - <<'PY'
import json, os
from pathlib import Path
lab = Path(os.environ["LAB"]).resolve()
p = os.environ["P"]
device = json.loads((lab / "registration.json").read_text())["deviceId"]
policy = {
    "revision": 1,
    "scope": {"maxApprovalMode":"auto", "minSandbox":"workspace", "readRoots":[]},
    "grant": {"deviceId":device, "subject":"codex", "workspace":p,
              "approvalMode":"auto", "sandbox":"workspace", "onAsk":"deny",
              "rules":[{"action":"*", "paths":["private/**"], "decision":"deny"}]},
    "roots": {"workspace":str(lab / "work")},
    "commands": {
        "platform":"darwin", "darwinWorktree":True, "exec":False,
        "patchPaths":["src/main.c"], "protectedPaths":["ci"],
        "tasks":{"build":{
            "workspace":p, "program":"/bin/sh", "entryPaths":"inline",
            "args":["-c",'set -e; "$CC" -fintegrated-cc1 -isysroot "$SDKROOT" -c src/main.c -o main.o; test -s main.o; echo compiled'],
            "cwd":".", "isolation":"required", "network":"none", "outputs":[],
            "timeoutSeconds":30, "memoryMiB":512, "toolchain":"command-line-tools",
            "snapshot":{"inputs":["src"]}, "diskLogs":True
        }}
    }
}
(lab / "policy.json").write_text(json.dumps(policy, indent=2))
PY
cat "$LAB/policy.json"
```

换成真实项目时，先在专用的[链接工作树](docs/runporter-workspaces.md#macos-工作树和工具链)中排除机密，核对读取范围、`patchPaths`、`protectedPaths`、快照输入和工具链。完整 Xcode 可选 `xcode`。这里的编译命令全部内联，所以使用 `entryPaths: "inline"`。若任务依赖仓库内的脚本或构建配置，要按[隔离补丁规则](docs/runporter-workspaces.md#隔离补丁)列出入口文件。

**Mac** 只同步审核过的策略。两端都要检查它，`roots.workspace` 在两端均填写 **Mac 的路径**。不要同步整个状态目录。

```sh
ssh -T rp-vps "umask 077; cat > \$HOME/rp-demo/$P/policy.json" < "$LAB/policy.json"
```

### 5. 启动服务和隧道

**VPS 服务终端** 核对 `$LAB/policy.json` 后生成 `server.json`。UID 取自 VPS。

```sh
export CALLER_UID=$(id -u rp-caller)
export ADMIN_UID=$(id -u rp-admin)
/usr/bin/python3 - <<'PY'
import json, os
from pathlib import Path
h = Path(os.environ["RUNPORTER_HOME"])
cfg = {
    "policy":json.loads((h.parent / "policy.json").read_text()),
    "port":int(os.environ["PORT"]),
    "tls":{"cert":str(h/"cert.pem"), "key":str(h/"key.pem")},
    "access":{"directory":"/run/runporter-"+os.environ["P"],
              "callerUid":int(os.environ["CALLER_UID"]), "adminUid":int(os.environ["ADMIN_UID"])}
}
(h / "server.json").write_text(json.dumps(cfg, indent=2))
PY
```

```sh
runporter serve
```

保持前台运行。等到 `listening`，从可信终端确认 `fingerprint` 与第 3 步的证书指纹一致。

**另开 Mac 终端**，执行第 3 步选择块，再启动 SSH 本地转发，保持前台运行。连接正常时可能没有输出。

```sh
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L "127.0.0.1:$LOCAL_PORT:127.0.0.1:$PORT" rp-vps
```

**Mac 登记终端** 将 `AA:BB:...` 替换为已核实的完整指纹，只填冒号分隔的 32 字节。生成 `device.json`，让设备经本地转发连接服务。

```sh
export PIN='AA:BB:...'
/usr/bin/python3 - <<'PY'
import json, os, re
from pathlib import Path
h = Path(os.environ["RUNPORTER_HOME"])
pin = os.environ["PIN"]
assert re.fullmatch(r"(?:[0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}", pin)
cfg = {
    "policy":json.loads((h.parent / "policy.json").read_text()),
    "service":{"url":"wss://127.0.0.1:"+os.environ["LOCAL_PORT"]+"/ws",
               "fingerprint":pin, "network":{"mode":"direct"}},
    "account":{"mode":"darwin-worktree"}
}
(h / "device.json").write_text(json.dumps(cfg, indent=2))
PY
```

```sh
runporter online
```

保持 `online` 运行。**另开 Mac 终端**执行选择块后查看状态，应看到 `verified` 和策略版本 `1`。后续本地审阅也在这里操作。

```sh
runporter status
```

### 6. 从 VPS 读取文件和失败日志

**另开 VPS 运维终端**，切换到调用账号。后面的 CLI 和 Codex 操作都在这个账号下进行。

```sh
sudo -iu rp-caller
```

每个新调用终端先执行以下初始化。示例使用默认的 `~/.runporter/profiles.json`，只保存套接字和设备、工作区绑定。

```sh
export PATH="/opt/runporter/bin:$HOME/.local/bin:$PATH"
unset RUNPORTER_HOME RUNPORTER_PROFILE RUNPORTER_SOCKET RUNPORTER_SERVICE_UID
```

首次添加项目，并检查能看到 `mac`、`app` 和 `#define ANSWER 40`。

```sh
runporter profile add app "$(id -u rp-service)" /run/runporter-app/request.sock
runporter --profile app devices
runporter --profile app read mac app src/main.c --limit 40
```

下面的失败是预期结果。单独运行，不要在遇错退出的脚本中执行。

```sh
runporter --profile app run mac app build --tail 1
```

编译退出码应为 `1`。从标准错误的 JSON 回执里复制本次的 `logId` 替换下方占位符。`--tail 1` 可能只显示最后一行。下面的命令会从同一份已归档日志中找出 `ANSWER must be 42`，无需重跑。

```sh
LOG_ID='PASTE_LOG_ID'
runporter --profile app task-log mac app build "$LOG_ID" --filter 'error:' --tail 5
```

## 接入 Codex

**VPS 调用终端** 如果还没有 [Codex CLI](https://developers.openai.com/codex/cli/)，可以安装到调用账号自己的目录。

```sh
npm install --global --prefix "$HOME/.local" @openai/codex
export PATH="$HOME/.local/bin:$PATH"
codex --version
```

尚未登录时执行 `codex login`。无浏览器的 VPS 可按[设备码登录说明](https://developers.openai.com/codex/auth/)使用 `codex login --device-auth`。在自己的浏览器中完成授权，再检查登录状态。

```sh
codex --version
codex login status
```

将下列配置合并到调用账号的 `~/.codex/config.toml`。若设置了 `CODEX_HOME`，使用该目录下的 `config.toml`。已有同名表时直接编辑，保留其他配置。

```toml
[mcp_servers.runporter]
command = "/opt/runporter/bin/runporter"
args = ["--profile", "app", "mcp", "--task", "build", "--allow-patch"]
enabled_tools = ["runporter_devices", "runporter_read", "runporter_apply_patch", "runporter_run", "runporter_task_log"]
```

默认 MCP 只读，支持[搜索和分段读取](docs/runporter-workspaces.md#按行读取与搜索)。本例只向 Codex 提供列出的五个工具。`--task build` 指定单个任务及其日志，`--allow-patch` 开启草稿工具，两者都受服务和设备的授权限制。MCP 不提供通用 Shell、整文件覆写或删除工具。

```sh
codex mcp get runporter
codex
```

检查输出中的路径和 `--profile app`，在新会话中发送以下请求。

> 只用 RunPorter MCP。确认设备 `mac` 和工作区 `app`，读取 `src/main.c`。运行 `build`，只看最后一行。失败时用返回的 `logId` 在 `runporter_task_log` 里筛选 `error:`。保留断言，只修改 `ANSWER` 的值，用读取到的 `version` 提交单文件补丁。将补丁回执的 `info.draftRevision` 作为 `draftRevision` 重新运行 `build`。报告错误原因、修改和最终退出码。

应看到 `40 → 42`、退出码 `0` 和 `writes: []`。`version` 绑定单个文件，`draftRevision` 标识累计草稿。继续修改时重新读取最新版本。编译使用草稿，源文件仍是 `40`。

### 在 Mac 上审阅和应用

**断线、下线或重载都会清空内存草稿。** 在保持连接的 Mac 审阅终端中核对文件和版本，再查看累计差异。导出只创建新文件，再次导出要换文件名。

```sh
runporter draft-status "$P"
REV=$(runporter draft-status "$P" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).draftRevision')
```

```sh
runporter draft-diff "$P" --draft-revision "$REV"
runporter draft-export "$P" --draft-revision "$REV" --output "$LAB/change.patch"
git -C "$LAB/review" apply --check "$LAB/change.patch"
```

确认差异符合预期后，在真实终端逐文件应用。检查目标路径、分支、提交 ID 和差异，按提示输入确认码。目标或版本发生变化时，先重新审阅。

```sh
runporter draft-apply "$P" src/main.c --draft-revision "$REV" --target "$LAB/review"
git -C "$LAB/review" diff -- src/main.c
git -C "$LAB/work" status --short
git -C "$LAB/repo" status --short
```

只有 `review` 出现修改。可以在这里继续测试和提交。下面的操作丢弃该文件的内存草稿，**不会撤销已经应用到 `review` 的改动**。也可以跳过应用，直接丢弃不需要的草稿。

```sh
runporter draft-restore "$P" src/main.c --draft-revision "$REV"
runporter draft-status "$P"
```

## 多项目切换

### 同一台 Mac 上运行两个项目

同一设备进程最多使用一个 `darwin-worktree`。本例让两个项目各用一个实例，复用安装包和 VPS 账号，分别登记设备。每个实例都使用别名 `mac`。

| 项目与 profile | 两端各自的项目目录 | Mac 转发端口 | VPS 监听端口 | VPS 请求入口 |
| --- | --- | --- | --- | --- |
| `app` | `~/rp-demo/app` | 39443 | 19443 | `/run/runporter-app/request.sock` |
| `docs` | `~/rp-demo/docs` | 39444 | 19444 | `/run/runporter-docs/request.sock` |

1. 保持 `app` 运行。新开终端，重复第 3–5 步，把每个选择块的第一行改为 `export P=docs`。用新的证书指纹和独立登记，不要复制 `app` 的凭据。第二个示例也用 C 文件，`project.txt` 用来区分项目。
2. **VPS 调用终端** 在没有目录绑定的路径下执行。下面三次读取依次返回 `docs`、`app`、`app`。指定 `--profile` 只影响本次命令，`profile use` 修改默认值。

```sh
runporter profile add docs "$(id -u rp-service)" /run/runporter-docs/request.sock
runporter profile list
runporter profile use docs
runporter read mac docs project.txt
runporter --profile app read mac app project.txt
runporter profile use app
runporter read mac app project.txt
```

3. **按 VPS 目录自动选择（可选）**。将调用账号的本地目录绑定到入口，子目录也生效。示例将默认项目设为 `docs`，进入绑定目录后应读到 `app`，最后移除临时绑定并恢复默认项目。

```sh
runporter profile use docs
mkdir -p "$HOME/projects/app"
runporter profile add local-app "$(id -u rp-service)" /run/runporter-app/request.sock "$HOME/projects/app"
runporter profile list
(cd "$HOME/projects/app" && runporter read mac app project.txt)
runporter profile remove local-app
runporter profile use app
```

选择顺序从高到低是 `--profile`、`RUNPORTER_PROFILE`、显式套接字和服务 UID、真实目录最长前缀、默认项目。脚本也能直接选择入口。用完清除变量，以免覆盖目录和默认选择。

```sh
export RUNPORTER_SERVICE_UID=$(id -u rp-service)
export RUNPORTER_SOCKET=/run/runporter-app/request.sock
runporter devices
unset RUNPORTER_SOCKET RUNPORTER_SERVICE_UID
```

### 在 Codex 中切换

MCP 在启动时绑定项目，`profile use` 不会改变已运行的会话。若只需要一个项目，在 TOML 的 `args` 中替换 `--profile` 后的名称并新开会话。要同时保留两个入口，可追加第二张表，只给它两个读取工具。

```toml
[mcp_servers.runporter_docs]
command = "/opt/runporter/bin/runporter"
args = ["--profile", "docs", "mcp"]
enabled_tools = ["runporter_devices", "runporter_read"]
```

```sh
codex mcp get runporter_docs
codex
```

试着要求 Codex 只用 `runporter_docs` 读取设备 `mac`、工作区 `docs` 的 `project.txt`，应返回 `docs`。这里限制的是该 MCP 入口。两个项目仍授权给同一调用 UID，有独立保密需求时要分设调用账号并分别配置授权。

### 用一条隧道连接多个工作区

有独立执行账号时，一个服务和一台设备可共享一条隧道，最多 16 个工作区。保留首个项目的顶层配置，双方在 `workspaces` 数组中追加对应项，服务端用 `policy + access`，设备端用 `policy + account`。共享设备 ID 和整组版本，为每个项目分配独立请求目录、执行 UID、执行器套接字和互不重叠的授权根。按[多工作区示例](docs/runporter-workspaces.md#一台设备挂接多个工作区)配置后，仍可按入口添加 profile。断线和撤销会影响整台设备。

## 策略更新与撤销

以 `app` 为例。各终端确认第 3 步选的是同一项目。修改 `policy.json` 后必须重新生成两端配置，运行时读取的是嵌入的策略。

1. **Mac** 先审阅或导出草稿，再下线。保留 SSH 转发和登记。以下示例把版本加一，编译超时改为 45 秒。

```sh
runporter offline
```

```sh
/usr/bin/python3 - <<'PY'
import json, os
from pathlib import Path
f = Path(os.environ["LAB"]) / "policy.json"
p = json.loads(f.read_text())
p["revision"] += 1
p["commands"]["tasks"]["build"]["timeoutSeconds"] = 45
f.write_text(json.dumps(p, indent=2))
PY
```

```sh
ssh -T rp-vps "umask 077; cat > \$HOME/rp-demo/$P/policy.json" < "$LAB/policy.json"
```

2. **VPS 服务账号** 核对策略，重跑第 5 步的 `server.json` 生成块。在另一个服务终端中将 `SERVICE_PID` 设为已确认属于该实例的 `serve` 进程号，再发送重载信号。也可在原前台终端停止服务后重新执行 `runporter serve`。

```sh
kill -HUP "$SERVICE_PID"
```

3. **Mac** 使用同一证书指纹重新生成 `device.json`，执行 `runporter online`。另一个终端用 `runporter status` 确认 `verified` 和版本 `2`。**VPS 调用终端** 再读一次，应返回 `app`。

```sh
runporter --profile app read mac app project.txt
```

**结束试用** 时，在每个项目的 Mac 终端分别执行以下命令，待服务确认撤销后再关闭对应 SSH 转发和服务。只想暂停时使用 `runporter offline`，下次重新启动服务、转发和 `online`，无需再次登记。

```sh
runporter self-revoke
```

**VPS 调用终端** 删除已添加的本地绑定。只运行对应已配置项目的命令。删除 profile 不会撤销设备，也不会删除本地文件。移除不再使用的 Codex 配置表。

```sh
runporter profile remove docs
runporter profile remove app
```

### 再次启动已有项目

使用 `offline` 暂停后，检查证书仍在有效期内。各终端重新执行第 3 步选择块，按需恢复套接字目录。依次启动 VPS 的 `runporter serve`、Mac 的 SSH 转发和 `runporter online`。调用终端执行第 6 步的初始化，再用 `runporter --profile app devices` 核对，已有 profile 可直接复用。已撤销的设备需要重新登记并同步新的设备 ID。

### 常见问题

| 现象 | 先检查什么 |
| --- | --- |
| SSH 报端口被占用 | Mac 端冲突只改 `LOCAL_PORT`，重启转发并重新生成 `device.json`。VPS 端冲突修改 `PORT`，重建服务配置并更新转发。 |
| 无法进入 `verified` | 核对证书有效期、指纹、SSH 目标、设备 ID 和两端嵌入的策略版本。两端使用同一版本的运行包。 |
| CLI 被拒绝或选错项目 | 查看 `id -u`、`runporter profile list` 和环境变量，核对请求套接字的服务 UID。设备重新登记后需重建绑定。 |
| CLI 正常但 Codex 看不到工具 | 核对调用账号的 `HOME`、`CODEX_HOME`、Node 路径和 `enabled_tools`，检查 `codex mcp get runporter` 后新开会话。 |
| 找不到日志或补丁冲突 | 确认该次任务启用了 `diskLogs`，使用同一项目和任务的 `logId`。冲突时重读文件并检查最新草稿。 |

## 权限与使用边界

- **账号与审批**　只把 `request.sock` 交给宿主。密钥、登记凭据和状态目录留在授权工作区外。共享同一入口的会话可见同一份草稿。[审批方式和沙箱范围](docs/runporter-permissions.md)分别设置。已派发的操作不会在重连后自动重放。
- **构建入口**　用 `patchPaths` 列出允许修改的文件，用 `entryPaths` 声明任务脚本和配置。隔离补丁模式禁止通用命令及产物回写。其他工作区可单独授权 CLI [上传、写入、移动或删除文件](docs/runporter-files.md)，也可显式启用 `exec`。
- **文件与日志**　MCP 单条响应最多 64 KiB。CLI 整文件传输上限为 1 MiB，隔离补丁可修改最多 8 MiB 的文件。长日志可启用[限额归档](docs/runporter-workspaces.md#构建快照和任务日志)，按关键字或尾部行数查询，无需重新构建。
- **部署范围**　已验证 [Linux x86_64 多账号隔离](docs/runporter-linux.md)和 [macOS arm64 离线编译](docs/runporter-macos.md)。Mac 可选[同 UID 链接工作树](docs/runporter-workspaces.md#macos-工作树和工具链)，这种模式下管理进程和执行器共享本机身份。[Windows x64](docs/runporter-windows.md) 已验证原生只读文件操作。Windows 命令执行、macOS 生产多账号部署和公网直接部署尚未验收。

从旧版升级到[第 8 版文件能力](docs/runporter-workspaces.md#一台设备挂接多个工作区)时，请同步更新服务端和设备端，核对任务的 `entryPaths` 并递增两端策略版本。

[多项目配置](docs/runporter-workspaces.md#按项目选择入口) · [完整运行指南](docs/runporter-headless.md) · [宿主与 Codex](docs/runporter-headless.md#宿主与-codex) · [实施计划](docs/runporter-plan.md)

## 项目来源与许可

RunPorter 基于 [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel) 开发。[无界面服务](apps/runporter/)使用独立的 `runporter/1` 协议。仓库仍保留上游客户端和服务端，原有 `ccdt` 命令、桌面下载与部署步骤见 [CC Desk Tunnel 使用说明](docs/ccdt.md)。

[Apache License 2.0](LICENSE) · [第三方声明](NOTICE)
