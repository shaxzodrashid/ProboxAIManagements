"""Exercise the worker launcher without running a sandbox or a user command."""
import io
from pathlib import Path
import runpy
import subprocess
import unittest
from unittest.mock import patch


wrapper = runpy.run_path(str(Path(__file__).resolve().parents[2] / "deploy/plugin-session-bwrap"))
stock = wrapper["STOCK"]
prefix = ["--as-pid-1", "--new-session", "--die-with-parent", "--ro-bind", "/", "/",
          "--unshare-user", "--unshare-pid", "--unshare-ipc", "--unshare-net"]
suffix = ["--chdir", "/workspace", "--cap-drop", "ALL", "--argv0", "codex-linux-sandbox",
          "--", "/bin/echo", "--proc", "/proc"]
original = [*prefix, "--proc", "/proc", *suffix]
private = [*prefix, "--perms", "0555", "--tmpfs", "/proc", "--remount-ro", "/proc", *suffix]


class WorkerLauncher(unittest.TestCase):
    def test_known_denials_replace_only_the_proc_mount(self):
        for message in wrapper["DENIALS"]:
            with self.subTest(message=message), patch("subprocess.run") as run, patch("os.execv") as execute:
                run.return_value = subprocess.CompletedProcess([], 1, stderr=message + b"\n")
                wrapper["main"](original.copy())
                run.assert_called_once()
                # call_args is an (args, kwargs) tuple, including on Python 3.6/3.7.
                positional, _ = run.call_args
                (probe_command,) = positional
                self.assertEqual(probe_command[-2:], ["--", "/bin/true"])
                self.assertNotIn("/bin/echo", probe_command)
                execute.assert_called_once_with(stock, [stock, *private])

    def test_supported_kernel_uses_the_original_argv(self):
        with patch("subprocess.run") as run, patch("os.execv") as execute:
            run.return_value = subprocess.CompletedProcess([], 0, stderr=b"")
            wrapper["main"](original.copy())
            execute.assert_called_once_with(stock, [stock, *original])

    def test_other_probe_errors_do_not_launch_a_command(self):
        for code, message in [(1, b"permission denied"), (2, next(iter(wrapper["DENIALS"]))),
                              (1, b"bwrap: Can't mount proc on /elsewhere: Operation not permitted")]:
            with self.subTest(code=code, message=message), patch("subprocess.run") as run, \
                 patch("os.execv") as execute, patch("sys.stderr") as err:
                err.buffer = io.BytesIO()
                run.return_value = subprocess.CompletedProcess([], code, stderr=message)
                with self.assertRaises(SystemExit):
                    wrapper["main"](original.copy())
                execute.assert_not_called()
                self.assertNotIn(b"Can't mount proc", err.buffer.getvalue())

    def test_timeout_stops_before_running_the_command(self):
        with patch("subprocess.run", side_effect=subprocess.TimeoutExpired("probe", 10)), \
             patch("os.execv") as execute, self.assertRaises(SystemExit):
            try:
                wrapper["main"](original.copy())
            finally:
                execute.assert_not_called()

    def test_unrelated_calls_do_not_select_the_fallback(self):
        for args in [["--help"], ["--version"], ["--", "/bin/echo", "--proc", "/proc"],
                     [part for part in original if part != "--unshare-pid"],
                     [part for part in original if part != "--cap-drop"]]:
            with self.subTest(args=args), patch("subprocess.run") as run, patch("os.execv") as execute:
                wrapper["main"](args.copy())
                run.assert_not_called()
                execute.assert_called_once_with(stock, [stock, *args])


if __name__ == "__main__":
    unittest.main()
