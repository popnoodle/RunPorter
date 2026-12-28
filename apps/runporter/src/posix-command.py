"""Snapshot format, bounded artifacts and cancellation shared by POSIX supervisors."""
import base64
import errno
import hashlib
import json
import mmap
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


class OutputLimit(Refusal):
    """Only a registered task's stdout/stderr can have a replayable failure."""
    def __init__(self, buffers):
        stdout, stderr = list(buffers.values())[:2]
        self.result = dict(exitCode=125, truncated=True, failure="output-limit", changes=[],
                           stdout=base64.b64encode(stdout).decode(),
                           stderr=base64.b64encode(stderr).decode())


class Archive:
    """Two private circular streams, opened outside the job's filesystem.

    Like CCDT, read across the rotation boundary. One unlinked fd per stream
    avoids named logs or inherited access, and splits writes at the exact cap.
    The shared open-file offset survives supervisor exit.
    """
    def __init__(self, limit):
        require(type(limit) is int and 0 < limit <= 8 << 20, "limit")
        self.limit = limit
        self.expires = 0.0
        self.fds = []
        try:
            for _ in range(2):
                fd, path = tempfile.mkstemp(dir="/private/tmp" if sys.platform == "darwin" else "/tmp")
                self.fds.append(fd)
                os.unlink(path)
        except BaseException:
            self.close()
            raise

    def close(self):
        while self.fds:
            os.close(self.fds.pop())

    def append(self, stream, data):
        fd = self.fds[stream]
        while data:
            pos = os.lseek(fd, 0, os.SEEK_CUR)
            if pos == self.limit:
                pos = os.lseek(fd, 0, os.SEEK_SET)
            n = os.write(fd, data[:self.limit - pos])
            require(n > 0, "log-write")
            data = data[n:]

    def filtered(self, needle):
        # Search backwards in bounded byte strings. Never turn millions of
        # empty lines into objects or ship an entire archive over worker IPC.
        require(isinstance(needle, str) and 0 < len(needle) <= 512 and "\n" not in needle, "filter")
        needle = needle.encode()
        def read(fd):
            cursor = os.lseek(fd, 0, os.SEEK_CUR)
            data = os.pread(fd, self.limit - cursor, cursor) + os.pread(fd, cursor, 0)
            remaining = 256 << 10
            end = len(data)
            parts = []
            while remaining > 0:
                match = data.rfind(needle, 0, end)
                if match < 0:
                    break
                start = data.rfind(b"\n", 0, match) + 1
                stop = data.find(b"\n", match, end)
                stop = end if stop < 0 else stop + 1
                line = data[max(start, stop - remaining):stop]
                parts.append(line)
                remaining -= len(line)
                end = start
            return base64.b64encode(b"".join(reversed(parts))).decode()
        return dict(stdout=read(self.fds[0]), stderr=read(self.fds[1]))


class Capture:
    """Rotate the two task streams independently. Disk retention is opt-in."""
    def __init__(self, job, pipes):
        self.task = job["outputs"] is not None
        self.streams = [fd for fd, _ in pipes[:2]]
        self.totals = {fd: 0 for fd in self.streams}
        self.truncated = False
        self.archive = job.get("_archive")
        self.preview = job.get("_preview")

    def append(self, buffers, fd, data):
        dest = buffers[fd]
        if not self.task or fd not in self.streams:
            dest.extend(data)
            require(len(dest) <= MAX_STREAM, "output-limit")
            return
        room = (32 << 20) - self.totals[fd]
        overflow = len(data) > room
        data = data[:room]
        dest.extend(data)
        if self.preview is not None:
            # Anonymous memory inherited only by the supervisor. Each channel
            # has a wrapping sequence counter and an 8 KiB tail; exec unmaps it.
            base = self.streams.index(fd) * 8200
            tail = dest[-8192:]
            seq = (int.from_bytes(self.preview[base:base+4], "little") + 1) & 0xffffffff
            self.preview[base:base+4] = seq.to_bytes(4, "little")
            self.preview[base+4:base+8] = len(tail).to_bytes(4, "little")
            self.preview[base+8:base+8+len(tail)] = tail
            self.preview[base:base+4] = ((seq + 1) & 0xffffffff).to_bytes(4, "little")
        if self.archive:
            self.archive.append(self.streams.index(fd), data)
        self.totals[fd] += len(data)
        if len(dest) > 256 << 10:
            del dest[:len(dest) - (256 << 10)]
            self.truncated = True
        if overflow:
            raise OutputLimit(buffers)


def input_bytes(job):
    require(1 <= job["timeoutSeconds"] <= 3600 and 64 <= job["memoryMiB"] <= 8192)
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
        self.archives = {}

    def forget(self, token):
        archive = self.archives.pop(token, None)
        if archive:
            archive.close()

    def prune(self):
        # Bound retention even with an idle broker or a lost cleanup request.
        now = time.monotonic()
        for token, archive in list(self.archives.items()):
            if archive.expires <= now:
                self.forget(token)
        if self.archives:
            return min(a.expires for a in self.archives.values()) - now
        return None

    def filtered(self, token, needle):
        self.prune()
        archive = self.archives.get(token)
        return archive.filtered(needle) if archive else None

    def start(self, job, program, cwd):
        require(self.current is None, "busy")
        require(job["isolated"] or self.mode == "off", "missing-isolation")
        token = os.urandom(16).hex()
        result = temporary_fd("result")
        archive = None
        try:
            if job.get("diskLogs") and not job["probe"]:
                require(job["isolated"] and job["outputs"] is not None)
                # Reserve the whole job before starting. At most two retained
                # pairs including the active writer per workspace worker.
                while len(self.archives) >= 2:
                    self.forget(next(iter(self.archives)))
                archive = Archive(job["logBytes"])
            self.preview = mmap.mmap(-1, 16400) if job["outputs"] is not None and not job["probe"] else None
            cancel, writer = os.pipe()
            try:
                pid = os.fork()
            except OSError:
                os.close(cancel)
                os.close(writer)
                raise
        except (OSError, Refusal):
            os.close(result)
            if archive:
                archive.close()
            raise
        if not pid:
            try:
                keep = {0, 1, 2, program, cwd, cancel, result}
                job["_preview"] = self.preview
                if archive:
                    keep.update(archive.fds)
                    job["_archive"] = archive
                close_except(keep)
                try:
                    data = {"ok": self.supervise(job, program, cwd, cancel)}
                except OutputLimit as error:
                    # Both platform supervisors tear down their process tree
                    # before this point. Never collect outputs on overflow.
                    data = {"ok": error.result}
                except Refusal as error:
                    data = {"error": str(error)}
                except BaseException:
                    data = {"error": "missing-isolation"}
                os.write(result, json.dumps(data).encode())
            finally:
                os._exit(0)
        os.close(cancel)
        self.current = (token, pid, writer, result, time.monotonic() + job["timeoutSeconds"] + 5, archive)
        return token

    def poll(self, token, stop=False, preview=False):
        require(self.current and self.current[0] == token, "stale-job")
        _, pid, writer, result, deadline, archive = self.current
        if stop or time.monotonic() > deadline:
            try:
                os.write(writer, b"x")
            except BrokenPipeError:
                pass
        if not os.waitpid(pid, 0 if stop else os.WNOHANG)[0]:
            if preview and self.preview is not None:
                def tail(base):
                    seq = int.from_bytes(self.preview[base:base+4], "little")
                    n = int.from_bytes(self.preview[base+4:base+8], "little")
                    data = self.preview[base+8:base+8+min(n,8192)]
                    end = int.from_bytes(self.preview[base:base+4], "little")
                    return base64.b64encode(data).decode() if not seq % 2 and end == seq else ""
                return dict(progress=dict(stdout=tail(0), stderr=tail(8200)))
            return None
        self.current = None
        if self.preview is not None:
            self.preview.close()
            self.preview = None
        os.close(writer)
        try:
            value = json.loads(os.pread(result, 2 * 1024 * 1024, 0))
            if "error" in value:
                raise Refusal(value["error"])
            response = value["ok"]
            if archive and not stop:
                archive.expires = time.monotonic() + 600
                self.archives[token] = archive
                archive = None
            return response
        except (ValueError, KeyError, TypeError):
            # A lost supervisor cannot vouch for completion or for an exit code.
            raise Refusal("executor-unavailable") from None
        finally:
            os.close(result)
            if archive:
                archive.close()

    def close(self):
        for token in list(self.archives):
            self.forget(token)
        if self.current:
            try:
                self.poll(self.current[0], True)
            except (OSError, ValueError, Refusal):
                pass
