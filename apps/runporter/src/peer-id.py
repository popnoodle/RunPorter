"""Read credentials from a duplicate of the connected Unix socket, never from its byte stream."""
import ctypes
import socket
import struct
import sys


def peer_uid(sock):
    if sock.family != socket.AF_UNIX or sock.type != socket.SOCK_STREAM:
        raise ValueError("expected local stream")
    if sys.platform == "linux":
        credentials = sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12)
        pid, uid, _ = struct.unpack("=iII", credentials)
        if pid <= 0:
            raise ValueError("unidentified process")
        return uid
    if sys.platform == "darwin":
        uid, gid = ctypes.c_uint(), ctypes.c_uint()
        if ctypes.CDLL(None).getpeereid(sock.fileno(), ctypes.byref(uid), ctypes.byref(gid)):
            raise ValueError("unidentified peer")
        return uid.value
    raise ValueError("unsupported platform")


if __name__ == "__main__":
    with socket.socket(fileno=3) as connection:
        print(peer_uid(connection))
