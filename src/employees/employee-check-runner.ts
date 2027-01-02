import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";

type Input = {
  entry: string;
  files: { path: string; text: string }[];
  button: string;
  message: string;
};

function interpreter() {
  const executable = process.env.PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON;
  if (
    executable &&
    isAbsolute(executable) &&
    ["linux", "darwin"].includes(process.platform)
  )
    return executable;
}

export function projectChecksEnabled() {
  return !!interpreter();
}

function buildNode() {
  const node = process.env.PROBOXAI_EMPLOYEE_BUILD_NODE;
  return process.platform === "linux" &&
    process.getuid?.() &&
    node &&
    isAbsolute(node)
    ? node
    : undefined;
}
export const projectBuildsEnabled = () => !!buildNode();

type BuildInput = Pick<Input, "entry" | "files"> & { recipe: string };
const unavailable = () => new Error("Isolated project check unavailable");

// Only the already-authorized bytes cross this boundary. No project directory,
// user home, proxy settings, credentials or owner-selected command is inherited.
export async function runProjectCheck(
  input: Input,
  active: () => boolean,
): Promise<string> {
  const executable = interpreter();
  if (!executable || !active()) throw unavailable();
  return isolatedCheck(
    executable,
    ["-I", join(__dirname, "../../deploy/employee-browser/project_check.py")],
    input,
    active,
  );
}

// A separate rootless scope limits the complete process tree. No fallback
// to a host build when cgroups, bubblewrap or the pinned runtime are absent.
let building = false;
export async function runProjectBuild(
  input: BuildInput,
  active: () => boolean,
) {
  const node = buildNode();
  if (!node || building || !active()) throw unavailable();
  building = true;
  try {
    return await isolatedCheck(
      "/usr/bin/systemd-run",
      [
        "--user",
        "--quiet",
        "--scope",
        "--collect",
        "-p",
        "MemoryMax=512M",
        "-p",
        "MemorySwapMax=0",
        "-p",
        "TasksMax=32",
        "-p",
        "CPUQuota=100%",
        "-p",
        "RuntimeMaxSec=20s",
        "/usr/bin/python3",
        "-I",
        "-S",
        join(__dirname, "../../deploy/employee-browser/project_build.py"),
        node,
      ],
      input,
      active,
    );
  } finally {
    building = false;
  }
}

async function isolatedCheck(
  executable: string,
  args: string[],
  input: Input | BuildInput,
  active: () => boolean,
) {
  const home = await mkdtemp(join(tmpdir(), "probox-project-check-"));
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    TMPDIR: home,
    PATH: "/usr/bin:/bin",
    LANG: "en_US.UTF-8",
  };
  if ("recipe" in input) {
    env.XDG_RUNTIME_DIR = "/run/user/" + process.getuid!();
  } else {
    const browsers = process.env.PLAYWRIGHT_BROWSERS_PATH;
    if (browsers && isAbsolute(browsers))
      env.PLAYWRIGHT_BROWSERS_PATH = browsers;
    if (process.env.PROBOXAI_BROWSER_CHANNEL === "chrome")
      env.PROBOXAI_BROWSER_CHANNEL = "chrome";
  }
  try {
    return await new Promise<string>((resolve, reject) => {
      const child = spawn(executable, args, {
        cwd: home,
        detached: true,
        env,
        stdio: ["pipe", "pipe", "ignore"],
      });
      let output = "";
      let stopped = false;
      const terminate = () => {
        if (stopped) return;
        stopped = true;
        // Give each check a separate process group. A script hanging in the
        // renderer must not strand the Python driver or its browser.
        if (child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            child.kill("SIGKILL");
          }
        }
      };
      const deadline = setTimeout(terminate, 25000);
      const monitor = setInterval(() => {
        if (!active()) terminate();
      }, 200);
      child.on("error", () => reject(unavailable()));
      child.stdin.on("error", terminate);
      child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        if (output.length + chunk.length > 4096) terminate();
        else output += chunk;
      });
      child.on("close", (code) => {
        clearInterval(monitor);
        clearTimeout(deadline);
        if (!stopped && code === 0 && active()) {
          try {
            const result = JSON.parse(output);
            if ("recipe" in input) {
              if (
                result?.kind === "isolated_build" &&
                result.recipe === input.recipe &&
                Number.isInteger(result.exitCode) &&
                result.exitCode >= 0 &&
                result.exitCode <= 255 &&
                result.passed === (result.exitCode === 0) &&
                result.files === input.files.length
              ) {
                resolve(
                  JSON.stringify({
                    kind: result.kind,
                    recipe: input.recipe,
                    exitCode: result.exitCode,
                    passed: result.passed,
                    files: input.files.length,
                  }),
                );
                return;
              }
            } else if (
              result?.kind === "static_web" &&
              typeof result.passed === "boolean"
            ) {
              resolve(JSON.stringify(result));
              return;
            }
          } catch {
            // Drop malformed responses and local process diagnostics.
          }
        }
        reject(unavailable());
      });
      child.stdin.end(JSON.stringify(input));
    });
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 2 });
  }
}
