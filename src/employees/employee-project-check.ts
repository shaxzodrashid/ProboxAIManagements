import { ForbiddenException } from "@nestjs/common";
import type { PrismaService } from "../prisma/prisma.service";
import { historyText } from "../sessions/session-history";
import type { Tx } from "./employee-access";
import {
  projectChecksEnabled,
  runProjectCheck,
  projectBuildsEnabled,
  runProjectBuild,
} from "./employee-check-runner";
import {
  projectPathReader,
  visibleProjectPath,
} from "./employee-project-lookup";

export const projectCheckTool = {
  type: "function",
  name: "project_check",
  description:
    "Check a static HTML snapshot at mobile and desktop widths in an isolated offline browser. The snapshot uses a synthetic HTTPS origin. Do not claim direct file:// compatibility. Provide the exact project-relative entry and every required local CSS and JS file. For a toggle test supply the button's exact accessible name and initially hidden message. The check exercises clicks, Tab, Enter, Space and accessibility state. Leave both empty for static assembly and layout only. No package installation, arbitrary builds, servers or external resources. A negative result describes a failed check. An unavailable check proves nothing.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["entry", "files", "button", "message"],
    properties: {
      entry: {
        type: "string",
        description: "Project-relative .html path",
        maxLength: 240,
      },
      files: {
        type: "array",
        description:
          "Other project-relative .css and .js files, excluding the entry",
        items: { type: "string", maxLength: 240 },
        maxItems: 11,
      },
      button: { type: "string", maxLength: 160 },
      message: { type: "string", maxLength: 500 },
    },
  },
};

export type ProjectCheck = (
  input: unknown,
  active: () => boolean,
) => Promise<string>;

const unavailable = () => new ForbiddenException("Project check unavailable");
function label(value: unknown, max: number): value is string {
  return (
    typeof value === "string" &&
    value.length <= max &&
    value.trim() === value &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) &&
    historyText(value) === value
  );
}

function parse(input: unknown) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 4
  )
    throw unavailable();
  const { entry, files, button, message } = input as Record<string, unknown>;
  if (
    !visibleProjectPath(entry) ||
    !entry.endsWith(".html") ||
    !Array.isArray(files) ||
    files.length > 11 ||
    !files.every(
      (path): path is string =>
        visibleProjectPath(path) && /\.(?:css|js)$/u.test(path),
    ) ||
    new Set(files.map((path) => path.toLowerCase())).size !== files.length ||
    !label(button, 160) ||
    !label(message, 500) ||
    !!button !== !!message
  )
    throw unavailable();
  return { entry, paths: [entry, ...files], button, message };
}

const recipes = ["node-build", "node-test", "python-build", "python-test"];
export const projectBuildTool = {
  type: "function",
  name: "project_build",
  description:
    "Run one selected Node script, node --test entry, Python script or Python unittest in a disposable writable Linux snapshot. Include all local sources, including helpers, by exact relative path. No original project mount, network, package installation, credentials or persisted outputs. Only the process exit status is verified. A zero exit is not proof of specific assertions or published artifacts. Unavailable is not a pass.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["recipe", "entry", "files"],
    properties: {
      recipe: { type: "string", enum: recipes },
      entry: { type: "string", maxLength: 240 },
      files: {
        type: "array",
        items: { type: "string", maxLength: 240 },
        maxItems: 31,
        description: "Other source files, excluding the entry",
      },
    },
  },
};
function parseBuild(input: unknown) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).length !== 3
  )
    throw unavailable();
  const { recipe, entry, files } = input as Record<string, unknown>;
  if (
    typeof recipe !== "string" ||
    !recipes.includes(recipe) ||
    !visibleProjectPath(entry) ||
    !Array.isArray(files) ||
    files.length > 31 ||
    !(recipe.startsWith("node-")
      ? /\.(?:[cm]?[jt]s)$/u.test(entry)
      : /\.py$/u.test(entry))
  )
    throw unavailable();
  const paths = [entry, ...files];
  if (
    !paths.every(
      (path): path is string =>
        visibleProjectPath(path) &&
        path.length <= 240 &&
        /^[\p{L}\p{N}_@()+][\p{L}\p{N}_@()+ ./-]*\.(?:[cm]?[jt]s|json|py|html|css|svg|md|txt|csv|tsv)$/u.test(
          path,
        ) &&
        !/(?:^|\/)(?:node_modules|__pycache__|venv)\//iu.test(path),
    ) ||
    new Set(paths.map((p) => p.normalize("NFC").toLowerCase())).size !==
      paths.length
  )
    throw unavailable();
  return { paths, recipe, entry };
}

type Authorize = (tx: Tx) => Promise<{ workId: string }>;
export function employeeProjectBuilds(
  db: PrismaService,
  root: string,
  authorize: Authorize,
): ProjectCheck {
  return async (input, active) => {
    const { paths, entry, recipe } = parseBuild(input);
    return checkedSnapshot(
      db,
      root,
      authorize,
      active,
      projectBuildsEnabled,
      paths,
      1024 * 1024,
      (files) => runProjectBuild({ entry, files, recipe }, active),
    );
  };
}

// The isolated renderer receives only an immutable copy of these files. It
// never receives a host root, database handle, environment or original paths
// outside the selected project. Keep DB locks out of the render itself.
export function employeeProjectChecks(
  db: PrismaService,
  root: string,
  authorize: Authorize,
): ProjectCheck {
  return async (input, active) => {
    const { entry, paths, button, message } = parse(input);
    return checkedSnapshot(
      db,
      root,
      authorize,
      active,
      projectChecksEnabled,
      paths,
      512 * 1024,
      (files) => runProjectCheck({ entry, files, button, message }, active),
    );
  };
}

async function checkedSnapshot(
  db: PrismaService,
  root: string,
  authorize: Authorize,
  active: () => boolean,
  enabled: () => boolean,
  paths: string[],
  limit: number,
  run: (files: { path: string; text: string }[]) => Promise<string>,
) {
  const alive = () => {
    if (!active() || !enabled()) throw unavailable();
  };
  alive();
  const { workId } = await db.$transaction(authorize);
  alive();
  const read = await projectPathReader(root);
  if (!read) throw unavailable();
  const files: { path: string; text: string }[] = [];
  const versions = new Map<string, string>();
  let total = 0;
  for (const path of paths) {
    alive();
    const file = await read(path, "check");
    if (
      !file?.result ||
      !("text" in file.result) ||
      typeof file.result.text !== "string"
    )
      throw unavailable();
    total += Buffer.byteLength(file.result.text);
    if (total > limit) throw unavailable();
    files.push({ path, text: file.result.text });
    versions.set(path, file.version);
  }
  const verify = async () => {
    alive();
    for (const [path, version] of versions)
      if ((await read(path))?.version !== version) throw unavailable();
    if ((await db.$transaction(authorize)).workId !== workId)
      throw unavailable();
    alive();
  };
  await verify();
  const evidence = await run(files);
  await verify();
  if (
    !evidence ||
    Buffer.byteLength(evidence) > 16 * 1024 ||
    historyText(evidence) !== evidence
  )
    throw unavailable();
  return evidence;
}
