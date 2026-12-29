# RunPorter

[简体中文](README.md) · English · [Quickstart](apps/runporter-v2/docs/QUICKSTART.md)

**A lightweight, cross-platform remote development tunnel**: let AI agents (Codex, Antigravity, Claude Code) and terminals on your Mac or headless VPS edit code, run commands, and execute tests on Windows / macOS / Linux dev machines over a certificate-pinned outbound WSS tunnel — with pragmatic permissions and automatic remote self-updates.

```text
Codex / Antigravity / Claude Code / CLI
  → local HTTP API (127.0.0.1:19451)
  → RunPorter server
  ← certificate-pinned WSS (19450)
  ← Windows / macOS / Linux device (outbound dial, no port forwarding)
```

## Highlights

- **Zero bloat**: requires only **Node ≥ 20** and 3 pure-JS runtime dependencies (`ws`, `zod`, `diff`). No C# native helper, no Electron, no mandatory multi-account OS isolation. Packages into a portable `dist/runporter-v2.zip` — unzip and run on Windows.
- **Concurrent & stateless MCP**: HTTP-bridged stdio MCP server so multiple agent sessions and CLI commands run simultaneously with zero broker lock.
- **26 core tools**: `runporter_devices`, `list`, `stat`, `read` (line ranges / base64), `batch_read`, `read_image` (native MCP `image` block), `search`, `find` (glob), `write` (with `expectedSha256` conflict check), `patch` (exact replacement or unified diff), `mkdir`, `move`, `copy`, `delete`, `upload` / `download` (atomic 512 KiB chunked transfers with SHA-256 verification), `exec` (auto-selects `pwsh` / PowerShell / `cmd` / Git Bash on Windows while avoiding WSL shims), `job_start` / `status` / `log` / `list` / `wait` / `cancel` (rotating disk logs + POSIX orphan cleanup), and `forward_list` / `add` / `remove` (TCP port forwarding over WSS). The CLI also provides cross-platform **`service install`**, **live config reload & instant revoke disconnect** (`server reload` / `workspace` / `device config`), **diagnostics** (`ping` / `audit` / `doctor`), and **zero-`openssl` pure-Node X.509 certificate generation** (plus `server init --cert/--key`).
- **Pragmatic 2D permissions**: `sandbox` (`off` / `workspace` / `read-only`) × `approvalMode` (`bypass` / `auto` / `manual`), taking the strictest limit across server and device. Even in default `off + bypass`, always-on guardrails enforce:
  - TLS certificate SHA-256 fingerprint pinning + device token auth
  - RunPorter config directory self-protection (`~/.runporter-v2`)
  - Critical-path deletion protection (roots, system dirs, home dir, workspace roots) & catastrophic command blocking
  - Configurable `denyPaths` / `denyCommands` rules
  - Dual JSONL audit logs (never logging tokens or file contents)
- **Resilient reconnect & remote auto-update**: bidirectional heartbeat watchdog (15s ping / 35s timeout) and supervised auto-update using deterministic `runporterBuild` hashes — automatic pull on connect or on-demand push via `runporter update <device>` (SHA-256 check, staged `--help` smoke test, automatic rollback if startup crashes within 5s).

## 3-step quick start

See [QUICKSTART.md](apps/runporter-v2/docs/QUICKSTART.md) for full instructions.

```sh
# 1. On Mac / VPS: build bundle, initialize, and start the server
npm ci --ignore-scripts
npm run package:runporter-v2
node dist/runporter-v2/bin/runporter.js server init --host <YOUR_SERVER_IP> --port 19450 --api-port 19451
node dist/runporter-v2/bin/runporter.js device add win --alias windows,dev
node dist/runporter-v2/bin/runporter.js server start
```

```powershell
# 2. Unzip dist/runporter-v2.zip on Windows (no npm install), run the printed join command, and go online
node bin/runporter.js device join --url wss://<YOUR_SERVER_IP>:19450/ws --fingerprint <FINGERPRINT> --token <TOKEN> --name win --workspace project=D:\Work\MyProject --sandbox off --approval bypass
node bin/runporter.js online
```

```sh
# 3. Verify from Mac / VPS and push future updates anytime
node dist/runporter-v2/bin/runporter.js devices
node dist/runporter-v2/bin/runporter.js exec win -- "whoami; Get-Location"
node dist/runporter-v2/bin/runporter.js update win
```

## Connect agents (MCP)

```toml
# Codex (~/.codex/config.toml)
[mcp_servers.runporter_v2]
command = "node"
args = ["/path/to/runporter-v2/bin/runporter.js", "mcp"]
```

```json
// Antigravity / Claude Code (standard stdio MCP)
{
  "mcpServers": {
    "runporter-v2": {
      "command": "node",
      "args": ["/path/to/runporter-v2/bin/runporter.js", "mcp"]
    }
  }
}
```

## Development & checks

```sh
npm run check
npm run typecheck
npm test
npm run package:runporter-v2
```

## Origins & license

Streamlined rewrite inspired by [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel).

[Source](apps/runporter-v2/) · [Quickstart](apps/runporter-v2/docs/QUICKSTART.md) · [Apache License 2.0](LICENSE) · [Third-party notices](NOTICE)
