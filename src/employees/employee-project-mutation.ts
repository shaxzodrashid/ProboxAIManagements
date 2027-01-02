import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { ProjectMutation } from "./employee-project-receipts";

type Input = ProjectMutation & {
  root: string;
  parents: string[];
  key?: string;
  before?: string;
  after?: string;
  trash?: string;
  trashParents?: string[];
};

const changed = () =>
  new ConflictException("Project file change not confirmed");

// The helper only opens pinned directories and validates the exact edit before
// it says ready. Send the commit signal after renewing the Session authority,
// while the assignment and workspace are still locked. No project-provided
// code, environment, executable, flags, paths or logs enter the API process.
export async function commitProjectMutation(
  input: Input,
  check: () => Promise<void>,
  active: () => boolean,
): Promise<{ published: string; key: string }> {
  if (!active() || !["linux", "darwin"].includes(process.platform))
    throw changed();
  const child = spawn(
    "/usr/bin/python3",
    [
      "-I",
      "-S",
      join(__dirname, "../../deploy/employee-browser/project_mutation.py"),
    ],
    {
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", LANG: "C" },
      stdio: ["pipe", "pipe", "ignore"],
      timeout: 4500,
      killSignal: "SIGKILL",
    },
  );
  const closed = new Promise<number | null>((resolve) => {
    child.on("error", () => resolve(null));
    child.on("close", resolve);
  });
  child.stdin.on("error", () => {}); // An early validation failure closes the pipe.
  const reader = createInterface({ input: child.stdout });
  const uncertain = () =>
    new ServiceUnavailableException("Project file change unconfirmed");
  let sent = false;
  let result: { published: string; key: string } | undefined;
  try {
    child.stdin.write(JSON.stringify(input) + "\n");
    for await (const line of reader) {
      if (!sent && line === "ready") {
        await check();
        if (!active() || child.exitCode !== null || child.signalCode)
          throw changed();
        sent = true;
        child.stdin.end("go\n");
      } else if (sent && !result && line.length <= 512) {
        const value = JSON.parse(line);
        if (
          typeof value?.published !== "string" ||
          typeof value.key !== "string" ||
          !/^-?\d+(?::-?\d+){4}$/.test(value.published) ||
          !/^-?\d+(?::-?\d+){6}$/.test(value.key)
        )
          throw uncertain();
        result = value;
      } else throw sent ? uncertain() : changed();
    }
    const code = await closed;
    if (code === 0 && result) return result;
    if (!sent || code === 2) throw changed();
    // A killed helper after commit is an uncertain write. Preserve the
    // lifecycle fence until the journal or an operator can reconcile.
    throw uncertain();
  } finally {
    reader.close();
    child.stdin.destroy();
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await closed;
  }
}
