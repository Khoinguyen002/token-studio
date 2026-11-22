#!/usr/bin/env python3
"""
Dedicated PTY Task Runner for BackgroundTaskManager.
Usage: pty_task_bridge.py <cwd> <cols> <rows> -- <cmd> [args...]

Differences from interactive terminal pty_bridge.py:
- Runs the explicit command without forcing an interactive login shell (-i).
- Drains trailing PTY output until EIO after the child exits.
- Propagates the exact child exit code (or 128 + signal) as this script exit code.
"""
import errno
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time


def set_winsize(fd: int, rows: int, cols: int) -> None:
    winsize = struct.pack("HHHH", max(4, rows), max(10, cols), 0, 0)
    try:
        fcntl.ioctl(fd, termios.TIOCSWINSZ, winsize)
    except OSError:
        pass


def decode_wait_status(status: int) -> int:
    if os.WIFEXITED(status):
        return os.WEXITSTATUS(status)
    if os.WIFSIGNALED(status):
        return 128 + os.WTERMSIG(status)
    return 1


def main() -> int:
    argv = sys.argv[1:]
    if "--" not in argv:
        sys.stderr.write("Usage: pty_task_bridge.py <cwd> <cols> <rows> -- <cmd> [args...]\n")
        return 2
    sep = argv.index("--")
    meta = argv[:sep]
    cmd = argv[sep + 1 :]
    if len(meta) < 3 or not cmd:
        sys.stderr.write("Usage: pty_task_bridge.py <cwd> <cols> <rows> -- <cmd> [args...]\n")
        return 2

    cwd = meta[0]
    cols = int(meta[1])
    rows = int(meta[2])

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
        for fd in (master_fd, slave_fd):
            try:
                os.close(fd)
            except OSError:
                pass
        os.chdir(cwd)
        env = os.environ.copy()
        env.setdefault("TERM", "xterm-256color")
        env.setdefault("COLORTERM", "truecolor")
        os.execvpe(cmd[0], cmd, env)
        os._exit(127)

    os.close(slave_fd)

    flags = fcntl.fcntl(master_fd, fcntl.F_GETFL)
    fcntl.fcntl(master_fd, fcntl.F_SETFL, flags | os.O_NONBLOCK)

    stdin_fd = sys.stdin.fileno()
    stdout_fd = sys.stdout.fileno()
    stdin_open = True
    child_status = None
    master_eof = False
    sigterm_at = None

    def forward_sig(signum: int, _frame) -> None:
        nonlocal sigterm_at
        if sigterm_at is None:
            sigterm_at = time.monotonic()
        try:
            os.killpg(pid, signum)
        except OSError:
            pass

    signal.signal(signal.SIGTERM, forward_sig)
    signal.signal(signal.SIGINT, forward_sig)

    while not master_eof:
        read_fds = [master_fd]
        if stdin_open and child_status is None:
            read_fds.append(stdin_fd)

        try:
            rlist, _, _ = select.select(read_fds, [], [], 0.1)
        except InterruptedError:
            continue
        except (OSError, ValueError):
            break

        if master_fd in rlist:
            while True:
                try:
                    data = os.read(master_fd, 16384)
                except BlockingIOError:
                    break
                except OSError as e:
                    if e.errno in (errno.EIO, errno.EBADF):
                        master_eof = True
                    elif e.errno == errno.EAGAIN:
                        pass
                    else:
                        master_eof = True
                    break
                if not data:
                    master_eof = True
                    break
                os.write(stdout_fd, data)
                sys.stdout.flush()

        if stdin_open and stdin_fd in rlist:
            try:
                data = os.read(stdin_fd, 16384)
            except OSError:
                stdin_open = False
                data = b""
            if not data:
                stdin_open = False
            else:
                try:
                    os.write(master_fd, data)
                except OSError:
                    stdin_open = False

        if child_status is None and sigterm_at is not None and (time.monotonic() - sigterm_at) >= 1.0:
            try:
                os.killpg(pid, signal.SIGKILL)
            except OSError:
                pass

        if child_status is None:
            try:
                wpid, st = os.waitpid(pid, os.WNOHANG)
                if wpid == pid:
                    child_status = st
            except ChildProcessError:
                child_status = 0

        if child_status is not None and not master_eof:
            while True:
                try:
                    data = os.read(master_fd, 16384)
                except (BlockingIOError, OSError):
                    master_eof = True
                    break
                if not data:
                    master_eof = True
                    break
                os.write(stdout_fd, data)
                sys.stdout.flush()

    if child_status is None:
        try:
            _, st = os.waitpid(pid, 0)
            child_status = st
        except ChildProcessError:
            child_status = 0

    try:
        os.close(master_fd)
    except OSError:
        pass

    return decode_wait_status(child_status)


if __name__ == "__main__":
    sys.exit(main())
