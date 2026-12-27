"""Local owner only. Feed Git two private pipes, never plaintext scratch files."""
import os
import stat
import subprocess
import sys
import tempfile
from threading import Thread

LIMIT = 8 * 1024 * 1024


def main():
    os.umask(0o077)
    home, path, length = sys.argv[1:]
    split = int(length)
    data = sys.stdin.buffer.read(2 * LIMIT + 1)
    if (not 0 <= split <= LIMIT or not 0 <= len(data) - split <= LIMIT or
            any(p.lower() in ("", ".", "..", ".git") for p in path.split("/"))):
        return 1
    with tempfile.TemporaryDirectory(prefix="review-", dir=home) as scratch:
        names = ["a/" + path, "b/" + path]
        done = [False, False]

        def feed(i, payload):
            fd = os.open(os.path.join(scratch, names[i]), os.O_WRONLY | os.O_NOFOLLOW)
            try:
                if not stat.S_ISFIFO(os.fstat(fd).st_mode):
                    return
                while payload:
                    n = os.write(fd, payload)
                    if not n:
                        return
                    payload = payload[n:]
                done[i] = True
            finally:
                os.close(fd)

        writers = []
        for i, payload in enumerate((memoryview(data)[:split], memoryview(data)[split:])):
            file = os.path.join(scratch, names[i])
            os.makedirs(os.path.dirname(file), mode=0o700)
            os.mkfifo(file, 0o600)
            writer = Thread(target=feed, args=(i, payload), daemon=True)
            writer.start()
            writers.append(writer)
        # No repository discovery, user configuration, diff drivers or hooks.
        result = subprocess.run(
            ["/usr/bin/git", "--no-pager", "-c", "core.quotePath=false", "diff",
             "--no-index", "--no-prefix", "--no-ext-diff", "--no-textconv",
             "--no-color", "--text", "--", *names],
            cwd=scratch, stdin=subprocess.DEVNULL, timeout=15,
            env=dict(PATH="/usr/bin:/bin", LANG="C", HOME=scratch,
                     GIT_CEILING_DIRECTORIES=home, GIT_CONFIG_NOSYSTEM="1",
                     GIT_CONFIG_GLOBAL="/dev/null", GIT_PAGER="cat"))
        for writer in writers:
            writer.join(timeout=1)
        return 0 if result.returncode == 1 and all(done) else 1


if __name__ == "__main__":
    sys.exit(main())
