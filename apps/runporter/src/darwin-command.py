"""Disposable macOS job, run by the single-threaded POSIX file account."""
import base64
from contextlib import closing
import ctypes as c
import errno
import os
import resource
import runpy
import select
import signal
import socket
import tempfile
import time

common = runpy.run_path(os.path.join(os.path.dirname(__file__), "posix-command.py"))
Refusal, require = common["Refusal"], common["require"]
LIBC = c.CDLL(None, use_errno=True)
# No caller-supplied strings become profile source. The dyld bootstrap rules
# come from the same read-only OS installation as the executable.
BASE = b"""
(version 1)
(deny default (with no-log))
(import "dyld-support.sb")
(allow process-fork)
(allow sysctl-read (sysctl-name-prefix "hw.")
  (sysctl-name "kern.ostype" "kern.osrelease" "kern.version" "kern.hostname"
               "kern.argmax" "kern.osversion" "kern.maxproc" "kern.maxfilesperproc"))
(deny syscall-unix
  (syscall-number SYS_setsid SYS_setpgid SYS_posix_spawn SYS_setrlimit SYS_kill SYS_ptrace))
"""
ISOLATED = b"""
(allow process-exec (subpath "/bin") (subpath "/usr/bin"))
(allow file-read* file-map-executable
  (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/lib")
  (subpath "/System/Library") (subpath "/usr/share/locale") (literal "/private/var/select/sh")
  (literal "/dev/null") (literal "/dev/urandom"))
(allow file-read-metadata (literal "/usr") (literal "/private")
  (literal "/private/tmp") (literal (param "BASE")))
(allow file-write-data (literal "/dev/null"))
(allow file-read* file-write-create file-write-data file-write-unlink file-write-mode
  (subpath (param "WORK")) (subpath (param "TEMP")))
(deny network* mach-lookup)
(deny syscall-unix (syscall-number SYS_socket SYS_connect SYS_connectx SYS_sendto))
"""
OFF = b"""
(allow file-read* file-write* file-map-executable process-exec network*)
"""


# Owner opt-in only. Never source a login profile, inherit signing identities,
# or trust DEVELOPER_DIR / PATH from the invoking client.
XCODE = "/Applications/Xcode.app/Contents/Developer"
CLT = "/Library/Developer/CommandLineTools"
DEVELOPER = b"""
(allow file-read* file-map-executable (subpath (param "DEVELOPER")))
(allow process-exec (subpath (param "TOOLS")))
"""


def toolchain(job, temp):
    require(job["isolated"] and job["outputs"] is not None)
    if job["toolchain"] == "xcode":
        root = XCODE
        tools = root + "/Toolchains/XcodeDefault.xctoolchain/usr/bin"
        sdk = root + "/Platforms/MacOSX.platform/Developer/SDKs/MacOSX.sdk"
    else:
        require(job["toolchain"] == "command-line-tools")
        root = CLT
        tools = root + "/usr/bin"
        sdk = root + "/SDKs/MacOSX.sdk"
    for path in (tools + "/clang", os.path.realpath(sdk)):
        require(path.startswith(root + "/") and os.path.realpath(path) == path)
        while path not in ("/Applications", "/Library"):
            st = os.lstat(path)
            require(st.st_uid == 0 and not st.st_mode & 0o022)
            path = os.path.dirname(path)
    return {"DEVELOPER_DIR": root, "SDKROOT": os.path.realpath(sdk), "CC": tools + "/clang",
            "CXX": tools + "/clang++", "LD": tools + "/ld",
            "CLANG_MODULE_CACHE_PATH": temp + "/modules", "PATH": tools + ":/usr/bin:/bin"}


def confine(library, isolated, base, developer=None):
    profile = BASE + (ISOLATED if isolated else OFF)
    values = [b"BASE", os.fsencode(base), b"WORK", os.fsencode(base + "/work"),
              b"TEMP", os.fsencode(base + "/tmp")]
    if developer:
        profile += DEVELOPER
        values.extend([b"DEVELOPER", os.fsencode(developer["DEVELOPER_DIR"]),
                       b"TOOLS", os.fsencode(os.path.dirname(developer["CC"]))])
    params = (c.c_char_p * (len(values) + 1))(*values, None)
    error = c.c_char_p()
    initialize = library.sandbox_init_with_parameters
    initialize.argtypes = (c.c_char_p, c.c_uint64, c.POINTER(c.c_char_p), c.POINTER(c.c_char_p))
    require(initialize(profile, 0, params, c.byref(error)) == 0)


def denied(call):
    try:
        call()
    except OSError as error:
        require(error.errno in (errno.EPERM, errno.EACCES))
    else:
        raise Refusal("missing-isolation")


def probe(isolated, base):
    # A session leader would fail setsid even without a sandbox. Exercise all
    # three paths from a child that would otherwise be able to leave the group.
    child = os.fork()
    if not child:
        try:
            denied(os.setsid)
            denied(lambda: os.setpgid(0, 0))
            denied(lambda: os.posix_spawn("/usr/bin/true", ["true"], {}, setpgroup=0))
            if isolated:
                denied(lambda: os.open(base + "/guard", os.O_RDONLY))
                denied(lambda: os.open(base + "/guard", os.O_WRONLY))
                for family in (socket.AF_INET, socket.AF_INET6, socket.AF_UNIX):
                    for kind in (socket.SOCK_STREAM, socket.SOCK_DGRAM):
                        denied(lambda: socket.socket(family, kind))
                with open(base + "/tmp/check", "xb") as check:
                    check.write(b"ok")
                os.unlink(base + "/tmp/check")
            os._exit(0)
        except BaseException:
            os._exit(1)
    require(os.waitpid(child, 0)[1] == 0)


def processes(kind, identifier, capacity):
    # <sys/proc_info.h> PROC_PGRP_ONLY = 2, PROC_UID_ONLY = 4.
    pids = (c.c_int * capacity)()
    size = LIBC.proc_listpids(kind, identifier, pids, c.sizeof(pids))
    require(0 <= size < c.sizeof(pids) and size % 4 == 0, "process-limit")
    return pids[:size // 4]


def resident(pid):
    # PROC_PIDTASKINFO, pti_resident_size. RLIMIT_RSS alone is advisory.
    info = (c.c_uint64 * 12)()
    size = LIBC.proc_pidinfo(pid, 4, c.c_uint64(0), info, c.sizeof(info))
    if size == 0 and c.get_errno() == errno.ESRCH:
        return 0
    require(size == c.sizeof(info))
    return info[1]


def launch(job, program, cwd, status, library, base, nproc):
    temp = base + "/tmp"
    if job["isolated"]:
        os.chdir(base + "/work/" + job["cwd"])
    else:
        os.fchdir(cwd)
    os.close(cwd)
    require(os.path.samestat(os.fstat(program), os.lstat(job["program"])), "conflict")
    os.close(program)
    for key, limit in [(resource.RLIMIT_CPU, job["timeoutSeconds"] + 1),
                       (resource.RLIMIT_NPROC, nproc), (resource.RLIMIT_NOFILE, 128),
                       (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 4 << 20)]:
        resource.setrlimit(key, (limit, limit))
    for sig in (signal.SIGPIPE, signal.SIGXFSZ):
        signal.signal(sig, signal.SIG_DFL)
    env = {"PATH": "/usr/bin:/bin", "LANG": "en_US.UTF-8", "HOME": temp, "TMPDIR": temp}
    developer = toolchain(job, temp) if job.get("toolchain") else None
    if developer:
        env.update(developer)
    confine(library, job["isolated"], base, developer)
    # The reviewed probe and the final process are different sandbox instances.
    # Require enforcement in this specific instance before either execve.
    probe(job["isolated"], base)
    os.write(status, b"ready")
    if job["probe"]:
        os.execve("/usr/bin/true", ["true"], env)
    os.execve(job["program"], [job["program"], *job["args"]], env)


def teardown(pid):
    # Keep the leader unreaped until after the group kill: its ID cannot be
    # recycled, even on immediate exit with detached stdout/stderr.
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        os.killpg(pid, signal.SIGKILL)
    except (ProcessLookupError, PermissionError):
        # Darwin returns EPERM when only a zombie is left in the group.
        # Do not accept this as success without checking the group below.
        pass
    code = os.waitstatus_to_exitcode(os.waitpid(pid, 0)[1])
    deadline = time.monotonic() + 2
    while processes(2, pid, 64):
        require(time.monotonic() < deadline, "cleanup")
        time.sleep(.01)
    return code


def monitor(job, pid, cancel, gate, pipes):
    buffers = {r: bytearray() for r, _ in pipes}
    capture = common["Capture"](job, pipes)
    opened = list(buffers)

    def consume(fd):
        data = os.read(fd, 65536)
        if not data:
            opened.remove(fd)
        capture.append(buffers, fd, data)

    try:
        for _, writer in pipes:
            os.close(writer)
        with closing(select.kqueue()) as queue:
            exit_event = select.kevent(pid, filter=select.KQ_FILTER_PROC,
                                       flags=select.KQ_EV_ADD, fflags=select.KQ_NOTE_EXIT)
            queue.control([exit_event], 0)
            # Do not release the payload until process observation works.
            require(select.select([pipes[2][0]], [], [], 1)[0] and os.read(pipes[2][0], 1) == b"g")
            require(resident(pid) > 0 and processes(2, pid, 64) == [pid])
            require(not select.select([cancel], [], [], 0)[0], "cancelled")
            os.write(gate, b"x")
            os.close(gate)
            deadline = time.monotonic() + job["timeoutSeconds"]
            while not queue.control(None, 1, 0):
                require(time.monotonic() < deadline, "timeout")
                members = processes(2, pid, 64)
                require(len(members) <= 32, "process-limit")
                require(sum(resident(p) for p in members) <= job["memoryMiB"] << 20, "memory-limit")
                ready = select.select([cancel, *opened], [], [], .015)[0]
                require(cancel not in ready, "cancelled")
                for fd in ready:
                    consume(fd)
    finally:
        code = teardown(pid)
    while opened:
        ready = select.select(opened, [], [], .1)[0]
        require(ready, "cleanup")
        for fd in ready:
            consume(fd)
    stdout, stderr, status = buffers.values()
    require(status == b"ready")
    if job["probe"]:
        require(code == 0)
        return True
    return {"exitCode": code, "truncated": capture.truncated, "stdout": base64.b64encode(stdout).decode(),
            "stderr": base64.b64encode(stderr).decode(), "changes": []}


def supervise(job, program, cwd, cancel):
    library = c.CDLL("/usr/lib/libsandbox.dylib")
    raw = common["input_bytes"](job)
    # RLIMIT_NPROC is per real UID. Limit additional processes as well as
    # observing the exact size of this job's private process group.
    account = processes(4, os.getuid(), 65536)
    require(os.getpid() in account)
    nproc = min(len(account) + 32, resource.getrlimit(resource.RLIMIT_NPROC)[0])
    with tempfile.TemporaryDirectory(dir="/private/tmp", prefix="rp-job-") as base:
        work = base + "/work"
        os.mkdir(work)
        os.mkdir(base + "/tmp")
        with open(base + "/guard", "xb"):
            pass
        if job["isolated"]:
            common["stage"](job["files"], work)
        stdin = common["temporary_fd"]("stdin")
        require(os.write(stdin, raw) == len(raw))
        os.lseek(stdin, 0, os.SEEK_SET)
        start, gate = os.pipe()
        pipes = [os.pipe() for _ in range(3)]
        pid = os.fork()
        if not pid:
            try:
                os.setsid()
                os.dup2(stdin, 0)
                os.dup2(pipes[0][1], 1)
                os.dup2(pipes[1][1], 2)
                status = pipes[2][1]
                common["close_except"]({0, 1, 2, status, program, cwd, start})
                os.write(status, b"g")
                require(os.read(start, 1) == b"x")
                os.close(start)
                launch(job, program, cwd, status, library, base, nproc)
            except BaseException:
                os.write(pipes[2][1], b"failed")
                os._exit(126)
        result = monitor(job, pid, cancel, gate, pipes)
        if job["isolated"] and not job["probe"] and result["exitCode"] == 0:
            result["changes"] = common["collect"](job, work)
        return result


class Jobs(common["Jobs"]):
    def __init__(self, mode):
        super().__init__(mode, supervise)
