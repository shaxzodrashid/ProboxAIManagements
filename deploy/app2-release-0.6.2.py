"""App2, Python 3.6+. Use --resume on the pinned release after a partial setup."""

import fcntl
import getpass
import http.client
import json
import os
from pathlib import Path
import pwd
import re
import stat
import subprocess
import sys
import tempfile
import time
import warnings

BASE = "affbb5e1cb710357c2e89c48315e127b545a7ea4"
TAG = "v0.6.2"
MODEL = "gpt-6.3-astra"
SERVICE = "proboxai.service"
REPO = Path("/srv/proboxai/api")
STATE = Path("/srv/proboxai/deploy")
CURRENT = STATE / "current"
ENV = Path("/etc/proboxai/proboxai.env")
OTHERS = ["database.env", "minio.env", "anthropic.env", "telegram.env"]
SETTING = re.compile(rb"(?m)^[ \t]*(?:export[ \t]+)?OPENAI_API_KEY[ \t]*=.*$")


def require(ok, reason):
    if not ok:
        raise SystemExit("STOP: " + reason)


def api(*args, **kwargs):
    return subprocess.run(["runuser", "-u", "proboxai", "--", *args],
                          check=True, **kwargs)


def ref(*args):
    return api("git", "-C", REPO, *args, stdout=subprocess.PIPE).stdout.strip().decode()


def current():
    return (CURRENT / ".deployment-commit").read_text().strip()


def private_key(saved=None):
    # Refuse getpass's echoing fallback, even in a redirected shell.
    warnings.simplefilter("error", getpass.GetPassWarning)
    key = saved or getpass.getpass("OpenAI project API key (hidden): ").strip()
    require(re.fullmatch(r"sk-[A-Za-z0-9_-]{30,512}", key) and
            not key.startswith("sk-admin-"), "Expected an OpenAI inference key.")
    conn = http.client.HTTPSConnection("api.openai.com", timeout=20)
    try:
        conn.request("GET", "/v1/models/" + MODEL,
                     headers={"Authorization": "Bearer " + key})
        result = conn.getresponse()
        require(result.status == 200, f"OpenAI model lookup returned HTTP {result.status}. "
                "Check the key, Models read permission and Astra access.")
        require(json.load(result).get("id") == MODEL, "Unexpected model metadata.")
    finally:
        conn.close()
    print("OpenAI key and Astra model lookup verified. No inference requested.", flush=True)
    return key.encode("ascii")


def candidate(original, key):
    entries = SETTING.findall(original)
    require(len(entries) <= 1, "Duplicate OpenAI settings.")
    setting = b"OPENAI_API_KEY=" + key
    if not entries:
        return original + (b"" if original.endswith(b"\n") else b"\n") + setting + b"\n"
    # Do not damage a multiline or nonstandard environment definition.
    value = entries[0].split(b"=", 1)[1].strip()
    require(re.fullmatch(rb"""(?:[A-Za-z0-9_-]*|"[A-Za-z0-9_-]*"|'[A-Za-z0-9_-]*')""", value),
            "Review the current OpenAI setting before replacing it.")
    return SETTING.sub(setting, original)


def replace(expected, content):
    attrs = ENV.lstat()
    require(stat.S_ISREG(attrs.st_mode) and not attrs.st_mode & 0o027,
            "Expected a private regular service environment file.")
    with tempfile.NamedTemporaryFile(dir=ENV.parent, delete=False) as tmp:
        path = Path(tmp.name)
        try:
            tmp.write(content)
            tmp.flush()
            os.fchown(tmp.fileno(), attrs.st_uid, attrs.st_gid)
            os.fchmod(tmp.fileno(), stat.S_IMODE(attrs.st_mode))
            os.fsync(tmp.fileno())
            require(ENV.read_bytes() == expected, "Service settings changed concurrently.")
            os.replace(path, ENV)
        except BaseException:
            # After a successful rename there is no temporary path to clean up.
            # Python 3.6 does not support Path.unlink(missing_ok=True).
            try:
                path.unlink()
            except FileNotFoundError:
                pass
            raise


def key_loaded(key):
    pid = subprocess.check_output(["systemctl", "show", SERVICE, "-p", "MainPID",
                                   "--value"], universal_newlines=True).strip()
    require(pid.isdigit() and int(pid) > 1, "No live backend PID.")
    values = Path("/proc", pid, "environ").read_bytes().split(b"\0")
    return [v for v in values if v.startswith(b"OPENAI_API_KEY=")] == [
        b"OPENAI_API_KEY=" + key]


def verify_running(key):
    for _ in range(60):
        conn = http.client.HTTPConnection("127.0.0.1", 3000, timeout=3)
        try:
            conn.request("GET", "/api/v1/health/ready")
            reply = conn.getresponse()
            if reply.status == 200 and json.load(reply).get("status") == "ok":
                break
        except (OSError, http.client.HTTPException, ValueError):
            pass
        finally:
            conn.close()
        time.sleep(2)
    else:
        raise SystemExit("Readiness timed out.")
    require(key_loaded(key), "Running service did not load the new key.")


def deploy(release):
    api("bash", "-euo", "pipefail", "-c", """
        source /srv/proboxai/operator/config.sh
        [[ $PROBOX_DEPLOY_REPO == "$2" && $PROBOX_DEPLOY_STATE == "$3" ]]
        kit=$(mktemp -d)
        trap 'rm -f -- "$kit/deploy.sh"; rmdir "$kit"' EXIT
        git -C "$2" show "$1:deploy.sh" > "$kit/deploy.sh"
        export PROBOX_DEPLOY_REQUIRE_IDLE=1 PROBOX_DEPLOY_REQUIRE_EMPLOYEE_IDLE=1
        export PROBOX_DEPLOY_EXPECTED_COMMIT="$1"
        bash "$kit/deploy.sh" restart
    """, "_", release, REPO, STATE)


def main(release, resume=False):
    require(os.geteuid() == 0 and re.fullmatch("[a-f0-9]{40}", release),
            "Expected root and the pinned release commit.")
    os.umask(0o077)
    with open("/run/lock/proboxai-app2-cutover.lock", "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(current() in (BASE, release), "Expected v0.6.1 or the pinned v0.6.2.")
        require(not resume or current() == release, "Resume requires the pinned v0.6.2.")
        require(ref("cat-file", "-t", "refs/tags/" + TAG) == "tag" and
                ref("rev-parse", "refs/tags/" + TAG + "^{commit}") == release and
                ref("rev-parse", release + "^") == BASE, "Release provenance mismatch.")
        require(ENV.is_file() and not ENV.is_symlink() and not ENV.stat().st_mode & 0o027,
                "Check the service environment file and permissions.")
        require(not any(SETTING.search(ENV.with_name(n).read_bytes()) for n in OTHERS),
                "OpenAI is defined in another environment file.")
        original = ENV.read_bytes()
        # Only reuse the exact format the original installer wrote. The lookup
        # still verifies the credential against OpenAI before any restart.
        saved = re.search(rb"(?m)^OPENAI_API_KEY=(sk-[A-Za-z0-9_-]{30,512})$", original)
        key = private_key(saved.group(1).decode("ascii") if resume and saved else None)
        updated = candidate(original, key)
        # Upgrade first so a rejected build or rollback never hands the new
        # credential to the old worker implementation.
        if not resume and current() != release:
            deploy(release)
        with (STATE / "deploy.lock").open("r") as lifecycle:
            fcntl.flock(lifecycle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            require(current() == release, "Runtime changed during deployment.")
            require(ENV.read_bytes() == original, "Service settings changed concurrently.")
            if updated == original and key_loaded(key):
                verify_running(key)
                print("v0.6.2 ready. Running OPENAI_API_KEY verified. No restart needed.")
                return
            api("env", "-i", "PATH=" + os.environ["PATH"], "HOME=" +
                pwd.getpwnam("proboxai").pw_dir, "/usr/local/bin/node", "--env-file=" + str(ENV),
                *["--env-file=" + str(ENV.with_name(n)) for n in OTHERS],
                "scripts/inspect-employee-rollout.mjs", "idle", cwd=CURRENT,
                stdout=subprocess.DEVNULL)
            require(ENV.read_bytes() == original, "Service settings changed concurrently.")
            if updated != original:
                replace(original, updated)
            try:
                subprocess.run(["systemctl", "restart", SERVICE], check=True)
                verify_running(key)
            except BaseException:
                if updated != original:
                    replace(updated, original)
                    subprocess.run(["systemctl", "restart", SERVICE], check=True)
                    print("Restored prior environment on v0.6.2.", file=sys.stderr)
                raise
        print("v0.6.2 ready. Running OPENAI_API_KEY verified. Live GPT turn still untested.")


if __name__ == "__main__":
    try:
        require(len(sys.argv) == 2 or (len(sys.argv) == 3 and sys.argv[2] == "--resume"),
                "Supply the release commit and optionally --resume.")
        main(sys.argv[1], resume=len(sys.argv) == 3)
    except subprocess.CalledProcessError as exc:
        sys.exit("STOP: {} failed (exit {}).".format(exc.cmd[0], exc.returncode))
    except Exception as exc:
        # Error arguments can contain secrets. Report only the installer line.
        frame = exc.__traceback__
        while frame.tb_next and frame.tb_next.tb_frame.f_code.co_filename == __file__:
            frame = frame.tb_next
        sys.exit("STOP: {} at installer line {} (Python {}).".format(
            type(exc).__name__, frame.tb_lineno, sys.version.split()[0]))
