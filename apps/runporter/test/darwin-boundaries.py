"""Exercise the supervisor with failing platform APIs and loss of its owner."""
import hashlib
import mmap
import os
import signal
import sys
import time
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import patch

assert sys.platform == "darwin" and os.getuid() != 0
os.umask(0o077)
spec = spec_from_file_location("command", Path(__file__).parent.parent / "src/darwin-command.py")
command = module_from_spec(spec)
spec.loader.exec_module(command)
root = Path(sys.argv[1])
program = os.open("/bin/sh", os.O_RDONLY)
cwd = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
job = dict(program="/bin/sh", args=["-c", "echo started"], cwd=".", files=[], outputs=None,
           memoryMiB=128, timeoutSeconds=4, isolated=True, input="",
           sha256=hashlib.sha256(b"").hexdigest())
jobs = command.Jobs("workspace")


def run(probe, failure=None):
    token = jobs.start({**job, "probe": probe}, program, cwd)
    try:
        while (result := jobs.poll(token)) is None:
            time.sleep(.01)
        assert failure is None
        return result
    except command.Refusal as error:
        assert str(error) == failure, error
    finally:
        jobs.close()


assert run(True) is True
# A shared counter survives fork and descriptor cleanup, without any disk access.
starts = mmap.mmap(-1, 1)
original = os.execve


def observe(path, argv, env):
    if path == job["program"]:
        starts[0] += 1
    original(path, argv, env)


with patch.object(os, "execve", observe):
    for broken in [
        patch.object(command, "ISOLATED", b"(invalid-rule)"),
        patch.object(command, "confine", lambda *args: None),
        patch.object(command.socket, "socket", lambda *args: object()),
        patch.object(command, "resident", lambda pid: 0),
    ]:
        with broken:
            for probe in (True, False):
                run(probe, "missing-isolation")
    assert starts[0] == 0
    assert run(False)["exitCode"] == 0
    assert starts[0] == 1
starts.close()

# A hard exit of the file worker must be visible to the supervisor through EOF,
# even if no cancellation frame or further polling can arrive.
marker = root / "running"
worker = os.fork()
if not worker:
    control = command.Jobs("off")
    control.start({**job, "probe": False, "isolated": False,
                   "args": ["-c", "sleep 12 & echo $! > running; wait"]}, program, cwd)
    time.sleep(5)
    os._exit(1)
try:
    for _ in range(200):
        if marker.exists() and marker.stat().st_size:
            break
        time.sleep(.01)
    pid = int(marker.read_text())
    assert pid > 1
    os.kill(pid, 0)
finally:
    os.kill(worker, signal.SIGKILL)
    os.waitpid(worker, 0)
for _ in range(200):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        break
    time.sleep(.01)
else:
    raise AssertionError("child outlived its owner")
