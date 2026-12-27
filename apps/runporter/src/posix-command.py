"""Snapshot format, bounded artifacts and cancellation shared by POSIX supervisors."""
import base64
import errno
import hashlib
import json
import os
import stat
import sys
import tempfile
import time
import unicodedata

MAX_STREAM = 65536
MAX_CHANGE = 384 * 1024


class Refusal(Exception):
    pass


def require(condition, code="missing-isolation"):
    if not condition:
        raise Refusal(code)


class Capture:
    """Rotate the two task streams independently. Never write raw logs to disk."""
    def __init__(self, job, pipes):
        self.task = job["outputs"] is not None
        self.streams = [fd for fd, _ in pipes[:2]]
        self.totals = {fd: 0 for fd in self.streams}
        self.truncated = False

    def append(self, buffers, fd, data):
        dest = buffers[fd]
        dest.extend(data)
        if not self.task or fd not in self.streams:
            require(len(dest) <= MAX_STREAM, "output-limit")
            return
        self.totals[fd] += len(data)
        require(self.totals[fd] <= 32 << 20, "output-limit")
        if len(dest) > 256 << 10:
            del dest[:len(dest) - (256 << 10)]
            self.truncated = True


def input_bytes(job):
    require(1 <= job["timeoutSeconds"] <= 120 and 64 <= job["memoryMiB"] <= 1024)
    raw = base64.b64decode(job["input"], validate=True)
    require(len(raw) <= 1 << 20 and hashlib.sha256(raw).hexdigest() == job["sha256"], "input")
    return raw


def stage(files, root):
    for item in files:
        path = item["path"]
        require(all(s not in ("", ".", "..") for s in path.split("/")), "unsafe-snapshot")
        if item["data"] is None:
            os.mkdir(os.path.join(root, path))
        else:
            with open(os.path.join(root, path), "xb") as target:
                target.write(base64.b64decode(item["data"], validate=True))
                if item["executable"]:
                    os.fchmod(target.fileno(), 0o700)


def collect(job, root):
    if job["outputs"] == []:
        return []
    old = {x["path"]: x["data"] for x in job["files"]}
    selected = job["outputs"]
    changes = []
    max_entries = 12288 if job.get("snapshot") else 512
    total = count = 0

    def change(path, data):
        nonlocal total
        if selected is not None and path not in selected:
            return
        total += len(data or "") + len(path.encode()) * 2
        require(len(changes) < 32 and total <= MAX_CHANGE, "output-limit")
        changes.append({"path": path, "data": data})

    def walk(folder, prefix):
        nonlocal count
        with os.scandir(folder) as entries:
            names = []
            for entry in entries:
                require(len(names) + count < max_entries, "output-limit")
                names.append(entry)
        for entry in sorted(names, key=lambda e: e.name):
            count += 1
            require(count <= max_entries, "output-limit")
            path = prefix + entry.name
            if sys.platform == "darwin":
                path = unicodedata.normalize("NFC", path)
            if selected is not None and not any(item == path or item.startswith(path + "/")
                                                for item in selected):
                continue
            require(len(path.split("/")) <= 64 and not any(ord(ch) < 32 or ch in "\\:*"
                    for ch in path), "unsafe-output")
            info = entry.stat(follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                require(selected is not None or path in old, "output-directory")
                require(path not in old or old[path] is None, "unsafe-output")
                old.pop(path, None)
                walk(entry.path, path + "/")
            else:
                require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "unsafe-output")
                require(info.st_size <= 1024 * 1024, "output-limit")
                with open(entry.path, "rb") as f:
                    value = base64.b64encode(f.read()).decode()
                if old.pop(path, None) != value:
                    change(path, value)
    # The supervisor must confirm process-tree teardown before any reads.
    require(stat.S_ISDIR(os.lstat(root).st_mode), "unsafe-output")
    walk(root, "")
    for path, data in old.items():
        require(selected is not None or data is not None, "output-directory")
        if data is not None:
            change(path, None)
    return changes


def close_except(keep):
    for name in os.listdir("/dev/fd" if sys.platform == "darwin" else "/proc/self/fd"):
        fd = int(name)
        if fd not in keep:
            try:
                os.close(fd)
            except OSError as error:
                if error.errno != errno.EBADF:
                    raise


def temporary_fd(name):
    if sys.platform == "linux":
        return os.memfd_create(name)
    fd, path = tempfile.mkstemp(dir="/private/tmp", prefix="rp-" + name + "-")
    os.unlink(path)
    return fd


class Jobs:
    """Only one process tree per worker. Polling keeps the control stream responsive."""
    current = None

    def __init__(self, mode, supervise):
        self.supervise = supervise
        self.mode = mode

    def start(self, job, program, cwd):
        require(self.current is None, "busy")
        require(job["isolated"] or self.mode == "off", "missing-isolation")
        token = os.urandom(16).hex()
        result = temporary_fd("result")
        try:
            cancel, writer = os.pipe()
            try:
                pid = os.fork()
            except OSError:
                os.close(cancel)
                os.close(writer)
                raise
        except OSError:
            os.close(result)
            raise
        if not pid:
            try:
                close_except({0, 1, 2, program, cwd, cancel, result})
                try:
                    data = {"ok": self.supervise(job, program, cwd, cancel)}
                except Refusal as error:
                    data = {"error": str(error)}
                except BaseException:
                    data = {"error": "missing-isolation"}
                os.write(result, json.dumps(data).encode())
            finally:
                os._exit(0)
        os.close(cancel)
        self.current = (token, pid, writer, result, time.monotonic() + job["timeoutSeconds"] + 5)
        return token

    def poll(self, token, stop=False):
        require(self.current and self.current[0] == token, "stale-job")
        _, pid, writer, result, deadline = self.current
        if stop or time.monotonic() > deadline:
            try:
                os.write(writer, b"x")
            except BrokenPipeError:
                pass
        if not os.waitpid(pid, 0 if stop else os.WNOHANG)[0]:
            return None
        self.current = None
        os.close(writer)
        try:
            value = json.loads(os.pread(result, 2 * 1024 * 1024, 0))
            if "error" in value:
                raise Refusal(value["error"])
            return value["ok"]
        except (ValueError, KeyError, TypeError):
            # A lost supervisor cannot vouch for completion or for an exit code.
            raise Refusal("executor-unavailable") from None
        finally:
            os.close(result)

    def close(self):
        if self.current:
            try:
                self.poll(self.current[0], True)
            except (OSError, ValueError, Refusal):
                pass
