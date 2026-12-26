"""Use synthetic mount entries and observe lookup calls without mounting anything."""
import os
import sys
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
from unittest.mock import patch

spec = spec_from_file_location("files", Path(__file__).parent.parent / "src" / "posix-files.py")
files = module_from_spec(spec)
spec.loader.exec_module(files)

root = sys.argv[1]
table = files.mounts()
fd = files.register(root, table)
try:
    boundary = root + "/share"
    with patch.object(files, "local_mounts", return_value=[
            ("/", True), (boundary, True), (boundary, True)]):
        assert not files.mounts()[boundary]

    def observed(fn):
        def record(*args, **kwargs):
            if "share" in args:
                raise AssertionError("accessed a blocked component")
            return fn(*args, **kwargs)
        return record

    with patch.object(files, "open_child", observed(files.open_child)), \
            patch.object(os, "stat", observed(os.stat)):
        for local in (True, False):
            for path in ("share", "share/file", "share/subdir/file"):
                try:
                    ref = {"root": 0, "path": path}
                    with files.resolve([(root, fd)], ref, {**table, boundary: local}):
                        raise AssertionError("accepted a nested mount")
                except files.Refused as error:
                    assert str(error) == "mount"
        try:
            files.register(boundary, {**table, boundary: False})
            raise AssertionError("registered a remote root")
        except files.Refused as error:
            assert str(error) == "mount"
    os.mkfifo(root + "/pipe", 0o600)
finally:
    os.close(fd)
