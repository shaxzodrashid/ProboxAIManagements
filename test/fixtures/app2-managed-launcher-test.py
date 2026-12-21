"""Exercise the operator's generated launcher without systemd, Docker or an API."""
from pathlib import Path
import os
import subprocess
import tempfile
import unittest


class ManagedLauncherTest(unittest.TestCase):
    def test_forwards_arguments_only_adjusting_managed_openai(self):
        operator = Path(__file__).resolve().parents[2] / "deploy/app2-release-0.12.1.sh"
        source = operator.read_text().split("<<'LAUNCHER'\n", 1)[1].split("\nLAUNCHER\n", 1)[0]
        with tempfile.TemporaryDirectory() as root:
            launcher = Path(root) / "mounted CLI/bin/codex"
            binary = launcher.parents[1] / "package/bin/codex"
            for path, content in [
                (launcher, source),
                (binary, "#!/bin/sh\nprintf '%s\\n' \"$@\"\nexit 17\n"),
            ]:
                path.parent.mkdir(parents=True)
                path.write_text(content + "\n")
                path.chmod(0o755)
            args = ["app-server", "--listen", "stdio://", "-c", 'model_provider="openai"']
            for managed, command, adjusted in [
                (True, args + ["-c", 'test="literal $HOME with spaces"'], True),
                (True, args[:-1] + ["model_provider=openai"], True),
                (False, args, False),
                (True, ["--version"], False),
                (True, ["exec", "-c", 'model_provider="openai"'], False),
                (True, args[:-1] + ['model_provider="deepmind"'], False),
                (True, args[:-1] + ['model_provider="anthropic"'], False),
                (True, args + ["-c", 'model_provider="employee_gateway"'], False),
            ]:
                with self.subTest(managed=managed, command=command):
                    env = {"PATH": os.defpath}
                    if managed:
                        env["CODEX_PROVIDER_CATALOG"] = "/fixture/catalog.json"
                    result = subprocess.run(
                        [str(launcher), *command], env=env, text=True, capture_output=True, timeout=5
                    )
                    extra = ["-c", "features.reasoning_effort_override=false"] if adjusted else []
                    self.assertEqual(result.returncode, 17, result.stderr)
                    self.assertEqual(result.stdout.splitlines(), command + extra)


if __name__ == "__main__":
    unittest.main()
