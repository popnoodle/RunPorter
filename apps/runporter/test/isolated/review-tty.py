"""Exercise only the synthetic checkouts of the local owner CLI regression."""
import json
import os
from pathlib import Path
import pty
import re
import select
import subprocess
import sys

node, cli, mode, digest, revision, directory = sys.argv[1:]
target = Path(directory)
assert target.name in ("review-copy", "review-linked") and target.parent.name.startswith(("rp-test-", "rp-darwin-"))
assert target.parent / "owner" == Path(os.environ["RUNPORTER_HOME"])
assert mode in ("accept", "cancel", "edit", "reject", "switch", "advance")
assert re.fullmatch("[a-f0-9]{64}", digest)
master, slave = pty.openpty()
with subprocess.Popen([node, cli, "draft-apply", "demo", "main.c", "--draft-revision", revision,
                       "--target", directory], stdin=slave, stderr=slave, stdout=subprocess.PIPE) as p:
    os.close(slave)
    try:
        trace, prompted = b"", False
        while True:
            assert select.select([master], [], [], 20)[0], "review did not complete"
            try:
                part = os.read(master, 4096)
            except OSError:
                break
            if not part:
                break
            trace += part
            assert len(trace) < 100000
            if trace.endswith(b"next " + "继续审阅，其他输入取消 > ".encode()):
                os.write(master, b"next\n")
            match = re.search(rb"apply ([a-f0-9]{10}) > $", trace)
            if match:
                assert mode != "reject"
                prompted = True
                assert b"--- a/main.c" in trace and b"+++ b/main.c" in trace
                assert digest.encode() in trace and revision.encode() in trace
                git = ["/usr/bin/git", "-C", directory]
                commit = subprocess.check_output([*git, "rev-parse", "HEAD"]).strip()
                branch = subprocess.check_output([*git, "branch", "--show-current"]).decode().strip()
                assert b'"commit":"' + commit + b'"' in trace
                assert b'"branch":' + json.dumps(branch or None).encode() in trace
                if mode == "edit":
                    (target / "main.c").write_bytes(b"local update\n")
                elif mode == "switch":
                    subprocess.run([*git, "switch", "-qc", "review/other"], check=True)
                elif mode == "advance":
                    subprocess.run([*git, "-c", "user.name=fixture", "-c",
                                    "user.email=test@example.invalid", "commit",
                                    "--allow-empty", "-qm", "advance"], check=True)
                os.write(master, b"cancel\n" if mode == "cancel" else b"apply " + match[1] + b"\n")
        assert (p.wait(timeout=5) == 0) == (mode == "accept"), trace[-300:]
        assert prompted == (mode != "reject"), trace[-250:]
        if mode in ("reject", "edit", "switch", "advance"):
            assert b"target-conflict" in trace, trace[-250:]
        elif mode == "cancel":
            assert b"cancelled" in trace, trace[-250:]
        else:
            assert digest.encode() in p.stdout.read()
    finally:
        os.close(master)
        if p.poll() is None:
            p.kill()
