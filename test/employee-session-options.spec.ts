import { randomUUID } from "node:crypto";
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureDeletionVersions,
  projectPermissionConfig,
  verifyDeletionTargets,
} from "../src/employees/employee-deletion-guard";
import { validatePlan } from "../src/employees/employee-contract";
import { sessionTarget } from "../src/employees/employee-session-policy";
import { validateSelection } from "../src/employees/employee-session-options";
import { ModelCatalogService } from "../src/sessions/model-catalog.service";
import { assignmentDigest } from "../src/employees/employee-tools";
import { interactionKey } from "../src/employees/employee-interactions";

const catalog = new ModelCatalogService();
const selected = catalog.resolve("openai");

it("grants only the selected Linux CLI file and masks credential directory contents", () => {
  const bin = "/srv/proboxai/session-cli-releases/0.179.0-test/bin/codex";
  const profile = projectPermissionConfig(bin).permissions.probox_project;
  const base = projectPermissionConfig().permissions.probox_project;
  expect(profile).toEqual({
    filesystem: { ...base.filesystem, [bin]: "read" },
    network: { enabled: false },
  });
  expect(base.filesystem).not.toHaveProperty(bin);
  expect(base.filesystem[":workspace_roots"]).toMatchObject({
    ".": "read",
    "**/.ssh": "deny",
    "**/.ssh/**": "deny",
    "**/.git/**": "deny",
    "**/.aws/**": "deny",
    "**/credentials.*/**": "deny",
    "**/*.key": "deny",
  });
  for (const path of [
    "/",
    "bin/codex",
    "/srv/bin",
    "/srv/*/bin/codex",
    "/srv/../bin/codex",
    "/srv/bin/other",
  ])
    expect(() => projectPermissionConfig(path)).toThrow(
      "Invalid project CLI executable",
    );
});

it("checks every approved path again before launch without following links or exposing host paths", async () => {
  const root = await mkdtemp(
    join(await realpath(tmpdir()), "employee-deletions-"),
  );
  try {
    const dir = join(root, "src");
    await mkdir(dir);
    const file = join(dir, "old.ts");
    await writeFile(file, "existing");
    await symlink(dir, join(root, "alias"));
    await symlink(file, join(dir, "link"));
    const approved = new Date(Date.now() + 5000);
    const versions = await captureDeletionVersions(root, ["src/old.ts"]);
    const verify = (path: string) =>
      verifyDeletionTargets(root, ["src/old.ts", path], approved, [
        ...versions,
        versions[0]!,
      ]);
    await expect(
      verifyDeletionTargets(root, ["src/old.ts"], approved, versions),
    ).resolves.toBeUndefined();
    await expect(
      verifyDeletionTargets(root, ["src/old.ts"], null, versions),
    ).rejects.toThrow("Project file review changed");
    for (const path of [
      "alias/old.ts",
      "src/link",
      "src",
      "src/missing",
      "src/../src/old.ts",
      file,
    ]) {
      await expect(verify(path)).rejects.toThrow(
        /^Project file review changed$/,
      );
    }
    await writeFile(join(dir, "other.ts"), "another");
    await link(join(dir, "other.ts"), join(dir, "linked.ts"));
    await expect(verify("src/linked.ts")).rejects.toThrow(
      "Project file review changed",
    );
    await expect(
      verifyDeletionTargets(root, ["src/old.ts"], approved, []),
    ).rejects.toThrow();
    // A changed file with the same size and a review time after both writes
    // would pass a timestamp-only check.
    await writeFile(file, "modified");
    await expect(
      verifyDeletionTargets(root, ["src/old.ts"], approved, versions),
    ).rejects.toThrow();
    const later = new Date(approved.getTime() + 10000);
    await utimes(file, later, later);
    await expect(
      verifyDeletionTargets(root, ["src/old.ts"], approved, versions),
    ).rejects.toThrow("Project file review changed");
    expect(await realpath(file)).toBe(file);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
const target = {
  taskId: randomUUID(),
  providerId: selected.providerId,
  model: selected.effectiveModel,
  reasoningEffort: selected.effectiveReasoningEffort,
  permissionMode: "ask-for-approval",
};
function plan(t: unknown) {
  return validatePlan({
    steps: [
      {
        key: "inspect",
        kind: "session",
        title: "Inspect",
        instruction: "Check project files",
        dependencies: [],
        target: t,
      },
    ],
  });
}
it("accepts all three permission modes without requiring a sandbox or job", () => {
  for (const permissionMode of [
    "ask-for-approval",
    "approve-for-me",
    "full-access",
  ]) {
    const choice = { ...target, permissionMode };
    const parsed = sessionTarget(choice);
    expect(parsed).toEqual({
      ...choice,
      sandbox: "workspace-write",
      inputRevisionIds: [],
    });
    expect(() => validateSelection(catalog, parsed)).not.toThrow();
    expect(plan(choice)).toMatchObject({ steps: [{ target: parsed }] });
  }
});
it.each([
  { permissionMode: undefined },
  { reasoningEffort: undefined },
  { model: undefined },
  { providerId: undefined },
  { permissionMode: "bypass" },
  { providerId: "gateway" },
  { cwd: "/another-project" },
  { sandbox: "danger-full-access" },
  { sandbox: "danger-full-access", permissionMode: "full-access" },
  { plugin: "video" },
  { inputRevisionIds: [randomUUID()] },
  { attachmentIds: [randomUUID()] },
  { jobId: randomUUID(), inputRevisionIds: [], permissionMode: "full-access" },
])(
  "rejects incomplete settings, injected paths and incompatible project or media options %j",
  (overrides) => {
    expect(() => plan({ ...target, ...overrides })).toThrow();
  },
);
it("reads earlier managed assignments without allowing new ones to skip selection", () => {
  const old = {
    taskId: target.taskId,
    jobId: randomUUID(),
    inputRevisionIds: [],
  };
  expect(sessionTarget(old)).toEqual(old);
  expect(() => plan(old)).toThrow();
});
it("refuses incompatible provider, model and effort without substituting defaults", () => {
  for (const change of [
    { providerId: "deepmind" },
    { model: "unpublished-model" },
    { reasoningEffort: "not-supported" },
  ])
    expect(() =>
      validateSelection(catalog, sessionTarget({ ...target, ...change })),
    ).toThrow("SESSION_SELECTION_UNAVAILABLE");
});
it("binds each setting and the shared board destination to the reviewed assignment", () => {
  const proposed = (changes: object, board = "board-a") =>
    assignmentDigest(
      sessionTarget({ ...target, ...changes }),
      "Review",
      undefined,
      board,
    );
  for (const change of [
    { model: "other" },
    { reasoningEffort: "other" },
    { permissionMode: "full-access" },
    { providerId: "anthropic" },
    { sandbox: "read-only" },
  ])
    expect(proposed(change)).not.toBe(proposed({}));
  expect(proposed({}, "board-b")).not.toBe(proposed({}));
});
it("binds a one-time decision to the visible tool arguments and live eligibility", () => {
  const request = {
    id: randomUUID(),
    threadId: randomUUID(),
    turnId: randomUUID(),
    expiresAt: new Date().toISOString(),
    kind: "mcp" as const,
    canApprove: true,
    summary: "tasks.read",
    argumentsPreview: '{"task":"A"}',
  };
  expect(interactionKey(request)).not.toEqual(
    interactionKey({ ...request, argumentsPreview: '{"task":"B"}' }),
  );
  expect(interactionKey(request)).not.toEqual(
    interactionKey({ ...request, canApprove: false }),
  );
});

it("binds protected deletions to exact reviewed project paths", () => {
  const paths = ["src/entry.ts", "prisma/migrations/a.sql"];
  const parsed = sessionTarget({ ...target, deletePaths: paths });
  expect(parsed.deletePaths).toEqual([...paths].sort());
  expect(assignmentDigest(parsed, "edit")).not.toBe(
    assignmentDigest(sessionTarget(target), "edit"),
  );
  for (const change of [
    { permissionMode: "approve-for-me" },
    { permissionMode: "full-access" },
    { sandbox: "read-only" },
    { jobId: randomUUID(), inputRevisionIds: [] },
    ...[
      "../file",
      "x/../file",
      "",
      "/etc/config",
      "dist/*",
      "secrets.json",
      "keys/secret.txt",
      "keys/.hidden.key",
      "auth.json",
      "config/application.env",
      "tokens/.Credentials.json",
      "config/.env.local",
      ".git/config",
      "keys/id_rsa",
      "keys/id_ed25519_backup",
      "project/.codex/config.toml",
      ".proboxai-trash/one",
      "certs/server.pem",
      "src/code.ts.",
      "a\\b",
      "a\nb",
      "x/",
      "dir//f",
      "file\u202etxt",
    ].map((path) => ({ deletePaths: [path] })),
  ])
    expect(() => plan({ ...target, deletePaths: paths, ...change })).toThrow();
});
