"""Exercise the installed stdio adapter as a simulated model host. No model calls."""
import json
import os
import select
import subprocess
import sys


def exercise(node, install, uid, path, proof=None, *, report=False, mac=False):
    env = {"PATH": "/usr/bin:/bin", "RUNPORTER_SERVICE_UID": str(uid), "RUNPORTER_SOCKET": path,
           "RUNPORTER_FIXTURE_SECRET": "not-for-the-device"}
    proc = subprocess.Popen([node, install + "/bin/runporter", "mcp", "--task", "check"],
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
        assert {t["name"] for t in catalog} == {
            "runporter_" + name for name in ("devices", "read", "list", "stat", "search", "run")}
        device, = tool("devices", {})["devices"]
        assert device["alias"] == ("test-mac" if mac else "test-linux") and device["phase"] == "verified"
        target = {"device": device["alias"], "workspace": device["workspace"]}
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
    if sys.argv[5:] in (["--report"], ["--mac-report"]):
        exercise(*sys.argv[1:5], report=True, mac=sys.argv[5] == "--mac-report")
    else:
        exercise(*sys.argv[1:])
