"""One project mutation under a server-held assignment and lifecycle fence.

The Node API owns policy, authorization, receipts and the deletion journal.
This helper supplies descriptor-relative operations and exchange/no-replace
rename flags that node:fs does not expose. No shell or project code runs.
"""
import ctypes
import json
import os
import stat
import sys

LIMIT = 2 * 1024 * 1024
DIRECTORY = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
libc = ctypes.CDLL(None, use_errno=True)
if sys.platform == "linux":
    rename_at, EXCLUSIVE = libc.renameat2, 1
elif sys.platform == "darwin":
    rename_at, EXCLUSIVE = libc.renameatx_np, 4
else:
    raise SystemExit(2)
EXCHANGE = 2
# One request per helper. Distinguish a precondition failure from an
# operation that reached the filesystem but lost its durable receipt.
mutated = False
rename_at.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
rename_at.restype = ctypes.c_int


def require(condition):
    if not condition:
        raise ValueError("Project mutation unavailable")


def rename(src_dir, src, dest_dir, dest, flag):
    global mutated
    if rename_at(src_dir, os.fsencode(src), dest_dir, os.fsencode(dest), flag):
        raise OSError(ctypes.get_errno(), "Project mutation unavailable")
    mutated = True


def encoded(*parts):
    return ":".join(map(str, parts))


def directory_id(s):
    return encoded(s.st_dev, s.st_ino, s.st_mode)


def revision(s):
    return encoded(s.st_dev, s.st_ino, s.st_ctime_ns, s.st_mtime_ns,
                   s.st_size, s.st_mode, s.st_nlink)


def published(s):
    return encoded(s.st_dev, s.st_ino, s.st_mtime_ns, s.st_size, s.st_mode)


def status(parent, name):
    return os.stat(name, dir_fd=parent, follow_symlinks=False)


def regular(s):
    return stat.S_ISREG(s.st_mode) and s.st_nlink == 1


def walk(root, relative, expected):
    require(root.startswith("/") and root != "/" and len(expected) == len(relative) + 1)
    current = os.open("/", DIRECTORY)
    try:
        absolute = root[1:].split("/")
        for index, part in enumerate(absolute + relative, 1):
            require(part and part not in (".", ".."))
            child = os.open(part, DIRECTORY, dir_fd=current)
            os.close(current)
            current = child
            if index >= len(absolute):
                require(directory_id(os.fstat(current)) == expected[index - len(absolute)])
        return current
    except BaseException:
        os.close(current)
        raise


def contents(parent, name, pinned):
    require(regular(pinned) and pinned.st_size <= LIMIT)
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(fd, "rb") as stream:
        require(revision(os.fstat(fd)) == revision(pinned))
        data = stream.read(pinned.st_size + 1)
        require(len(data) == pinned.st_size and revision(os.fstat(fd)) == revision(pinned))
        return data


def prepare_edit(parent, name, pinned, before, after):
    raw = contents(parent, name, pinned)
    text = raw.decode("utf-8")
    start = text.find(before)
    require(before and "\0" not in text and start >= 0 and text.rfind(before) == start)
    require(before.strip() != text.strip() or before.strip() in after)
    updated = text.replace(before, after, 1)
    require(updated.strip())
    return raw, updated.encode("utf-8")


def publish(parent, name, original, raw, payload, validate):
    require(len(payload) <= LIMIT and b"\0" not in payload)
    temporary = ".proboxai-edit-" + os.urandom(20).hex()
    fd = os.open(temporary, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW,
                 0o600, dir_fd=parent)
    with os.fdopen(fd, "wb") as stream:
        staged = os.fstat(fd)
        try:
            stream.write(payload)
            stream.flush()
            if original:
                os.fchmod(fd, original.st_mode & 0o777)
            os.fsync(fd)
            staged = os.fstat(fd)
            validate()
            require(revision(status(parent, temporary)) == revision(staged))
            if original:
                require(revision(status(parent, name)) == revision(original))
                rename(parent, temporary, parent, name, EXCHANGE)
            else:
                rename(parent, temporary, parent, name, EXCLUSIVE)
        except BaseException:
            # Only a failed publication leaves our own staging inode here.
            current = status(parent, temporary)
            if regular(current) and os.path.samestat(current, staged):
                os.unlink(temporary, dir_fd=parent)
            raise

        if original:
            # The displaced file is still present. A raced replacement or
            # modification is never discarded. Exchange back only when both
            # names are still ours to restore, otherwise retain it for repair.
            displaced = status(parent, temporary)
            try:
                require(published(displaced) == published(original))
                require(contents(parent, temporary, displaced) == raw)
                require(revision(status(parent, temporary)) == revision(displaced))
            except BaseException:
                if (published(status(parent, name)) == published(staged) and
                        revision(status(parent, temporary)) == revision(displaced)):
                    rename(parent, temporary, parent, name, EXCHANGE)
                    if published(status(parent, temporary)) == published(staged):
                        os.unlink(temporary, dir_fd=parent)
                raise
        current = os.fstat(fd)
        require(regular(current) and published(staged) == published(current))
        require(revision(status(parent, name)) == revision(current))
        if original:
            validate()
            require(revision(status(parent, temporary)) == revision(displaced))
            os.unlink(temporary, dir_fd=parent)
        return current


def run(request):
    global mutated
    root, path = request["root"], request["path"]
    op, parents = request["operation"], request["parents"]
    parts = path.split("/")
    require(all(name and name not in (".", "..") for name in parts))
    name = parts.pop()
    parent = walk(root, parts, parents)
    target = None
    if op in ("edit", "trash"):
        target = status(parent, name)
        require(regular(target) and revision(target) == request["key"])
    if op == "edit":
        raw, payload = prepare_edit(parent, name, target, request["before"], request["after"])
    elif op == "create":
        raw, payload = None, request["after"].encode("utf-8")
    elif op == "trash":
        dest = request["trash"]
        require(len(dest) == 32 and all(c in "0123456789abcdef" for c in dest))
        trash = walk(root, [".proboxai-trash"], request["trashParents"])
    else:
        require(op == "mkdir")

    # All reads precede a second live authority check in the parent. The
    # child cannot write after API termination before this handshake.
    print("ready", flush=True)
    require(sys.stdin.buffer.readline(4) == b"go\n")

    def validate():
        os.close(walk(root, parts, parents))

    validate()
    if op == "mkdir":
        os.mkdir(name, 0o700 if name == ".proboxai-trash" else 0o755, dir_fd=parent)
        mutated = True
        result = status(parent, name)
        require(stat.S_ISDIR(result.st_mode))
    elif op == "trash":
        os.close(walk(root, [".proboxai-trash"], request["trashParents"]))
        require(revision(status(parent, name)) == revision(target))
        rename(parent, name, trash, dest, EXCLUSIVE)
        result = status(trash, dest)
        # A changed destination may now belong to another writer. Never
        # compensate over the original name or move an unverified file. The
        # durable operation journal owns reconciliation of an uncertain move.
        require(regular(result) and published(result) == published(target))
        os.close(walk(root, [".proboxai-trash"], request["trashParents"]))
        os.fsync(trash)
    else:
        result = publish(parent, name, target, raw, payload, validate)
    os.fsync(parent)
    validate()
    current = status(trash, dest) if op == "trash" else status(parent, name)
    require(revision(current) == revision(result))
    print(json.dumps({"published": published(result), "key": revision(result)}), flush=True)


if __name__ == "__main__":
    try:
        run(json.loads(sys.stdin.buffer.readline(14 * 1024 * 1024)))
    except (ValueError, KeyError, TypeError, OSError):
        # No filesystem errors, file contents or path names go to the caller.
        raise SystemExit(3 if mutated else 2) from None
