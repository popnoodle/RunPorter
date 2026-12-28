# 在 Codex 中使用设备信息与 Windows 窗口共享

[English](runporter-views.en.md) · [配置 Skill](../README.md#codex-skill) · [连接 Linux 服务](runporter-windows.md) · [连接 macOS 服务](runporter-mac-windows.md)

先跑通普通只读检索。下文假定调用端已有 `app`，设备端工作区为 `demo`，且 `runporter skill bind app --alias 工作机 --root src` 指向允许读取的目录。`src` 是工作区相对路径。切换到其他项目后，原选择立即失效。

| 需要的能力 | 启用方式 |
| --- | --- |
| 文件预览、目录和日志 | 使用 `mcp --skill app`。`image` 只预览已授权文件。调用端、服务和设备需要同步升级。设备端处理原图，解码器不能调用宿主接口，WebAssembly 线性内存限 128 MiB，另有 192 MiB 进程常驻内存采样检查和 6 秒超时。 |
| Git 对比 | 由所有者在本地导出[审阅过的基线](../README.md#git-基线)，仅匹配默认项目根。基线包含源码。Windows 可用 cmd.exe 重定向导出为 UTF-8，避免旧版 PowerShell 把原生输出改为 UTF-16。 |
| 系统信息 | 两端仅设置 `policy.views` 为 `{"info":true}` 即可。无需桌面程序。可用时返回系统版本、架构、Node 版本、内存和磁盘容量。Windows 取工作区盘符，其他设备取 `/`。未授权时只返回连接状态。 |
| 窗口或主屏幕 | 仅 Windows x64。需要两端策略、调用端显式启用和交互用户本地启动。每次图片传输均须在 Windows 端预览确认。 |

## 1. 在两端批准范围

1. 升级时将服务、设备与 Windows 文件执行器换成同一版本的受信安装包，按[安装说明](runporter-windows.md#1-准备账号与安装包)运行 `windows\Install.ps1`。保留原来的独立账号、项目 ACL、拒绝规则和服务指纹。调用账号无需登录 Windows。
2. 在 Windows 普通交互会话中用以下命令获取桌面用户和设备账号的 SID。桌面用户必须与设备、文件两个账号分开。管理员令牌会被拒绝。使用其他本地账号名时替换 `rp-device`。

```powershell
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$deviceSid = (Get-LocalUser -Name 'rp-device').SID.Value
$ownerSid
$deviceSid
```

3. 设备所有者从 `policy.grant.deviceId` 取登记 ID。仅分享该 ID、工作区、项目、标签和管道名等必要参数，保留账号凭据和原配置。下线后，在服务端 `server.json` 和设备端 `device.json` 内对应的 `policy` 添加相同的 `views`。下例只展示 **`views` 的值**。用真实 `$ownerSid` 替换占位符。若不希望共享系统信息，去掉 `info`。

```json
{
  "info": true,
  "desktop": {
    "project": "src",
    "pipe": "runporter-view-demo",
    "ownerSid": "<Windows desktop user SID>",
    "window": "Editor"
  }
}
```

`project` 要与选择返回的 `root` 完全一致。仅在授权整个工作区时使用 `.`。`pipe` 须与文件管道不同。`window` 为约定的单个显示标签，不会枚举桌面标题。两端同时递增 `policy.revision`，同一设备的其他工作区也要使用相同的新版本。修改导出的 `policy.json` 后还需把策略嵌回两端实际配置。重启并用 `runporter --profile app devices` 核对 `verified`。

## 2. 在 Windows 前台启动

在普通交互用户可读的可信安装目录执行。若该用户不能读取安装目录，可由安装方将审阅过的 `windows\Share.ps1` 和配套的整个 `windows\out` 放到项目外单独的受信目录，保留相对路径。不要给该用户开放设备凭据或文件账号的状态目录。

```powershell
$deviceId = Read-Host 'Registered device ID'
$subject = Read-Host 'Caller from policy.grant.subject'
$revision = [long](Read-Host 'Active policy.revision')
$deviceSid = (Get-LocalUser -Name 'rp-device').SID.Value
powershell.exe -NoProfile -STA -File .\windows\Share.ps1 -DeviceSid $deviceSid -DeviceId $deviceId -Workspace demo -Subject $subject -Revision $revision -Project src -Pipe runporter-view-demo -Label Editor -TestWindow
```

调用主体和策略版本必须与设备配置完全匹配，变更后重新启动前台程序。预览会显示调用主体、设备、工作区、项目、策略版本、连接代次和本次请求 ID。渲染卡住超过 6 秒时，前台程序会退出，请在本地检查目标窗口后再启动。预览时按回车、关闭、超时或取消都不会授权。

先用蓝色测试窗口。验证通过后，将 `-TestWindow` 替换为 `-WindowProcessId 1234`，把示例 PID 换成同一交互会话内要分享的应用主窗口进程号。保持窗口可见。默认 15 分钟，`-Minutes` 可设为 1 到 120。随时关闭前台程序停止共享。某些硬件加速窗口可能无法截取，请在预览里核对内容。

## 3. 在 Codex 验收

把唯一的 `[mcp_servers.runporter]` 参数改为 `args = ["mcp", "--skill", "app", "--desktop"]`，并设置 `tool_timeout_sec = 110`。如配置了 `enabled_tools`，只加入需要的完整工具名。保持普通文件权限不变，重开 Codex。

```text
$runporter 工作机 查看设备的架构和运行时
$runporter 工作机 列出允许共享的窗口
$runporter 工作机 请求一张 Editor 窗口截图，只报告蓝色窗口上的数字
```

- 验证取消时，在预览期间取消 MCP 请求或重新选择项目。预览应关闭，调用者收不到图片，旧选择不能继续访问。等待 10 秒再测试下一次请求。
- 列表最多显示一个授权标签。首次可拒绝或等待 45 秒，确认调用端收不到图片。再次测试要由用户重新发起。预览内容正确后点 **Share this image once**，将模型读出的数字与本机对照。
- 同时只处理一次桌面请求。两次截图至少间隔 10 秒。`view-declined` 表示未获确认，`view-unavailable` 时检查前台程序、SID 和管道，`view-disabled` 时检查授权范围。禁止自动重试或改用整屏。
- 按上例配置，其他标签、其他项目和主屏幕均应拒绝。若确实需要主屏幕，须在两端另加 `policy.views.desktop.screen = true`，递增版本，重启后给前台程序增加 `-AllowScreen`，并由用户明确请求一次主屏幕截图。仅分享主屏幕也可省略 `window` 和窗口参数。
- 截图可能含项目目录外的信息。文件拒绝规则无法遮挡画面。预览前先隐藏通知和敏感内容。确认后发送单帧 JPEG，最多 44,000 字节。RunPorter 审计记录操作和结果，不保存图像。调用宿主和模型服务可能留存图片。没有键盘、鼠标或远程选择 PID 的接口。

## 4. 撤回

关闭前台程序，移除 `--desktop` 并重开 Codex。要撤销设备授权，再从两端移除 `desktop` 或整个 `views`，用更高的策略版本重新上线。核对 `verified` 和普通读取仍可用。Git 基线独立保存在调用账号下，用指定 `--root` 的普通 `bind` 重新绑定或执行 `unbind` 可移除。
