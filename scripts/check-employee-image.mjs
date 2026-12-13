// Exercise the actual Image Editor MCP and preview/export checks without a paid model request.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname, isAbsolute } from "node:path";
import { ImageWorkspace } from "../dist/employees/employee-image-editor.js";
import {
  composeImage,
  editorProcess,
  startImageEditor,
} from "../dist/employees/employee-image-session.js";
import { inspectMedia } from "../dist/employees/employee-output.js";
import { PluginWorker } from "../dist/plugins/plugin-worker.js";
import { PrismaClient } from "@prisma/client";
import { employeeAccess, ownerOf } from "../dist/employees/employee-access.js";
import { sessionProposal } from "../dist/employees/employee-delegation.js";
import { assignmentExecutor } from "../dist/employees/employee-session-policy.js";
import {
  ModelCatalogService,
  catalogFilePath,
} from "../dist/sessions/model-catalog.service.js";
import {
  workspacePaths,
  prepareWorkspace,
  checkpoint,
} from "../dist/library/library-workspace.js";

const local = process.argv[2] === "--local" ? process.argv[3] : undefined;
const probe = process.argv[2] === "--probe" ? process.argv[3] : undefined;
if (
  process.argv.length !== 2 &&
  !(probe && /^[a-f0-9-]{36}$/.test(probe) && process.argv.length === 4) &&
  (!local || !isAbsolute(local) || process.argv.length !== 4)
)
  throw Error(
    "Use --probe MESSAGE_ID on app2 or --local ABSOLUTE_MCP_EXECUTABLE for development",
  );
async function preflight(messageId) {
  const db = new PrismaClient();
  try {
    return await db.$transaction(
      async (tx) => {
        const run = await tx.employeeRun.findUnique({
          where: { messageId },
          include: {
            topic: { include: { employee: true } },
            work: { where: { kind: "session" } },
          },
        });
        if (!run || run.work.length !== 1 || run.status !== "queued")
          throw Error(
            "Expected one queued image Session. Check the inbox before proceeding.",
          );
        const e = run.topic.employee,
          step = run.work[0];
        if (
          !e.autonomous ||
          e.paused ||
          e.revision !== run.policyRevision ||
          !e.capabilities.includes("session") ||
          step.state !== "queued" ||
          step.artifactId ||
          step.decision
        )
          throw Error("The original assignment or review state changed.");
        const grants = await employeeAccess(tx, ownerOf(e), e.projectId);
        if (
          ![
            "sessions.create",
            "sessions.read",
            "sessions.manage",
            "projects.files.read",
            "projects.files.write",
          ].every((k) => grants.has(k))
        )
          throw Error("Missing Session or file permission.");
        const { tool } = await sessionProposal(tx, e, step, grants);
        if (tool?.tool !== "image-editor")
          throw Error("The queued job must target Image Editor.");
        const route = await assignmentExecutor(tx, e, tool.tool);
        if (route?.providerId !== "anthropic")
          throw Error("Selected Claude worker is not available.");
        new ModelCatalogService(catalogFilePath()).resolve(
          route.providerId,
          route.model,
        );
        console.log("Image job and model confirmed", run.id, route.key);
        return { model: route.model, disabled: tool.disabled };
      },
      { isolationLevel: "RepeatableRead" },
    );
  } finally {
    await db.$disconnect();
  }
}
const target = probe ? await preflight(probe) : undefined;
const request = globalThis.fetch;
const key = target ? process.env.ANTHROPIC_API_KEY?.trim() : undefined;
const temp = await realpath(tmpdir());
const scratch = local ? await mkdtemp(join(temp, "probox-editor-test-")) : null;
if (scratch) {
  process.env.PROBOXAI_MANAGED_WORKSPACE_ROOT = join(scratch, "workspaces");
  process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS = join(scratch, "engineering");
}
const sessionId = randomUUID(),
  workId = randomUUID();
const paths = workspacePaths(sessionId);
const signal = AbortSignal.timeout(120000);
const authorize = async () => true;
const calls = [];
const emit = async (event) => {
  if (event.type === "item.completed") calls.push(event.payload.item.tool);
};
let created = false;
try {
  await prepareWorkspace(sessionId, null, 1, []);
  created = true;
  const startLocal = () => {
    const env = Object.fromEntries(
      Object.entries(process.env).filter(([key]) =>
        [
          "PATH",
          "SYSTEMROOT",
          "WINDIR",
          "TEMP",
          "TMP",
          "PATHEXT",
          "COMSPEC",
          "LANG",
        ].includes(key.toUpperCase()),
      ),
    );
    const child = spawn(local, ["--managed-workspace", paths.work], {
      cwd: paths.home,
      env: {
        ...env,
        HOME: paths.home,
        USERPROFILE: paths.home,
        PYTHONUTF8: "1",
        IMAGE_EDITOR_PSD_BACKEND: "portable",
      },
      windowsHide: true,
      stdio: "pipe",
    });
    return editorProcess(child, signal, () => child.kill());
  };
  const proc = local
    ? startLocal()
    : await startImageEditor(
        new PluginWorker(),
        { cwd: paths.work, inputs: paths.inputs, sessionId, authorize },
        signal,
      );
  let turn = 0;
  const checks = [];
  try {
    const editor = new ImageWorkspace(proc.rpc, {
      cwd: paths.work,
      root: local ? paths.work : "/workspace",
      workId,
      pinnedPaths: [],
      disabled: target?.disabled ?? ["font_search"],
      authorize,
      emit,
    });
    const tool = (name, input = {}) => ({
      id: "test_" + randomUUID(),
      type: "tool_use",
      name,
      input,
    });
    process.env.ANTHROPIC_API_KEY = "synthetic-no-network";
    globalThis.fetch = async (url, init) => {
      assert.equal(url, "https://api.anthropic.com/v1/messages");
      assert.equal(init.headers["x-api-key"], "synthetic-no-network");
      const { tools, messages } = JSON.parse(init.body);
      if (target && turn === 0) {
        // Only the public tool definitions and a fixed test string go to the token counter.
        const result = await request(
          "https://api.anthropic.com/v1/messages/count_tokens",
          {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(30000),
            headers: {
              "Content-Type": "application/json",
              "anthropic-version": "2023-06-01",
              "x-api-key": key,
            },
            body: JSON.stringify({
              model: target.model,
              tools,
              messages: [
                { role: "user", content: "Image Editor schema check" },
              ],
            }),
          },
        );
        if (!result.ok)
          throw Error(
            "Claude tool schema preflight returned HTTP " + result.status,
          );
        if (!Number.isInteger((await result.json()).input_tokens))
          throw Error("Claude tool schema was not confirmed.");
        console.log("Claude token-count preflight passed.");
      }
      assert(
        !tools.some(
          (t) =>
            (!target && t.name === "font_search") ||
            t.name === "asset_import" ||
            t.name.startsWith("ai_"),
        ),
      );
      assert(
        tools.every(
          (t) =>
            !t.input_schema.properties.project_path &&
            !t.input_schema.properties.workspace_id &&
            !t.input_schema.properties.output_path,
        ),
      );
      const feedback = messages.at(-1).content;
      let content;
      if (turn === 0)
        content = [
          tool("project_create", {
            name: "Offline preflight",
            width: 360,
            height: 360,
            background: "#F6F1E9",
          }),
          tool("vector_layer_create", {
            name: "Tile",
            vector: {
              width: 220,
              height: 180,
              fill: "#FF5A4E",
              paths: [
                {
                  knots: [
                    [1, 1],
                    [218, 1],
                    [218, 178],
                    [1, 178],
                  ].map(([x, y]) => ({ anchor: { x, y } })),
                },
              ],
            },
            x: 70,
            y: 90,
          }),
          tool("text_layer_create", {
            name: "Title",
            text: {
              runs: [
                {
                  text: "MCP",
                  style: { font_size: 52, bold: true, color: "#14141A" },
                },
              ],
            },
            x: 106,
            y: 142,
          }),
          tool("image_render_preview"),
          tool("export_png"),
        ];
      else if (turn === 1) {
        assert(
          !feedback.slice(0, 4).some((t) => t.is_error),
          JSON.stringify(feedback.filter((t) => t.is_error)),
        );
        assert.equal(feedback[3].content[0].type, "image");
        assert(feedback[3].content[0].source.data.startsWith("iVBOR"));
        assert.equal(feedback[4].is_error, true);
        content = [
          tool("export_png", { output_path: "untrusted.png", overwrite: true }),
        ];
      } else
        throw Error(
          "Unexpected turn: " + JSON.stringify(feedback).slice(0, 500),
        );
      turn++;
      return Response.json({
        content,
        stop_reason: "tool_use",
        usage: { input_tokens: 3, output_tokens: 7 },
      });
    };
    const usage = await composeImage(
      editor,
      "fixture-model",
      "Synthetic verification",
      {
        workId,
        pinnedPaths: [],
        beforeRequest: async (additional) => {
          checks.push(additional);
          return true;
        },
      },
      signal,
      emit,
    );
    assert.deepEqual(usage, { input_tokens: 6, output_tokens: 14 });
    assert.deepEqual(checks, [false, true]);
    assert.deepEqual(calls, [
      "workspace_register",
      "project_create",
      "vector_layer_create",
      "text_layer_create",
      "image_render_preview",
      "project_validate",
      "export_png",
    ]);
  } finally {
    await proc.finish();
  }
  if ((await proc.exit) !== 0) throw Error("Image Editor exited abnormally");
  const state = await checkpoint(paths.work);
  const output = await inspectMedia(sessionId, workId, "image-editor");
  assert(output.size > 0 && state.files > 1);
  console.log(
    "Managed Image Editor passed: " +
      calls.length +
      " real MCP operations, preview, checked PNG, " +
      output.size +
      " bytes. No paid generation in this check.",
  );
} finally {
  if (
    created &&
    dirname(paths.home) === paths.root &&
    (await realpath(paths.home)) === paths.home
  )
    await rm(paths.home, { recursive: true, force: true, maxRetries: 3 });
  if (
    scratch &&
    dirname(scratch) === temp &&
    (await realpath(scratch)) === scratch
  )
    await rm(scratch, { recursive: true, force: true, maxRetries: 3 });
}
