"""One disposable Linux process tree, launched only by the file account."""
import base64
import ctypes as c
import errno
import runpy
import os
import platform
import resource
import select
import signal
import stat
import struct
import time

LIBC = c.CDLL(None, use_errno=True)
LIBC.syscall.restype = c.c_long
common = runpy.run_path(os.path.join(os.path.dirname(__file__), "posix-command.py"))
Refusal, require = common["Refusal"], common["require"]
NEW_USER, NEW_PID, NEW_MOUNT = 0x10000000, 0x20000000, 0x20000
NEW_IPC, NEW_UTS, NEW_NET = 0x08000000, 0x04000000, 0x40000000
MS_BIND, MS_PRIVATE, MS_REC, MS_REMOUNT = 4096, 1 << 18, 16384, 32
NO_SUID, NO_DEV, READ_ONLY = 2, 4, 1


def check(result):
    if result < 0:
        raise OSError(c.get_errno(), "isolation unavailable")
    return result


def write(path, text):
    with open(path, "w", encoding="ascii") as f:
        f.write(text)


def mount(source, dest, kind, flags, options=None):
    check(LIBC.mount(source, os.fsencode(dest), kind, c.c_ulong(flags), options))


def namespaces(isolated):
    # Map only the worker's own IDs, preserving a non-zero UID inside.
    uid, gid = os.getuid(), os.getgid()
    require(uid and gid)
    check(LIBC.unshare(NEW_USER))
    write("/proc/self/uid_map", f"{uid} {uid} 1")
    write("/proc/self/setgroups", "deny")
    write("/proc/self/gid_map", f"{gid} {gid} 1")
    check(LIBC.unshare(NEW_PID | NEW_MOUNT | NEW_IPC | NEW_UTS | (NEW_NET if isolated else 0)))
    mount(None, "/", None, MS_REC | MS_PRIVATE)
    if isolated:
        check(LIBC.sethostname(b"runporter", 9))


def view(files):
    # Private mount namespace. Nothing is built under a caller-provided path.
    mount(b"tmpfs", "/tmp", b"tmpfs", NO_SUID | NO_DEV, b"size=64m,nr_inodes=12288,mode=0755")
    for path in ("usr", "tmp", "work", "dev"):
        os.mkdir("/tmp/" + path)
    for path in ("bin", "lib", "lib64"):
        src = "/usr/" + path
        if path == "lib64" and not os.path.exists(src):
            continue
        require(stat.S_ISDIR(os.lstat(src).st_mode))
        dst = "/tmp" + src
        os.mkdir(dst)
        mount(os.fsencode(src), dst, None, MS_BIND)
        mount(None, dst, None, MS_BIND | MS_REMOUNT | READ_ONLY | NO_SUID | NO_DEV)
        os.symlink("usr/" + path, "/tmp/" + path)
    with open("/tmp/dev/null", "xb"):
        pass
    mount(b"/dev/null", "/tmp/dev/null", None, MS_BIND)
    common["stage"](files, "/tmp/work")


def landlock():
    # Handle all file rights through ABI 5, including REFER, TRUNCATE and IOCTL_DEV.
    require(LIBC.syscall(444, None, 0, 1) >= 5)
    handled = (1 << 16) - 1
    rules = check(LIBC.syscall(444, struct.pack("=Q", handled), 8, 0))
    try:
        for path, rights in [("/usr", 1 | 4 | 8), ("/dev/null", 2 | 4),
                             ("/work", handled), ("/tmp", handled)]:
            fd = os.open(path, os.O_PATH | os.O_NOFOLLOW)
            try:
                check(LIBC.syscall(445, rules, 1, struct.pack("=Qi", rights, fd), 0))
            finally:
                os.close(fd)
        check(LIBC.syscall(446, rules, 0))
    finally:
        os.close(rules)


def drop_capabilities():
    check(LIBC.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    for cap in range(64):
        if LIBC.prctl(23, cap, 0, 0, 0) < 0:  # PR_CAPBSET_DROP
            require(c.get_errno() == errno.EINVAL)
            break
    check(LIBC.capset(struct.pack("=II", 0x20080522, 0), bytes(24)))


def seccomp(library, offline):
    # Positive list for the native ABI. In particular no mount, ptrace, setns,
    # unshare, io_uring, credential changes, keyring operations or BPF.
    allow = 0x7fff0000
    library.seccomp_init.restype = c.c_void_p
    context = c.c_void_p(library.seccomp_init(0x50000 | errno.EPERM))
    require(context.value)
    calls = """
    read readv write writev pread64 pwrite64 preadv pwritev preadv2 pwritev2
    lseek close close_range open openat openat2 creat access faccessat faccessat2
    stat lstat fstat newfstatat statx statfs fstatfs getdents getdents64
    readlink readlinkat getcwd chdir fchdir rename renameat renameat2 link linkat
    symlink symlinkat unlink unlinkat mkdir mkdirat rmdir truncate ftruncate
    chmod fchmod fchmodat utime utimes utimensat futimesat umask flock fcntl
    fsync fdatasync sync_file_range fadvise64 fallocate copy_file_range sendfile
    dup dup2 dup3 pipe pipe2 splice tee select pselect6 poll ppoll epoll_create
    epoll_create1 epoll_ctl epoll_wait epoll_pwait eventfd eventfd2 getrandom
    mmap mremap munmap mprotect madvise msync mincore brk arch_prctl
    getpid getppid gettid getuid geteuid getgid getegid getgroups getpgid getpgrp
    setsid getsid setpgid getrlimit setrlimit prlimit64 getrusage uname sysinfo
    clock_gettime clock_getres clock_nanosleep nanosleep time times gettimeofday
    alarm setitimer getitimer rt_sigaction rt_sigprocmask rt_sigreturn rt_sigsuspend
    rt_sigpending rt_sigtimedwait sigaltstack restart_syscall kill tgkill tkill
    futex futex_waitv set_tid_address set_robust_list rseq sched_getaffinity sched_yield
    wait4 waitid fork vfork execve execveat exit exit_group getcpu
    """
    if not offline:
        calls += """ socket socketpair bind connect listen accept accept4 shutdown
        getsockname getpeername getsockopt setsockopt sendto recvfrom sendmsg recvmsg
        sendmmsg recvmmsg """
    resolve = library.seccomp_syscall_resolve_name
    try:
        for name in calls.split():
            number = resolve(name.encode())
            if number >= 0:
                check(library.seccomp_rule_add(context, allow, number, 0))
        if not offline:
            # FIONBIO is used by socket.settimeout(). Never allow generic ioctl.
            arg = struct.pack("=IIQQ", 1, 4, 0x5421, 0)  # SCMP_CMP_EQ
            check(library.seccomp_rule_add_array(context, allow, resolve(b"ioctl"), 1, arg))
        # Old-style clone can create threads/children, never namespaces.
        mask = NEW_USER | NEW_PID | NEW_MOUNT | NEW_IPC | NEW_UTS | NEW_NET | 0x02000000
        arg = struct.pack("=IIQQ", 0, 7, mask, 0)  # SCMP_CMP_MASKED_EQ
        check(library.seccomp_rule_add_array(context, allow, resolve(b"clone"), 1, arg))
        check(library.seccomp_rule_add(context, 0x50000 | errno.ENOSYS, resolve(b"clone3"), 0))
        check(library.seccomp_load(context))
    finally:
        library.seccomp_release(context)


def launch(job, cmd, cwd, status, library):
    # This is PID 1. Its death also kills daemonized children and new sessions.
    require(os.getpid() == 1)
    check(LIBC.prctl(1, signal.SIGKILL, 0, 0, 0))
    offline = job["isolated"]
    if offline:
        os.chroot("/tmp")
        os.chdir("/work/" + job["cwd"])
        # Execute through the read-only runtime mount covered by Landlock.
        runtime = os.open(job["program"], os.O_RDONLY | os.O_NOFOLLOW)
        require(os.path.samestat(os.fstat(cmd), os.fstat(runtime)), "conflict")
        os.close(cmd)
        cmd = runtime
    else:
        mount(b"proc", "/proc", b"proc", NO_DEV | NO_SUID | 8)
        os.fchdir(cwd)
    os.close(cwd)
    for key, limit in [(resource.RLIMIT_AS, job["memoryMiB"] << 20),
                       (resource.RLIMIT_CPU, job["timeoutSeconds"] + 1),
                       (resource.RLIMIT_NPROC, 32), (resource.RLIMIT_NOFILE, 128),
                       (resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 4 << 20)]:
        resource.setrlimit(key, (limit, limit))
    drop_capabilities()
    if offline:
        landlock()
    env = {"PATH": "/usr/bin:/bin", "LANG": "C.UTF-8", "HOME": "/tmp",
           "TMPDIR": "/tmp", "PYTHONDONTWRITEBYTECODE": "1"}
    for sig in (signal.SIGPIPE, signal.SIGXFSZ):
        signal.signal(sig, signal.SIG_DFL)
    seccomp(library, offline)
    if job["probe"]:
        os.write(status, b"ready")
        os._exit(0)
    os.execve(cmd, [job["program"], *job["args"]], env)


def supervise(job, program, cwd, cancel):
    require(platform.machine() in ("x86_64", "aarch64"))
    library = c.CDLL("libseccomp.so.2", use_errno=True)
    raw = common["input_bytes"](job)
    namespaces(job["isolated"])
    if job["isolated"]:
        view(job["files"])
    stdin = os.memfd_create("stdin")
    require(os.write(stdin, raw) == len(raw))
    os.lseek(stdin, 0, os.SEEK_SET)
    pipes = [os.pipe() for _ in range(3)]
    buffers = {r: bytearray() for r, _ in pipes}
    capture = common["Capture"](job, pipes)
    pid = os.fork()
    if not pid:
        try:
            os.dup2(stdin, 0)
            os.dup2(pipes[0][1], 1)
            os.dup2(pipes[1][1], 2)
            status = pipes[2][1]
            common["close_except"]({0, 1, 2, status, program, cwd})
            launch(job, program, cwd, status, library)
        except BaseException:
            os.write(pipes[2][1], b"failed")
            os._exit(126)
    running = True
    try:
        for _, fd in pipes:
            os.close(fd)
        deadline = time.monotonic() + job["timeoutSeconds"]
        opened = list(buffers)
        while running or opened:
            require(time.monotonic() < deadline, "timeout")
            ready = select.select([cancel, *opened], [], [], 0.025)[0]
            require(cancel not in ready, "cancelled")
            for fd in ready:
                data = os.read(fd, 65536)
                if not data:
                    opened.remove(fd)
                capture.append(buffers, fd, data)
            if running:
                finished, status = os.waitpid(pid, os.WNOHANG)
                if finished:
                    running = False
                    code = os.waitstatus_to_exitcode(status)
        stdout, stderr, check_pipe = buffers.values()
        require(check_pipe == (b"ready" if job["probe"] else b""))
        if job["probe"]:
            return True
        return {"exitCode": code, "truncated": capture.truncated, "stdout": base64.b64encode(stdout).decode(),
                "stderr": base64.b64encode(stderr).decode(),
                "changes": common["collect"](job, "/tmp/work") if job["isolated"] and code == 0 else []}
    finally:
        if running:
            os.kill(pid, signal.SIGKILL)
            os.waitpid(pid, 0)


class Jobs(common["Jobs"]):
    def __init__(self, mode):
        super().__init__(mode, supervise)
