# RunPorter

[简体中文](README.md) · English · [Quick start](#quick-start) · [Windows](#native-windows-device) · [Connect Codex](#connect-codex) · [Switch projects](#switch-projects) · [Permissions](docs/runporter-permissions.md) · [Cross-machine tests](docs/runporter-macos.md#第-8-版验收)

**Run Codex in the cloud. Build and test on your own Mac or Linux machine. Read Windows projects remotely.**

RunPorter is a headless remote execution service. Codex on a Linux VPS can use MCP to read source files you authorize and run a build you registered on your Mac. The build uses the Mac’s Clang toolchain and SDK. Codex can then use the compiler diagnostics to fix the code.

**MCP patches only change an in-memory draft on the device.** You can review the cumulative diff locally and decide whether to apply the changes to a separate Git checkout.

Terminals and CI can use the CLI without a model account. The standalone package has no Electron or model SDK dependency.

> [!IMPORTANT]
> This version is for controlled testing. The Mac and Linux services listen only on loopback. Set up trusted forwarding between machines and test permissions in a disposable repository with synthetic data. The caller receives authorized file contents and task output. A model host may send those results to its provider.

## A build failure across two machines

In a [live Codex test](docs/runporter-macos.md#第-8-版验收), the first patch deliberately used an unavailable C constant. After Clang reported the error, the test task printed **60,000 lines** of progress. The end of the log no longer showed the cause.

We ran Codex once on the Mac and once on a Google VPS. Both sessions built on the Mac.

| Step | What happened |
| --- | --- |
| Read and patch | Codex read `main.c` and submitted a patch against that file version. The Mac kept the edit in memory. |
| Build and diagnose | The registered task ran in an offline snapshot and exited with code `1`. Codex used the `logId` to filter the original log for `error:` and found the replacement constant. |
| Fix and rebuild | Codex updated the draft. A request using the stale draft revision was rejected. A build of the new revision exited with code `0`. |
| Review locally | A separate test simulated owner review in a local terminal. Switching branches or advancing the commit stopped the operation. After a fresh confirmation, only a separate disposable checkout received the edit. |

The original repository and the enrolled worktree stayed unchanged. The service denied patches to `Makefile`, a custom build configuration and `.git`. The device rejected a symbolic link pointing outside the workspace.

## Native Windows device

Connect **one local NTFS project** on Windows x64 to a Mac or Linux service in read-only mode. You can list directories, inspect metadata, read lines or batches of files, search with context and download files via the CLI. Writes, patches, build tasks and shell access are disabled.

1. **Install.** [Build the standalone archive](#1-prepare-both-machines-and-build-the-package) on macOS or Linux. Install Node.js 24 and the x64 .NET 8 SDK on Windows. Verify the SHA-256 digest, extract the archive into a directory neither runtime account can modify and run `.\windows\Install.ps1` from the extracted `runporter` directory.
2. **Verify two standard accounts.** Run `node bin/runporter windows-doctor` as each account. Check for distinct SIDs and `standard: true` on both. The manager also needs `dpapi: true`. Run `node windows/verify.mjs worker <manager-sid>` as the worker, then run the printed command as the manager. Both should print `PASS`.
3. **Choose one server.** Use separate enrollments and ports for different installations.

- **Local Mac and Codex.** Follow the [two-machine guide (Chinese)](docs/runporter-mac-windows.md) to initialize the read-only policy with `configure-windows-server` and run `serve` on your Mac. Codex uses the local request socket. Windows connects over reverse SSH forwarding. We verified all six tools, access denials, reconnection and revocation without a VPS.
- **Google VPS and Codex.** Follow the [Windows guide (Chinese)](docs/runporter-windows.md#3-配置-google-vps-服务) to enroll the device, generate the read-only policy, set up SSH forwarding and verify the TLS fingerprint. The manager protects its token with current-user DPAPI. Both ends of the local named pipe verify the other account’s identity. Enable only the [six read-only MCP tools](docs/runporter-windows.md#6-在-vps-上验收-cli-和-codex) for Codex on the VPS.

In [live tests](docs/runporter-windows.md#windows-加固后验收记录), Codex on Mac, Windows and Google VPS read ordinary files and searched files with Chinese names. All three clients were denied access to private files and hard links. The device rejected an elevated administrator. A session with a UAC-filtered administrator token still needs a live test.

## Quick start

The following example uses a Google VPS, a Mac and a C file that fails to compile. Reproduce the failure from the VPS, let Codex fix it, then review the change on your Mac. For a local smoke test, stop after packaging in step 1.

[Accounts](#2-install-and-separate-vps-accounts) · [Project selection](#3-select-a-project-and-state-directory) · [Enrollment](#4-enroll-the-mac-and-configure-the-workspace) · [Service and tunnel](#5-start-the-service-and-tunnel) · [CLI test](#6-read-the-file-and-diagnose-the-failure-from-the-vps) · [Local review](#review-and-apply-on-the-mac) · [Revocation](#update-policy-and-revoke-access) · [Troubleshooting](#troubleshooting)

```text
Google VPS                                            Mac
Codex / CLI → request.sock → runporter serve  ←────── runporter online → Clang
                             127.0.0.1:19443  ← SSH ← 127.0.0.1:39443   (WSS)
```

| Machine | Example identity | Responsibilities |
| --- | --- | --- |
| Mac | Local developer | Device credential, `device.json`, worktree, in-memory draft and review checkout |
| Google VPS | Operator via SSH alias `rp-ops` | Installs the package and creates accounts and socket directories |
| Google VPS | `rp-service` | Owns `server.json`, TLS key, device registry and sessions |
| Google VPS | `rp-caller` | Runs the CLI and Codex, accesses projects through `request.sock` |
| Google VPS | `rp-admin` | Separate UID for device status and revocation, with login disabled in this example |

### 1. Prepare both machines and build the package

- **Mac arm64** Install Git and Command Line Tools. Run `xcode-select --install` if needed. Use a regular account. The example creates a fresh `~/rp-demo` directory.
- **Google VPS** Create or reuse a [Compute Engine VM](https://docs.cloud.google.com/compute/docs/instances/create-start-instance). This example uses Debian x86_64. Set up an operator account with sudo and SSH access from your Mac. Verify the SSH host key. Only SSH needs to be reachable. Keep the RunPorter ports private.
- **Both machines** Install [Node.js 24 and npm](https://nodejs.org/en/download). On the VPS make Node available to both service and caller accounts in non-interactive shells. Check both hosts. The first line should show `v24.x`. If Python is missing on a fresh VM, run the basic package installation commands in step 2 first.

```sh
node -v
npm -v
/usr/bin/python3 --version
```

**Mac** Check the toolchain. If you already have a checkout, skip the clone and enter the repository root.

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

The [handoff tests](apps/runporter/test/handoff.test.ts) use temporary repositories and require no model account. Check that the archive checksum passes. See the [baseline checks](docs/runporter-plan.md#基线检查) for the full test suite.

### 2. Install and separate VPS accounts

**Mac** Merge these entries into `~/.ssh/config`. Replace the address and operator username. Start with `rp-ops`. Use the second alias once the service account and SSH public key are in place. Substitute existing aliases in the commands if needed.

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

**VPS operator** Install the basic tools. Create only missing accounts on a fresh VM. If reusing accounts, substitute their names throughout. Keep [role UIDs separate](docs/runporter-access.md#身份与入口) and give the caller no sudo access.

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

Follow the VM’s SSH policy to grant the Mac owner access as `rp-service` and allow forwarding to the VPS loopback ports. For local accounts, put the owner's SSH **public key** in the service account’s `~/.ssh/authorized_keys`. Set the directory to `0700` and the file to `0600`, both owned by the service account. With OS Login, use a separately authorized account and adjust usernames accordingly. Keep service login access away from Codex.

**Mac repository root** Install the local package and transfer the same archive and checksum to the VPS.

```sh
mkdir -m 700 "$HOME/rp-demo"
tar -xzf dist/runporter-0.0.0.tar.gz -C "$HOME/rp-demo"
(cd "$HOME/rp-demo/runporter" && npm ci --ignore-scripts --omit=dev --omit=optional --no-audit --no-fund)
"$HOME/rp-demo/runporter/bin/runporter" --help
ssh -T rp-ops 'mkdir -m 700 rp-install'
scp dist/runporter-0.0.0.tar.gz dist/runporter-0.0.0.tar.gz.sha256 rp-ops:rp-install/
```

**VPS operator** Extract to a fresh location. Check that `/opt/runporter` does not exist. If a command fails, stop and resolve the error to avoid mixing versions.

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

**Mac** Verify that non-interactive SSH returns the service username, Node 24 and CLI help.

```sh
ssh -T rp-vps 'id -un; node -v; /opt/runporter/bin/runporter --help'
```

### 3. Select a project and state directory

Run this selection block in **each new Mac, VPS operator and VPS service shell**. Start with `app`. Repeat after changing users because `HOME` changes. **Skip this block in VPS caller shells** so all project profiles share one configuration.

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

Each account has its own `$LAB`. The private state directory `RUNPORTER_HOME` defaults to `~/.runporter`. We set it separately per project. Use absolute physical paths outside the authorized worktree, with mode `0700` for state directories and `0600` for configuration and credentials.

**VPS operator** Create the socket directory. Recreate directories under `/run` after a reboot.

```sh
sudo install -d -m 0711 -o rp-service -g rp-service "/run/runporter-$P"
```

**Open another VPS operator terminal**, switch to the service account, then repeat the selection block above.

```sh
sudo -iu rp-service
```

**VPS service** Generate a three-day test certificate once per instance. Record its full SHA-256 fingerprint.

```sh
mkdir -p "$RUNPORTER_HOME"
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -days 3 -subj /CN=localhost -keyout "$RUNPORTER_HOME/key.pem" \
  -out "$RUNPORTER_HOME/cert.pem"
chmod 600 "$RUNPORTER_HOME/"*.pem
openssl x509 -in "$RUNPORTER_HOME/cert.pem" -noout -fingerprint -sha256
```

### 4. Enroll the Mac and configure the workspace

**Mac** In the shell with your project selected, create three directories. `repo` holds the original repository, `work` is the linked Git worktree the device reads, and `review` is an independent clone for applying reviewed changes. Run once in a fresh project.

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

Before starting the VPS service, pipe the one-time enrollment output directly to the local registration command. Disable shell tracing and keep the stream out of logs and clipboards. `registration.json` provides the device ID. The device credential stays in the Mac state directory.

```sh
set -o pipefail
ssh -T rp-vps "RUNPORTER_HOME=\$HOME/rp-demo/$P/state /opt/runporter/bin/runporter enroll mac" |
  runporter register > "$LAB/registration.json"
```

**Mac** Generate and inspect this project's `policy.json`. It permits reads in the demo worktree, denies `private/**` and permits draft patches only to `src/main.c`. The fixed task copies `src` into an offline snapshot, compiles with Clang and writes no artifacts back. `auto` allows operations within policy automatically. `onAsk: deny` rejects requests requiring additional approval.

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

For a real project, remove secrets from the dedicated [linked worktree](docs/runporter-workspaces.md#macos-工作树和工具链). Review read access, `patchPaths`, `protectedPaths`, snapshot inputs and toolchain. Use `xcode` for full Xcode. The example sets `entryPaths: "inline"` because the entire compile command is inline. For repository scripts or build configuration, declare those entry files under the [draft patch rules](docs/runporter-workspaces.md#隔离补丁).

**Mac** Transfer only the reviewed policy. Both sides check it. Use the **Mac path** for `roots.workspace` on both sides. Keep the rest of each state directory local.

```sh
ssh -T rp-vps "umask 077; cat > \$HOME/rp-demo/$P/policy.json" < "$LAB/policy.json"
```

### 5. Start the service and tunnel

**VPS service** Inspect `$LAB/policy.json` and generate `server.json` using the VPS UIDs.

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

Leave it in the foreground. Wait for `listening` and compare `fingerprint` from this trusted terminal with the certificate fingerprint from step 3.

**Open another Mac terminal**, run the selection block from step 3, then start local SSH forwarding. Leave it running. A working tunnel may produce no output.

```sh
ssh -NT -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L "127.0.0.1:$LOCAL_PORT:127.0.0.1:$PORT" rp-vps
```

**Mac enrollment shell** Replace `AA:BB:...` with the verified fingerprint, just the 32 colon-separated bytes. Generate `device.json` and connect through the local forward.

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

Leave `online` running. In **another Mac terminal**, run the selection block and check for `verified` and revision `1`. Keep this shell for local review.

```sh
runporter status
```

### 6. Read the file and diagnose the failure from the VPS

**Open another VPS operator terminal** and switch to the caller account. Use it for the remaining CLI and Codex commands.

```sh
sudo -iu rp-caller
```

Initialize each new caller shell as follows. This example uses the default `~/.runporter/profiles.json`, which stores endpoints and device and workspace bindings.

```sh
export PATH="/opt/runporter/bin:$HOME/.local/bin:$PATH"
unset RUNPORTER_HOME RUNPORTER_PROFILE RUNPORTER_SOCKET RUNPORTER_SERVICE_UID
```

Add the project once and look for `mac`, `app` and `#define ANSWER 40`.

```sh
runporter profile add app "$(id -u rp-service)" /run/runporter-app/request.sock
runporter --profile app devices
runporter --profile app read mac app src/main.c --limit 40
```

The next command should fail. Run it separately in an interactive shell that stays open on errors.

```sh
runporter --profile app run mac app build --tail 1
```

Expect exit code `1`. Copy this run’s `logId` from the JSON on standard error into the placeholder below. `--tail 1` may show just the final line. Query the same archived log to find `ANSWER must be 42` without rerunning the task.

```sh
LOG_ID='PASTE_LOG_ID'
runporter --profile app task-log mac app build "$LOG_ID" --filter 'error:' --tail 5
```

## Connect Codex

**VPS caller** If you need [Codex CLI](https://developers.openai.com/codex/cli/), install it under the caller’s home directory.

```sh
npm install --global --prefix "$HOME/.local" @openai/codex
export PATH="$HOME/.local/bin:$PATH"
codex --version
```

Run `codex login` if needed. For a headless VPS, follow the [device code sign-in instructions](https://developers.openai.com/codex/auth/) with `codex login --device-auth`. Complete authorization in your own browser and verify login status.

```sh
codex --version
codex login status
```

Merge the following into the caller’s `~/.codex/config.toml`. If `CODEX_HOME` is set, use `config.toml` there. Edit an existing table of the same name in place and preserve other settings.

```toml
[mcp_servers.runporter]
command = "/opt/runporter/bin/runporter"
args = ["--profile", "app", "mcp", "--task", "build", "--allow-patch"]
enabled_tools = ["runporter_devices", "runporter_read", "runporter_apply_patch", "runporter_run", "runporter_task_log"]
```

MCP defaults to read-only access, including [search and windowed reads](docs/runporter-workspaces.md#按行读取与搜索). This configuration exposes only the five listed tools to Codex. `--task build` selects one task and its logs. `--allow-patch` enables the draft tool. Both remain subject to service and device policy. MCP offers no general shell, whole-file overwrite or delete tool.

```sh
codex mcp get runporter
codex
```

Check the executable path and `--profile app` in the output. Try this prompt in the new session.

> Use only RunPorter MCP. Confirm device `mac` and workspace `app` and read `src/main.c`. Run `build` with just the last line of output. If it fails, use the returned `logId` to filter `runporter_task_log` for `error:`. Keep the assertion intact. Change only the value of `ANSWER` with a single-file patch using the `version` from the read. Pass `info.draftRevision` from the patch receipt as `draftRevision` when rerunning `build`. Report the cause, edit and final exit code.

Expect `40 → 42`, exit code `0` and `writes: []`. The file’s `version` applies to a single file. The cumulative draft has its own `draftRevision`. Read again before the next edit. The build uses the draft while the source on disk still says `40`.

### Review and apply on the Mac

**Disconnection, going offline and policy reloads clear the in-memory draft.** While connected, check the files and revision in your Mac review shell, then inspect the cumulative diff. Export creates a new file. Pick another filename for subsequent exports.

```sh
runporter draft-status "$P"
REV=$(runporter draft-status "$P" | node -p 'JSON.parse(require("fs").readFileSync(0,"utf8")).draftRevision')
```

```sh
runporter draft-diff "$P" --draft-revision "$REV"
runporter draft-export "$P" --draft-revision "$REV" --output "$LAB/change.patch"
git -C "$LAB/review" apply --check "$LAB/change.patch"
```

Apply one file at a time in an interactive terminal. Verify the destination, branch, commit ID and diff before entering the confirmation code. Review again if the target or revision changes.

```sh
runporter draft-apply "$P" src/main.c --draft-revision "$REV" --target "$LAB/review"
git -C "$LAB/review" diff -- src/main.c
git -C "$LAB/work" status --short
git -C "$LAB/repo" status --short
```

Only `review` should have changes. Test and commit there if desired. The next command discards the file’s draft. **Changes already applied to `review` remain in place.** You can also skip applying and discard an unwanted draft directly.

```sh
runporter draft-restore "$P" src/main.c --draft-revision "$REV"
runporter draft-status "$P"
```

## Switch projects

### Run two projects on the same Mac

Each device process supports at most one `darwin-worktree`. Use one instance per project. Reuse the package and VPS accounts, enroll each device separately and use alias `mac` in both instances.

| Project and profile | Directory on each side | Mac forward | VPS listener | VPS request socket |
| --- | --- | --- | --- | --- |
| `app` | `~/rp-demo/app` | 39443 | 19443 | `/run/runporter-app/request.sock` |
| `docs` | `~/rp-demo/docs` | 39444 | 19444 | `/run/runporter-docs/request.sock` |

1. Leave `app` running. Open fresh terminals and repeat steps 3–5 with `export P=docs` on the first line of every selection block. Use the new certificate fingerprint and a fresh enrollment. Keep `app` credentials separate. The second fixture also uses C. Its `project.txt` identifies the project.
2. **VPS caller** Run these commands outside any directory binding. The reads should return `docs`, `app` and `app`, in order. `--profile` applies to one invocation. `profile use` changes the default.

```sh
runporter profile add docs "$(id -u rp-service)" /run/runporter-docs/request.sock
runporter profile list
runporter profile use docs
runporter read mac docs project.txt
runporter --profile app read mac app project.txt
runporter profile use app
runporter read mac app project.txt
```

3. **Optional directory selection on the VPS**. Bind a caller directory and its descendants to an endpoint. With `docs` set as the default, the read in the bound directory should return `app`. The last commands remove the binding and restore the default.

```sh
runporter profile use docs
mkdir -p "$HOME/projects/app"
runporter profile add local-app "$(id -u rp-service)" /run/runporter-app/request.sock "$HOME/projects/app"
runporter profile list
(cd "$HOME/projects/app" && runporter read mac app project.txt)
runporter profile remove local-app
runporter profile use app
```

Selection priority is `--profile`, `RUNPORTER_PROFILE`, explicit socket and service UID, longest matching real directory prefix, then default project. Scripts can also select an endpoint directly. Unset the variables afterwards to restore directory and default selection.

```sh
export RUNPORTER_SERVICE_UID=$(id -u rp-service)
export RUNPORTER_SOCKET=/run/runporter-app/request.sock
runporter devices
unset RUNPORTER_SOCKET RUNPORTER_SERVICE_UID
```

### Switch in Codex

MCP binds at startup. `profile use` leaves running sessions unchanged. For a single project, change the name after `--profile` in TOML `args` and open a new session. To keep both endpoints, append a second table with just two read tools.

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

Ask Codex to use only `runporter_docs` to read `project.txt` on device `mac` in workspace `docs`. Expect `docs`. This restriction applies to that MCP entry. The same caller UID still has grants for both projects. Use separate caller accounts and grants for projects that require separate access.

### Share one tunnel across workspaces

With distinct worker accounts, one service and device can share a tunnel for up to 16 workspaces. Keep the first project at the top level and add corresponding `workspaces` array entries with `policy + access` on the service and `policy + account` on the device. Share the device ID and policy revision across the set. Give each project a separate request directory, worker UID, worker socket and non-overlapping roots. Follow the [multi-workspace example](docs/runporter-workspaces.md#一台设备挂接多个工作区) and add a profile per endpoint. Disconnection and revocation affect the entire device.

## Update policy and revoke access

This example uses `app`. Check the project selected in step 3 in every terminal. Regenerate both configurations after editing `policy.json`. Each process reads its embedded copy.

1. **Mac** Review or export any draft, then go offline. Keep the SSH tunnel and registration. Increment the revision and change the compile timeout to 45 seconds.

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

2. **VPS service** Review the policy and rerun the `server.json` generation block in step 5. In another service shell, set `SERVICE_PID` to this instance’s verified `serve` process ID before signaling it. Alternatively, stop the foreground service and run `runporter serve` again.

```sh
kill -HUP "$SERVICE_PID"
```

3. **Mac** Regenerate `device.json` using the same certificate fingerprint and run `runporter online`. Check `runporter status` in another shell for `verified` and revision `2`. **VPS caller** Read again and expect `app`.

```sh
runporter --profile app read mac app project.txt
```

**To finish the trial**, run the following in each project's Mac shell. Wait for revocation confirmation before stopping that SSH forward and service. To pause, use `runporter offline` instead. Resume by starting the service, forwarding and `online` again using the existing registration.

```sh
runporter self-revoke
```

**VPS caller** Remove the local bindings you added. Run only the commands for configured projects. Removing a profile leaves device authorization and local files intact. Remove unused Codex configuration tables.

```sh
runporter profile remove docs
runporter profile remove app
```

### Start an existing project again

After pausing with `offline`, check that the certificate is still valid. Repeat the selection block from step 3 in each relevant terminal and recreate the socket directory if needed. Start `runporter serve` on the VPS, then SSH forwarding and `runporter online` on the Mac. Initialize the caller shell as in step 6 and check `runporter --profile app devices`. Reuse the existing profile. For a revoked device, enroll again and synchronize the new device ID.

### Troubleshooting

| Symptom | What to check first |
| --- | --- |
| Port already in use | For a Mac conflict, change `LOCAL_PORT`, restart forwarding and regenerate `device.json`. For a VPS conflict, change `PORT`, regenerate the service configuration and update forwarding. |
| No `verified` state | Check certificate validity, fingerprint, SSH destination, device ID and embedded policy revisions. Use the same package version on both sides. |
| CLI denied or wrong project selected | Check `id -u`, `runporter profile list`, environment overrides and the service UID for the request socket. Recreate bindings after reenrollment. |
| CLI works but Codex lacks tools | Check the caller’s `HOME`, `CODEX_HOME`, Node path and `enabled_tools`. Inspect `codex mcp get runporter` and start a new session. |
| Missing log or patch conflict | Check `diskLogs` for that run and use the `logId` from the same project and task. On a conflict, reread the file and inspect the current draft. |

## Permissions and limits

- **Accounts and approvals** — Give the host only `request.sock`. Keep keys, enrollment credentials and state directories outside the workspace. Sessions sharing an endpoint can see the same draft. Configure [approvals and sandboxing](docs/runporter-permissions.md) independently. Reconnecting never replays dispatched operations.
- **Build inputs** — List editable files in `patchPaths` and declare task scripts and configuration in `entryPaths`. Draft mode disables general commands and artifact writeback. Other workspaces can separately authorize [CLI uploads, writes, moves and deletions](docs/runporter-files.md) or explicitly enable `exec`.
- **Files and logs** — Each MCP response is capped at 64 KiB. Whole-file CLI transfers are limited to 1 MiB. Draft patches support files up to 8 MiB. Enable [bounded log archives](docs/runporter-workspaces.md#构建快照和任务日志) for long builds and filter or tail the logs without rerunning the task.
- **Deployment** — Tests cover [separate accounts on Linux x86_64](docs/runporter-linux.md) and [offline compilation on macOS arm64](docs/runporter-macos.md). The optional [same-UID Mac worktree](docs/runporter-workspaces.md#macos-工作树和工具链) runs the manager and worker under the same local identity. [Windows x64](docs/runporter-windows.md) has passed read-only NTFS tests. Windows command execution, production deployments with separate macOS accounts and direct public exposure remain unverified.

When upgrading to [file capability version 8](docs/runporter-workspaces.md#一台设备挂接多个工作区), update the service and device together, review each task’s `entryPaths` and increment the policy revision on both sides.

[Project profiles](docs/runporter-workspaces.md#按项目选择入口) · [Operations guide](docs/runporter-headless.md) · [Codex setup](docs/runporter-headless.md#宿主与-codex) · [Implementation plan](docs/runporter-plan.md)

## Origins and license

RunPorter builds on [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel). The [headless service](apps/runporter/) uses the independent `runporter/1` protocol. The upstream client and server remain in this repository. See the [CC Desk Tunnel guide](docs/ccdt.en.md) for the original `ccdt` commands, desktop downloads and deployment instructions.

[Apache License 2.0](LICENSE) · [Third-party notices](NOTICE)
