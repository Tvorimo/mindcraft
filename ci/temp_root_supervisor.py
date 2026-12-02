#!/usr/bin/env python3
"""Own and reap a CI command's entire Linux descendant tree.

The node parent alone owns the temporary directory. This process is a subreaper
and reports success only after waitpid proves that it has no children left.
"""
import ctypes
import errno
import fcntl
import json
import os
import re
import select
import secrets
import signal
import stat
import subprocess
import sys
import time


IDENTITY_NUMBERS = frozenset(('dev', 'ino', 'uid', 'markerDev', 'markerIno',
                              'lockDev', 'lockIno', 'stateDev', 'stateIno',
                              'leasesDev', 'leasesIno'))
IDENTITY_FIELDS = IDENTITY_NUMBERS | {'canonical', 'marker'}
ROOT_METADATA = frozenset(('.mindcraft-ci-marker', '.mindcraft-ci-lock',
                           '.mindcraft-ci-state', '.mindcraft-ci-closing',
                           '.mindcraft-ci-leases'))


def unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise RuntimeError('duplicate temporary identity field: ' + key)
        result[key] = value
    return result


def context():
    root = os.environ['MINDCRAFT_CI_TMP_ROOT']
    marker = os.environ['MINDCRAFT_CI_TMP_MARKER']
    identity = json.loads(os.environ['MINDCRAFT_CI_TMP_IDENTITY'], object_pairs_hook=unique_object)
    if (not isinstance(identity, dict) or set(identity) != IDENTITY_FIELDS
            or any(type(identity[key]) is not int or identity[key] < 0 for key in IDENTITY_NUMBERS)
            or identity['uid'] != os.getuid()):
        raise RuntimeError('invalid or unrecognized temporary identity fields')
    if (os.path.dirname(root) != '/tmp' or os.path.realpath(root) != root
            or not re.fullmatch(r'[0-9a-f]{64}', marker) or identity['canonical'] != root
            or identity['marker'] != marker):
        raise RuntimeError('invalid temporary root')
    return root, marker, identity


def validate_context(root, marker, identity, lock_fd=None):
    def check(name, dev, ino, kind):
        st = os.lstat(os.path.join(root, name))
        if (st.st_dev != identity[dev] or st.st_ino != identity[ino]
                or st.st_uid != os.getuid() or st.st_mode & 0o077 or not kind(st.st_mode)):
            raise RuntimeError('temporary root or lifecycle identity changed: ' + name)
        return st
    check('', 'dev', 'ino', stat.S_ISDIR)
    check('.mindcraft-ci-marker', 'markerDev', 'markerIno', stat.S_ISREG)
    lock = check('.mindcraft-ci-lock', 'lockDev', 'lockIno', stat.S_ISREG)
    # The inode is renamed, not rewritten, when cleanup enters closing.
    # Exactly one name must exist; both or neither are unsafe.
    state = os.path.join(root, '.mindcraft-ci-state')
    closing = os.path.join(root, '.mindcraft-ci-closing')
    if os.path.lexists(state) == os.path.lexists(closing):
        raise RuntimeError('invalid temporary lifecycle state')
    check('.mindcraft-ci-state' if os.path.lexists(state) else '.mindcraft-ci-closing',
          'stateDev', 'stateIno', stat.S_ISREG)
    check('.mindcraft-ci-leases', 'leasesDev', 'leasesIno', stat.S_ISDIR)
    if lock_fd is not None and (os.fstat(lock_fd).st_dev, os.fstat(lock_fd).st_ino) != (lock.st_dev, lock.st_ino):
        raise RuntimeError('temporary lifecycle lock was replaced')
    with open(os.path.join(root, '.mindcraft-ci-marker'), encoding='ascii') as stream:
        if stream.read() != marker:
            raise RuntimeError('temporary marker changed')
    if os.path.realpath(root) != root:
        raise RuntimeError('temporary root path changed')


def bounded_flock(fd, operation, message):
    deadline = time.monotonic() + 5
    while True:
        try:
            fcntl.flock(fd, operation | fcntl.LOCK_NB)
            return
        except BlockingIOError:
            if time.monotonic() >= deadline:
                raise RuntimeError(message)
            time.sleep(0.05)


def lock_context(exclusive=False):
    root, marker, identity = context()
    fd = os.open(os.path.join(root, '.mindcraft-ci-lock'), os.O_RDONLY | os.O_NOFOLLOW)
    try:
        # A finite wait prevents one live borrower from hanging the owner forever.
        bounded_flock(fd, fcntl.LOCK_EX if exclusive else fcntl.LOCK_SH,
                      'timed out waiting for CI temporary borrowers')
        validate_context(root, marker, identity, fd)
        return root, marker, identity, fd
    except BaseException:
        os.close(fd)
        raise


def active(root):
    if os.path.lexists(os.path.join(root, '.mindcraft-ci-closing')):
        raise RuntimeError('CI temporary context is closing')
    with open(os.path.join(root, '.mindcraft-ci-state'), encoding='ascii') as stream:
        if stream.read() != 'active\n':
            raise RuntimeError('CI temporary context is closing')


def check_lease():
    root, marker, identity = context()
    token = os.environ.get('MINDCRAFT_CI_TMP_LEASE', '')
    if not re.fullmatch(r'[0-9a-f]{64}', token):
        raise RuntimeError('missing supervisor lease')
    root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        bounded_flock(root_fd, fcntl.LOCK_EX, 'timed out waiting for lifecycle interlock')
        check_lease_locked(root, marker, identity, token)
    finally:
        os.close(root_fd)


def check_lease_locked(root, marker, identity, token):
    validate_context(root, marker, identity)
    record = os.path.join(root, '.mindcraft-ci-leases', token)
    probe = os.open(record, os.O_RDONLY | os.O_NOFOLLOW)
    try:
        st = os.fstat(probe)
        inherited = os.fstat(9)
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o077:
            raise RuntimeError('invalid supervisor lease record')
        with os.fdopen(os.dup(probe), encoding='ascii') as stream:
            info = json.load(stream)
        if (not stat.S_ISFIFO(inherited.st_mode)
                or [inherited.st_dev, inherited.st_ino] != info['pipe']
                or fcntl.fcntl(9, fcntl.F_GETFL) & os.O_ACCMODE != os.O_RDONLY):
            raise RuntimeError('invalid supervisor lease descriptor')
        # Only the supervisor holds the writer. Pipe readers cannot shut down
        # the write side while retaining the capability as sockets can.
        poll = select.poll()
        poll.register(9, select.POLLHUP | select.POLLERR)
        if poll.poll(0):
            raise RuntimeError('supervisor lease peer has closed')
        validate_context(root, marker, identity)
        current = os.lstat(record)
        if (current.st_dev, current.st_ino) != (st.st_dev, st.st_ino):
            raise RuntimeError('supervisor lease record was replaced')
        active(root)
    finally:
        os.close(probe)


def open_beneath(fd, name, flags):
    # openat2 RESOLVE_NO_XDEV also rejects bind mounts on the same device.
    class How(ctypes.Structure):
        _fields_ = [('flags', ctypes.c_uint64), ('mode', ctypes.c_uint64), ('resolve', ctypes.c_uint64)]
    how = How(flags | os.O_CLOEXEC | os.O_NOFOLLOW, 0, 0x01 | 0x02 | 0x08)
    libc = ctypes.CDLL(None, use_errno=True)
    result = libc.syscall(437, fd, os.fsencode(name), ctypes.byref(how), ctypes.sizeof(how))
    if result < 0:
        raise OSError(ctypes.get_errno(), 'mount-safe openat2 failed', name)
    return result


def walk_tree(fd, remove=False, root_level=False):
    # Preflight first, then repeat the same mount-safe traversal during removal.
    names = os.listdir(fd)
    if root_level:
        # Keep recovery metadata as long as possible if traversal fails.
        priority = {'.mindcraft-ci-leases': 2,
                    '.mindcraft-ci-state': 4, '.mindcraft-ci-closing': 4,
                    '.mindcraft-ci-marker': 5, '.mindcraft-ci-lock': 6}
        names.sort(key=lambda name: priority.get(name, 0))
    for name in names:
        # Legacy and future resource protocols use this reserved namespace.
        # The generic supervisor cannot prove their resources are gone, even
        # if a record is empty, malformed, partial, or a symlink.
        if name.startswith('.mindcraft-ci') and not (root_level and name in ROOT_METADATA):
            raise RuntimeError('unrecognized reserved CI metadata: ' + name)
        child = open_beneath(fd, name, os.O_PATH)
        try:
            info = os.fstat(child)
            if stat.S_ISDIR(info.st_mode):
                directory = open_beneath(fd, name, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    if (os.fstat(directory).st_dev, os.fstat(directory).st_ino) != (info.st_dev, info.st_ino):
                        raise RuntimeError('directory changed during cleanup')
                    walk_tree(directory, remove)
                finally:
                    os.close(directory)
            if remove:
                current = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if (current.st_dev, current.st_ino) != (info.st_dev, info.st_ino):
                    raise RuntimeError('entry changed during cleanup')
                if stat.S_ISDIR(info.st_mode):
                    os.rmdir(name, dir_fd=fd)
                else:
                    os.unlink(name, dir_fd=fd)
        finally:
            os.close(child)


def cleanup():
    root, marker, identity, lock_fd = lock_context(exclusive=True)
    try:
        root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            bounded_flock(root_fd, fcntl.LOCK_EX, 'timed out waiting for lifecycle interlock')
            validate_context(root, marker, identity, lock_fd)
            state_name = '.mindcraft-ci-state'
            closing_name = '.mindcraft-ci-closing'
            is_closing = os.path.lexists(os.path.join(root, closing_name))
            state_fd = os.open(closing_name if is_closing else state_name, os.O_RDONLY | os.O_NOFOLLOW, dir_fd=root_fd)
            try:
                if (os.fstat(state_fd).st_dev, os.fstat(state_fd).st_ino) != (identity['stateDev'], identity['stateIno']):
                    raise RuntimeError('lifecycle state changed')
                if os.read(state_fd, 32) != b'active\n':
                    raise RuntimeError('invalid lifecycle state')
            finally:
                os.close(state_fd)
            if not is_closing:
                # A crash leaves either active or closing, both pinned. Once
                # cleanup begins, no new borrower may enter even on refusal.
                os.rename(state_name, closing_name, src_dir_fd=root_fd, dst_dir_fd=root_fd)
                os.fsync(root_fd)
            validate_context(root, marker, identity, lock_fd)
            if os.listdir(os.path.join(root, '.mindcraft-ci-leases')):
                raise RuntimeError('uncertain borrower supervision; manual recovery required')
            tmp_fd = os.open('/tmp', os.O_RDONLY | os.O_DIRECTORY)
            try:
                checked = open_beneath(tmp_fd, os.path.basename(root), os.O_RDONLY | os.O_DIRECTORY)
                try:
                    if (os.fstat(checked).st_dev, os.fstat(checked).st_ino) != (identity['dev'], identity['ino']):
                        raise RuntimeError('temporary root changed')
                    walk_tree(checked, root_level=True)
                    validate_context(root, marker, identity, lock_fd)
                    walk_tree(checked, remove=True, root_level=True)
                    current = os.stat(os.path.basename(root), dir_fd=tmp_fd, follow_symlinks=False)
                    if (current.st_dev, current.st_ino) != (identity['dev'], identity['ino']):
                        raise RuntimeError('temporary root path changed during cleanup')
                    os.rmdir(os.path.basename(root), dir_fd=tmp_fd)
                finally:
                    os.close(checked)
            finally:
                os.close(tmp_fd)
        finally:
            os.close(root_fd)
    finally:
        os.close(lock_fd)


def supervise(lease_fd=None):
    # Before spawning anything, failure cannot leave descendants behind.
    result = {'safe': True, 'code': None, 'signal': None}
    child_pid = None
    try:
        if os.getpgrp() != os.getpid() or os.getsid(0) != os.getpid():
            raise RuntimeError('supervisor requires its own session and process group')
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(36, 1, 0, 0, 0) != 0:  # PR_SET_CHILD_SUBREAPER
            raise OSError(ctypes.get_errno(), 'cannot become a child subreaper')
        if not all(hasattr(libc, name) for name in ('pidfd_open', 'pidfd_send_signal', 'waitid')):
            raise RuntimeError('libc pidfd support is required for safe descendant signalling')
        for sig in (signal.SIGINT, signal.SIGTERM):
            signal.signal(sig, lambda *_: None)
        # No command may start until the owner has had a chance to process
        # signals while this supervisor was being spawned and initialized.
        os.write(3, b'READY\n')
        control = b''
        while b'\n' not in control:
            byte = os.read(0, 1)
            if not byte:
                raise RuntimeError('control closed before launch authorization')
            control += byte
            if len(control) > 64:
                raise RuntimeError('invalid launch control message')
        request = control.strip()
        if request in (b'SIGINT', b'SIGTERM'):
            result['signal'] = request.decode('ascii')
            return result
        if request != b'START':
            raise RuntimeError('invalid launch control message')
        try:
            child = subprocess.Popen(sys.argv[1:], stdin=4, pass_fds=(() if lease_fd is None else (lease_fd,)))
        except OSError as error:
            result.update(safe=True, error=str(error))
            return result
        finally:
            if lease_fd is not None:
                os.close(lease_fd)
        child_pid = child.pid
        result['safe'] = False
        stopping = None
        deadline = None
        sent = set()
        control_open = True
        control = b''
        while True:
            if control_open:
                ready, _, _ = select.select([0], [], [], 0.05)
                if ready:
                    chunk = os.read(0, 4096)
                    if not chunk:
                        control_open = False
                        messages = [b'SIGTERM']
                    else:
                        control += chunk
                        messages = control.split(b'\n')
                        control = messages.pop()
                    for message in messages:
                        requested = {b'SIGINT': signal.SIGINT, b'SIGTERM': signal.SIGTERM}.get(message.strip())
                        if requested and not stopping:
                            stopping = requested
                            deadline = time.monotonic() + 30
                            os.killpg(os.getpgrp(), requested)  # This live process pins the group ID.
            else:
                time.sleep(0.05)
            while True:
                try:
                    pid, status = os.waitpid(-1, os.WNOHANG)
                except ChildProcessError:
                    result['safe'] = True
                    return result
                if not pid:
                    break
                sent.discard(pid)
                if pid == child_pid:
                    if os.WIFSIGNALED(status):
                        number = os.WTERMSIG(status)
                        result['signalNumber'] = number
                        try:
                            result['signal'] = signal.Signals(number).name
                        except ValueError:
                            result['signal'] = str(number)
                    else:
                        result['code'] = os.WEXITSTATUS(status)
                    if not stopping:
                        # Stop stragglers in the original group; detached workers may finish.
                        os.killpg(os.getpgrp(), signal.SIGTERM)
                        deadline = time.monotonic() + 30
            if stopping:
                # Only adopted/direct children are considered. waitid on the pidfd
                # proves ownership before signalling, even if a numeric PID was reused.
                # The direct child may have left the group and missed the broadcast.
                with open(f'/proc/self/task/{os.getpid()}/children', encoding='ascii') as stream:
                    children = [int(pid) for pid in stream.read().split()]
                for pid in children:
                    if pid in sent:
                        continue
                    fd = libc.pidfd_open(pid, 0)
                    if fd < 0:
                        if ctypes.get_errno() == errno.ESRCH:
                            continue
                        raise OSError(ctypes.get_errno(), 'pidfd_open failed')
                    try:
                        info = ctypes.create_string_buffer(128)  # Linux siginfo_t
                        if libc.waitid(3, fd, info, os.WEXITED | os.WNOHANG | os.WNOWAIT) != 0:  # P_PIDFD
                            err = ctypes.get_errno()
                            if err in (errno.ESRCH, errno.ECHILD):
                                continue
                            raise OSError(err, 'pidfd waitid failed')
                        if os.getpgid(pid) != os.getpgrp():
                            if libc.pidfd_send_signal(fd, int(stopping), None, 0) != 0:
                                err = ctypes.get_errno()
                                if err != errno.ESRCH:
                                    raise OSError(err, 'pidfd signal failed')
                        sent.add(pid)
                    except (ProcessLookupError, ChildProcessError):
                        pass
                    finally:
                        os.close(fd)
            if deadline and time.monotonic() >= deadline:
                raise RuntimeError('descendants did not exit before the deadline')
    except Exception as error:
        result['error'] = str(error)
        return result


def main():
    if not os.environ.get('MINDCRAFT_CI_TMP_ROOT'):
        return supervise()
    root, marker, identity, lock_fd = lock_context()
    token = None
    root_fd = None
    lease_fd = None
    peer = None
    capability = None
    fd9_ready = False
    result = None
    try:
        root_fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        bounded_flock(root_fd, fcntl.LOCK_EX, 'timed out waiting for lifecycle interlock')
        validate_context(root, marker, identity, lock_fd)
        active(root)
        for key in ('TMPDIR', 'TMP', 'TEMP', 'HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'):
            directory = os.environ[key]
            if not directory.startswith(root + '/') or os.path.realpath(directory) != directory:
                raise RuntimeError('unsafe CI environment: ' + key)
            st = os.lstat(directory)
            if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o022:
                raise RuntimeError('unsafe CI environment: ' + key)
        token = secrets.token_hex(32)
        leases_fd = os.open('.mindcraft-ci-leases', os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=root_fd)
        try:
            lease_fd = os.open(token, os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=leases_fd)
            capability, peer = os.pipe2(os.O_CLOEXEC | os.O_NONBLOCK)
            cap_stat = os.fstat(capability)
            os.write(lease_fd, json.dumps({'pipe': [cap_stat.st_dev, cap_stat.st_ino]}).encode('ascii'))
            os.fsync(lease_fd)
            os.fsync(leases_fd)
        finally:
            os.close(leases_fd)
        fcntl.flock(root_fd, fcntl.LOCK_UN)
        # The supervisor alone holds the peer. Entry points inherit fd 9 as an
        # unforgeable (without modifying the private root) live capability.
        if lock_fd == 9:
            lock_fd = fcntl.fcntl(lock_fd, fcntl.F_DUPFD_CLOEXEC, 10)
        if root_fd == 9:
            root_fd = fcntl.fcntl(root_fd, fcntl.F_DUPFD_CLOEXEC, 10)
        if lease_fd == 9:
            lease_fd = fcntl.fcntl(lease_fd, fcntl.F_DUPFD_CLOEXEC, 10)
        if peer == 9:
            peer = fcntl.fcntl(9, fcntl.F_DUPFD_CLOEXEC, 10)
        if capability != 9:
            os.dup2(capability, 9, inheritable=True)
        else:
            os.set_inheritable(9, True)
        fd9_ready = True
        os.environ['MINDCRAFT_CI_TMP_LEASE'] = token
        if capability != 9:
            os.close(capability)
        capability = None
        # supervise closes fd 9 immediately after Popen, including spawn failure.
        try:
            result = supervise(9)
        finally:
            # Authorization can be cancelled before Popen closes fd 9.
            try:
                os.close(9)
            except OSError as error:
                if error.errno != errno.EBADF:
                    raise
            fd9_ready = False
        return result
    finally:
        if token and result and result['safe']:
            try:
                # Serialize the final no-reader observation and record removal
                # with checks. A reader reopened after the observation cannot
                # pass a check after the record has been removed.
                deadline = time.monotonic() + 5
                poll = select.poll()
                poll.register(peer, select.POLLHUP | select.POLLERR)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not poll.poll(max(1, int(remaining * 1000))):
                        raise RuntimeError('temporary lease capability remains open')
                    bounded_flock(root_fd, fcntl.LOCK_EX, 'timed out waiting for lifecycle interlock')
                    try:
                        validate_context(root, marker, identity, lock_fd)
                        if poll.poll(0):
                            record = os.path.join(root, '.mindcraft-ci-leases', token)
                            st = os.lstat(record)
                            if (st.st_dev, st.st_ino) != (os.fstat(lease_fd).st_dev, os.fstat(lease_fd).st_ino):
                                raise RuntimeError('borrower record was replaced')
                            os.unlink(record)
                            break
                    finally:
                        fcntl.flock(root_fd, fcntl.LOCK_UN)
            except Exception as error:
                result['safe'] = False
                result['error'] = f'cannot release borrower record: {error}'
        if root_fd is not None:
            os.close(root_fd)
        if fd9_ready and capability != 9:
            os.close(9)
        if capability is not None:
            os.close(capability)
        if peer is not None:
            os.close(peer)
        if lease_fd is not None:
            os.close(lease_fd)
        os.close(lock_fd)


if __name__ == '__main__':
    if len(sys.argv) > 1 and sys.argv[1] == '--check-lease':
        try:
            check_lease()
        except Exception as error:
            print(f'CI temporary lease: {error}', file=sys.stderr)
            sys.exit(1)
        sys.exit(0)
    if sys.argv[1:] == ['--cleanup']:
        try:
            cleanup()
        except Exception as error:
            print(f'CI temporary cleanup: {error}', file=sys.stderr)
            sys.exit(1)
        sys.exit(0)
    try:
        answer = main()
    except Exception as error:
        answer = {'safe': True, 'code': 1, 'signal': None, 'error': str(error)}
    with os.fdopen(3, 'w', encoding='utf8') as report:
        json.dump(answer, report)
        report.write('\n')
