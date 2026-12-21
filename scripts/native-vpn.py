#!/usr/bin/python3
"""Linux native engine launcher. Only the Hub and selected gate cross namespaces."""
import asyncio
import ctypes
import fcntl
import os
import socket
import struct
import sys


async def relay(reader, writer):
    port = writer.get_extra_info("sockname")[1]

    async def copy(src, dst):
        while data := await src.read(65536):
            dst.write(data)
            await dst.drain()
        dst.write_eof()

    try:
        remote, upstream = await asyncio.wait_for(
            asyncio.open_connection("127.0.0.1", port), 5)
        try:
            await asyncio.gather(copy(reader, upstream), copy(remote, writer))
        finally:
            upstream.close()
    except (OSError, asyncio.TimeoutError):
        pass
    finally:
        writer.close()


async def serve(control, owner):
    # Listen on sockets created inside the isolated namespace. Outbound
    # connections are opened here, in the original namespace, on loopback only.
    _, fds, _, _ = socket.recv_fds(control, 1, 2)
    if len(fds) != 2:
        raise RuntimeError("missing VPN or Hub listener")
    servers = [await asyncio.start_server(relay, sock=socket.socket(fileno=fd))
               for fd in fds]
    control.sendall(b"1")
    control.close()
    done = asyncio.Event()
    asyncio.get_running_loop().add_reader(owner, done.set)
    await done.wait()
    for server in servers:
        server.close()


def main():
    ports = [int(sys.argv[1]), int(sys.argv[2])]
    owner = os.pidfd_open(os.getpid())
    local, host = socket.socketpair()
    if not os.fork():
        local.close()
        # Avoid keeping the CLI's stdio open after it exits.
        with open(os.devnull, "r+b") as null:
            for fd in (0, 1, 2):
                os.dup2(null.fileno(), fd)
        asyncio.run(serve(host, owner))
        os._exit(0)

    host.close()
    os.close(owner)
    uid, gid = os.getuid(), os.getgid()
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.unshare(0x10000000 | 0x40000000):  # CLONE_NEWUSER | CLONE_NEWNET
        raise OSError(ctypes.get_errno(), "VPN network isolation failed")
    for name, value in [("setgroups", "deny"), ("uid_map", f"{uid} {uid} 1"),
                        ("gid_map", f"{gid} {gid} 1")]:
        with open("/proc/self/" + name, "w") as mapping:
            mapping.write(value)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        fcntl.ioctl(sock, 0x8914, struct.pack("16sH22x", b"lo", 1))  # SIOCSIFFLAGS
    listeners = []
    for port in ports:
        sock = socket.socket()
        sock.bind(("127.0.0.1", port))
        sock.listen()
        listeners.append(sock)
    socket.send_fds(local, [b"1"], [s.fileno() for s in listeners])
    local.settimeout(5)
    if local.recv(1) != b"1":
        raise RuntimeError("VPN bridge failed")
    local.close()
    os.execvp(sys.argv[3], sys.argv[3:])


if __name__ == "__main__":
    main()
