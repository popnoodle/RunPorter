"""Exercise the installed stdio adapter as a simulated model host. No model calls."""
import json
import os
import re
import select
import subprocess
import sys


def exercise(node, install, uid, path, proof=None, *, report=False, mac=False, build=False):
    env = {"PATH": "/usr/bin:/bin", "RUNPORTER_SERVICE_UID": str(uid), "RUNPORTER_SOCKET": path,
           "RUNPORTER_FIXTURE_SECRET": "not-for-the-device"}
    proc = subprocess.Popen([node, install + "/bin/runporter", "mcp", "--task", "check"] +
                            (["--allow-patch"] if build else []),
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE, env=env, cwd="/")
    seq = 0

    def request(method, params, notice=False):
        nonlocal seq
        seq += 1
        frame = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notice:
            frame["id"] = seq
        proc.stdin.write(json.dumps(frame).encode() + b"\n")
        proc.stdin.flush()
        if not notice:
            assert select.select([proc.stdout], [], [], 15)[0]
            line = proc.stdout.readline()
            assert len(line) <= 65536
            assert b"not-for-the-device" not in line
            reply = json.loads(line)
            assert reply["id"] == seq
            return reply

    def tool(name, args, error=False):
        result = request("tools/call", {"name": "runporter_" + name, "arguments": args})["result"]
        assert result["isError"] == error
        return json.loads(result["content"][0]["text"])

    try:
        info = request("initialize", {"protocolVersion": "2025-11-25", "capabilities": {},
                                     "clientInfo": {"name": "host-test", "version": "1"}})["result"]
        assert info["serverInfo"]["name"] == "runporter"
        request("notifications/initialized", {}, True)
        catalog = request("tools/list", {})["result"]["tools"]
        names = {"devices", "read", "list", "stat", "search", "batch_read", "run", "task_log"}
        if build:
            names.add("apply_patch")
        assert {t["name"] for t in catalog} == {"runporter_" + name for name in names}
        device, = tool("devices", {})["devices"]
        assert device["alias"] == ("test-mac" if mac else "test-linux") and device["phase"] == "verified"
        target = {"device": device["alias"], "workspace": device["workspace"]}
        if build:
            source = dict(target, path="main.c")
            read = tool("read", source)
            before = read["text"].splitlines()[0]
            old = "#define ANSWER (40 + LEGACY_BONUS)"
            def change(version, original, replacement):
                return dict(source, version=version,
                            diff=f"@@ -1 +1 @@\n-{original}\n+{replacement}\n")
            first = tool("apply_patch", change(read["version"], before, old))
            assert first["info"]["isolated"]
            task = dict(target, task="check", tail=1)
            unpinned = tool("run", task, True)
            assert unpinned["error"] == "draft-revision-required"
            pinned = dict(task, draftRevision=first["info"]["draftRevision"])
            failed = tool("run", pinned, True)
            assert failed["draftRevision"] == pinned["draftRevision"]
            assert "exitCode" in failed, failed.get("error")
            assert failed["exitCode"] == 1 and failed["truncated"] and not failed["writes"], failed
            assert "BUILD_BONUS" not in failed["stderr"]
            log = tool("task_log", dict(task, logId=failed["logId"], filter="error:", tail=5))
            assert not log["writes"] and log["logId"] == failed["requestId"]
            name = re.search(r"BUILD_BONUS_[0-9a-f]{8}", log["stderr"])[0]
            fix = tool("apply_patch", change(first["info"]["version"], old, old.replace("LEGACY_BONUS", name)))
            stale = tool("run", pinned, True)
            assert stale["error"] == "conflict"
            run = tool("run", dict(task, draftRevision=fix["info"]["draftRevision"]))
            assert failed["manifest"] == log["manifest"] != run["manifest"]
            assert run["draftRevision"] == fix["info"]["draftRevision"]
            assert run["exitCode"] == 0 and not run["writes"]
            denied = tool("read", dict(target, path="private/file"), True)
            blocked = tool("apply_patch", dict(change(read["version"], before, old), path="proof.txt"), True)
            assert denied["error"] == "explicit-deny" and blocked["error"] == "patch-disabled"
            records = dict(read=read, patch=first, failed=failed, log=log, fix=fix, run=run,
                           denied=denied, blocked=blocked, unpinned=unpinned, stale=stale)
            for key, name, reason in (("buildFile", "Makefile", "patch-disabled"),
                                      ("taskFile", "compiler.rules", "patch-disabled"),
                                      ("gitFile", ".git", "patch-disabled"),
                                      ("linkFile", "alias.c", "unsafe-type")):
                records[key] = tool("apply_patch", dict(change(read["version"], before, old), path=name), True)
                assert records[key]["error"] == reason
            print(json.dumps(dict(proof=run["stdout"].strip(),
                                  **{k: v["requestId"] for k, v in records.items()})), flush=True)
            return
        if not report:
            assert "proof.txt" in tool("list", dict(target, path="."))["info"]["entries"]
        read = tool("read", dict(target, path="proof.txt"))
        sample = read["text"]
        if proof is not None:
            assert sample.strip() == proof
        denied = tool("read", dict(target, path="private/file"), True)
        assert denied["error"] == "explicit-deny"
        task = tool("run", dict(target, task="check"))
        prefix = "Darwin\noffline\n" if mac else "Linux\n"
        assert task["exitCode"] == 0 and task["stdout"] == prefix + sample
        assert not task["stderr"] and task["writes"] == []
        if not report:
            page = tool("read", dict(target, path="large.txt", offset=80000, limit=1))
            assert page["text"] == "MATCH\n" and page["nextOffset"] == 80001
            more = tool("read", dict(target, path="large.txt", offset=page["nextOffset"],
                                      version=page["version"]))
            assert more["text"] == "end\n"
            found = tool("search", dict(target, path="large.txt", query="MATCH", context=1))
            assert found["info"]["blocks"][0]["lines"] == ["0123456789abcdef", "MATCH", "end"]
            batch = tool("batch_read", dict(target, paths=["proof.txt", "large.txt"], limit=1))
            assert batch["info"]["files"][0]["window"]["text"] == sample
            log = tool("task_log", dict(target, task="check", logId=task["logId"], tail=1))
            assert log["stdout"] == sample and not log["writes"]
        wrong = request("tools/call", {"name": "runporter_run", "arguments": dict(target, task="other")})
        assert wrong["error"]["code"] == -32602
        if report:
            print(json.dumps(dict(proof=sample.strip(), read=read["requestId"],
                                  denied=denied["requestId"], run=task["requestId"])), flush=True)
        else:
            print("PASS stdio MCP binding, independent file/task proof, explicit denial, fixed task only", flush=True)
    finally:
        proc.stdin.close()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


if __name__ == "__main__":
    if sys.argv[5:] == ["--build-report"]:
        exercise(*sys.argv[1:5], report=True, mac=True, build=True)
    elif sys.argv[5:] in (["--report"], ["--mac-report"]):
        exercise(*sys.argv[1:5], report=True, mac=sys.argv[5] == "--mac-report")
    else:
        exercise(*sys.argv[1:])
