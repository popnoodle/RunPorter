"""Linux side of darwin-bridge.py --host, using the installed service CLI.

Start with a private user namespace, *not* as host root. Map ID 16 to the
external MCP caller, and IDs 0..15 to an otherwise unused subordinate range.
Keep the host's loopback available to the SSH local forward.
"""
from contextlib import closing
import json
import os
from pathlib import Path
import re
import select
import sqlite3
import subprocess as sp
import sys
import tempfile


def namespace(kind):
    rows = [list(map(int, line.split())) for line in
            Path(f"/proc/self/{kind}_map").read_text().splitlines()]
    if not (len(rows) == 2 and rows[0][0] == 0 and rows[0][1] >= 65536 and rows[0][2] == 16
            and rows[1][0] == 16 and rows[1][1] > 0 and rows[1][2] == 1):
        raise SystemExit("requires a subordinate ID range and a separate caller")
    return rows[0][1] + 1


def receive(stream, seconds=45):
    if select.select([stream], [], [], seconds)[0]:
        line = stream.readline(16384)
        if line.endswith(b"\n"):
            return json.loads(line)
    raise RuntimeError("missing test message")


def check(home, report):
    with closing(sqlite3.connect((home / "devices.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        assert db.execute("SELECT enabled,tokenHash IS NULL FROM devices").fetchall() == [(0, 1)]
    if report is None:
        return
    with closing(sqlite3.connect((home / "history/files.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        rows = db.execute("SELECT id,action,path,state,reason,audit FROM requests").fetchall()
    if "patch" in report:
        expected = {
            report["read"]: ("read", "main.c", "completed", None),
            report["patch"]: ("apply_patch", "main.c", "completed", None),
            report["unpinned"]: ("run", ".", "failed", "draft-revision-required"),
            report["stale"]: ("run", ".", "failed", "conflict"),
            report["failed"]: ("run", ".", "failed", "exit"),
            report["log"]: ("task-log", ".", "completed", None),
            report["fix"]: ("apply_patch", "main.c", "completed", None),
            report["run"]: ("run", ".", "completed", None),
            report["denied"]: ("read", None, "denied", "explicit-deny"),
            report["blocked"]: ("apply_patch", None, "denied", "patch-disabled"),
            report["buildFile"]: ("apply_patch", None, "denied", "protected-build-input"),
            report["taskFile"]: ("apply_patch", None, "denied", "protected-build-input"),
            report["gitFile"]: ("apply_patch", None, "denied", "patch-disabled"),
            report["linkFile"]: ("apply_patch", "alias.c", "failed", "unsafe-type"),
        }
        assert len(expected) == len(rows) == 14
        audits = {rid: json.loads(raw) for rid, _, _, _, _, raw in rows}
        first, last = [audits[report[key]]["draftRevision"] for key in ("patch", "fix")]
        assert first != last
        assert audits[report["failed"]]["manifest"] == audits[report["log"]]["manifest"]
        assert audits[report["failed"]]["manifest"] != audits[report["run"]]["manifest"]
        for rid, action, path, state, reason, raw in rows:
            assert expected.pop(rid) == (action, path, state, reason)
            audit = json.loads(raw)
            assert audit["callerUid"] == 16 and audit["sandbox"] == "workspace"
            if action in ("run", "task-log"):
                assert audit["task"] == "check" and audit["isolated"] and audit["network"] == "none"
                if rid in (report["unpinned"], report["stale"]):
                    assert "exitCode" not in audit
                    continue
                assert audit["exitCode"] == (0 if rid == report["run"] else 1)
                assert audit["draftRevision"] == (last if rid == report["run"] else first)
                assert re.fullmatch("[a-f0-9]{64}", audit["manifest"])
            if action == "apply_patch" and state == "completed":
                assert all(re.fullmatch("[a-f0-9]{64}", audit[k]) for k in ("baseVersion", "patchSha256", "resultSha256"))
            if action == "task-log":
                assert audit["logId"] == report["failed"]
        return
    assert len(rows) == 3
    expected = {report["read"]: ("read", "proof.txt", "completed", None),
                report["run"]: ("run", ".", "completed", None),
                report["denied"]: ("read", None, "denied", "explicit-deny")}
    for rid, action, path, state, reason, raw in rows:
        assert expected.pop(rid) == (action, path, state, reason)
        audit = json.loads(raw)
        assert audit["callerUid"] == 16 and audit["sandbox"] == "workspace"
        if action == "run":
            assert audit["task"] == "check" and audit["exitCode"] == 0
            assert audit["isolated"] and audit["network"] == "none"


def serve(node, install):
    if (os.getuid(), os.getgid()) != (1, 1) or os.isatty(0) or os.isatty(1) or not __debug__:
        raise SystemExit("requires unprivileged service identity and private pipes")
    service_uid = namespace("uid")
    namespace("gid")
    os.umask(0o077)
    cli = [node, str(Path(install) / "bin/runporter")]
    with tempfile.TemporaryDirectory(dir="/tmp", prefix="rp-cli-") as directory:
        access = Path(directory)
        access.chmod(0o711)
        home = access / "state"
        home.mkdir(mode=0o700)
        env = {"RUNPORTER_HOME": str(home), "PATH": "/usr/bin:/bin", "LANG": "C.UTF-8"}
        cert, key = str(home / "cert.pem"), str(home / "key.pem")
        sp.run(["/usr/bin/openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt",
                "ec_paramgen_curve:P-256", "-nodes", "-days", "1", "-subj", "/CN=localhost",
                "-keyout", key, "-out", cert], env=env, check=True, stderr=sp.DEVNULL)
        ticket = sp.check_output([*cli, "enroll", "test-mac"], env=env, stdin=sp.DEVNULL)
        sys.stdout.buffer.write(ticket)
        sys.stdout.flush()
        policy = receive(sys.stdin.buffer)
        assert policy["grant"]["deviceId"] == json.loads(ticket)["deviceId"]
        assert policy["grant"]["sandbox"] == "workspace" and policy["grant"]["onAsk"] == "deny"
        assert re.fullmatch(r"/private/tmp/rp-darwin-[a-zA-Z0-9]+/demo", policy["roots"]["workspace"])
        assert not policy["commands"]["exec"] and list(policy["commands"]["tasks"]) == ["check"]
        config = dict(policy=policy, access=dict(directory=directory, callerUid=16, adminUid=6),
                      tls=dict(cert=cert, key=key))
        (home / "server.json").write_text(json.dumps(config))
        with sp.Popen([*cli, "serve"], env=env, stdin=sp.DEVNULL, stdout=sp.PIPE) as server:
            try:
                ready = receive(server.stdout)
                assert ready["phase"] == "listening"
                print(json.dumps(dict(url=ready["url"], fingerprint=ready["fingerprint"],
                                      socket=str(access / "request.sock"), uid=service_uid)), flush=True)
                report = receive(sys.stdin.buffer, 1900)
            finally:
                server.terminate()
                try:
                    server.wait(timeout=8)
                except sp.TimeoutExpired:
                    server.kill()
        assert server.returncode == 0 and not list(access.glob("*.sock"))
        check(home, report)


if __name__ == "__main__":
    serve(*sys.argv[1:])
