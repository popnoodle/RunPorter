"""Integration harness for a disposable, isolated Linux user namespace only."""
import hashlib
import json
import os
import socket
import subprocess as sp
import sys
import tempfile
from contextlib import contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
NODE = sys.argv[1]


def launch(uid, *argv):
    return sp.Popen(argv, user=uid, group=uid, extra_groups=[], umask=0o077, cwd="/",
                    env={"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"},
                    stdin=sp.PIPE, stdout=sp.PIPE, text=True)


def send(process, value):
    process.stdin.write(json.dumps(value) + "\n")
    process.stdin.flush()


def stop(process):
    if process.poll() is None:
        process.kill()
    process.wait(timeout=5)


@contextmanager
def fixture(commands=None):
    with tempfile.TemporaryDirectory() as path:
        root = Path(path)
        root.chmod(0o755)
        for uid, directory in [(1, "service"), (2, "device"), (3, "executor"), (3, "workspace")]:
            folder = root / directory
            folder.mkdir()
            folder.chmod(0o700 if directory == "device" else 0o711)
            os.chown(folder, uid, uid)
        for uid, name, data in [(2, "only-manager", "manager sample"), (3, "only-worker", "worker sample")]:
            target = root / "workspace" / name
            target.write_text(data)
            target.chmod(0o600)
            os.chown(target, uid, uid)
        sock = str(root / "executor/worker.sock")
        worker = launch(3, "/usr/bin/python3", "-I", "-S", "-B", "-X", "utf8",
                        HERE.parent.parent / "src/posix-files.py", "--listen")
        try:
            send(worker, dict(socket=sock, brokerUid=2, roots=[str(root / "workspace")], commands=commands))
            assert worker.stdout.readline() == "ready\n"
            # This process's namespace UID is not the broker. Including a fake
            # UID in the input must not cause the worker to accept any roots.
            with socket.socket(socket.AF_UNIX) as client:
                client.settimeout(3)
                client.connect(sock)
                try:
                    client.sendall(b'{"uid":2}\n')
                    assert not client.recv(1)
                except (ConnectionResetError, BrokenPipeError):
                    pass
            yield root
            assert worker.wait(timeout=5) == 0
            assert not Path(sock).exists()
        finally:
            stop(worker)


def executor_test():
    with fixture() as root:
        broker = launch(2, NODE, HERE / "executor.ts", root)
        try:
            assert broker.wait(timeout=20) == 0
            created = root / "workspace/created"
            assert created.stat().st_uid == 3 and created.read_text() == "executor wrote this"
            assert (root / "workspace/only-manager").read_text() == "manager sample"
            print("PASS separate broker and executor UIDs; manager-only sample untouched", flush=True)
        finally:
            stop(broker)


def mounts_test():
    # Only this disposable mount namespace may contain these test aliases.
    assert [n for _, n in socket.if_nameindex()] == ["lo"]
    for case in ("equal", "subdir", "read-root", "state"):
        with fixture() as root:
            work, alias = root / "workspace", root / "mount alias"
            child = (root / "device" if case == "state" else work) / "nested"
            work.chmod(0o755)
            for d in (child, alias, root / "other", root / "worker7"):
                d.mkdir()
                d.chmod(0o755)
            os.chown(root / "worker7", 7, 7)
            source = work if case == "equal" else child
            sp.run(["/usr/bin/mount", "--no-mtab", "--bind", source, alias], check=True)
            try:
                assert os.path.samefile(source, alias)
                roots = [str(alias)]
                if case == "read-root":
                    roots.insert(0, str(root / "other"))
                second = launch(7, "/usr/bin/python3", "-I", "-S", "-B", "-X", "utf8",
                                HERE.parent.parent / "src/posix-files.py", "--listen")
                try:
                    send(second, dict(socket=str(root / "worker7/worker.sock"), brokerUid=2, roots=roots))
                    assert second.stdout.readline() == "ready\n"
                    broker = launch(2, NODE, HERE / "mounts.ts", root, case)
                    try:
                        assert broker.wait(timeout=15) == 0, case
                    finally:
                        stop(broker)
                    assert second.wait(timeout=5) == 0
                finally:
                    stop(second)
            finally:
                sp.run(["/usr/bin/umount", "--no-mtab", alias], check=True)
    print("PASS bind aliases of workspace, subtree, read root and private state refused before dialing", flush=True)


def client(path):
    # Each child makes its own connection after dropping all other identities.
    # Its only inherited channels are the fixture's control pipes.
    import select
    with socket.socket(socket.AF_UNIX) as connection:
        connection.connect(path)
        while True:
            readable = select.select([0, connection], [], [], 20)[0]
            if not readable:
                return
            if connection in readable:
                try:
                    data = connection.recv(65536)
                except ConnectionResetError:
                    return
                if not data:
                    return
                sys.stdout.buffer.write(data)
                sys.stdout.buffer.flush()
            if 0 in readable:
                data = os.read(0, 65536)
                if not data:
                    return
                connection.sendall(data)


def receive(process):
    line = process.stdout.readline()
    assert line, "unexpected disconnection"
    return json.loads(line)


def call(process, **message):
    send(process, message)
    return receive(process)


def tunnel_test():
    import base64
    import sqlite3
    with fixture("workspace") as root:
        children = []

        def start(uid, *args):
            process = launch(uid, *args)
            children.append(process)
            return process

        def connect(uid, role, permitted=True):
            path = str(root / "service" / (role + ".sock"))
            child = start(uid, "/usr/bin/python3", "-I", "-S", "-B", __file__, "client", path)
            if permitted:
                assert receive(child) == {"ready": role}
            else:
                assert not child.stdout.readline()
                assert child.wait(timeout=3) == 0
            return child

        def write(path, data):
            return dict(type="file", operation=dict(action="write", path=path),
                        data=base64.b64encode(data.encode()).decode())

        def command(text):
            owner.stdin.write(text + "\n")
            owner.stdin.flush()
            return receive(owner)

        try:
            service = start(1, NODE, HERE / "tunnel.ts", root)
            device = start(2, NODE, HERE / "tunnel.ts", root)
            send(device, receive(service))
            assert device.stdout.readline() == "verified\n"

            for uid, role in [(4, "approvals"), (4, "management"), (5, "request"),
                              (6, "approvals"), (7, "request"), (7, "management")]:
                connect(uid, role, False)
            user = connect(4, "request")
            admin = connect(6, "management")
            assert call(admin, type="status")["result"]["phase"] == "verified"
            request = write("approved", "first frozen input")
            for forged in [dict(subject="owner"), dict(uid=5), dict(approvalMode="bypass"),
                           dict(approved=True), dict(sessionId="other")]:
                assert call(user, **request, **forged)["error"] == "invalid-request"
            assert call(user, type="list")["error"] == "invalid-request"
            assert call(user, type="revoke")["error"] == "invalid-request"
            assert call(admin, type="list")["error"] == "invalid-request"
            refused = call(user, **request)
            assert refused["error"] == "no-approver"
            assert call(user, type="status", requestId=refused["requestId"])["result"]["state"] == "denied"
            read = call(user, type="file", operation=dict(action="read", path="only-worker"))
            assert base64.b64decode(read["result"]["data"]) == b"worker sample"
            print("PASS per-socket kernel UIDs, forged claims, offline approval and allowed read", flush=True)

            raw = dict(type="command", operation=dict(action="exec", program="dash",
                       args=["-c", "echo bad > no-approval"]))
            assert call(user, **raw)["error"] == "no-approver"
            assert call(user, type="command", operation=dict(action="run", task="missing"))["error"] == "invalid-task"
            assert call(user, type="command", operation=dict(action="run", task="check", args=["fake"]))["error"] == "invalid-request"
            assert not (root / "workspace/no-approval").exists()
            owner = start(5, NODE, HERE.parent.parent / "bin/runporter.ts", "approvals",
                          "1", root / "service/approvals.sock")
            assert receive(owner) == {"ready": "approvals"}
            pending = call(user, **request)["pending"]
            assert not (root / "workspace/approved").exists()
            assert call(user, type="once", requestId=pending)["error"] == "busy"
            assert command("list")["result"][0]["requestId"] == pending
            details = command("show " + pending)["result"]
            assert details["callerUid"] == 4 and details["executorUid"] == 3
            assert details["after"]["text"] == "first frozen input" and details["subject"] == "project-bot"
            assert command("session " + pending)["result"]["choice"] == "session"
            assert receive(user)["result"]["requestId"] == pending
            approved = root / "workspace/approved"
            assert approved.stat().st_uid == 3 and approved.read_text() == "first frozen input"
            assert call(user, **write("approved", "reused"))["result"]["info"]["kind"] == "written"
            assert command("list") == {"result": []}
            other = connect(4, "request")
            other_id = call(other, **request)["pending"]
            assert command("deny " + other_id)["result"]["choice"] == "deny"
            assert receive(other)["error"] == "rejected" and approved.read_text() == "reused"
            once_id = call(user, **write("single", "once"))["pending"]
            assert command("once " + once_id)["result"]["choice"] == "once"
            assert receive(user)["result"]["requestId"] == once_id
            assert command("once " + once_id)["error"] == "not-pending"
            print("PASS approvals CLI, frozen input, separate sessions, denial and single-use permit", flush=True)

            source = root / "workspace/review.txt"
            source.write_text("before\n")
            os.chown(source, 3, 3)
            delta = "@@ -1 +1 @@\n-before\n+" + "b" * 6200 + "\n"
            pre = call(user, type="file", operation=dict(action="patch", path="review.txt",
                       ifMatch=hashlib.sha256(source.read_bytes()).hexdigest()),
                       data=base64.b64encode(delta.encode()).decode())["pending"]
            gate = command("show " + pre)["result"]
            assert gate["readGate"] and not any(k in gate for k in ("before", "after", "change", "diff"))
            assert command("once " + pre)["result"]["choice"] == "once"
            edit = receive(user)["pending"]
            assert edit != pre and command("once " + pre)["error"] == "not-pending"
            assert command("once " + edit)["error"] == "incomplete-review"
            text = command("show " + edit)["result"]["diff"]
            assert command("once " + edit)["error"] == "incomplete-review"
            full = text["text"]
            for page in range(2, text["pages"]+1):
                full += command("show " + edit + " " + str(page))["result"]["diff"]["text"]
            assert full == delta
            assert command("once " + edit)["result"]["choice"] == "once"
            assert receive(user)["result"]["requestId"] == edit and source.read_text() == "b" * 6200 + "\n"
            print("PASS separate read and patch prompts, all approval pages required, original UID roles", flush=True)

            def approve(data, who=user):
                event = call(who, **data)
                assert "pending" in event, event
                rid = event["pending"]
                info = command("show " + rid)["result"]
                assert info["command"]["isolated"] and info["network"] is False
                assert command("session " + rid)["error"] == "invalid-choice"
                assert command("once " + rid)["result"]["choice"] == "once"
                assert receive(who) == {"running": rid}
                return info

            def execute(script):
                return dict(type="command", operation=dict(action="exec", program="dash", args=["-c", script]))

            cat = execute("test ! -e only-manager && cat > artifact && cat artifact; echo stderr >&2")
            cat["operation"]["input"] = "snapshot"
            cat["data"] = base64.b64encode(b"frozen command input").decode()
            approval = approve(cat)
            assert approval["stdin"]["text"] == "frozen command input"
            event = receive(user)
            assert "pending" in event, event
            target = root / "workspace/artifact"
            assert not target.exists()
            output = command("show " + event["pending"])["result"]
            assert output["target"] == str(target) and output["after"]["text"] == "frozen command input"
            command("once " + event["pending"])
            result = receive(user)["result"]["info"]
            assert result["exitCode"] == 0 and len(result["writes"]) == 1
            assert base64.b64decode(result["stdout"]) == target.read_bytes() == b"frozen command input"
            assert base64.b64decode(result["stderr"]) == b"stderr\n"
            assert target.stat().st_uid == 3
            live = call(user, type="binding")["result"]
            assert live["runtime"]["pinnedTasks"]
            pin = {key: live[key] for key in ("deviceId", "workspace", "generation", "revision", "policyDigest")}
            task = dict(type="command", operation=dict(action="run", task="check"))
            stale = dict(pin, generation=pin["generation"] + 1)
            assert call(user, **task, ifBound=stale)["error"] == "stale-selection"
            approve(dict(task, ifBound=pin))
            assert base64.b64decode(receive(user)["result"]["info"]["stdout"]) == b"worker sample"
            assert not (root / "workspace/discarded").exists()
            approve(execute("echo changed > blocked"))
            rejected = receive(user)
            assert rejected["error"] == "explicit-deny", rejected
            assert not (root / "workspace/blocked").exists()
            approve(execute("echo changed > artifact"))
            pending_write = receive(user)["pending"]
            target.write_text("raced")
            command("once " + pending_write)
            assert receive(user)["result"]["info"]["writes"][0]["error"] == "conflict"
            assert target.read_text() == "raced"
            print("PASS command approval, frozen stdin, fixed task, versioned writeback, deny and conflict", flush=True)

            import time
            active = connect(4, "request")
            running = approve(execute("sleep 30"), active)["requestId"]
            time.sleep(.3)
            send(active, dict(type="cancel", requestId=running))
            assert not active.stdout.readline()
            for _ in range(100):
                status = call(user, type="status", requestId=running)["result"]
                if status["state"] != "running":
                    break
                time.sleep(.05)
            assert status["state"] == "cancelled", status
            approve(execute("exit 17"))
            failed = receive(user)["result"]
            assert failed["info"]["exitCode"] == 17
            assert call(user, type="status", requestId=failed["requestId"])["result"]["exitCode"] == 17
            print("PASS command cancellation across SSH and nonzero exit receipt", flush=True)
            def cli(*args, stdin="", permitted=True):
                child = sp.Popen([NODE, HERE.parent.parent / "bin/runporter.ts", *args],
                                 cwd="/", user=4, group=4, extra_groups=[], umask=0o077,
                                 env={"LANG": "C.UTF-8", "PATH": "/usr/bin:/bin",
                                      "RUNPORTER_SERVICE_UID": "1",
                                      "RUNPORTER_SOCKET": str(root / "service/request.sock")},
                                 stdin=sp.PIPE, stdout=sp.PIPE, stderr=sp.PIPE, text=True)
                children.append(child)
                child.stdin.write(stdin)
                child.stdin.close()
                if permitted:
                    event = json.loads(child.stderr.readline())
                    rid = event["pending"]
                    assert command("once " + rid)["result"]["choice"] == "once"
                    assert json.loads(child.stderr.readline())["running"] == rid
                assert child.wait(timeout=8) == (0 if permitted else 2), child.stderr.read()
                return child.stdout.read()

            assert cli("exec", "other", "demo", "--", "uname", "-s", permitted=False) == ""
            assert cli("exec", "vm-test", "demo", "--stdin", "--", "cat", stdin="hello!") == "hello!"
            assert cli("run", "vm-test", "demo", "check") == "worker sample"
            print("PASS command CLI, alias binding, piped input and named task", flush=True)
            cancelled = call(other, **write("unused", "cancelled"))["pending"]
            send(other, dict(type="cancel", requestId=cancelled))
            assert not other.stdout.readline()
            assert command("list") == {"result": []}
            # Revoke with both a pending change and a running tree. Neither
            # request may run in a new generation or outlive its worker.
            detached = connect(4, "request")
            killed = approve(execute("sleep 30 & wait"), detached)
            time.sleep(.25)
            last = call(user, **write("unused", "revoked"))["pending"]
            assert call(admin, type="revoke")["result"] == {"revoked": True}
            assert receive(user)["error"] == "cancelled"
            assert command("once " + last)["error"] == "not-pending"
            assert not (root / "workspace/unused").exists()
            assert receive(detached)["error"] in ("cancelled", "unknown")
            assert device.wait(timeout=8) == 0
            owner.stdin.write("quit\n")
            owner.stdin.flush()
            assert owner.wait(timeout=5) == 0
            send(service, "close")
            assert service.wait(timeout=8) == 0
            assert not list((root / "service").glob("*.sock"))
            ledger = root / "service/audit/files.sqlite"
            with sqlite3.connect(ledger) as db:
                row = db.execute("SELECT state,audit FROM requests WHERE id=?", (pending,)).fetchone()
                audit = json.loads(row[1])
                assert row[0] == "completed" and audit["decision"] == "session"
                assert audit["callerUid"] == 4 and audit["approverUid"] == 5 and audit["executorUid"] == 3
            with sqlite3.connect(root / "device/state/files.sqlite") as db:
                row = db.execute("SELECT state FROM requests WHERE id=?", (killed["requestId"],)).fetchone()
                assert row[0] == "cancelled", row
            for secret in (b"first frozen input", b"frozen command input", b"echo changed", b"worker sample"):
                assert secret not in ledger.read_bytes()
            print("PASS caller cancellation, admin revocation, redacted audit and socket teardown", flush=True)
        finally:
            for child in reversed(children):
                stop(child)


if __name__ == "__main__":
    for name in ("uid", "gid"):
        mapping = Path("/proc/self/" + name + "_map").read_text().split()
        if len(mapping) != 3 or mapping[0] != "0" or int(mapping[1]) < 65536 or int(mapping[2]) != 16:
            raise SystemExit("requires a private 16-ID subordinate range")
    if NODE == "client":
        client(sys.argv[2])
    else:
        executor_test()
        mounts_test()
        for mode in ("workspace", "off", "bypass"):
            with fixture("workspace" if mode == "bypass" else mode) as root:
                broker = launch(2, NODE, HERE / "modes.ts", root, mode)
                try:
                    assert broker.wait(timeout=30) == 0
                finally:
                    stop(broker)
        print("PASS explicit off boundary, fixed auto task, bypass workspace, no downgrade", flush=True)
        tunnel_test()
