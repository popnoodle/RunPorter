"""Private descriptor operations for the device. Only the policy broker owns this pipe."""
import base64
import ctypes as c
import errno
import fcntl
import hashlib
import json
import os
import platform
import runpy
import select
import signal
import socket
import re
import stat
import sys
import unicodedata
from contextlib import contextmanager, ExitStack

LIMIT = 1024 * 1024
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_NONBLOCK
DARWIN = sys.platform == "darwin"
LIBC = c.CDLL(None, use_errno=True)


class Refused(Exception):
    pass


def require(condition, reason="conflict"):
    if not condition:
        raise Refused(reason)


def syscall(result):
    if result < 0:
        code = c.get_errno()
        raise OSError(code, os.strerror(code))
    return result


if DARWIN:
    # Darwin's 64-bit struct statfs, <sys/mount.h>. MNT_NOWAIT uses cached data.
    class StatFS(c.Structure):
        _fields_ = [("prefix", c.c_byte * 64), ("flags", c.c_uint32),
                    ("subtype", c.c_uint32), ("kind", c.c_char * 16),
                    ("mount", c.c_char * 1024), ("tail", c.c_byte * 1056)]


def local_mounts():
    # Read the kernel tables without probing the mountpoints themselves.
    if DARWIN:
        capacity = syscall(LIBC.getfsstat(None, 0, 2)) + 8
        require(8 < capacity <= 4096, "mount-table")
        table = (StatFS * capacity)()
        count = syscall(LIBC.getfsstat(table, c.sizeof(table), 2))
        require(0 < count < len(table), "mount-table")
        for fs in table[:count]:
            local = fs.kind == b"apfs" and fs.flags & 0x1000 and not fs.flags & 0x400000
            mount = fs.mount.decode()
            yield mount, bool(local)
            # The Data volume also presents some mountpoints via firmlinks.
            if mount.startswith("/System/Volumes/Data/") and not local:
                yield mount[len("/System/Volumes/Data"):], False
    else:
        with open("/proc/self/mountinfo", encoding="utf8") as info:
            for line in info:
                fields, filesystem = line.split(" - ", 1)
                name = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), fields.split()[4])
                yield name, filesystem.split()[0] in {"ext4", "ext3", "xfs", "btrfs", "tmpfs", "ramfs"}


def mounts():
    table = {}
    for name, local in local_mounts():
        require(name.startswith("/"), "mount-table")
        # Reject an ambiguous stacked mount only if the walk would touch it.
        table[name] = local and name not in table
    require("/" in table, "mount-table")
    return table


def name_key(value):
    if DARWIN:
        return unicodedata.normalize("NFC", value)
    return value


def check_mount(table, path, registering):
    # A registered root may itself be a known local mount, never a remote one.
    # No traversal of mounts (including bind mounts) below that root.
    if DARWIN:
        key = name_key(path).casefold()
        for mount in table:
            if name_key(mount).casefold() == key:
                require(path == mount, "mount")
    if path in table:
        require(registering and table[path], "mount")


def open_child(fd, part, flags, registering=False):
    if DARWIN:
        return os.open(part, flags, dir_fd=fd)
    # Linux openat2: NO_MAGICLINKS | NO_SYMLINKS | BENEATH, plus NO_XDEV
    # for every request beneath an already pinned root. No legacy fallback.
    resolve = 0x0E if registering else 0x0F
    how = (c.c_uint64 * 3)(flags | os.O_CLOEXEC, 0, resolve)
    return syscall(LIBC.syscall(437, fd, os.fsencode(part), c.byref(how), c.sizeof(how)))


def identity(s):
    return (s.st_dev, s.st_ino)


def check_spelling(fd, path):
    if DARWIN:
        # Reject alternate case/normalization aliases that could miss a rule.
        actual = fcntl.fcntl(fd, 50, bytes(1024)).split(b"\0")[0].decode()
        require(name_key(actual) == path, "alias")


def components(path):
    parts = path.split("/") if path != "." else []
    require(len(parts) <= 64 and all(p not in ("", ".", "..") and
            not re.search(r"[\x00-\x1f\\:*]", p) and name_key(p) == p
            for p in parts), "path")
    return parts


def register(path, table, chain=None, *, trusted=False):
    require(path.startswith("/") and path != "/", "root")
    check_mount(table, "/", True)
    fd = os.open("/", DIRECTORY)
    prefix = ""
    try:
        if chain is not None:
            chain.append(identity(os.fstat(fd)))
        for part in components(path[1:]):
            prefix += "/" + part
            check_mount(table, prefix, True)
            child = open_child(fd, part, DIRECTORY, True)
            os.close(fd)
            fd = child
            check_spelling(fd, prefix)
            if trusted:
                check_owner_directory(fd, ancestor=prefix != path)
            if chain is not None:
                chain.append(identity(os.fstat(fd)))
        return fd
    except BaseException:
        os.close(fd)
        raise


def mount_origin(path, fd):
    # A bind of a subtree hides the source ancestors from an fd walk. Recover
    # the filesystem-relative path from the *opened* mount, not the longest
    # textual mountpoint. Only the local broker receives these coordinates.
    with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as info:
        ids = [line.split()[1] for line in info if line.startswith("mnt_id:")]
    require(len(ids) == 1, "mount-table")
    dev = os.fstat(fd).st_dev
    with open("/proc/self/mountinfo", encoding="utf8") as info:
        for line in info:
            fields = line.split()
            if fields[0] != ids[0]:
                continue
            require(fields[2] == f"{os.major(dev)}:{os.minor(dev)}", "mount-table")
            origin, mount = [re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), value)
                             for value in fields[3:5]]
            require(mount.startswith("/") and origin.startswith("/") and
                    (path == mount or path.startswith(mount.rstrip("/") + "/")), "mount-table")
            relative = os.path.join(origin, path[len(mount):].lstrip("/"))
            return str(dev) + ":" + relative.rstrip("/")
    raise Refused("mount-table")


def location(path, fd, chain):
    return {"chain": [f"{dev}:{ino}" for dev, ino in chain],
            "origin": None if DARWIN else mount_origin(path, fd)}


def state_locations(paths):
    # Inspect the broker's private directories as the broker. Never forward
    # state paths to a less privileged worker or create a DB before checking.
    table = mounts()
    result = []
    for path in paths:
        chain = []
        try:
            fd = register(path, table, chain)
        except FileNotFoundError:
            # The journal directory is created only after this check.
            parent, name = os.path.split(path)
            chain = []
            fd = register(parent, table, chain)
            try:
                entry = location(parent, fd, chain)
                entry["chain"].append("missing")
                if entry["origin"] is not None:
                    entry["origin"] += "/" + name
            finally:
                os.close(fd)
        else:
            try:
                entry = location(path, fd, chain)
            finally:
                os.close(fd)
        result.append(entry)
    return result


class Target:
    def __init__(self, parent, leaf, path, chain):
        self.parent, self.leaf, self.path, self.chain = parent, leaf, path, chain
        self.stat = self.lookup()

    def lookup(self):
        try:
            s = os.stat(self.leaf, dir_fd=self.parent, follow_symlinks=False)
        except FileNotFoundError:
            return None
        require(stat.S_ISREG(s.st_mode) or stat.S_ISDIR(s.st_mode), "unsafe-type")
        require(s.st_dev == os.fstat(self.parent).st_dev, "mount")
        if DARWIN and self.leaf != ".":
            # O_EVTONLY avoids reading file data just to check canonical spelling.
            handle = open_child(self.parent, self.leaf, os.O_NOFOLLOW | os.O_NONBLOCK | 0x8000)
            try:
                check_spelling(handle, self.path)
                require(identity(s) == identity(os.fstat(handle)))
            finally:
                os.close(handle)
        if s.st_uid != os.geteuid():
            require(os.access(self.leaf, os.R_OK, dir_fd=self.parent, follow_symlinks=False),
                    "executor-access")
        return s

    def metadata(self):
        s = self.stat
        if not s:
            kind, version = "missing", None
        elif stat.S_ISDIR(s.st_mode):
            # Directory membership can change during bottom-up removal. rmdir
            # enforces emptiness and the device/inode chain still has to match.
            kind, version = "directory", identity(s)
        else:
            kind = "file"
            version = (*identity(s), s.st_size, s.st_nlink, s.st_mtime_ns, s.st_ctime_ns, s.st_mode)
        stamp = hashlib.sha256(repr((self.chain, self.leaf, version)).encode()).hexdigest()
        return dict(kind=kind, version=stamp, size=s.st_size if s else 0,
                    changed=str(s.st_ctime_ns) if s else None, links=s.st_nlink if s else 0,
                    executable=bool(s and s.st_mode & 0o100))

    def verify(self, version):
        require(self.metadata()["version"] == version)

    def mutable(self):
        require(self.leaf != ".", "root")
        require(not self.stat or self.stat.st_uid == os.geteuid(), "foreign-owner")
        info = os.fstat(self.parent)
        require(info.st_uid == os.geteuid() and not info.st_mode & 0o022, "shared-parent")

    @contextmanager
    def opened(self, directory=False):
        s = self.stat
        require(s and (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode)), "type")
        if not directory:
            require(s.st_nlink == 1, "hard-link")
        flags = DIRECTORY if directory else os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        fd = open_child(self.parent, self.leaf, flags)
        try:
            check_spelling(fd, self.path)
            require(identity(os.fstat(fd)) == identity(s))
            yield fd
            after = os.fstat(fd)
            require((after.st_ctime_ns, after.st_mtime_ns, after.st_nlink) ==
                    (s.st_ctime_ns, s.st_mtime_ns, s.st_nlink))
        finally:
            os.close(fd)


@contextmanager
def resolve(roots, ref, table, *, trusted=False):
    base, root = roots[ref["root"]]
    # Recheck the path to the enrolled directory but use the pinned fd.
    current = register(base, table, trusted=trusted)
    try:
        require(identity(os.fstat(current)) == identity(os.fstat(root)))
    finally:
        os.close(current)
    parts = components(ref["path"])
    fd = os.dup(root)
    chain = [identity(os.fstat(fd))]
    path = base
    try:
        for part in parts[:-1]:
            path += "/" + part
            check_mount(table, path, False)
            child = open_child(fd, part, DIRECTORY)
            os.close(fd)
            fd = child
            check_spelling(fd, path)
            info = os.fstat(fd)
            require(info.st_dev == chain[0][0], "mount")
            if trusted:
                check_owner_directory(fd)
            chain.append(identity(info))
        if parts:
            path += "/" + parts[-1]
            check_mount(table, path, False)
        target = Target(fd, parts[-1] if parts else ".", path, chain)
        if "version" in ref:
            target.verify(ref["version"])
        yield target
    finally:
        os.close(fd)


def check_again(roots, ref):
    with resolve(roots, ref, mounts()):
        pass


def exclusive(src_fd, name, dest):
    # RENAME_EXCL on Darwin or RENAME_NOREPLACE on Linux.
    rename = LIBC.renameatx_np if DARWIN else LIBC.renameat2
    syscall(rename(src_fd, os.fsencode(name), dest.parent, os.fsencode(dest.leaf),
                   4 if DARWIN else 1))


def read_file(target):
    data = bytearray()
    with target.opened() as fd:
        require(target.stat.st_size <= LIMIT, "limit")
        while len(data) <= LIMIT:
            block = os.read(fd, min(65536, LIMIT + 1 - len(data)))
            if not block:
                break
            data.extend(block)
        require(len(data) <= LIMIT, "limit")
        require(len(data) == target.stat.st_size)
    return base64.b64encode(data).decode()


def patched(target, req):
    # Only the compact, already matched edits cross the private worker pipe.
    # Recheck the original and the broker's final digest before publication.
    maximum = 8 * LIMIT
    with target.opened() as fd:
        size = target.stat.st_size
        require(size <= maximum and 0 <= req["length"] <= maximum, "limit")
        data = os.pread(fd, size, 0)
        require(len(data) == size and hashlib.sha256(data).hexdigest() == req["before"])
    parts = []
    cursor = added = 0
    for edit in req["edits"]:
        start, end = edit["start"], edit["end"]
        require(type(start) is int and type(end) is int and cursor <= start <= end <= size, "input")
        change = base64.b64decode(edit["data"], validate=True)
        added += len(change)
        require(added <= 65536, "limit")
        parts.extend((memoryview(data)[cursor:start], change))
        cursor = end
    parts.append(memoryview(data)[cursor:])
    return b"".join(parts)


def replace(roots, target, req, *, reviewed=None, before_publish=None):
    if reviewed is not None:
        data = reviewed
    elif req["op"] == "patch":
        data = patched(target, req)
    else:
        data = base64.b64decode(req["data"], validate=True)
        require(len(data) <= LIMIT, "input")
    require(len(data) == req["length"] and
            hashlib.sha256(data).hexdigest() == req["sha256"], "input")
    old = target.stat
    require(not old or stat.S_ISREG(old.st_mode), "type")
    temp = ".runporter-" + os.urandom(16).hex()
    fd = os.open(temp, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW | os.O_EXCL,
                 0o600, dir_fd=target.parent)
    published = False
    try:
        if reviewed is not None:
            # Never stream source to a file with inherited access or a wider
            # group. Restore the original permissions only after staging.
            check_local_file(fd)
            require(stat.S_IMODE(os.fstat(fd).st_mode) == 0o600, "unsafe-mode")
            if old and os.fstat(fd).st_gid != old.st_gid:
                os.fchown(fd, -1, old.st_gid)
                require(os.fstat(fd).st_gid == old.st_gid, "unsafe-group")
        offset = 0
        while offset < len(data):
            n = os.write(fd, data[offset:])
            require(n > 0, "write")
            offset += n
        if reviewed is not None and old:
            os.fchmod(fd, stat.S_IMODE(old.st_mode))
        elif old and old.st_mode & 0o100:
            os.fchmod(fd, 0o700)
        os.fsync(fd)
        if before_publish:
            before_publish()
        else:
            check_again(roots, req["ref"])
        staged = os.stat(temp, dir_fd=target.parent, follow_symlinks=False)
        require(staged.st_nlink == 1 and identity(staged) == identity(os.fstat(fd)))
        if reviewed is not None:
            check_local_file(fd)
            require(stat.S_IMODE(staged.st_mode) == (stat.S_IMODE(old.st_mode) if old else 0o600)
                    and (not old or staged.st_gid == old.st_gid), "unsafe-mode")
        if old:
            os.replace(temp, target.leaf, src_dir_fd=target.parent, dst_dir_fd=target.parent)
        else:
            exclusive(target.parent, temp, target)
        published = True
    finally:
        try:
            if not published:
                staged = os.stat(temp, dir_fd=target.parent, follow_symlinks=False)
                if identity(staged) == identity(os.fstat(fd)):
                    os.unlink(temp, dir_fd=target.parent)
        finally:
            os.close(fd)


def execute(roots, req):
    op = req["op"]
    table = mounts()
    with resolve(roots, req["ref"], table) as target:
        if op == "inspect":
            if req["mutation"]:
                target.mutable()
            return target.metadata()
        require("version" in req["ref"], "missing-version")
        if op == "chunk":
            offset = req["offset"]
            require(type(offset) is int and 0 <= offset and (offset <= 8192 * LIMIT or
                    target.stat.st_size - 262144 <= offset < target.stat.st_size), "limit")
            with target.opened() as fd:
                data = os.pread(fd, 65536, offset)
                require(len(data) == min(65536, max(0, target.stat.st_size - offset)))
            check_again(roots, req["ref"])
            return base64.b64encode(data).decode()
        if op == "read":
            data = read_file(target)
            check_again(roots, req["ref"])
            return data
        if op == "list":
            names = []
            bound = req.get("maxEntries", 1024)
            require(type(bound) is int and 1 <= bound <= 8192, "limit")
            with target.opened(True) as fd, os.scandir(fd) as entries:
                for entry in entries:
                    require(len(names) < max(1024, bound), "limit")
                    names.append(name_key(entry.name))
            require(len(set(names)) == len(names), "alias")
            check_again(roots, req["ref"])
            return sorted(names)
        target.mutable()
        if op in ("put", "patch"):
            replace(roots, target, req)
        elif op == "move":
            with resolve(roots, req["dest"], table) as dest:
                dest.mutable()
                require(not dest.stat and target.stat and stat.S_ISREG(target.stat.st_mode))
                require(target.stat.st_nlink == 1, "hard-link")
                check_again(roots, req["ref"])
                exclusive(target.parent, target.leaf, dest)
        elif op == "unlink" or op == "rmdir":
            require(target.stat and (stat.S_ISDIR(target.stat.st_mode) == (op == "rmdir")), "type")
            check_again(roots, req["ref"])
            remove = os.rmdir if op == "rmdir" else os.unlink
            remove(target.leaf, dir_fd=target.parent)
        else:
            raise Refused("operation")


def command(roots, req, jobs):
    require(jobs is not None, "commands-disabled")
    if req["op"] == "forget-logs":
        tokens = req["tokens"]
        require(isinstance(tokens, list) and len(tokens) <= 16 and
                all(isinstance(t, str) for t in tokens), "invalid-request")
        for token in tokens:
            jobs.forget(token)
        return None
    if req["op"] == "filter-log":
        return jobs.filtered(req["token"], req["filter"])
    if req["op"] == "poll":
        return jobs.poll(req["token"], req["cancel"], req.get("preview", False))
    job = req["job"]
    name = job["program"]
    folder_name, leaf = os.path.split(name)
    require(name == os.path.join(folder_name, leaf) and
            (folder_name == "/usr/bin" or (DARWIN and folder_name == "/bin")), "program")
    require(re.fullmatch(r"[a-zA-Z0-9_+][a-zA-Z0-9_+.-]{0,127}", leaf), "program")
    # The executable must be a regular system binary, never a project script,
    # symlink or a path on an unverified filesystem.
    table = mounts()
    for base in ("/usr", "/usr/bin", "/usr/lib", "/bin" if DARWIN else "/usr/lib64", name):
        check_mount(table, base, True)
    with ExitStack() as stack:
        folder = register(folder_name, table)
        stack.callback(os.close, folder)
        program = open_child(folder, leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        stack.callback(os.close, program)
        check_spelling(program, name)
        info = os.fstat(program)
        magic = os.pread(program, 4, 0)
        if DARWIN:
            # No fexecve on Darwin. Accept only Mach-O on the read-only system volume.
            require(info.st_uid == 0 and info.st_dev == os.stat("/").st_dev and
                    os.fstatvfs(program).f_flag & os.ST_RDONLY and
                    magic in (b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf", b"\xcf\xfa\xed\xfe"), "program")
        else:
            require(magic == b"\x7fELF", "program")
        require(stat.S_ISREG(info.st_mode) and info.st_uid in (0, os.stat("/").st_uid)
                and info.st_mode & 1 and not info.st_mode & 0o6022, "program")
        version = hashlib.sha256(repr((identity(info), info.st_size, info.st_ctime_ns)).encode()).hexdigest()
        target = stack.enter_context(resolve(roots, req["ref"], table))
        require("version" in req["ref"] and target.stat and stat.S_ISDIR(target.stat.st_mode), "cwd")
        require(job["probe"] or job["version"] == version, "conflict")
        require(not job["isolated"] or (not req["ref"]["root"] and
                job["cwd"] == req["ref"]["path"]), "cwd")
        cwd = stack.enter_context(target.opened(True))
        return {"version": version, "token": jobs.start(job, program, cwd)}


def git_data(parent, name, maximum):
    before = os.stat(name, dir_fd=parent, follow_symlinks=False)
    require(stat.S_ISREG(before.st_mode), "unsafe-worktree")
    fd = open_child(parent, name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        info = os.fstat(fd)
        require(info.st_uid == os.getuid() and not info.st_mode & 0o022 and
                identity(info) == identity(before) and stat.S_ISREG(info.st_mode) and
                info.st_nlink == 1 and 0 < info.st_size <= maximum, "unsafe-worktree")
        data = os.read(fd, info.st_size + 1)
        require(len(data) == info.st_size and os.fstat(fd).st_ctime_ns == info.st_ctime_ns,
                "unsafe-worktree")
        return data
    finally:
        os.close(fd)


def git_line(parent, name):
    text = git_data(parent, name, 4096).decode("utf8").removesuffix("\n")
    require(text and not re.search(r"[\x00-\x1f]", text), "unsafe-worktree")
    return text


def worktree_binding(base, root, table):
    # Never invoke Git or evaluate repository configuration as the owner.
    # Inspect only the small, owner-controlled linkage files via local dirfds.
    def owned(info):
        require(info.st_uid == os.getuid() and not info.st_mode & 0o022, "unsafe-worktree")

    try:
        owned(os.fstat(root))
        marker = name_key(git_line(root, ".git"))
        require(marker.startswith("gitdir: /"), "unsafe-worktree")
        target = marker[len("gitdir: "):]
        worktrees = os.path.dirname(target)
        common = os.path.dirname(worktrees)
        require(os.path.basename(worktrees) == "worktrees" and os.path.basename(target),
                "unsafe-worktree")
        with ExitStack() as stack:
            ids = []
            for path in (common, worktrees, target):
                fd = register(path, table)
                stack.callback(os.close, fd)
                info = os.fstat(fd)
                owned(info)
                ids.append(identity(info))
                if path == common:
                    git_line(fd, "HEAD")
                    for name in ("objects", "refs"):
                        entry = os.stat(name, dir_fd=fd, follow_symlinks=False)
                        require(stat.S_ISDIR(entry.st_mode), "unsafe-worktree")
            require(name_key(git_line(fd, "gitdir")) == base + "/.git" and
                    name_key(git_line(fd, "commondir")) in ("../..", common), "unsafe-worktree")
            git_line(fd, "HEAD")
            return (target, *ids)
    except (OSError, UnicodeError, ValueError, Refused):
        raise Refused("unsafe-worktree") from None


def requests(source, jobs):
    # A single reader owns all buffering after the handshake. Poll the next
    # expiry even between fragments, without a timer thread racing fork().
    data = bytearray()
    limit = (97 if jobs else 2) * LIMIT
    while True:
        wait = jobs.prune() if jobs else None
        if wait is not None and not select.select([source], [], [], wait)[0]:
            continue
        chunk = os.read(source.fileno(), 65536)
        if not chunk:
            return
        start = 0
        while True:
            end = chunk.find(b"\n", start)
            data.extend(chunk[start:] if end == -1 else chunk[start:end])
            if len(data) >= limit:
                return
            if end == -1:
                break
            if jobs:
                jobs.prune()
            yield data
            data = bytearray()
            start = end + 1


def serve(source, output, expected=None, mode=None):
    def reply(result):
        data = json.dumps(result, ensure_ascii=True, separators=(",", ":"))
        output.write(data.encode() + b"\n")
        output.flush()

    with ExitStack() as stack:
        roots = []
        locations = []
        table = mounts()
        requested = json.loads(source.readline(65536))
        require(expected is None or expected == requested, "root-binding")
        for path in requested:
            chain = []
            fd = register(path, table, chain)
            stack.callback(os.close, fd)
            roots.append((path, fd))
            locations.append(location(path, fd, chain))
        if mode == "worktree":
            require(DARWIN and len(roots) == 1, "unsafe-worktree")
            base, fd = roots[0]
            binding = worktree_binding(base, fd, table)
        jobs = None
        refusal = Refused
        if mode:
            module = runpy.run_path(os.path.join(os.path.dirname(__file__), sys.platform + "-command.py"))
            jobs = module["Jobs"](mode)
            refusal = module["Refusal"]
            stack.callback(jobs.close)
        reply({"ok": {"protocol": 6, "uid": os.getuid(), "locations": locations}})
        for line in requests(source, jobs):
            try:
                req = json.loads(line)
                if mode == "worktree":
                    require(req["op"] in ("inspect", "read", "list", "chunk", "launch", "poll",
                                          "filter-log", "forget-logs"),
                            "read-only")
                    # Always allow poll/cancel to reap an already running job.
                    if req["op"] not in ("poll", "forget-logs"):
                        require(worktree_binding(base, fd, mounts()) == binding, "unsafe-worktree")
                    if req["op"] == "launch":
                        require(req["job"]["outputs"] == [] and req["job"]["isolated"],
                                "unsafe-worktree")
                if req["op"] in ("launch", "poll", "filter-log", "forget-logs"):
                    reply({"ok": command(roots, req, jobs)})
                else:
                    reply({"ok": execute(roots, req)})
            except (Refused, refusal) as error:
                reply({"error": str(error)})
            except OSError as error:
                reply({"error": errno.errorcode.get(error.errno, "io")})


def listener(persistent=False):
    # Provisioned by the executor owner. The device broker may only request
    # the exact roots supplied by this account, in the same order.
    config = json.loads(sys.stdin.buffer.readline(65536))
    mode = config.pop("commands", None)
    require(mode is None or mode in ("workspace", "off"), "configuration")
    require(set(config) == {"socket", "brokerUid", "roots"}, "configuration")
    uid, path, roots = config["brokerUid"], config["socket"], config["roots"]
    require(type(uid) is int and 0 < uid < 0xFFFFFFFF and uid not in (65534, os.getuid()), "broker")
    require(isinstance(roots, list) and 0 < len(roots) <= 32, "roots")
    parent = os.path.dirname(path)
    require(os.path.isabs(path) and os.path.realpath(parent) == parent and
            os.path.basename(path) not in ("", ".", ".."), "socket-path")
    owner = os.lstat(parent)
    require(owner.st_uid == os.getuid() and not owner.st_mode & 0o022, "socket-owner")
    owners = {os.getuid(), 0, os.lstat("/").st_uid}
    ancestor = os.path.dirname(parent)
    while ancestor != "/":
        info = os.lstat(ancestor)
        require(stat.S_ISDIR(info.st_mode) and info.st_uid in owners and
                (not info.st_mode & 0o022 or info.st_mode & stat.S_ISVTX), "socket-ancestor")
        ancestor = os.path.dirname(ancestor)
    if DARWIN and mode:
        require(os.getgid() == os.getegid() and
                not {0, 80}.intersection([os.getgid(), *os.getgroups()]), "groups")
    if not DARWIN:
        require(os.getresuid() == (os.getuid(),) * 3 and os.getresgid() == (os.getgid(),) * 3,
                "saved-identity")
        require(os.getgid() != 0 and set(os.getgroups()) <= {os.getgid()}, "groups")
        with open("/proc/self/status", encoding="ascii", errors="ignore") as info:
            for row in info:
                if row.startswith(("CapPrm:", "CapEff:", "CapAmb:")):
                    require(int(row.split()[1], 16) == 0, "capabilities")
    peer_uid = runpy.run_path(os.path.join(os.path.dirname(__file__), "peer-id.py"))["peer_uid"]
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        server.bind(path)
        try:
            os.chmod(path, 0o622)
            server.listen(4)
            print("ready", flush=True)
            while True:
                client, _ = server.accept()
                with client:
                    if peer_uid(client) != uid:
                        continue
                    try:
                        with client.makefile("rb") as source, client.makefile("wb") as output:
                            serve(source, output, roots, mode)
                    except (BrokenPipeError, ConnectionResetError):
                        # A disconnected peer owns no surviving files or command jobs.
                        if not persistent:
                            raise
                    if not persistent:
                        return
        finally:
            os.unlink(path)


def darwin_acl(fd, directory=False):
    # Darwin <sys/acl.h>. No ACL is reported as ENOENT. A deny-only ACL
    # on a directory (e.g. a user's home) cannot grant another user access.
    LIBC.acl_get_fd_np.restype = c.c_void_p
    acl = c.c_void_p(LIBC.acl_get_fd_np(fd, 0x100))
    if not acl:
        require(c.get_errno() == errno.ENOENT, "unsafe-acl")
        return
    try:
        require(directory, "unsafe-acl")
        entry, tag = c.c_void_p(), c.c_int()
        syscall(LIBC.acl_get_entry(acl, 0, c.byref(entry)))
        while True:
            syscall(LIBC.acl_get_tag_type(entry, c.byref(tag)))
            require(tag.value == 2, "unsafe-acl")
            if LIBC.acl_get_entry(acl, -1, c.byref(entry)) < 0:
                require(c.get_errno() == errno.EINVAL, "unsafe-acl")
                return
    finally:
        LIBC.acl_free(acl)


def check_owner_directory(fd, ancestor=False):
    info = os.fstat(fd)
    owners = (os.getuid(), 0, os.stat("/").st_uid) if ancestor else (os.getuid(),)
    require(stat.S_ISDIR(info.st_mode) and info.st_uid in owners and
            (not info.st_mode & 0o022 or (ancestor and info.st_mode & stat.S_ISVTX)),
            "shared-target")
    if DARWIN:
        darwin_acl(fd, directory=True)
    elif not ancestor:
        require(not {"system.posix_acl_access", "system.posix_acl_default"}.intersection(
            os.listxattr(fd)), "unsafe-acl")


def check_local_file(fd):
    info = os.fstat(fd)
    require(info.st_uid == os.getuid() and stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and
            info.st_mode & 0o200 and not info.st_mode & 0o7022, "unsafe-mode")
    # Replacement cannot silently discard an ACL, flags, labels or arbitrary
    # attributes. Darwin creates its own provenance attribute on new files.
    if DARWIN:
        darwin_acl(fd)
        names = c.create_string_buffer(4096)
        n = syscall(LIBC.flistxattr(fd, names, len(names), 0))
        require(not info.st_flags and names.raw[:n] in (b"", b"com.apple.provenance\0"),
                "unsafe-metadata")
    else:
        require(not os.listxattr(fd), "unsafe-metadata")


def checkout_head(base, root, table):
    # Follow CCDT's git-branch.cjs HEAD/gitdir/commondir conventions through
    # pinned descriptors. Do not run Git, hooks or repository configuration.
    with ExitStack() as stack:
        def directory(parent, part):
            fd = open_child(parent, part, DIRECTORY)
            stack.callback(os.close, fd)
            check_owner_directory(fd)
            return fd

        def admin(path, expected):
            fd = register(path, table, trusted=True)
            stack.callback(os.close, fd)
            require(identity(os.fstat(fd)) == expected)
            return fd

        marker = os.stat(".git", dir_fd=root, follow_symlinks=False)
        if stat.S_ISREG(marker.st_mode):
            binding = worktree_binding(base, root, table)
            where, repo_id, _, admin_id = binding
            git = admin(where, admin_id)
            common = admin(os.path.dirname(os.path.dirname(where)), repo_id)
        else:
            require(stat.S_ISDIR(marker.st_mode), "not-checkout")
            git = common = directory(root, ".git")
            binding = identity(os.fstat(git))
            require(binding == identity(marker))
        directory(common, "objects")
        refs = directory(common, "refs")
        head = git_line(git, "HEAD")
        branch, commit = None, head
        if head.startswith("ref: refs/heads/"):
            ref = head[5:]
            branch = ref[len("refs/heads/"):]
            parts = components(branch)
            require(parts and ".." not in branch and "@{" not in branch and
                    not re.search(r"[ ~^?\[\x7f]", branch) and not branch.endswith(".") and
                    all(not p.startswith(".") and not p.endswith(".lock") for p in parts),
                    "invalid-ref")
            try:
                parent = directory(refs, "heads")
                for part in parts[:-1]:
                    parent = directory(parent, part)
                commit = git_line(parent, parts[-1])
            except FileNotFoundError:
                # Git may have pruned loose refs. No fallback on unsafe files,
                # unborn branches, unsupported ref storage or ambiguous matches.
                raw = git_data(common, "packed-refs", 4 * LIMIT)
                matches = [line.split(b" ", 1)[0] for line in raw.splitlines()
                           if line.partition(b" ")[2] == ref.encode()]
                require(len(matches) == 1, "unknown-head")
                commit = matches[0].decode("ascii")
        require(re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", commit) and
                commit.strip("0"), "unknown-head")
        return binding, branch, commit


def local_publication(export):
    # Only the terminal owner's CLI invokes these one-shot modes. No request
    # path through serve(), execute(), the control socket or the tunnel.
    line = sys.stdin.buffer.readline(65536)
    require(line.endswith(b"\n"), "input")
    request = json.loads(line)
    base, path = request["target"], request["path"]
    require(path != "." and all(p.lower() != ".git" for p in
                                components(base[1:]) + components(path)), "path")
    if export:
        require("/" not in path and path.endswith((".patch", ".diff")), "output")
    table = mounts()
    chain = []
    root = register(base, table, chain, trusted=True)
    try:
        require(location(base, root, chain) == request["location"])
        roots = [(base, root)]
        ref = dict(root=0, path=path)
        with resolve(roots, ref, table, trusted=True) as target:
            target.mutable()
            ref["version"] = target.metadata()["version"]
            if export:
                require(target.stat is None, "output")
                maximum = 64 * LIMIT
            else:
                maximum = 8 * LIMIT
                with target.opened() as fd:
                    check_local_file(fd)
                    size = target.stat.st_size
                    require(size <= maximum, "limit")
                    data = os.pread(fd, size, 0)
                    require(len(data) == size and hashlib.sha256(data).hexdigest() == request["before"])
                head = checkout_head(base, root, table)
                stamp = hashlib.sha256(repr((chain, head, ref["version"])).encode()).hexdigest()
                result = dict(stamp=stamp, branch=head[1], commit=head[2])
                if "expected" not in request:
                    print(json.dumps(result))
                    return
                require(stamp == request["expected"])

            def revalidate():
                current = mounts()
                if not export:
                    require(checkout_head(base, root, current) == head)
                # Repeat the physical location and full descendant walk after
                # staging. The final rename still uses the original parent fd.
                require(state_locations([base])[0] == request["location"])
                with resolve(roots, ref, current, trusted=True):
                    pass

            length = request["length"]
            require(type(length) is int and 0 <= length <= maximum, "limit")
            data = sys.stdin.buffer.read(length + 1)
            replace(roots, target, dict(ref=ref, length=length, sha256=request["after"]),
                    reviewed=data, before_publish=revalidate)
            print(json.dumps({"exported": True} if export else result))
    finally:
        os.close(root)


def main():
    require(os.getuid() not in (0, 65534) and os.getuid() == os.geteuid(), "executor-identity")
    require(sys.platform in ("linux", "darwin") and platform.machine() in
            ("x86_64", "aarch64", "arm64"), "platform")
    os.umask(0o077)
    os.environ.clear()
    if sys.argv[1:] in (["--listen"], ["--listen", "--persistent"]):
        # Run the normal ExitStack and unlink the worker socket on shutdown.
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
        listener(len(sys.argv) == 3)
    elif sys.argv[1:] in (["--local-review"], ["--local-export"]):
        signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
        local_publication(sys.argv[1] == "--local-export")
    elif sys.argv[1:] == ["--describe-state"]:
        print(json.dumps(state_locations(json.load(sys.stdin))))
    elif DARWIN and sys.argv[1:] == ["--darwin-worktree"]:
        # A local pipe owned by the broker. Worker checks the registered
        # descriptor too, before any command can be staged.
        serve(sys.stdin.buffer, sys.stdout.buffer, mode="worktree")
    elif not sys.argv[1:]:
        serve(sys.stdin.buffer, sys.stdout.buffer)
    else:
        raise Refused("configuration")


if __name__ == "__main__":
    try:
        main()
    except (Refused, OSError, AttributeError, UnicodeError, ValueError) as error:
        print(str(error) if isinstance(error, Refused) else type(error).__name__, file=sys.stderr)
        sys.exit(1)
