"""Local synthetic fixtures for the owner-only POSIX publication boundary."""
from contextlib import redirect_stdout
from hashlib import sha256
import io
import json
import os
from pathlib import Path
import runpy
import stat
import subprocess
import sys
from unittest.mock import patch

worker = runpy.run_path(str(Path(__file__).resolve().parents[2] / "src" / "posix-files.py"))
root = Path(sys.argv[1])
review = sys.argv[2:] == ["review"]
assert (root.parent if review else root).name.startswith("rp-test-")
assert not review or root.name == "review-copy"
os.umask(0o077)
original, updated = b"old\n", b"new\n"
request = dict(target=str(root), location=worker["state_locations"]([str(root)])[0],
               before=sha256(original).hexdigest(), after=sha256(updated).hexdigest(),
               length=len(updated))


def run(payload=b"", **changes):
    header = json.dumps({**request, **changes}).encode() + b"\n"
    with patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO(header + payload))), \
            redirect_stdout(io.StringIO()) as text:
        worker["local_publication"](not review)
    return json.loads(text.getvalue())


def refuses(reason, *args, **kwargs):
    try:
        run(*args, **kwargs)
    except worker["Refused"] as e:
        assert str(e) == reason, str(e)
    else:
        raise AssertionError("unexpected publication")


if not review:
    # Inspect the two inputs immediately before Git would start. Neither
    # regular files nor a plaintext fallback are permitted, even on failure.
    def observe(args, *, cwd, **_):
        for name, data in zip(args[-2:], (original, updated)):
            pipe = Path(cwd) / name
            assert stat.S_ISFIFO(pipe.lstat().st_mode)
            assert stat.S_IMODE(pipe.stat().st_mode) == 0o600
            assert pipe.read_bytes() == data
        return subprocess.CompletedProcess(args, 2)

    diff = runpy.run_path(str(Path(__file__).resolve().parents[2] / "bin" / "draft-diff.py"))
    with patch.object(subprocess, "run", observe), \
            patch.object(sys, "stdin", io.TextIOWrapper(io.BytesIO(original + updated))), \
            patch.object(sys, "argv", ["diff", str(root), "dir/item", str(len(original))]):
        assert diff["main"]() == 1
    assert not list(root.glob("review-*"))
    dest = root / "change.patch"
    request["path"] = dest.name
    refuses("input", updated[:-1])
    refuses("conflict", updated, location={"chain": [], "origin": None})
    refuses("output", updated, path="demo/other.patch")
    assert not dest.exists()

    def fail(fd):
        assert not dest.exists()
        raise OSError("simulated sync error")

    with patch.object(os, "fsync", fail):
        try:
            run(updated)
        except OSError as error:
            assert str(error) == "simulated sync error"
        else:
            raise AssertionError("expected sync failure")
    assert not dest.exists() and not list(root.glob(".runporter-*"))
    with patch.object(os, "fsync", lambda fd: dest.write_bytes(original)):
        refuses("conflict", updated)
    assert dest.read_bytes() == original and not list(root.glob(".runporter-*"))
    dest.unlink()
    other = root / "existing"
    other.write_bytes(original)
    dest.symlink_to(other)
    refuses("unsafe-type", updated)
    assert other.read_bytes() == original
    dest.unlink()
    assert run(updated) == {"exported": True}
    assert stat.S_IMODE(dest.stat().st_mode) == 0o600
    assert dest.read_bytes() == updated
    sys.exit(0)

request["path"] = "src/nested/item"
dest = root / request["path"]
dest.parent.mkdir(parents=True)
dest.write_bytes(original)
middle = dest.parent.parent
stamp = run()["stamp"]
middle.chmod(0o770)
refuses("shared-target")
refuses("shared-target", updated, expected=stamp)
middle.chmod(0o700)
with patch.object(os, "fsync", lambda fd: middle.chmod(0o770)):
    refuses("shared-target", updated, expected=stamp)
middle.chmod(0o700)
assert dest.read_bytes() == original and not list(dest.parent.glob(".runporter-*"))
for mode in (0o440, 0o660, 0o4600):
    dest.chmod(mode)
    refuses("unsafe-mode")
dest.chmod(0o640)
if sys.platform == "darwin":
    subprocess.run(["/bin/chmod", "+a", "everyone allow add_file", middle], check=True)
    refuses("unsafe-acl")
    subprocess.run(["/bin/chmod", "-N", middle], check=True)
    subprocess.run(["/bin/chmod", "+a", "everyone deny delete", middle], check=True)
    run()
    subprocess.run(["/bin/chmod", "-N", middle], check=True)
    subprocess.run(["/bin/chmod", "+a", "everyone deny write", dest], check=True)
    refuses("unsafe-acl")
    subprocess.run(["/bin/chmod", "-N", dest], check=True)
    subprocess.run(["/usr/bin/xattr", "-w", "user.fixture", "test", dest], check=True)
    refuses("unsafe-metadata")
    subprocess.run(["/usr/bin/xattr", "-d", "user.fixture", dest], check=True)
else:
    os.setxattr(dest, "user.fixture", b"test")
    refuses("unsafe-metadata")
    os.removexattr(dest, "user.fixture")
assert dest.read_bytes() == original
# Exercise a real gid adjustment whenever the test account has another group.
other_groups = set(os.getgroups()) - {dest.stat().st_gid}
if other_groups:
    os.chown(dest, -1, min(other_groups))
gid = dest.stat().st_gid
stamp = run()["stamp"]
with patch.object(os, "fsync", lambda fd: (root / ".git/HEAD").write_text("1" * 40 + "\n")):
    refuses("conflict", updated, expected=stamp)
assert dest.read_bytes() == original
stamp = run()["stamp"]
run(updated, expected=stamp)
assert dest.read_bytes() == updated
assert dest.stat().st_gid == gid and stat.S_IMODE(dest.stat().st_mode) == 0o640
