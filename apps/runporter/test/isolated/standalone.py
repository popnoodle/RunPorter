"""Black-box checks for a clean headless install inside a disposable Linux namespace."""
import base64
import json
import os
from pathlib import Path
import secrets
import select
import signal
import socket
import sqlite3
import subprocess as sp
import sys
import tempfile
from contextlib import ExitStack, closing

NODE, INSTALL = sys.argv[1:3]
BRIDGE = sys.argv[3:] == ["--bridge"]
CALLER = 16 if BRIDGE else 4
CLI = [NODE, INSTALL + "/bin/runporter"]
if os.getuid() != 0 or set(os.listdir("/sys/class/net")) == set():
    raise SystemExit("requires isolated namespace")
for kind in ("uid", "gid"):
    mapping = [[int(field) for field in row.split()] for row in
               Path("/proc/self/" + kind + "_map").read_text().splitlines()]
    if not (len(mapping) == (2 if BRIDGE else 1) and mapping[0][0] == 0 and
            mapping[0][1] >= 65536 and mapping[0][2] == 16 and
            (not BRIDGE or (mapping[1][0] == 16 and mapping[1][1] > 0 and mapping[1][2] == 1))):
        raise SystemExit("requires a private subordinate ID range")
    if kind == "uid":
        service_uid = mapping[0][1] + 1
assert [name for index, name in socket.if_nameindex()] == ["lo"]


def message(process):
    if not select.select([process.stdout], [], [], 12)[0]:
        raise RuntimeError("service did not respond")
    line = process.stdout.readline()
    if not line:
        raise RuntimeError("unexpected service exit")
    return json.loads(line)


def stop(process):
    if process.poll() is None:
        process.terminate()
        try:
            process.wait(timeout=6)
        except sp.TimeoutExpired:
            process.kill()
    process.wait(timeout=3)


def check_receipts(service, broker, value, report):
    """Compare an external host's answer to both closed journals, never to a warm-up call."""
    answer = json.loads(report)
    assert set(answer) == {"proof", "read", "run", "denied"}
    assert answer["proof"] == value
    assert len({answer["read"], answer["run"], answer["denied"]}) == 3
    for home in (service, broker):
        ledger = home / "history/files.sqlite"
        assert value.encode() not in ledger.read_bytes()
        with closing(sqlite3.connect(ledger.as_uri() + "?mode=ro", uri=True)) as db:
            rows = db.execute("SELECT id,action,path,state,reason,audit FROM requests").fetchall()
        # Device discovery has no file request. The bridge itself only checks
        # forbidden exec/create operations. Neither can reach the device.
        dispatched = {rid for rid, _, _, state, _, _ in rows if state != "denied"}
        assert dispatched == {answer["read"], answer["run"]}
        if home == broker:
            assert len(rows) == 2
        else:
            denied = [(rid, reason) for rid, action, _, state, reason, _ in rows
                      if action == "read" and state == "denied"]
            assert denied == [(answer["denied"], "explicit-deny")]
        for rid, action, path, state, _, audit in rows:
            details = json.loads(audit)
            if home == service:
                assert details["callerUid"] == CALLER
            else:
                assert details["executorUid"] == 3
            if rid in dispatched:
                assert state == "completed" and details["sandbox"] == "workspace"
                if rid == answer["read"]:
                    assert action == "read" and path == "proof.txt"
                else:
                    assert action == "run" and details["task"] == "check"
                    assert details["isolated"] and details["network"] == "none"
                    assert details["exitCode"] == 0
    print("PASS independent proof, matching read/task receipts, no dispatch on denial", flush=True)


def check(stack):
    def temporary():
        return Path(stack.enter_context(tempfile.TemporaryDirectory(dir="/tmp", prefix="rp-cli-")))

    root, access = temporary(), temporary()
    root.chmod(0o755)
    access.chmod(0o711)
    os.chown(access, 1, 1)
    service, broker, worker, workspace, host = [root / name for name in
        ("service", "device", "worker", "project", "host")]
    for uid, folder in [(1, service), (2, broker), (3, worker), (3, workspace), (4, host)]:
        folder.mkdir(mode=0o711 if folder == worker else 0o700)
        os.chown(folder, uid, uid)

    worker.chmod(0o711)

    def write(uid, path, data):
        path.write_bytes(data if isinstance(data, bytes) else json.dumps(data).encode())
        path.chmod(0o600)
        os.chown(path, uid, uid)

    def launch(uid, argv, **kwargs):
        env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
        if uid in (1, 2):
            env["RUNPORTER_HOME"] = str(service if uid == 1 else broker)
        if uid == CALLER:
            env.update(RUNPORTER_SERVICE_UID="1", RUNPORTER_SOCKET=str(access / "request.sock"),
                       RUNPORTER_HOME=str(host), CODEX_HOME=str(host), RUNPORTER_FIXTURE_SECRET="host-credential-only")
        return sp.Popen(argv, cwd="/", user=uid, group=uid, extra_groups=[], umask=0o077,
                        env=env, stdin=sp.PIPE, stdout=sp.PIPE, **kwargs)

    def background(uid, argv):
        process = launch(uid, argv)
        stack.callback(stop, process)
        return process

    def call(uid, *args, content=b"", success=True):
        process = launch(uid, [*CLI, *args], stderr=sp.PIPE)
        try:
            out, err = process.communicate(content, timeout=15)
            assert (process.returncode == 0) == success, (args[0], err[:240])
            assert b"host-credential-only" not in out + err
            return out if success else err
        finally:
            stop(process)

    def client(action, *args, **kwargs):
        return call(CALLER, action, "test-linux", "demo", *args, **kwargs)

    def install(config, rev):
        config["policy"]["revision"] = rev
        device_config = {"service": address, "policy": config["policy"],
                         "account": {"uid": 3, "socket": str(sock)}}
        if not BRIDGE:
            config["workspaces"][0]["policy"]["revision"] = rev
            device_config["workspaces"] = [{"policy": config["workspaces"][0]["policy"],
                                             "account": {"uid": 7, "socket": str(second_sock)}}]
        write(1, service / "server.json", config)
        write(2, broker / "device.json", device_config)

    write(4, host / "auth.json", b"host-credential-only")
    value = secrets.token_hex(12)
    write(3, workspace / "proof.txt", (value + "\n").encode())
    sock = worker / "worker.sock"
    daemon = background(3, ["/usr/bin/python3", "-I", "-S", "-B", "-X", "utf8",
                             INSTALL + "/src/posix-files.py", "--listen", "--persistent"])
    daemon.stdin.write(json.dumps(dict(socket=str(sock), brokerUid=2, roots=[str(workspace)],
                                       commands="workspace")).encode() + b"\n")
    daemon.stdin.flush()
    assert daemon.stdout.readline() == b"ready\n"
    cert, key = service / "cert.pem", service / "key.pem"
    sp.run(["/usr/bin/openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256",
            "-nodes", "-days", "1", "-subj", "/CN=localhost", "-keyout", key, "-out", cert],
           cwd="/", user=1, group=1, extra_groups=[], umask=0o077, check=True, stderr=sp.DEVNULL)
    ticket = call(1, "enroll", "test-linux")
    device_id = json.loads(call(2, "register", content=ticket))["deviceId"]
    assert json.loads(ticket)["deviceId"] == device_id
    with socket.socket() as reservation:
        reservation.bind(("127.0.0.1", 0))
        port = reservation.getsockname()[1]
    task = {"workspace": "demo", "program": "/usr/bin/dash", "cwd": ".", "outputs": [],
            "args": ["-c", 'test -z "$CODEX_HOME$RUNPORTER_FIXTURE_SECRET$SSH_AUTH_SOCK'
                     '$OPENAI_API_KEY$CODEX_ACCESS_TOKEN" && uname -s && cat proof.txt'],
            "isolation": "required", "network": "none", "memoryMiB": 128, "timeoutSeconds": 5}
    rules = [{"action": "*", "paths": ["private/**"], "decision": "deny"}]
    if BRIDGE:
        rules.extend({"action": a, "decision": "deny"} for a in
                     ["create", "write", "upload", "patch", "file.delete", "tree.delete", "exec"])
    grant = {"deviceId": device_id, "subject": "fixture", "workspace": "demo",
             "approvalMode": "auto", "sandbox": "workspace", "onAsk": "deny", "rules": rules}
    config = {
        "port": port, "tls": {"cert": str(cert), "key": str(key)},
        "policy": {"revision": 1, "scope": {"maxApprovalMode": "auto", "minSandbox": "workspace",
                   "readRoots": []}, "grant": grant, "roots": {"workspace": str(workspace)},
                   "commands": {"exec": False, "tasks": {"check": task}}},
        "access": {"callerUid": CALLER, "adminUid": 6, "directory": str(access)},
    }
    if not BRIDGE:
        write(3, workspace / "large.txt", b"0123456789abcdef\n" * 80000 + b"MATCH\nend\n")
        write(3, workspace / "big.txt", b"before\n" + b"x" * (5 << 20) + b"\n")
        task["snapshot"] = {"inputs": ["proof.txt"]}
        config["policy"]["commands"]["tasks"]["verbose"] = dict(task, diskLogs=True, args=[
            "-c", "echo ERROR-1; echo ERROR-2; yes progress | head -n 40000; echo last"])
        project = root / "second"
        project.mkdir(mode=0o700)
        os.chown(project, 7, 7)
        write(7, project / "proof.txt", b"other\n")
        second_worker = root / "second-worker"
        second_worker.mkdir()
        second_worker.chmod(0o711)
        os.chown(second_worker, 7, 7)
        second_sock = second_worker / "second.sock"
        listener = background(7, ["/usr/bin/python3", "-I", "-S", "-B", "-X", "utf8",
                                  INSTALL + "/src/posix-files.py", "--listen", "--persistent"])
        listener.stdin.write(json.dumps(dict(socket=str(second_sock), brokerUid=2,
                                              roots=[str(project)])).encode() + b"\n")
        listener.stdin.flush()
        assert listener.stdout.readline() == b"ready\n"
        for uid, foreign in [(3, project), (7, workspace)]:
            check_access = launch(uid, ["/usr/bin/test", "-r", str(foreign / "proof.txt")])
            assert check_access.wait(timeout=3) == 1
        print("PASS distinct kernel worker UIDs with no access to each other's files", flush=True)
        extra = temporary()
        extra.chmod(0o711)
        os.chown(extra, 1, 1)
        second = dict(config["policy"], grant=dict(grant, workspace="second", sandbox="read-only"),
                      roots={"workspace": str(project)}, commands={"exec": False})
        config["workspaces"] = [dict(policy=second, access=dict(config["access"], directory=str(extra)))]
    write(1, service / "server.json", config)
    server = background(1, [*CLI, "serve"])
    ready = message(server)
    address = {"url": ready["url"], "fingerprint": ready["fingerprint"], "network": {"mode": "direct"}}
    install(config, 1)
    device = background(2, [*CLI, "online"])
    verified = message(device)
    assert verified["phase"] == "verified", verified
    assert json.loads(call(2, "status"))["generation"] == verified["generation"]
    assert json.loads(call(CALLER, "devices"))[0]["alias"] == "test-linux"
    assert b"commands-disabled" in client("exec", "--", "uname", success=False)
    report = b""
    if BRIDGE:
        assert b"explicit-deny" in client("create", "blocked", "--input", "-", success=False)
        print(json.dumps({"socket": str(access / "request.sock"), "uid": service_uid}), flush=True)
        # Keep the fixture alive only while the outer controller owns this pipe.
        if select.select([sys.stdin], [], [], 1800)[0]:
            report = sys.stdin.buffer.readline(1025).strip()
    else:
        assert client("read", "proof.txt").decode().strip() == value
        assert client("run", "check").decode() == "Linux\n" + value + "\n"
        print("PASS clean CLI, separate identities, credential isolation and offline task", flush=True)
        host_test = Path(__file__).with_name("host.py")
        host_proc = background(CALLER, ["/usr/bin/python3", "-I", "-S", "-B", str(host_test),
                                        NODE, INSTALL, "1", str(access / "request.sock"), value])
        assert host_proc.wait(timeout=25) == 0
        print(host_proc.stdout.readline().decode().strip(), flush=True)
        assert client("read", "large.txt", "--offset", "80000", "--limit", "1") == b"MATCH\n"
        assert json.loads(client("batch-read", "proof.txt", "large.txt", "--limit", "1"))["info"]["kind"] == "batch"
        assert json.loads(client("search", "large.txt", "MATCH", "--context", "1"))["info"]["blocks"][0]["start"] == 80000
        assert client("run", "verbose", "--tail", "1", "--filter", "ERROR") == b"ERROR-2\n"
        call(CALLER, "profile", "add", "first", "1", str(access / "request.sock"))
        call(CALLER, "profile", "add", "second", "1", str(extra / "request.sock"))
        call(CALLER, "profile", "use", "second")
        assert len(json.loads(call(CALLER, "profile", "list"))["profiles"]) == 2
        assert call(CALLER, "--profile", "second", "read", "test-linux", "second", "proof.txt") == b"other\n"
        call(CALLER, "--profile", "second", "read", "test-linux", "demo", "proof.txt", success=False)
        assert b"read-only" in call(CALLER, "--profile", "second", "delete", "test-linux", "second",
                                    "proof.txt", success=False)
        print("PASS isolated slots, profile binding, large MCP + CLI windows, search, batch, task logs", flush=True)
        filename = "样本 01.bin"
        binary = bytes(range(256)) * 2049
        uploaded = json.loads(client("upload", filename, "--input", "-", content=binary))
        assert json.loads(client("status", uploaded["requestId"]))["state"] == "completed"
        assert client("download", filename) == binary
        assert base64.b64decode(json.loads(client("read", filename, "--json"))["data"]) == binary
        assert json.loads(client("stat", filename))["info"]["size"] == len(binary)
        assert filename in json.loads(client("list"))["info"]["entries"]
        client("move", filename, "copied")
        client("delete", "copied")
        client("create", "notes", "--input", "-", content=b"before\n")
        client("patch", "notes", "--input", "-", content=b"@@ -1 +1 @@\n-before\n+after\n")
        client("patch", "big.txt", "--input", "-", content=b"@@ -1 +1 @@\n-before\n+after\n")
        assert client("read", "big.txt", "--limit", "1") == b"after\n"
        assert b"limit" in client("download", "big.txt", success=False)
        print("PASS small CLI diff on >5 MiB input, whole-file download still capped", flush=True)
        assert json.loads(client("search", "notes", "after"))["info"]["matches"][0]["line"] == 1
        assert b"conflict" in client("write", "notes", "--if-match", "0" * 64, "--input", "-",
                                     content=b"wrong", success=False)
        assert client("read", "notes") == b"after\n"
        assert b"explicit-deny" in client("read", "private/file", success=False)
        print("PASS list/stat/search, 524544 binary bytes, guarded patch, conflict, move, delete", flush=True)
        stop(server)
        assert message(device)["phase"] == "offline"
        server = background(1, [*CLI, "serve"])
        assert message(server)["phase"] == "listening"
        while (resumed := message(device))["phase"] != "verified":
            pass
        assert resumed["generation"] > verified["generation"]
        grant["sandbox"] = "read-only"
        install(config, 2)
        server.send_signal(signal.SIGHUP)
        assert message(server)["revision"] == 2
        device.send_signal(signal.SIGHUP)
        while (new := message(device))["phase"] != "verified":
            pass
        assert new["revision"] == 2 and new["generation"] > resumed["generation"]
        assert b"read-only" in client("run", "check", success=False)
        assert b"read-only" in client("delete", "notes", success=False)
        assert client("read", "notes") == b"after\n"
        print("PASS reconnection with new keys, live grant reduction and read-only enforcement", flush=True)
    assert json.loads(call(2, "offline"))["phase"] == "offline"
    assert device.wait(timeout=6) == 0
    assert json.loads(call(2, "self-revoke"))["revoked"]
    assert not (broker / "credential.json").exists()
    call(2, "register", content=ticket)
    assert b"authentication refused" in call(2, "online", success=False)
    call(2, "logout")
    stop(server)
    assert not list(access.glob("*.sock"))
    if not BRIDGE:
        assert not list(extra.glob("*.sock"))
        stop(listener)
        assert listener.returncode == 0 and not second_sock.exists()
    stop(daemon)
    assert daemon.returncode == 0 and not sock.exists()
    print("PASS offline, self-revoke, stale credential refusal, logout and cleanup", flush=True)
    if report:
        check_receipts(service, broker, value, report)


with ExitStack() as stack:
    check(stack)
