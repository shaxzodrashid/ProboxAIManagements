"""Launch one offline, disposable Linux check. No project mount or build logs."""
import ctypes
import errno
import json
import os
from pathlib import Path, PurePosixPath
import re
import resource
import stat
import subprocess
import sys
import sysconfig


def require(condition):
    if not condition:
        raise ValueError("check unavailable")


def limits():
    # Require effective cgroup v2 limits, even on hosts that accept scope
    # properties without delegating the corresponding controller.
    membership = Path("/proc/self/cgroup").read_text().strip()
    require(membership.startswith("0::/") and "\n" not in membership)
    group = Path("/sys/fs/cgroup") / membership[4:]
    for name, maximum in (("memory.max", 512 << 20), ("memory.swap.max", 0),
                          ("pids.max", 32)):
        require(int((group / name).read_text().strip()) <= maximum)
    quota, period = map(int, (group / "cpu.max").read_text().split())
    require(0 < quota <= period)
    for key, value in ((resource.RLIMIT_CORE, 0), (resource.RLIMIT_FSIZE, 16 << 20),
                       (resource.RLIMIT_CPU, 12), (resource.RLIMIT_NOFILE, 256)):
        resource.setrlimit(key, (value, value))


def restrict_syscalls(fd):
    # Namespaces isolate the network and filesystem. Also deny sockets, kernel
    # keyrings and process inspection, which a dependency-free check never needs.
    lib = ctypes.CDLL("libseccomp.so.2")
    pointer = ctypes.c_void_p
    lib.seccomp_init.restype = pointer
    lib.seccomp_rule_add.argtypes = [pointer, ctypes.c_uint32, ctypes.c_int, ctypes.c_uint]
    lib.seccomp_export_bpf.argtypes = [pointer, ctypes.c_int]
    lib.seccomp_release.argtypes = [pointer]
    policy = lib.seccomp_init(0x7fff0000)  # SCMP_ACT_ALLOW
    require(policy)
    try:
        for name in ("socket", "connect", "ptrace", "keyctl", "add_key",
                     "request_key", "process_vm_readv", "process_vm_writev",
                     "pidfd_getfd", "mount", "setns", "unshare", "bpf",
                     "perf_event_open", "io_uring_setup", "userfaultfd"):
            number = lib.seccomp_syscall_resolve_name(name.encode())
            require(number >= 0)
            require(lib.seccomp_rule_add(policy, 0x00050000 | errno.EPERM, number, 0) == 0)
        require(lib.seccomp_export_bpf(policy, fd) == 0)
        os.lseek(fd, 0, os.SEEK_SET)
    finally:
        lib.seccomp_release(policy)


def trusted(path):
    target = Path(path).resolve(strict=True)
    require(target.is_file() and path.startswith("/"))
    for part in (target, *target.parents):
        info = part.stat()
        require(info.st_uid == 0 and not info.st_mode & 0o022)
    require(not target.stat().st_mode & (stat.S_ISUID | stat.S_ISGID))
    return str(target)


# Only runtime dependencies. Exposing the entire host library tree would also
# expose unrelated services' plug-ins, configuration and executable helpers.
BASE_LIBS = ("libc.so.6", "libdl.so.2", "libgcc_s.so.1", "libm.so.6",
             "libpthread.so.0", "librt.so.1")
NODE_LIBS = ("libatomic.so.1", "libstdc++.so.6")
PYTHON_LIBS = ("libbz2.so.1.0", "libcrypt.so.1", "libcrypto.so.3",
               "libdb-5.3.so", "libexpat.so.1", "libffi.so.8",
               "libgdbm.so.6", "liblzma.so.5", "libsqlite3.so.0",
               "libssl.so.3", "libz.so.1")


def runtime_files(loader, libdir, is_node):
    mounts = ["--ro-bind", trusted(loader), loader]
    for library in BASE_LIBS + (NODE_LIBS if is_node else PYTHON_LIBS):
        path = os.path.join(libdir, library)
        # Missing optional modules stay unavailable. The dynamic loader
        # will fail the check if a required dependency cannot be resolved.
        if os.path.isfile(path):
            mounts.extend(["--ro-bind", trusted(path), path])
    return mounts


def main():
    require(sys.platform == "linux" and os.getuid() != 0 and os.geteuid() == os.getuid())
    limits()
    data = json.load(sys.stdin)
    entry, recipe, files = data["entry"], data["recipe"], data["files"]
    require(recipe in ("node-build", "node-test", "python-build", "python-test"))
    require(1 <= len(files) <= 32 and files[0]["path"] == entry)
    machine = os.uname().machine
    loader = {"x86_64": "/lib64/ld-linux-x86-64.so.2",
              "aarch64": "/lib/ld-linux-aarch64.so.1"}[machine]
    libdir = "/usr/lib/" + sysconfig.get_config_var("MULTIARCH")
    filters = os.memfd_create("project-filter")
    restrict_syscalls(filters)
    events = os.memfd_create("project-result")
    descriptors = [filters, events]
    args = [trusted("/usr/bin/bwrap"), "--die-with-parent", "--new-session",
            "--unshare-all", "--unshare-user", "--disable-userns", "--cap-drop", "ALL",
            "--seccomp", str(filters), "--json-status-fd", str(events),
            "--hostname", "project-check", "--clearenv", "--setenv", "HOME", "/tmp",
            "--setenv", "PATH", "/runner:/usr/bin", "--setenv", "LANG", "C.UTF-8",
            *runtime_files(loader, libdir, recipe.startswith("node-")),
            "--dev", "/dev", "--size", str(64 << 20), "--tmpfs", "/work",
            "--size", str(8 << 20), "--tmpfs", "/tmp", "--chdir", "/work"]
    if recipe.startswith("node-"):
        node = trusted(sys.argv[1])
        args += ["--ro-bind", node, "/runner/node"]
        command = ["/runner/node", "--no-addons", "--max-old-space-size=128"]
        if recipe == "node-test":
            command.append("--test")
        command.append("/work/" + entry)
    else:
        stdlib = sysconfig.get_path("stdlib")
        require(stdlib.startswith("/usr/lib/python"))
        args += ["--ro-bind", trusted(sys.executable), "/usr/bin/python3",
                 "--ro-bind", stdlib, stdlib]
        invocation = ("import unittest;unittest.main(module=None)" if recipe == "python-test"
                      else "import runpy;runpy.run_path(sys.argv[1],run_name='__main__')")
        command = ["/usr/bin/python3", "-I", "-S", "-c",
                   "import sys;sys.path.insert(0,'/work');" + invocation, entry]

    paths = set()
    total = 0
    for item in files:
        path = item["path"]
        require(0 < len(path) <= 240 and not path.startswith("/") and
                str(PurePosixPath(path)) == path and
                all(not part.startswith(".") and
                    re.fullmatch(r"[\w@() +.-]+", part) for part in path.split("/")))
        require(path.casefold() not in paths)
        paths.add(path.casefold())
        content = item["text"].encode()
        total += len(content)
        require(len(content) <= 128 << 10 and total <= 1 << 20)
        copy = os.memfd_create("project-file")
        descriptors.append(copy)
        require(os.write(copy, content) == len(content))
        os.lseek(copy, 0, os.SEEK_SET)
        args += ["--perms", "0600", "--file", str(copy), "/work/" + path]
    # The status descriptor belongs to bubblewrap. Project programs receive
    # only /dev/null for standard I/O. Never parse user-controlled build logs.
    result = subprocess.run(args + ["--remount-ro", "/", "--"] + command,
                            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                            stderr=subprocess.DEVNULL, pass_fds=descriptors,
                            timeout=15, check=False)
    events_data = os.pread(events, 4096, 0).splitlines()
    require(len(events_data) == 2)
    launched, done = map(json.loads, events_data)
    require(launched["child-pid"] > 0 and launched["net-namespace"] and
            launched["pid-namespace"] and launched["mnt-namespace"])
    code = done["exit-code"]
    require(0 <= code <= 255 and code == result.returncode)
    print(json.dumps({"kind": "isolated_build", "recipe": recipe, "exitCode": code,
                      "passed": code == 0, "files": len(files)}))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        sys.exit(1)
