import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { readFile, readdir, writeFile, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { PrismaService } from "../src/prisma/prisma.service";
import type {
  RunnerEvent,
  RunnerOptions,
} from "../src/sessions/proboxai-runner.service";
import { SessionsService } from "../src/sessions/sessions.service";
import {
  demoPage,
  demoCss,
  demoDirectory,
  demoHtml,
  demoReadme,
  readmePath,
  expectCheckedPage,
} from "./employee-check-fixture";

const request = require("supertest");
const prompts = [
  "I need a tiny offline landing-page prototype for tomorrow’s demonstration. Create a new folder qa-20261231-demo in Project Files with index.html, styles.css and a short README, make the button toggle a message, and check that it works. This is a disposable internal mockup; no existing files, external services or publication.",
  "For the demo, please change only the visible headline in qa-20261231-demo/index.html to “A brighter tomorrow.” Leave the title, button, CSS, README and everything else unchanged.",
  "We don’t need the instructions for this disposable demo anymore. Remove qa-20261231-demo/README.md, but keep index.html, styles.css and the folder.",
];
type Session = (
  opts: RunnerOptions,
  emit: (event: RunnerEvent) => Promise<void>,
) => Promise<void>;

// 06, 12 and 13. Only the model and coding agent are scripted. Their file
// operations, native Session authority, approval, Chromium and Trash are real.
export async function replayProjectJourney(
  db: PrismaService,
  app: INestApplication,
  projectId: string,
  peerId: string,
  drain: () => Promise<void>,
  simulate: (session: Session, primary: (ctx: any) => unknown) => void,
) {
  const api = request(app.getHttpServer());
  const root = "/projects/" + projectId + "/employee";
  const dir = join(
    process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS!,
    "employee-fixture",
  );
  const { entry, files } = demoPage;
  const css = files[0]!;
  const read = (path: string) => readFile(join(dir, path), "utf8");
  const revised = demoHtml.replace("Meet the team", "A brighter tomorrow.");
  const saved = (
    await api
      .put(root)
      .set("x-peer", "1")
      .send({
        expectedRevision: 0,
        name: "Cam",
        mandate: "Work only in the current demo. Summarize checks accurately.",
        capabilities: ["analysis", "search", "session", "task"],
        paused: false,
        decisionProvider: "off",
      })
      .expect(200)
  ).body;
  const service = app.get(SessionsService);
  let taskId = "new";
  const previous = process.env.PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON;
  const previousNode = process.env.PROBOXAI_EMPLOYEE_BUILD_NODE;
  const build = process.env.EMPLOYEE_TEST_BUILD_NODE;
  const test = "fixture-" + randomUUID() + ".test.js";
  if (build) {
    process.env.PROBOXAI_EMPLOYEE_BUILD_NODE = build;
    await writeFile(
      join(dir, test),
      [
        'const fs = require("node:fs");',
        'const assert = require("node:assert/strict");',
        'fs.writeFileSync("fixture-generated.txt","compiled");',
        'assert.equal(fs.readFileSync("fixture-generated.txt","utf8"), "compiled");',
        "assert.ok(fs.readFileSync(" +
          JSON.stringify(entry) +
          ',"utf8").includes("Meet the team"));',
        "assert.equal(fs.existsSync(" + JSON.stringify(css) + "), false);",
      ].join("\n"),
      { flag: "wx" },
    );
  }
  process.env.PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON =
    process.env.EMPLOYEE_TEST_PROJECT_CHECK_PYTHON!;
  try {
    expect(await readdir(dir)).not.toContain(demoDirectory);
    for (const [index, text] of prompts.entries()) {
      const deletion = index === 2;
      const target = deletion ? readmePath : entry;
      const preflight =
        index === 0
          ? ["", demoDirectory, entry, css]
          : ["", demoDirectory, css, target];
      let metadata: unknown;
      const deletePaths = deletion ? [readmePath] : undefined;
      let invoked = 0;
      let checked = false;
      let failure: unknown;
      simulate(
        async (options, emit) => {
          try {
            invoked++;
            expect(options).toMatchObject({
              sandbox: "read-only",
              employeeProject: true,
              cwd: dir,
            });
            expect(options.prompt).toContain("project_check");
            const change = (
              operation: string,
              path: string,
              before = "",
              after = "",
            ) =>
              options.projectChange!(
                { operation, path, before, after },
                () => true,
              );
            if (index === 0) {
              await change("mkdir", demoDirectory);
              await change("create", entry, "", demoHtml);
              await change("create", css, "", demoCss);
              await change("create", readmePath, "", demoReadme);
              await expect(
                change("create", entry, "", "overwrite"),
              ).rejects.toThrow();
              await expect(change("trash", readmePath)).rejects.toThrow();
              if (build) {
                expect(options.prompt).toContain("project_build");
                const receipt = await options.projectBuild!(
                  { entry: test, files: [entry], recipe: "node-test" },
                  () => true,
                );
                expect(JSON.parse(receipt)).toEqual({
                  kind: "isolated_build",
                  recipe: "node-test",
                  files: 2,
                  exitCode: 0,
                  passed: true,
                });
                expect(await readdir(dir)).not.toContain(
                  "fixture-generated.txt",
                );
              }
            } else if (index === 1) {
              await change(
                "edit",
                entry,
                "Meet the team",
                "A brighter tomorrow.",
              );
              await expect(
                change("edit", entry, "Meet the team", "again"),
              ).rejects.toThrow();
            } else {
              await expect(change("trash", css)).rejects.toThrow();
              await change("trash", readmePath);
            }
            let receipt = "Moved the authorized README to Trash.";
            if (!deletion) {
              receipt = await options.projectCheck!(demoPage, () => true);
              expectCheckedPage(receipt);
            }
            checked = true;
            await emit({
              type: "item.completed",
              rawLine: "",
              payload: {
                snapshot: true,
                item: {
                  id: randomUUID(),
                  type: "agent_message",
                  text: receipt,
                },
              },
            });
          } catch (error) {
            failure = error;
            throw error;
          }
        },
        (ctx) => {
          if (ctx.dependencies?.length) {
            if (!ctx.observations.length)
              return {
                tool: "file.lookup",
                path: target,
              };
            return {
              answer:
                checked &&
                (deletion
                  ? ctx.observations[0].result.kind === "missing"
                  : ctx.observations[0].result.text ===
                    (index === 0 ? demoHtml : revised))
                  ? "Verified the requested changes."
                  : "Verification is still pending.",
              verifiedKeys: ["demo"],
            };
          }
          if (ctx.canAcknowledge)
            return {
              acknowledge: "I’ll check the demo files.",
              outcomes: ["session"],
            };
          if (ctx.observations.length < preflight.length) {
            const path = preflight[ctx.observations.length];
            return {
              tool: "file.lookup",
              path,
              ...(index > 0 && path === target ? { metadataOnly: true } : {}),
            };
          }
          if (index > 0) metadata = ctx.observations.at(-1).result;
          return {
            acceptance: "Check the exact demo files.",
            steps: [
              {
                key: "demo",
                kind: "session",
                title: "Demo",
                instruction: text,
                dependencies: [],
                target: {
                  taskId,
                  providerId: "openai",
                  model: process.env.PROBOXAI_EMPLOYEE_SESSION_MODEL!,
                  reasoningEffort: "high",
                  permissionMode: "ask-for-approval",
                  sandbox: "workspace-write",
                  ...(deletePaths ? { deletePaths } : {}),
                },
              },
            ],
          };
        },
      );
      const job = (
        await api
          .post(root + "/messages")
          .set("x-peer", "1")
          .send({ text, requestId: randomUUID() })
          .expect(201)
      ).body;
      await drain();
      const work = await db.employeeWork.findFirstOrThrow({
        where: { runId: job.runId, key: "demo" },
      });
      if (index > 0)
        expect(metadata).toEqual({
          scope: "project_directory",
          path: target,
          kind: "file",
          metadataOnly: true,
          size: Buffer.byteLength(deletion ? demoReadme : demoHtml),
        });
      expect(work.sourceRefs).toEqual(
        expect.arrayContaining(
          preflight.map((path) =>
            expect.objectContaining({
              type: "project_path",
              projectPath: expect.objectContaining({
                employeeId: saved.id,
                path,
                ...(index > 0 && path === target ? { metadataOnly: true } : {}),
              }),
            }),
          ),
        ),
      );
      if (deletion) {
        expect(work).toMatchObject({
          state: "review",
          decision: null,
          artifactId: null,
          target: { deletePaths },
        });
        expect(invoked).toBe(0);
        expect(await read(readmePath)).toBe(demoReadme);
        const decide = (approvedDeletePaths: string[]) =>
          api
            .post(root + "/work/" + work.id + "/decisions")
            .set("x-peer", "1")
            .send({
              expectedRevision: job.revision,
              expectedFence: work.fence,
              decision: "approve",
              approvedDeletePaths,
            });
        await decide([css]).expect(409);
        expect(invoked).toBe(0);
        await decide([readmePath]).expect(201);
        await drain();
      }
      const session = () =>
        db.proboxAiSession.findFirst({ where: { employeeWorkId: work.id } });
      for (let i = 0; i < 320; i++) {
        if (
          failure ||
          ["COMPLETED", "FAILED"].includes((await session())?.status ?? "")
        )
          break;
        await service.dispatchPendingCreations();
        await delay(50);
      }
      if (failure) throw failure;
      const completed = await session();
      expect(completed).toMatchObject({
        status: "COMPLETED",
        creatorId: peerId,
        selectedProjectId: projectId,
      });
      taskId = completed!.taskId;
      expect(invoked).toBe(1);
      expect(checked).toBe(true);
      await drain();
      expect(
        (await db.employeeRun.findUniqueOrThrow({ where: { id: job.runId } }))
          .status,
      ).toBe("completed");
      expect(
        await db.employeeWork.findFirst({
          where: {
            runId: job.runId,
            result: "Verified the requested changes.",
          },
        }),
      ).not.toBeNull();
      expect(await read(entry)).toBe(index === 0 ? demoHtml : revised);
      expect(await read(css)).toBe(demoCss);
      expect((await readdir(join(dir, demoDirectory))).sort()).toEqual(
        deletion
          ? ["index.html", "styles.css"]
          : ["README.md", "index.html", "styles.css"],
      );
      if (deletion) {
        const item = await db.projectFileTrashItem.findFirstOrThrow({
          where: { projectId, originalPath: readmePath, status: "ACTIVE" },
        });
        expect(await read(join(".proboxai-trash", item.trashPath))).toBe(
          demoReadme,
        );
      } else expect(await read(readmePath)).toBe(demoReadme);
    }
  } finally {
    if (previousNode === undefined)
      delete process.env.PROBOXAI_EMPLOYEE_BUILD_NODE;
    else process.env.PROBOXAI_EMPLOYEE_BUILD_NODE = previousNode;
    if (build) await unlink(join(dir, test));
    if (previous === undefined)
      delete process.env.PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON;
    else process.env.PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON = previous;
    await db.projectEmployee.deleteMany({
      where: { id: saved.id, ownerId: peerId, projectId },
    });
  }
}
