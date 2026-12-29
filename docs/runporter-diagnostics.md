# 查询已有实验和临时 SSH 排障

| 要做的事 | 入口 | 授权 |
| --- | --- | --- |
| 看桌面已跑过的实验 | `runporter_results` 或 `results` | 现有只读配对可以读所选项目的结果索引 |
| 看多处源码、实验日志、进程摘要 | `runporter_dev_inspect` 或 `dev inspect` | 独立 SSH 开发账号，所有者在设备端限时开启 |
| 请求已登记的编译 | [配对开发](runporter-paired-dev.md) | 根工作区、固定任务、构建账号、审批策略和会话工具均就绪 |

## 在 Mac 查询已有实验

选定发布目录所在的项目。以下示例假设它在已授权的「全部」项目下。选定子项目时只读该子项目中的索引。

```sh
runporter --profile win results --project 全部
runporter --profile win results --project 全部 --id lab-42
```

在 Codex 的 `mcp --skill win` 入口按需放行 `runporter_devices` 和 `runporter_results`，更新后新开会话。先选择设备和项目，再用同一 `selection` 调用 `runporter_results`。列表只显示摘要，按 `nextOffset` 传入 `offset` 翻页，每页 16 条。传 `id` 查看指标和单位。两种参数互斥。

读取仅访问项目下的 `RunPorterResults/index.json`，沿用原文件策略、审批和拒绝规则。无需 SSH、`--paired-dev` 或可运行任务。请区分以下结果。

- `not-published` 表示没有找到结果索引。`not-found` 表示索引中没有此编号。访问被拒、摘要无效、绑定变化分别报错。请核对所选项目和发布端，避免重复启动实验。
- `state` 是执行状态，`validation` 是业务校验，`validRounds` 是有效轮数。完成的实验也可能校验失败。若 `stale=true`，请同时说明最后更新时间。过期的运行中记录无法证明进程仍在运行。
- 结果由本机生产者报告，文件摘要用于检查传输完整性。查询端不会自行判定 Unity 编译或性能是否达标。

## 发布端一次性配置

实验位于已授权目录之外时，由可信的本地生产者从已有记录生成摘要。可以补发历史结果，无需重跑。RunPorter 不会自行扫描实验卷或解析 Unity 原始日志。

1. 所有者在所选项目下预建 `RunPorterResults`。仅允许指定生产者写入，原只读文件账号可遍历并读索引。不要给构建沙箱添加写权限。若现有策略不允许该路径，由所有者另行审阅。不要自动扩大项目范围。
2. 在工程外创建管理员管理、普通账号只读的 `results-host.json`。Windows 使用独立标准发布账号 SID，目录及祖先须防止非可信账号替换，文件权限随目录继承。POSIX 使用非 root 数字 UID，策略和父目录由 root 管理，结果目录归生产者所有。可用受控共享组、目录 setgid 和合适的 umask 让读账号读取新文件，文件创建模式为 `0640`。
3. 每个索引使用一个生产者。用真实值替换下面的示例。策略指定可发布的阶段、失败码和指标单位。不要把用户名、机器名或业务机密编码在编号中。

```json
{
  "account": "S-1-5-21-111-222-333-1002",
  "directory": "D:\\Shared\\RunPorterResults",
  "producer": "import-lab",
  "stages": ["import", "validate"],
  "failureCodes": ["compile", "timeout"],
  "metrics": [{"name": "elapsed", "unit": "s"}],
  "expiresAfterSeconds": 86400
}
```

用发布账号将这样的单条 UTF-8 JSON 摘要送入标准输入。时间用原始记录的 Unix 毫秒值，以下均为合成数据。

```json
{"id":"lab-42","sequence":3,"updatedAt":1767225600000,"state":"completed","stage":"validate","validRounds":3,"validation":"passed","metrics":[{"name":"elapsed","value":1560,"unit":"s"}]}
```

```powershell
Get-Content -Raw -Encoding UTF8 .\summary.json | node bin/runporter publish-result 'C:\Program Files\RunPorterLab\results-host.json'
```

只接受规定字段。实验编号为 1 至 48 位小写字母、数字、下划线或连字符，首位为字母或数字。状态可用 `running`、`completed`、`failed`、`cancelled`，校验可用 `pending`、`passed`、`failed`、`unknown`。执行或校验失败时必须提供已登记的 `failureCode`，其他情况省略。每条最多 24 项数值指标，禁止日志正文、完整参数和路径。

重复发布相同记录可安全重试。变更需递增 `sequence`，时间不可倒退，终态不可改为其他状态。发布器独占写入并原子替换索引。达到 128 条或 256 KiB 后由所有者归档，旧结果不会自动丢弃。遇到 `publisher-busy` 先核对目录权限和发布进程，确认没有写入者后才能处理遗留的 `publish.lock`。

## 临时 SSH 排障

在独立开发会话使用。首次按 [SSH 开发模式](../README.md#ssh-开发模式) 分离调用账号、持钥代理、设备标准账号，完成一次公钥核对。下面的排障配置可直接用于没有 Git 仓库的副本。不要改动已有只读配对、系统 SSH 或维护登录。

### 设备端预览和授权

管理员在工程外管理 `dev-host.json`，替换示例公钥、账号、私网地址和目录。仅选择确实可以共享的物理目录和扩展名。日志和源码可能含敏感内容，先选取已清理的副本。各根目录、Git 项目和私有状态目录不能互相嵌套。

```json
{
  "loginKey": "ssh-ed25519 REPLACE_WITH_BROKER_PUBLIC_KEY",
  "listen": "127.0.0.1",
  "port": 40222,
  "account": "S-1-5-21-111-222-333-1001",
  "projects": [],
  "diagnostics": {
    "roots": [
      {"name":"engine","path":"D:\\Engine\\Source","extensions":["cpp","h","cs"]},
      {"name":"project","path":"D:\\Lab\\Assets","extensions":["cs","shader"]},
      {"name":"logs","path":"E:\\Lab\\SharedLogs","extensions":["log","txt"]}
    ],
    "processes": ["Unity.exe"],
    "editProjects": [],
    "maxMinutes": 45
  }
}
```

默认监听回环地址，跨设备需填写可达的私网地址。由设备所有者在专用标准账号的本地终端运行。预览会检查专用状态目录和策略，不创建主机密钥或监听连接。

```powershell
$env:RUNPORTER_HOME = Join-Path $env:USERPROFILE '.runporter-dev'
$policy = 'C:\Program Files\RunPorterDev\dev-host.json'
node bin/runporter dev-host $policy --plan
node bin/runporter dev-host $policy --diagnose 30
```

核对登录公钥摘要、监听地址、目录、进程、可编辑项目和时长，输入 `YES`。每次限时授权 1 至 120 分钟，受策略上限约束，默认上限 30 分钟。输入 `revoke`、关闭终端或到期都会断开会话。新会话会更换编号。私有目录的 `diagnostic-<session>.jsonl` 记录时间、动作、范围摘要及结果，省略检索词和文件正文。普通启动不会开启临时排障。

### 首次登记和日常查询

代理账号将经核实的 `account`、`port`、`projects`、`diagnostics` 原样放入 `reviewed.json`，去掉 `loginKey` 和 `listen`，添加代理可达的 `host` 和独立核对过的 `hostKey`。按 README 的步骤运行 `dev init lab` 后才有登录公钥，已初始化时用 `dev public lab`。设备在线时首次运行 `dev pair lab < reviewed.json`。同一开发身份和端点更新授权用 `dev update lab < reviewed.json` 并重启代理和 MCP。日常复用该登记。

代理运行 `runporter dev serve 501 /var/run/rp-dev/broker.sock lab`。调用端配置独立的 `mcp --ssh-dev 502 /var/run/rp-dev/broker.sock`。示例 UID 和套接字按实际配置替换。一个代理同一时间只服务一个调用端，CLI 验收后再接 MCP。

```sh
runporter dev check 502 /var/run/rp-dev/broker.sock lab
printf '%s\n' '{"action":"status"}' | runporter dev inspect 502 /var/run/rp-dev/broker.sock lab
```

第一条命令只核对本地代理身份、SSH 登记和排障策略。需要核对某个 Git 项目时可在设备名后追加项目名。第二条命令会登录已登记的设备，确认当前限时授权。Mac 的 `doctor --codex` 只检查独立入口、工具过滤和套接字文件，不连接代理或发起 SSH 登录。套接字文件存在仍需核对代理是否在运行。

在开发 MCP 会话中先调用 `runporter_dev_projects({})` 看代理登记，再调用 `runporter_dev_inspect({"target":"lab","query":{"action":"status"}})` 取已核验的会话编号、到期时间和可用范围。后续把下列任意一行作为 `query` 或 CLI 输入，用实际编号替换 `SESSION`。

```jsonl
{"session":"SESSION","action":"list","root":"logs"}
{"session":"SESSION","action":"tail","root":"logs","path":"Editor.log"}
{"session":"SESSION","action":"read","root":"engine","path":"Importer.cpp","offset":0}
{"session":"SESSION","action":"search","query":"ImportProbe"}
{"session":"SESSION","action":"processes"}
```

- 路径相对于命名根，用正斜杠。只读 UTF-8 文本，单次最多 4 KiB。列表和读取可按 `nextOffset` 继续。字面搜索可指定 `root` 和子目录 `path`，默认跨授权根。每个文件最多看开头 64 KiB，单次限制 1,600 项、4 MiB、32 个命中和约 3.5 秒。遇到 `truncated` 或 `skipped` 请缩小范围。
- 只返回同一开发账号下已批准的进程名、PID 和 Windows 上已知参数是否出现。其他账号启动的 Unity 不可见。命令行原文、参数值、环境和凭据不回传。
- 如确需改代码，另将已登记的独立 Git 项目名加入 `editProjects`。仅允许已有读、补丁和差异任务。查询会释放之前的项目选择，修改前重新选项目。临时端点拒绝运行程序、Shell 和系统提权。已落盘的补丁需单独复核，撤销会话不会还原文件。
- 缺工具先核对独立 MCP 入口和当前会话。未知设备查代理登记，`diagnostics-not-configured` 查双方策略，`diagnostic-not-active` 查所有者是否启动限时会话。过期、撤销、断线或绑定变化时停止操作。已有实验的查询始终无需重新提交任务。
