#!/usr/bin/env python3
"""
Lightweight Real PTY Bridge for macOS/Linux without native C++ addons.
- FD 0 (stdin): raw bytes written directly to the PTY master
- FD 1 (stdout): raw bytes read from the PTY master
- FD 3 (control pipe): newline-delimited JSON resize messages: {"cols": 120, "rows": 32}
"""
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios


def set_winsize(fd: int, rows: int, cols: int) -> None:
    winsize = struct.pack("HHHH", max(4, rows), max(10, cols), 0, 0)
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    except OSError:
        pass


def main() -> int:
    shell = os.environ.get("SHELL", "/bin/zsh")
    cwd = sys.argv[1] if len(sys.argv) > 1 else os.getcwd()
    cols = int(sys.argv[2]) if len(sys.argv) > 2 else 100
    rows = int(sys.argv[3]) if len(sys.argv) > 3 else 28

    master_fd, slave_fd = pty.openpty()
    set_winsize(master_fd, rows, cols)

    pid = os.fork()
    if pid == 0:
        os.setsid()
        try:
            fcntl.ioctl(slave_fd, termios.TIOCSCTTY, 0)
        except OSError:
            pass
        os.dup2(slave_fd, 0)
        os.dup2(slave_fd, 1)
        os.dup2(slave_fd, 2)
        for fd in (master_fd, slave_fd, 3):
            try:
                os.close(fd)
            except OSError:
                pass
        os.chdir(cwd)
        env = os.environ.copy()
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("COLORTERM", "truecolor")
        os.execvpe(shell, [shell, "-i"], env)
        os._exit(1)

    os.close(slave_fd)

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    ctrl_fd = 3
    has_ctrl = True
    try:
        os.fstat(ctrl_fd)
    except OSError:
        has_ctrl = False

    ctrl_buf = b""
    stdin_open = True

    def cleanup(*_args) -> None:
        try:
            os.killpg(pid, signal.SIGTERM)
        except OSError:
            pass

    signal.signal(signal.SIGTERM, cleanup)
    signal.signal(signal.SIGINT, cleanup)

    while True:
        read_fds = [master_fd]
        if stdin_open:
            read_fds.append(stdin_fd)
        if has_ctrl:
            read_fds.append(ctrl_fd)

        try:
            rlist, _, _ = select.select(read_fds, [], [], 0.25)
        except (OSError, ValueError):
            break

        if master_fd in rlist:
            try:
                data = os.read(master_fd, 16384)
            except OSError as e:
                if e.errno == errno.EIO:
                    break
                break
            if not data:
                break
            os.write(stdout_fd, data)

        if stdin_open and stdin_fd in rlist:
            try:
                data = os.read(stdin_fd, 16384)
            except OSError:
                stdin_open = False
                data = b""
            if not data:
                stdin_open = False
            else:
                os.write(master_fd, data)

        if has_ctrl and ctrl_fd in rlist:
            try:
                chunk = os.read(ctrl_fd, 4096)
            except OSError:
                has_ctrl = False
                chunk = b""
            if not chunk:
                has_ctrl = False
            else:
                ctrl_buf += chunk
                while b"\n" in ctrl_buf:
                    line, ctrl_buf = ctrl_buf.split(b"\n", 1)
                    try:
                        msg = json.loads(line.decode("utf-8"))
                        if "cols" in msg and "rows" in msg:
                            set_winsize(master_fd, int(msg["rows"]), int(msg["cols"]))
                            os.killpg(pid, signal.SIGWINCH)
                    except Exception:
                        pass

        # Check if shell exited
        try:
            wpid, _status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                break
        except ChildProcessError:
            break

    try:
        os.close(master_fd)
    except OSError:
        pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
