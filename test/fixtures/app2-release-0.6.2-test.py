"""Linux offline installer regression tests. Run on Python 3.6 and 3.12."""

import contextlib
import io
import os
from pathlib import Path
import runpy
import subprocess
import tempfile
import types
import unittest
from unittest.mock import patch


SCRIPT = Path(__file__).resolve().parents[2] / "deploy" / "app2-release-0.6.2.py"
RELEASE = "f" * 40
KEY = b"sk-" + b"x" * 48
SAVED = b"UNCHANGED=1\nOPENAI_API_KEY=" + KEY + b"\n"


class App2Installer(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.env = self.root / "proboxai.env"
        self.env.write_bytes(SAVED)
        self.env.chmod(0o640)
        self.module = runpy.run_path(str(SCRIPT))["main"].__globals__
        self.module.update(ENV=self.env, STATE=self.root, CURRENT=self.root,
                           open=lambda *args: (self.root / "rollout.lock").open("a"))
        for name in self.module["OTHERS"] + ["deploy.lock"]:
            (self.root / name).touch()
        self.commit = self.root / ".deployment-commit"
        self.commit.write_text(RELEASE)
        self.module["ref"] = lambda *args: (
            "tag" if args[0] == "cat-file" else
            self.module["BASE"] if args[-1].endswith("^") else RELEASE)
        self.module["deploy"] = lambda *args: self.fail("unexpected redeployment")
        self.restarts = 0
        self.idle = True
        self.loaded = False
        self.status = 200
        self.calls = []
        self.module["api"] = self.check_idle
        self.output = io.StringIO()
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.addCleanup(os.umask, os.umask(0o077))
        for cm in [
            contextlib.redirect_stdout(self.output),
            contextlib.redirect_stderr(self.output),
            patch("os.geteuid", return_value=0),
            patch("pwd.getpwnam", return_value=types.SimpleNamespace(pw_dir="/home/test")),
            patch("http.client.HTTPSConnection", return_value=self),
            patch("http.client.HTTPConnection", return_value=self),
            patch("subprocess.check_output", side_effect=self.pid),
            patch.object(Path, "read_bytes", self.read_bytes()),
        ]:
            self.stack.enter_context(cm)
        self.prompt = self.stack.enter_context(patch("getpass.getpass", return_value=KEY.decode()))
        self.stack.enter_context(patch("subprocess.run", side_effect=self.restart))

    def read_bytes(self):
        read = Path.read_bytes

        def fake(path):
            if path == Path("/proc/123/environ"):
                return b"OPENAI_API_KEY=" + KEY + b"\0" if self.loaded else b"PATH=/bin\0"
            return read(path)
        return fake

    def pid(self, args, universal_newlines):
        self.assertTrue(universal_newlines)
        self.assertEqual(args, ["systemctl", "show", "proboxai.service", "-p", "MainPID", "--value"])
        return "123\n"

    def check_idle(self, *args, **kwargs):
        self.assertEqual(args[-1], "idle")
        self.calls.append("idle")
        if not self.idle:
            raise subprocess.CalledProcessError(1, ["runuser"])

    def restart(self, args, check):
        self.assertEqual(args, ["systemctl", "restart", "proboxai.service"])
        self.assertTrue(check)
        self.assertIn("idle", self.calls)
        self.loaded = self.env.read_bytes() == SAVED
        self.restarts += 1

    def request(self, method, path, headers=None):
        self.assertEqual(method, "GET")
        if path == "/v1/models/gpt-6.3-astra":
            self.assertEqual(headers["Authorization"], "Bearer " + KEY.decode())
        else:
            self.assertEqual(path, "/api/v1/health/ready")
        self.calls.append(path)

    def getresponse(self):
        reply = io.BytesIO(b'{"id":"gpt-6.3-astra","status":"ok"}')
        reply.status = self.status
        return reply

    def close(self):
        pass

    def tearDown(self):
        self.assertNotIn(KEY.decode(), self.output.getvalue())
        self.assertEqual(self.env.stat().st_mode & 0o777, 0o640)

    def test_saved_key_needs_only_one_restart(self):
        inode = self.env.stat().st_ino
        self.module["main"](RELEASE, resume=True)
        self.module["main"](RELEASE, resume=True)
        self.assertEqual(self.restarts, 1)
        self.assertEqual(self.env.stat().st_ino, inode)
        self.prompt.assert_not_called()
        self.assertEqual(self.calls.count("/api/v1/health/ready"), 2)

    def test_missing_key_uses_prompt_and_atomic_replace(self):
        self.env.write_bytes(b"UNCHANGED=1")
        self.module["main"](RELEASE, resume=True)
        self.prompt.assert_called_once()
        self.assertEqual(self.env.read_bytes(), SAVED)
        self.assertEqual(self.restarts, 1)

    def test_no_resume_on_old_release(self):
        self.commit.write_text(self.module["BASE"])
        with self.assertRaises(SystemExit):
            self.module["main"](RELEASE, resume=True)
        self.assertFalse(self.calls)
        self.assertEqual(self.restarts, 0)

    def test_rejected_key_and_busy_server_do_not_restart(self):
        self.status = 401
        with self.assertRaises(SystemExit):
            self.module["main"](RELEASE, resume=True)
        self.status = 200
        self.idle = False
        with self.assertRaises(subprocess.CalledProcessError):
            self.module["main"](RELEASE, resume=True)
        self.assertEqual(self.env.read_bytes(), SAVED)
        self.assertEqual(self.restarts, 0)

    def test_rollback_after_failed_verification(self):
        previous = b"UNCHANGED=1\n"
        self.env.write_bytes(previous)
        with patch.dict(self.module, {"key_loaded": lambda key: False}):
            with self.assertRaises(SystemExit):
                self.module["main"](RELEASE)
        self.assertEqual(self.env.read_bytes(), previous)
        self.assertEqual(self.restarts, 2)

    def test_failed_replace_cleans_temp_and_preserves_concurrent_write(self):
        before = set(self.root.iterdir())
        with self.assertRaises(SystemExit):
            self.module["replace"](b"stale", b"unexpected")
        self.assertEqual(self.env.read_bytes(), SAVED)
        self.assertEqual(set(self.root.iterdir()), before)


if __name__ == "__main__":
    unittest.main()
