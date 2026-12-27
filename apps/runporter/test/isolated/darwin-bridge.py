"""From the Mac checkout: darwin-bridge.py SSH_ALIAS REMOTE_CHECKOUT [REMOTE_NODE]
or darwin-bridge.py --host SSH_ALIAS ABSOLUTE_LINUX_LAUNCHER.
Use --build instead of --host for the opt-in patch/compile/log/repair test.
"""
import json
import os
from pathlib import Path
import re
import select
import shlex
import socket
import subprocess
import sys
import time
from contextlib import ExitStack
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[4]
ENTRY = "apps/runporter/test/isolated/darwin.ts"


def stop(child):
    if child.stdin:
        try:
            child.stdin.close()
        except BrokenPipeError:
            pass
    if child.stdin is None:
        child.terminate()
    try:
        child.wait(timeout=5)
    except subprocess.TimeoutExpired:
        child.kill()
        child.wait()


def receive(child):
    # Credentials and request IDs stay inside anonymous pipes. Neither the
    # command line nor diagnostic messages include the service reply.
    if select.select([child.stdout], [], [], 45)[0]:
        line = child.stdout.readline(16384)
        if line.endswith(b"\n"):
            return line
    raise RuntimeError("fixture timed out or closed its private pipe")


def tunnel(stack, ssh, host, remote):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        local = listener.getsockname()[1]
    child = subprocess.Popen([*ssh, "-N", "-o", "ExitOnForwardFailure=yes",
                              "-L", f"127.0.0.1:{local}:127.0.0.1:{remote}", host],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL)
    stack.callback(stop, child)
    for _ in range(200):
        if child.poll() is not None:
            break
        with socket.socket() as client:
            if client.connect_ex(("127.0.0.1", local)) == 0:
                return local
        time.sleep(.08)
    raise RuntimeError("SSH loopback forward unavailable")


def host_check(service, device, registered, build):
    # The external process sees only the request socket, never the registration.
    if (not re.fullmatch(r"/tmp/rp-cli-[a-zA-Z0-9_-]+/request\.sock", registered["socket"])
            or not isinstance(registered["uid"], int) or registered["uid"] < 65536):
        raise RuntimeError("unexpected caller endpoint")
    print(json.dumps({k: registered[k] for k in ("socket", "uid")}), flush=True)
    report = None
    try:
        ready = select.select([sys.stdin, device.stdout, service.stdout], [], [], 1800)[0]
        if sys.stdin in ready:
            line = sys.stdin.buffer.readline(1025)
            if line.strip():
                candidate = json.loads(line)
                keys = {"read", "run", "denied"}
                if build:
                    keys.update(("patch", "failed", "log", "fix", "blocked", "unpinned", "stale"))
                    keys.update(("buildFile", "taskFile", "gitFile", "linkFile"))
                if (set(candidate) != keys | {"proof"} or
                        not re.fullmatch("[0-9a-f]{24}", candidate["proof"]) or
                        not all(re.fullmatch("[0-9a-f-]{36}", candidate[k])
                                for k in keys)):
                    raise ValueError("invalid test receipts")
                report = candidate
    finally:
        device.stdin.write(json.dumps(report).encode() + b"\n")
        if receive(device) != b"revoked\n":
            raise RuntimeError("revocation unconfirmed")
        if report:
            del report["proof"]
        service.stdin.write(json.dumps(report).encode() + b"\n")
    return report is not None


def run(host, directory, node="node", *, external=False, build=False):
    if (sys.platform != "darwin" or not os.getuid() or not os.path.isabs(directory) or
            not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9._-]*", host)):
        raise SystemExit(__doc__)
    ssh = ["ssh", "-T", "-S", "none", "-o", "BatchMode=yes", "-o", "ConnectTimeout=12",
           "-o", "StrictHostKeyChecking=yes"]
    remote = ("exec " + shlex.quote(directory) if external else
              "cd " + shlex.quote(directory) + " && exec " + shlex.join([node, ENTRY, "service"]))
    with ExitStack() as stack:
        def start(argv):
            child = subprocess.Popen(argv, cwd=ROOT, stdin=subprocess.PIPE,
                                     stdout=subprocess.PIPE, bufsize=0)
            stack.callback(stop, child)
            return child

        service = start([*ssh, host, remote])
        if external:
            device = start(["node", ENTRY.replace("darwin.ts", "darwin-host.ts")] +
                           (["--build"] if build else []))
            device.stdin.write(receive(service))
        else:
            device = start(["node", ENTRY, "device"])
        service.stdin.write(receive(device))
        registered = json.loads(receive(service))
        url = urlsplit(registered["url"])
        if url.scheme != "wss" or url.hostname != "127.0.0.1" or not url.port:
            raise RuntimeError("expected a loopback test service")
        port = tunnel(stack, ssh, host, url.port)
        registered["url"] = url._replace(netloc=f"127.0.0.1:{port}").geturl()
        if external:
            endpoint = {k: registered[k] for k in ("url", "fingerprint")}
            device.stdin.write(json.dumps(endpoint).encode() + b"\n")
            if receive(device) != b"verified\n":
                raise RuntimeError("device did not pair")
            checked = host_check(service, device, registered, build)
        else:
            device.stdin.write(json.dumps(registered).encode() + b"\n")
            service.stdin.write(receive(device))
            for _ in ("cancel", "revoke"):
                device.stdin.write(receive(service))
                for _ in ("running", "cancelled"):
                    service.stdin.write(receive(device))
        if device.wait(timeout=15) or service.wait(timeout=15):
            raise RuntimeError("cross-platform fixture failed")
    if external:
        if not checked:
            raise SystemExit("cleaned up without a host report")
        if build:
            print("PASS matching receipts, isolated patches, rejected missing/stale revisions, failed Clang, filtered log, repaired build, denied read and patch")
            print("PASS built-in and declared inputs, Git metadata and symlink refused")
            print("PASS owner diff, export, cancellation, branch/commit conflict, separate checkout apply and restore")
        else:
            print("PASS matching macOS and Linux receipts, one offline task, denied read not dispatched")
        print("PASS revoked registration, stale credential refused, SSH forward closed")
    else:
        print("PASS macOS files, device receipts and SSH tunnel")


if __name__ == "__main__":
    if len(sys.argv) not in (3, 4):
        raise SystemExit(__doc__)
    if sys.argv[1] in ("--host", "--build") and len(sys.argv) == 4:
        run(*sys.argv[2:], external=True, build=sys.argv[1] == "--build")
    else:
        run(*sys.argv[1:])
