# RunPorter

[简体中文](README.md) · English · [Quickstart](apps/runporter-v2/docs/QUICKSTART.md)

**A lightweight, cross-platform remote development tunnel**: let AI agents (Codex, Antigravity, Claude Code) and terminals on your Mac, headless VPS, or Windows host edit code, run commands, and execute tests on Windows / macOS / Linux dev machines over a certificate-pinned outbound WSS tunnel — with pragmatic permissions and automatic remote self-updates.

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
- **Zero-dependency TLS (including Windows servers)**: `server init` auto-detects `openssl` (including Git for Windows' `openssl.exe`) and falls back to a built-in pure-Node X.509 v3 self-signed cert generator when unavailable. Also supports importing custom certs via `--cert` / `--key`.
- **Pragmatic 2D permissions & always-on guardrails**: `sandbox` (`off` / `workspace` / `read-only`) × `approvalMode` (`bypass` / `auto` / `manual`), taking the strictest limit across server and device. Even in default `off + bypass`, always-on guardrails enforce:
  - TLS certificate SHA-256 fingerprint pinning + device token auth (`device revoke` auto-reloads and immediately disconnects online devices)
  - Protection of RunPorter's own config directory (`~/.runporter-v2`) and its ancestors from reads, writes, deletes, or moves
  - Traversal pruning for `denyPaths` and config dir across `list`, `search`, `find`, `copy`, and `move`
  - Critical-path deletion protection (roots, system dirs, home dir, workspace roots) & catastrophic command blocking
  - Policy-gated TCP port forwarding (active forwards close immediately if tightened to `read-only`) & dual JSONL audit logs (never logging tokens or file contents)
- **Resilient reconnect & safe remote auto-update**: bidirectional heartbeat watchdog (15s ping / 35s timeout), `online.lock` single-instance lock with dedicated replace close code (no dual-start ping-pong), and supervised auto-update using deterministic `runporterBuild` hashes — automatic pull on connect or on-demand push via `runporter update <device>` (SHA-256 check, staged `--help` smoke test, automatic rollback if startup crashes within 5s, and automatic deferral while background jobs are running unless `--force` is passed).

## 26 MCP Tools

| Category | Tools |
| --- | --- |
| Devices | `runporter_devices` |
| Search & read | `runporter_list`, `runporter_stat`, `runporter_read` (line ranges / streaming large files / base64), `runporter_batch_read`, `runporter_read_image` (native MCP `image` block), `runporter_search` (async), `runporter_find` (async glob) |
| Edit & transfer | `runporter_write` (`expectedSha256` conflict check), `runporter_patch` (exact replacement / unified diff), `runporter_mkdir`, `runporter_move`, `runporter_copy`, `runporter_delete`, `runporter_upload`, `runporter_download` (atomic 512 KiB chunked transfer + SHA-256 verification) |
| Commands & jobs | `runporter_exec` (auto-selects `pwsh` / PowerShell 5.1 / `cmd` / Git Bash on Windows while avoiding WSL shims), `runporter_job_start`, `runporter_job_status`, `runporter_job_log`, `runporter_job_list`, `runporter_job_wait`, `runporter_job_cancel` (rotating disk logs + POSIX orphan cleanup) |
| Port forwarding | `runporter_forward_list`, `runporter_forward_add`, `runporter_forward_remove` (TCP over WSS with backpressure & limits) |

## 3-step quick start

See [QUICKSTART.md](apps/runporter-v2/docs/QUICKSTART.md) for full instructions.

```sh
# 1. On Mac / VPS / Windows: build bundle, initialize, and start the server
#    (Pure-Node X.509 fallback if openssl is absent; or pass --cert <pem> --key <pem>)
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
# Optional background auto-start (macOS LaunchAgent / Linux systemd --user / Windows hidden task):
node bin/runporter.js service install online
```

```sh
# 3. Verify from the control host
node dist/runporter-v2/bin/runporter.js devices
node dist/runporter-v2/bin/runporter.js ping win --count 2
node dist/runporter-v2/bin/runporter.js exec win -- "whoami; Get-Location"
```

## Common Ops & Advanced CLI

```sh
# Diagnostics & audit
runporter doctor
runporter ping win --count 3
runporter audit --device win --tail 30

# Chunked transfers & background jobs
runporter upload win ./local.bin temp/local.bin --workspace project
runporter download win temp/local.bin ./out.bin --workspace project
runporter jobs win
runporter job-wait win <jobIdOrName> --timeout 300

# TCP port forwarding
runporter forward add win 13000 127.0.0.1:3000 --name dev-server
runporter forward list
runporter forward remove <id>

# Live reload, workspaces, revocation & updates
runporter workspace add game D:\Work\Game          # device side (auto-reloads & reports to server)
runporter device config --deny-path "**/*.key"     # device policy (read-only when no flags given)
runporter server reload                            # server live reload
runporter device revoke <name-or-id>               # auto-reloads & disconnects live device
runporter update win                               # push update (defers if jobs run; pass --force)
runporter service install|status|uninstall <server|online>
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
