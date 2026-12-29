"""Run inside the disposable Linux worker fixture as two different UIDs."""
import errno
import os
from pathlib import Path
import struct
import sys


project = Path("/tmp/Private project")
sibling = Path("/tmp/Other project")
source = project / "assets" / "private"
worker = 1000
inputs = Path("/tmp/Read-only inputs")
pinned = inputs / "revision" / "poster.png"
nested = inputs / "revision" / "source.psd.layers" / "version" / "manifest.json"


def setup():
    os.umask(0o077)
    nested.parent.mkdir(parents=True)
    for path in (pinned, nested):
        with path.open("xb") as f:
            f.write(b"pinned")
        path.chmod(0o400)
    project.mkdir(mode=0o700)
    sibling.mkdir(mode=0o700)
    source.parent.mkdir(mode=0o700)
    source.write_text("private original")
    source.chmod(0o600)
    (project / ".git").mkdir(mode=0o700)
    (project / ".git/config").touch(mode=0o600)
    (sibling / "secret").touch(mode=0o600)
    (project / "link").symlink_to(sibling, target_is_directory=True)
    os.link(sibling / "secret", project / "hardlink")
    # App2 had a named read-only entry. A separate trustee's masked write bit
    # must remain ineffective when the worker gains write access.
    raw = struct.pack("<I", 2) + b"".join(struct.pack("<HHI", *entry) for entry in [
        (1, 7, 0xffffffff), (2, 5, worker), (2, 7, 3108),
        (4, 0, 0xffffffff), (16, 5, 0xffffffff), (32, 0, 0xffffffff),
    ])
    os.setxattr(project, "system.posix_acl_access", raw)


def as_worker(write):
    assert os.geteuid() == worker and source.read_text() == "private original"
    for path in (pinned, nested):
        assert path.read_bytes() == b"pinned" and not os.access(path, os.W_OK)
        assert not os.access(path.parent, os.W_OK)
    assert not os.access(inputs, os.W_OK)
    assert not os.access(sibling, os.X_OK)
    assert not os.access(project / "link/secret", os.R_OK)
    assert not os.access(project / "hardlink", os.R_OK)
    assert not os.access(project / ".git/config", os.W_OK)
    if not write:
        assert not os.access(project, os.W_OK) and not os.access(source, os.W_OK)
        return
    source.write_text("edited")
    (project / "future" / "worker-file").write_text("inherited")
    from image_editor_plugin import server
    server.registry.bind_managed_root(str(project))
    ws, _ = server.registry.register(str(project))
    manifest = server.projects.create(ws, "fixture.image-work", "Smoke", 100, 100)
    assert server.export_png(ws, "fixture.image-work", "export.png", manifest.revision)["ok"]


def verify():
    for path in (inputs, pinned.parent, nested.parent, pinned, nested):
        assert not path.stat().st_mode & 0o007
        assert "system.posix_acl_default" not in os.listxattr(path)
        entries = struct.iter_unpack("<HHI", os.getxattr(path, "system.posix_acl_access")[4:])
        acl = {(tag, ident): perm for tag, perm, ident in entries}
        assert acl[2, worker] == (5 if path.is_dir() else 4)
        assert acl[4, 0xffffffff] == acl[32, 0xffffffff] == 0
    assert source.read_text() == "edited"
    assert (project / "future/worker-file").read_text() == "inherited"
    assert (project / "export.png").read_bytes()[:8] == b"\x89PNG\r\n\x1a\n"
    entries = struct.iter_unpack("<HHI", os.getxattr(project, "system.posix_acl_access")[4:])
    acl = {(tag, ident): perm for tag, perm, ident in entries}
    assert acl[2, worker] == acl[16, 0xffffffff] == 7
    assert acl[2, 3108] == 5 and acl[4, 0xffffffff] == acl[32, 0xffffffff] == 0
    for path in (sibling, sibling / "secret"):
        try:
            os.getxattr(path, "system.posix_acl_access")
        except OSError as e:
            assert e.errno == errno.ENODATA
        else:
            raise AssertionError("Unrelated file ACL changed")


{
    "setup": setup, "read": lambda: as_worker(False), "write": lambda: as_worker(True),
    "future": lambda: (project / "future").mkdir(), "verify": verify,
}[sys.argv[1]]()
