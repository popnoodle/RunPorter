"""Run as worker UID 3 in the same disposable namespace as accounts.py."""
import base64
import hashlib
import os
from pathlib import Path
import runpy
import socket
import tempfile
import time

for kind in ("uid", "gid"):
    mapping = Path("/proc/self/" + kind + "_map").read_text().split()
    if len(mapping) != 3 or mapping[0] != "0" or int(mapping[1]) < 65536 or mapping[2] != "16":
        raise SystemExit("requires a private 16-ID subordinate range")
assert os.getuid() == os.getgid() == 3
module = runpy.run_path(str(Path(__file__).resolve().parents[2] / "src/linux-command.py"))
jobs = module["Jobs"]("off")
refusal = module["Refusal"]
runtime = os.path.realpath("/usr/bin/python3")


def run(code, isolated=True, timeout=4, cancel=False, expect=None, outputs=None, logs=False):
    cmd = os.open(runtime, os.O_RDONLY)
    cwd = os.open(".", os.O_RDONLY | os.O_DIRECTORY)
    try:
        job = dict(program=runtime, args=["-I", "-S", "-c", code], cwd=".",
                   input="QUJD", sha256=hashlib.sha256(b"ABC").hexdigest(),
                   files=[dict(path="sample", data="b2s=", executable=False)], outputs=outputs,
                   memoryMiB=192, timeoutSeconds=timeout, probe=False, isolated=isolated)
        if logs:
            job.update(diskLogs=True, logBytes=8 << 20)
        token = jobs.start(job, cmd, cwd)
        if cancel:
            time.sleep(.15)
        while (result := jobs.poll(token, cancel)) is None:
            time.sleep(.02)
        assert not expect, (result, expect)
        if logs:
            assert result["exitCode"] == 125 and result["failure"] == "output-limit"
            assert result["truncated"] and not result["changes"]
            assert base64.b64decode(result["stdout"]).endswith(b"last\n")
            log = jobs.filtered(token, "diagnostic")
            assert base64.b64decode(log["stdout"]) == b"diagnostic\n"
            archive = jobs.archives[token]
            for fd in archive.fds:
                assert os.fstat(fd).st_nlink == 0 and os.fstat(fd).st_size <= 8 << 20
            jobs.forget(token)
            assert jobs.filtered(token, "diagnostic") is None
        else:
            assert result["exitCode"] == 0, base64.b64decode(result["stderr"]).decode()
        return result
    except refusal as error:
        assert str(error) == expect, error
    finally:
        jobs.close()
        os.close(cmd)
        os.close(cwd)


with tempfile.TemporaryDirectory() as folder, socket.socket() as tcp, \
        socket.socket(type=socket.SOCK_DGRAM) as udp, socket.socket(socket.AF_UNIX) as local:
    secret = Path(folder) / "sample"
    secret.write_text("host-only")
    tcp.bind(("127.0.0.1", 0))
    tcp.listen()
    udp.bind(("127.0.0.1", 0))
    path = folder + "/control.sock"
    local.bind(path)
    local.listen()
    os.environ["RUNPORTER_TEST_SECRET"] = "fixture"
    result = run(f"""
import os, socket, sys, resource
assert os.getpid() == 1 and os.getuid() == 3
assert resource.getrlimit(resource.RLIMIT_NPROC) == (32,32)
assert 'RUNPORTER_TEST_SECRET' not in os.environ
assert not os.path.exists({str(secret)!r}) and not os.path.exists('/proc/1/environ')
assert not os.path.exists({path!r}) and not os.path.exists('/etc/passwd')
assert sys.stdin.buffer.read() == b'ABC'
assert open('sample').read() == 'ok'
open('sample','w').write('changed')
for test in [lambda: socket.create_connection({tcp.getsockname()!r},1),
             lambda: socket.socket(type=socket.SOCK_DGRAM).sendto(b'test',{udp.getsockname()!r}),
             lambda: socket.socket(type=socket.SOCK_DGRAM).sendto(b'test',('127.0.0.1',53)),
             lambda: socket.getaddrinfo('test.invalid',80),
             lambda: socket.socket(socket.AF_UNIX).connect({path!r}),
             lambda: open('/usr/bin/runporter-fixture','x'),
             lambda: os.unshare(os.CLONE_NEWNET)]:
    try: test()
    except OSError: pass
    else: raise AssertionError('unexpected access')
print('isolated')
""")
    import select
    assert not select.select([tcp, udp, local], [], [], 0)[0]
    assert base64.b64decode(result["stdout"]) == b"isolated\n"
    assert result["changes"] == [{"path": "sample", "data": "Y2hhbmdlZA=="}]
    assert secret.read_text() == "host-only"
    run(f"import socket; socket.create_connection({tcp.getsockname()!r},1)", isolated=False)
    assert select.select([tcp], [], [], 1)[0]
    print("PASS separate filesystem, empty environment, no TCP/UDP/DNS or control socket; positive TCP control")
    run("import os;os.symlink('/etc/passwd','alias')", expect="unsafe-output")
    run("import os;os.link('sample','alias')", expect="unsafe-output")
    run("import os;os.mkdir('new')", expect="output-directory")
    run("print('a'*100000)", expect="output-limit")
    run("import sys; out=sys.stdout.buffer; out.write(b'a'*((31<<20)-12)+b'\\ndiagnostic\\n'); "
        "out.write(b'b'*((1<<20)-6)+b'\\nlast\\n'+b'x'*65536)", outputs=[], logs=True, timeout=12)
    print("PASS bounded private task archive and replayable output-limit failure")
    run("import os,time\nif os.fork()==0:\n os.setsid();time.sleep(60)")
    run("import time;time.sleep(60)", timeout=1, expect="timeout")
    run("import time;time.sleep(60)", cancel=True, expect="cancelled")
    print("PASS detached child teardown, timeout, cancellation, stream cap and unsafe output rejection")
