"""Share API-owned files in one validated project with its rootless worker.

Runs as the API account. Linux POSIX ACL xattrs use the public little-endian
layout in linux/posix_acl_xattr.h. File descriptors pin the objects being
changed. No recursive chmod, chown, sudo, or dependency on a shell parser.
"""
import contextlib
import errno
import fcntl
import os
import stat
import struct
import sys


OWNER, USER, GROUP, NAMED_GROUP, MASK, OTHER = 1, 2, 4, 8, 16, 32
NO_ID = 0xffffffff
ACCESS = "system.posix_acl_access"
DEFAULT = "system.posix_acl_default"
ENTRY = struct.Struct("<HHI")
VERSION = struct.pack("<I", 2)
NOFOLLOW = os.O_NOFOLLOW | os.O_CLOEXEC
PROTECTED = {".git", ".agents", ".codex"}


def base(owner, group, other):
    return {(OWNER, NO_ID): owner, (GROUP, NO_ID): group, (OTHER, NO_ID): other}


def grant(path, attr, seed, users):
    try:
        raw = os.getxattr(path, attr)
    except OSError as exc:
        if exc.errno != errno.ENODATA:
            raise
        raw = b""
    if raw:
        if raw[:4] != VERSION:
            raise ValueError("Unsupported Linux ACL version")
        acl = {(tag, ident): perm for tag, perm, ident in ENTRY.iter_unpack(raw[4:])}
    else:
        acl = seed.copy()
    mask = acl.get((MASK, NO_ID), 7)
    group = acl[GROUP, NO_ID] & mask
    # For an unmapped user we can skip an access ACL when every possible
    # group class and "other" already has the needed bits (common in Git trees).
    fallback = group & acl[OTHER, NO_ID]
    for (tag, _), perm in acl.items():
        if tag == NAMED_GROUP:
            fallback &= perm & mask
    if attr == DEFAULT:
        fallback = 0
        users = {uid: want & acl[OWNER, NO_ID] for uid, want in users.items()}
    if all((acl.get((USER, uid), fallback) & mask & want) == want for uid, want in users.items()):
        return group
    # Do not reactivate previously masked rights for another trustee. Keep
    # dormant bits when they will still be masked after the update.
    new_mask = acl.get((MASK, NO_ID), group)
    for want in users.values():
        new_mask |= want
    newly_visible = new_mask & ~mask
    for entry in acl:
        if entry[0] in (USER, GROUP, NAMED_GROUP):
            acl[entry] &= ~newly_visible
    for uid, want in users.items():
        acl[USER, uid] = acl.get((USER, uid), 0) | want
    acl[MASK, NO_ID] = new_mask
    os.setxattr(path, attr, VERSION + b"".join(
        ENTRY.pack(tag, acl[tag, ident], ident) for tag, ident in sorted(acl)
    ))
    return group


def mount_id(fd):
    with open(f"/proc/self/fdinfo/{fd}", encoding="ascii") as info:
        return next(line for line in info if line.startswith("mnt_id:"))


@contextlib.contextmanager
def project_root(path):
    if not os.path.isabs(path) or path == "/" or os.path.normpath(path) != path:
        raise ValueError("Expected canonical project working directory")
    fd = os.open("/", os.O_DIRECTORY | NOFOLLOW)
    try:
        for part in path[1:].split("/"):
            child = os.open(part, os.O_DIRECTORY | NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


def prepare(path, worker, writable):
    service = os.geteuid()
    if not service or worker in (0, service, 65534) or not 0 < worker < NO_ID:
        raise ValueError("Expected an unprivileged service and mapped worker")
    umask = os.umask(0)
    os.umask(umask)

    def share(fd, mode, write, directory):
        ref = f"/proc/self/fd/{fd}"
        owner = (mode >> 6) & 7
        seed = base(owner, (mode >> 3) & 7, mode & 7)
        want = owner & (7 if write else 5)
        group = grant(ref, ACCESS, seed, {worker: want})
        if directory and write and owner & 2:
            # Keep the service able to serve normal editor exports created by
            # the other UID. Do not extend group/other defaults in a private tree.
            defaults = base(7, group & (~umask >> 3), (mode & 7) & ~umask)
            grant(ref, DEFAULT, defaults, {service: 7, worker: 7})

    with project_root(path) as root:
        fcntl.flock(root, fcntl.LOCK_EX)
        mount = mount_id(root)
        for rel, dirs, files, fd in os.fwalk(".", dir_fd=root, follow_symlinks=False):
            if mount_id(fd) != mount:
                dirs.clear()
                continue
            st = os.fstat(fd)
            write = writable and not PROTECTED.intersection(rel.split("/"))
            if st.st_uid == service:
                share(fd, st.st_mode, write, True)
            for name in files:
                try:
                    child = os.open(name, os.O_PATH | NOFOLLOW, dir_fd=fd)
                except FileNotFoundError:
                    continue
                try:
                    st = os.fstat(child)
                    if (st.st_uid == service and stat.S_ISREG(st.st_mode)
                            and not st.st_mode & (stat.S_ISUID | stat.S_ISGID)
                            and st.st_nlink == 1 and mount_id(child) == mount):
                        share(child, st.st_mode, write and name not in PROTECTED, False)
                finally:
                    os.close(child)


if __name__ == "__main__":
    directory, worker_uid, mode = sys.argv[1:]
    if mode not in ("read", "write"):
        raise ValueError("Unknown session mode")
    prepare(directory, int(worker_uid), mode == "write")
