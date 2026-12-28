# Device information and Windows window sharing in Codex

[简体中文](runporter-views.md) · [Set up the Skill](../README.en.md#codex-skill) · [Linux service](runporter-windows.md) · [macOS service](runporter-mac-windows.md)

Start with a working read-only connection. This guide assumes a caller profile named `app` for workspace `demo`. Run `runporter skill bind app --alias office --root src` to select a readable directory relative to the workspace. Switching projects invalidates the previous selection.

| Feature | Requirements |
| --- | --- |
| File previews, directories and logs | Use `mcp --skill app`. The `image` tool previews authorized files only. Upgrade the caller, service and device together. The device decodes images without host functions, limits WebAssembly memory to 128 MiB, samples process RSS against a 192 MiB threshold and enforces a six-second deadline. |
| Git comparisons | The owner exports a [reviewed baseline](../README.en.md#git-baseline) for the default project root. The export contains source text. On Windows, redirect native output with cmd.exe to preserve UTF-8. Older PowerShell versions may convert output to UTF-16. |
| System information | Set `policy.views` to `{"info":true}` on both peers. No desktop process is required. This shares OS version, architecture, Node version, memory and available disk figures for the workspace drive on Windows or `/` elsewhere. Without this grant the caller sees only connection facts. |
| Window or primary screen | Windows x64 only. Both peers must authorize sharing, the caller must enable the tools and the interactive user must launch a presenter. Each image requires local preview and approval. |

## 1. Authorize the scope on both peers

1. Install the same trusted package on the service, device and Windows file worker. Run `windows\Install.ps1` as described in the [installation instructions](runporter-windows.md#1-准备账号与安装包). Keep separate identities, project ACLs, deny rules and the pinned service fingerprint. The caller needs no Windows login.
2. In an ordinary Windows desktop session, obtain the desktop user SID and the device account SID. Use a different identity from both the device and file accounts. Elevated tokens are rejected. Adjust `rp-device` to match the local device account.

```powershell
$ownerSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$deviceSid = (Get-LocalUser -Name 'rp-device').SID.Value
$ownerSid
$deviceSid
```

3. The owner obtains the enrollment ID from `policy.grant.deviceId`. Share only the ID, workspace, project, label and pipe name needed by the presenter. Keep credentials and configuration files private. Take the device offline. Add matching `views` entries under `policy` in the service’s `server.json` and the device’s `device.json`. This example shows **only the value of `views`**. Replace the placeholder with `$ownerSid`. Omit `info` to keep system facts private.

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

The `project` must exactly match the selected `root`. Use `.` only to authorize the entire workspace. Choose a different `pipe` from the file worker. The `window` is a single agreed label. Desktop titles are never enumerated. Increment `policy.revision` on both peers, using the same new revision across all slots on the device. If editing an exported `policy.json`, embed the updated policy in both live configurations. Restart and check for `verified` with `runporter --profile app devices`.

## 2. Start sharing in the Windows foreground

Run from a trusted installation readable by the desktop user. If necessary, have the installer copy the reviewed `windows\Share.ps1` and its matching `windows\out` directory to a separate trusted location outside the project. Keep the relative paths. Leave device credentials and worker state private.

```powershell
$deviceId = Read-Host 'Registered device ID'
$subject = Read-Host 'Caller from policy.grant.subject'
$revision = [long](Read-Host 'Active policy.revision')
$deviceSid = (Get-LocalUser -Name 'rp-device').SID.Value
powershell.exe -NoProfile -STA -File .\windows\Share.ps1 -DeviceSid $deviceSid -DeviceId $deviceId -Workspace demo -Subject $subject -Revision $revision -Project src -Pipe runporter-view-demo -Label Editor -TestWindow
```

Match the caller and policy revision exactly. Restart the presenter after changes. Review the caller, device, workspace, project, policy revision, connection generation and request ID in the preview. A stalled capture stops the presenter after six seconds. Check the window locally before restarting. Enter, close, timeout and cancellation all withhold approval.

Start with the blue test window. Once verified, replace `-TestWindow` with `-WindowProcessId 1234` using the actual PID of the intended application in this interactive session. Keep its main window visible. Sharing lasts 15 minutes by default. Set `-Minutes` to a value from 1 to 120 or close the foreground program to stop. Some hardware-accelerated windows may produce unusable frames. Always check the preview.

## 3. Verify in Codex

Under the single `[mcp_servers.runporter]` entry use `args = ["mcp", "--skill", "app", "--desktop"]` and `tool_timeout_sec = 110`. If using `enabled_tools`, add only the required full tool names. Keep file permissions unchanged and open a new Codex session.

```text
$runporter office Show architecture and runtime
$runporter office List shared windows
$runporter office Request one image of Editor and report only the number in the blue window
```

- Cancel an MCP call during preview or switch projects. Confirm the preview closes without delivering an image. After a switch, the previous selection must fail. Wait ten seconds before a fresh capture.
- The list shows at most one authorized label. Decline the first request or wait 45 seconds and confirm that no image arrives. A new attempt requires a new user request. Review the preview and click **Share this image once**. Compare the model’s answer to the number you see locally.
- The presenter handles one request at a time. Allow at least 10 seconds between captures. For `view-declined` respect the refusal. For `view-unavailable` check the foreground program, SIDs and pipe. For `view-disabled` check the grants. Never retry automatically or substitute screen capture for a window.
- With the example policy, other labels, other projects and the primary screen must be rejected. To share the primary screen, separately set `policy.views.desktop.screen = true` on both peers, increase the revision, restart and add `-AllowScreen` to the presenter. The user must explicitly request a primary-screen image. For screen-only sharing omit `window` and the window arguments.
- Images may show information outside the project. File deny rules cannot redact pixels. Hide sensitive content and notifications first. Approval sends a single JPEG of at most 44,000 bytes. RunPorter records the operation and outcome without image data in its audit log. The caller and model provider may retain images. The remote side cannot choose a PID or control keyboard or mouse input.

## 4. Withdraw access

Stop the presenter, remove `--desktop` and restart Codex. To revoke the device grant, also remove `desktop` or the entire `views` entry on both peers and reconnect at a higher revision. Check `verified` and ordinary reads again. To remove the caller’s separate Git baseline, use plain `bind` with an explicit `--root` or run `unbind`.
