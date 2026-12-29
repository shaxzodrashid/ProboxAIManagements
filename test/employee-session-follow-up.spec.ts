import { randomUUID } from "node:crypto";
import type { EmployeeWork, ProjectEmployee } from "@prisma/client";
import type { Tx } from "../src/employees/employee-access";
import { employeeSessionAuthority } from "../src/employees/employee-session-policy";
import {
  sessionFollowUp,
  sessionIssue,
} from "../src/employees/employee-session-follow-up";
import { liveStages } from "../src/employees/employee-stage";
import { readTurnSessions } from "../src/employees/employee-turn-sessions";

function failedImage() {
  const permissions = [
    "projects.read",
    "employees.manage-own",
    "sessions.read",
    "sessions.create",
    "sessions.manage",
    "projects.files.read",
    "projects.files.write",
  ];
  const e = {
    id: randomUUID(),
    ownerId: randomUUID(),
    workspaceId: randomUUID(),
    projectId: randomUUID(),
    capabilities: ["session", "search"],
    revision: 1,
  } as ProjectEmployee;
  const sessionId = randomUUID();
  const target = {
    taskId: randomUUID(),
    jobId: randomUUID(),
    plugin: "image-editor",
    inputRevisionIds: [],
    providerId: "openai",
    model: "fixture",
    reasoningEffort: "medium",
    permissionMode: "ask-for-approval",
  };
  const assignment: Partial<EmployeeWork> = {
    id: randomUUID(),
    kind: "session",
    state: "blocked",
    target,
    decision: "approve",
    reviewerId: e.ownerId,
    artifactId: sessionId,
    result: "SESSION_NEEDS_VERIFICATION",
  };
  const step = assignment as EmployeeWork;
  const turn = {
    id: randomUUID(),
    status: "FAILED",
    requestedById: e.ownerId,
    codexTurnId: null as string | null,
  };
  const session = {
    id: sessionId,
    workspaceId: e.workspaceId,
    employeeWorkId: step.id,
    taskId: target.taskId,
    creationInitialTurnId: turn.id,
    managedWorkspaceId: randomUUID(),
    libraryBinding: { jobId: target.jobId, inputs: [] },
    status: "FAILED",
    recoveryReason: null as string | null,
    runnerExitedAt: new Date(),
    stopConfirmation: "LOCAL_EXIT_OBSERVED",
  };
  const event = jest.fn().mockResolvedValue({
    rawPayload: { code: "IMAGE_EDITOR_STARTUP_FAILED", message: "private" },
  });
  const intent = jest.fn().mockResolvedValue(null);
  const findSession = jest.fn().mockResolvedValue(session);
  const findTask = jest.fn().mockResolvedValue(null);
  const tx = {
    $queryRaw: async () => [{ permissions }],
    employeeWork: {
      findFirst: async () => step,
      findUnique: async () => ({
        ...step,
        run: { policyRevision: e.revision, topic: { employee: e } },
      }),
    },
    proboxAiSession: { findFirst: findSession },
    task: { findFirst: findTask },
    proboxAiTurn: { findMany: async () => [turn] },
    project: {
      findUnique: async () => ({
        workspaceId: e.workspaceId,
        status: "READY",
        members: [{ userId: e.ownerId }],
        department: { workspaceId: e.workspaceId, status: "ACTIVE" },
      }),
    },
    user: {
      findFirst: async () => ({
        roleAssignments: [
          {
            role: {
              permissions: permissions.map((permissionKey) => ({
                permissionKey,
              })),
            },
          },
        ],
      }),
    },
    projectPlugin: {
      findMany: async () => [
        {
          selector: "image-editor@image-editor-local",
          inventory: {
            digest: "fixture",
            dependencies: [{ name: "image-editor", kind: "none" }],
          },
          approvals: [],
        },
      ],
    },
    libraryEntry: { findFirst: async () => ({ kind: "job" }) },
    libraryRevision: { findFirst: async () => null },
    libraryIntent: { findFirst: intent },
    sessionEvent: { findFirst: event },
  } as unknown as Tx;
  const check = () => sessionFollowUp(tx, e, step, sessionId);
  return {
    e,
    step,
    session,
    turn,
    check,
    event,
    intent,
    findSession,
    findTask,
    tx,
  };
}

it("requires an active task both to offer a follow-up and to launch an approved assignment", async () => {
  const { step, session, check, findSession, findTask, tx } = failedImage();
  findSession.mockResolvedValueOnce(null);
  await expect(check()).resolves.toBeNull();
  const humanState = { is: { archivedAt: null, deletedAt: null } };
  expect(findSession.mock.calls[0][0].where.task).toMatchObject({ humanState });

  // The board link and the prior approval survive archival or deletion.
  step.state = "leased";
  step.artifactId = null;
  step.fence = 2;
  step.leaseUntil = new Date(Date.now() + 45000);
  await expect(
    employeeSessionAuthority(tx, step.id, undefined, step.fence),
  ).rejects.toThrow("Employee Session access changed");
  expect(findTask.mock.calls[0][0].where).toMatchObject({
    id: session.taskId,
    humanState,
  });
});

it("requires evidence from the exact failed turn, before native execution", async () => {
  const { session, turn, check, event } = failedImage();
  expect(await check()).toBe("restart");
  expect(event).toHaveBeenCalledWith(
    expect.objectContaining({
      where: { sessionId: session.id, turnId: turn.id, type: "runner.error" },
    }),
  );
  event.mockResolvedValueOnce({ rawPayload: { code: "unverified text" } });
  expect(await check()).toBeNull();
  turn.codexTurnId = "started";
  expect(await check()).toBeNull();
});

it("shows the allowlisted startup stage in session.inspect without process details", async () => {
  const { e, session, turn } = failedImage();
  const code = "IMAGE_EDITOR_STARTUP_FAILED";
  const row = {
    id: randomUUID(),
    at: new Date(),
    turnId: turn.id,
    sequence: 1,
  };
  const tx = {
    $queryRaw: jest
      .fn()
      .mockResolvedValueOnce([
        {
          ...session,
          creatorId: e.ownerId,
          title: "Poster",
          type: "session_history",
          body: "FAILED",
          parent: session.taskId,
          issueCode: code,
          revision: "1",
        },
      ])
      .mockResolvedValueOnce([row]),
    proboxAiTurn: { findMany: async () => [] },
    sessionEvent: {
      findMany: async () => [
        {
          ...row,
          type: "runner.error",
          projectionVersion: 1,
          rawPayload: {
            code,
            stage: "tools_error",
            message: "private",
            stack: "private",
          },
        },
      ],
    },
  } as unknown as Tx;
  const { result } = await readTurnSessions(
    tx,
    { ...e, capabilities: ["search"] },
    new Set(["sessions.read"]),
    { tool: "session.inspect", sessionId: session.id },
  );
  expect(result).toMatchObject({
    session: { issue: code },
    timeline: [
      { details: { type: "runner.error", code, stage: "tools_error" } },
    ],
  });
  expect(JSON.stringify(result)).not.toContain("private");
});

it("surfaces input access problems without authorizing an automatic restart", async () => {
  const { session, step, check } = failedImage();
  session.recoveryReason = step.result = "INPUT_PERMISSION_DENIED";
  expect(sessionIssue(step.result)).toBe("INPUT_PERMISSION_DENIED");
  expect(await check()).toBeNull();
});

it("does not restart a missing export if a save is pending or the stop is uncertain", async () => {
  const { session, step, check, intent } = failedImage();
  session.recoveryReason = step.result = "SESSION_OUTPUT_MISSING";
  expect(await check()).toBe("restart");
  intent.mockResolvedValueOnce({ id: randomUUID() });
  expect(await check()).toBeNull();
  session.stopConfirmation = "STOP_UNCONFIRMED";
  expect(await check()).toBeNull();
});

it("recovers a safe issue for an earlier blocked Session and keeps unrelated runner text private", async () => {
  const { e, step, session } = failedImage();
  const other = { ...step, id: randomUUID(), artifactId: randomUUID() };
  const read = jest.fn().mockResolvedValue([
    {
      id: session.id,
      status: "FAILED",
      issueCode: "IMAGE_EDITOR_STARTUP_FAILED",
    },
    { id: other.artifactId, status: "FAILED", issueCode: "private text" },
  ]);
  const stage = await liveStages(
    { $queryRaw: read } as unknown as Tx,
    e,
    new Set(["sessions.read"]),
    [step, other],
  );
  expect(read).toHaveBeenCalledTimes(1);
  expect(stage(step)).toMatchObject({
    stage: "blocked",
    sessionStatus: "FAILED",
    issue: "IMAGE_EDITOR_STARTUP_FAILED",
  });
  expect(stage(other).issue).toBe("SESSION_NEEDS_VERIFICATION");
  expect(sessionIssue("private text")).toBeUndefined();
});
