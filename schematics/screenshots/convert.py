#!/usr/bin/env python3
"""Convert screenshots using only pinned descriptors and anonymous output inodes."""

import ctypes
import os
import re
import signal
import stat
import subprocess
import sys


class Interrupted(Exception):
    pass


starting_child = False
pending_signal = None


def interrupted(signum, _frame):
    global pending_signal
    if starting_child:
        pending_signal = signum
        return
    raise Interrupted(f"interrupted by signal {signum}")


def open_directory(path):
    if not path or "\n" in path:
        raise ValueError("empty or newline-containing directory path")
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
    fd = os.open("/" if path.startswith("/") else ".", flags)
    try:
        for component in path.split("/"):
            if component in ("", "."):
                continue
            next_fd = os.open(component, flags, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        return fd
    except BaseException:
        os.close(fd)
        raise


def run_child(args, input_fd, output_fd=None):
    # Children never receive a user-controlled output pathname. Start a process
    # group so an interrupt can stop the converter before our descriptors close.
    global starting_child, pending_signal
    starting_child = True
    try:
        child = subprocess.Popen(args, stdin=input_fd,
                                 stdout=output_fd if output_fd is not None else subprocess.PIPE,
                                 start_new_session=True)
    except BaseException:
        starting_child = False
        raise
    try:
        starting_child = False
        if pending_signal is not None:
            raise Interrupted(f"interrupted by signal {pending_signal}")
        output, _ = child.communicate()
    except BaseException:
        try:
            os.killpg(child.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        child.wait()
        raise
    if child.returncode:
        raise subprocess.CalledProcessError(child.returncode, args)
    return output


def publish(file_fd, directory_fd, name):
    # Linux linkat(AT_EMPTY_PATH) links the exact anonymous inode. Creation is
    # atomic and fails for *any* existing name, including dangling symlinks.
    libc = ctypes.CDLL(None, use_errno=True)
    linkat = libc.linkat
    linkat.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int,
                       ctypes.c_char_p, ctypes.c_int]
    linkat.restype = ctypes.c_int
    if linkat(file_fd, b"", directory_fd, os.fsencode(name), 0x1000) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error), name)


def convert_one(src_fd, dst_fd, name):
    input_fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
                       dir_fd=src_fd)
    try:
        if not stat.S_ISREG(os.fstat(input_fd).st_mode):
            raise ValueError(f"unsafe input: {name!r}")
        # No name exists to replace, race, clean up, or accidentally unlink.
        output_fd = os.open(".", os.O_TMPFILE | os.O_RDWR | os.O_CLOEXEC, 0o600,
                            dir_fd=dst_fd)
        try:
            run_child(["convert", "-", "-auto-orient", "-resize", "1536x1536>",
                       "-strip", "-quality", "85", "jpeg:-"], input_fd, output_fd)
            if not stat.S_ISREG(os.fstat(output_fd).st_mode) or os.fstat(output_fd).st_size == 0:
                raise ValueError("converter did not produce a regular nonempty image")
            os.lseek(output_fd, 0, os.SEEK_SET)
            dimensions = run_child(["identify", "-format", "%wx%h", "jpeg:-"], output_fd)
            match = re.fullmatch(rb"([0-9]{1,4})x([0-9]{1,4})", dimensions)
            if not match or not all(0 < int(part) <= 1536 for part in match.groups()):
                raise ValueError("invalid output dimensions")
            final = f"{name.rsplit('.', 1)[0]}_{dimensions.decode('ascii')}.jpg"
            publish(output_fd, dst_fd, final)
            print(f"Done: {final!r}", flush=True)
        finally:
            os.close(output_fd)
    finally:
        os.close(input_fd)


def main():
    if len(sys.argv) != 3:
        print(f"Usage: {sys.argv[0]} SOURCE_DIRECTORY DESTINATION_DIRECTORY", file=sys.stderr)
        return 2
    if sys.platform != "linux" or not all(hasattr(os, flag) for flag in
                                           ("O_TMPFILE", "O_NOFOLLOW", "O_DIRECTORY")):
        raise RuntimeError("Linux with O_TMPFILE and no-follow directory descriptors is required")
    for sig in (signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, interrupted)
    src_fd = open_directory(sys.argv[1])
    try:
        dst_fd = open_directory(sys.argv[2])
        try:
            src_stat, dst_stat = os.fstat(src_fd), os.fstat(dst_fd)
            if (src_stat.st_dev, src_stat.st_ino) == (dst_stat.st_dev, dst_stat.st_ino):
                raise ValueError("source and destination must be different directories")
            for name in sorted(os.listdir(src_fd)):
                if name.lower().endswith((".jpg", ".jpeg")):
                    convert_one(src_fd, dst_fd, name)
        finally:
            os.close(dst_fd)
    finally:
        os.close(src_fd)
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except subprocess.CalledProcessError as exc:
        print(f"converter command failed: {exc}", file=sys.stderr)
        sys.exit(exc.returncode if 0 < exc.returncode < 256 else 1)
    except (OSError, ValueError, RuntimeError, Interrupted) as exc:
        print(f"screenshot conversion failed: {exc}", file=sys.stderr)
        sys.exit(1)
