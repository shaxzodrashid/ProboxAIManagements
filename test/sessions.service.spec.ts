import { randomUUID } from "node:crypto";
import { ModelCatalogService } from "../src/sessions/model-catalog.service";
import { SessionsService } from "../src/sessions/sessions.service";
import { RunnerRequestError } from "../src/sessions/runner-failure";
import { profileId } from "../src/plugins/plugin-types";

function setup(selectedProjectId?: string) {
  const session = {
    id: "session",
    workspaceId: "workspace",
    task: { managerId: "actor", workspaceId: "workspace" },
    taskId: "task",
    selectedProjectId,
    status: "COMPLETED",
    cwd: "/opt/apps/project",
    sandbox: "workspace-write",
    model: "claude-fable-5-1",
    providerId: "anthropic",
    effectiveReasoningEffort: "max",
    codexThreadId: "existing-thread",
    startedAt: new Date(),
    lastSequence: 0,
    events: [],
  };
  const turn = {
    id: "turn",
    sessionId: "session",
    prompt: "",
    status: "QUEUED",
    executionStartedAt: null,
  };
  let created = false;
  let lastEvent: any = null;
  let lock = Promise.resolve();
  const prisma: any = {
    $queryRaw: jest.fn(async () => [{ now: new Date() }]),
    user: {
      findUnique: jest.fn(async () => ({
        workspaceId: "workspace",
        status: "OPEN",
        _count: { roleAssignments: 1 },
        roleAssignments: [
          { role: { permissions: [{ permissionKey: "sessions.manage" }] } },
        ],
      })),
    },
    proboxAiSession: {
      findUnique: jest.fn(async () => ({ ...session })),
      findUniqueOrThrow: jest.fn(async () => session),
      findMany: jest.fn(async () => [session]),
      updateMany: jest.fn(async () => {
        if (session.status === "RUNNING") return { count: 0 };
        session.status = "RUNNING";
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }) =>
        Object.assign(
          session,
          data.lastSequence?.increment
            ? {
                lastSequence:
                  session.lastSequence + data.lastSequence.increment,
              }
            : data,
        ),
      ),
    },
    proboxAiTurn: {
      findUnique: jest.fn(async ({ where }) =>
        where.id ? (where.id === turn.id ? turn : null) : created ? turn : null,
      ),
      findFirst: jest.fn(async () => turn),
      create: jest.fn(async ({ data }) => {
        created = true;
        return Object.assign(turn, data);
      }),
      findUniqueOrThrow: jest.fn(async () => turn),
      updateMany: jest.fn(async ({ data }) => {
        if (turn.status !== "QUEUED") return { count: 0 };
        Object.assign(turn, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }) => Object.assign(turn, data)),
    },
    task: {
      update: jest.fn(),
      findUnique: jest.fn(async () => ({
        id: "task",
        workspaceId: "workspace",
        managerId: "actor",
      })),
    },
    project: {
      findFirst: jest.fn(async () => ({
        id: selectedProjectId,
        name: "Pilot project",
        status: "READY",
        directoryName: "project",
        department: {
          homePath: "/opt/apps",
          workspaceId: "workspace",
          status: "ACTIVE",
        },
        members: [{ userId: "actor" }],
      })),
    },
    sessionEvent: {
      findFirst: jest.fn(async () => lastEvent),
      create: jest.fn(
        async ({ data }) => (lastEvent = { id: randomUUID(), ...data }),
      ),
    },
    $transaction: jest.fn(async (operations: any) => {
      if (Array.isArray(operations)) return Promise.all(operations);
      const previous = lock;
      let release!: () => void;
      lock = new Promise<void>((r) => {
        release = r;
      });
      await previous;
      try {
        return await operations(prisma);
      } finally {
        release();
      }
    }),
  };
  const runner = {
    start: jest.fn().mockResolvedValue(0),
    connection: jest.fn(),
  };
  const service = new SessionsService(
    prisma as never,
    runner as never,
    { publish: jest.fn() } as never,
    new ModelCatalogService(),
    {
      executionDirectory: jest.fn(async (cwd: string) => ({
        valid: true,
        normalizedPath: cwd,
        reason: null,
      })),
    } as never,
  );
  return { service, runner, prisma, session, turn };
}

describe("Session continuity and terminal state", () => {
  it("reports private plugin binding compatibility to the viewer and rejects an incompatible follow-up before admission", async () => {
    const { service, session, prisma } = setup("project");
    prisma.user.findUnique.mockResolvedValue({
      workspaceId: "workspace",
      status: "OPEN",
      _count: { roleAssignments: 1 },
      roleAssignments: [
        {
          role: {
            permissions: [
              { permissionKey: "sessions.read" },
              { permissionKey: "sessions.manage" },
            ],
          },
        },
      ],
    });
    prisma.proboxAiTurn.findMany = jest.fn().mockResolvedValue([]);
    prisma.sessionEvent.findMany = jest.fn().mockResolvedValue([]);
    const detail = () => service.get("actor", "session");
    expect((await detail()).pluginProfileMismatch).toBe(false);
    Object.assign(session, {
      pluginProfile: profileId({ projectId: "project", userId: "actor" }),
    });
    expect((await detail()).pluginProfileMismatch).toBe(false);
    Object.assign(session, {
      pluginProfile: profileId({
        projectId: "project",
        userId: "previous-manager",
      }),
    });
    const foreign = await detail();
    expect(foreign.pluginProfileMismatch).toBe(true);
    expect(foreign).not.toHaveProperty("pluginProfile");
    await expect(
      service.acceptFollowUp("actor", "session", "Continue", randomUUID()),
    ).rejects.toMatchObject({ response: { code: "PLUGIN_PROFILE_MISMATCH" } });
    expect(prisma.proboxAiTurn.create).not.toHaveBeenCalled();
  });
  it("restores individual usage from the terminal aggregate when earlier agent events are outside the read window", async () => {
    const { service, prisma } = setup();
    prisma.user.findUnique.mockResolvedValue({
      workspaceId: "workspace",
      status: "OPEN",
      _count: { roleAssignments: 1 },
      roleAssignments: [
        { role: { permissions: [{ permissionKey: "sessions.read" }] } },
      ],
    });
    prisma.sessionEvent.findMany = jest.fn().mockResolvedValue([
      {
        type: "turn.completed",
        rawPayload: {
          usage: { totalTokens: 100 },
          byAgent: [
            {
              threadId: "root",
              parentThreadId: null,
              usage: { totalTokens: 70 },
            },
            {
              threadId: "child",
              parentThreadId: "root",
              usage: { totalTokens: 30 },
            },
          ],
          incomplete: false,
        },
      },
    ]);
    await expect(
      service.agentActivity("actor", "session", "turn"),
    ).resolves.toEqual({
      agents: [
        { agentId: "child", parentAgentId: "root", usage: { totalTokens: 30 } },
      ],
      usage: { totalTokens: 100 },
      usageScope: "root-and-subagents",
      incomplete: false,
      truncated: false,
    });
  });

  it("checks the manager, Telegram binding, active turn and lease before dispatching live input", async () => {
    const { service, runner, prisma, session, turn } = setup();
    Object.assign(session, {
      status: "RUNNING",
      runOwner: (service as any).owner,
      runLeaseExpiresAt: new Date(Date.now() + 60000),
    });
    turn.status = "RUNNING";
    prisma.telegramSession = {
      findFirst: jest.fn().mockResolvedValue({ sessionId: session.id }),
    };
    const steer = jest.fn().mockResolvedValue({ turnId: "native-turn" });
    runner.connection.mockReturnValue({ steer });
    const requestId = randomUUID();
    const send = (actor: string, turnId: string) =>
      service.steer(
        actor,
        "session",
        turnId,
        "Check the result",
        requestId,
        420n,
      );
    await expect(send("another-manager", "turn")).rejects.toMatchObject({
      status: 403,
    });
    await expect(send("actor", "stale-turn")).rejects.toMatchObject({
      status: 409,
    });
    prisma.telegramSession.findFirst.mockResolvedValueOnce(null);
    await expect(send("actor", "turn")).rejects.toMatchObject({ status: 404 });
    expect(steer).not.toHaveBeenCalled();
    await expect(send("actor", "turn")).resolves.toEqual({
      accepted: true,
      turnId: "turn",
    });
    expect(steer).toHaveBeenCalledTimes(1);
    expect(steer).toHaveBeenCalledWith("Check the result", requestId);
    Object.assign(session, { runLeaseExpiresAt: new Date(0) });
    await expect(send("actor", "turn")).rejects.toMatchObject({ status: 409 });
    expect(steer).toHaveBeenCalledTimes(1);
  });

  it("repairs an idle retired selection once, preserving the thread and recording its old values", async () => {
    const { session, service, prisma } = setup();
    session.model = "retired-test-model";
    const expected = {
      providerId: session.providerId,
      model: session.model,
      reasoningEffort: session.effectiveReasoningEffort,
    };
    const next = {
      providerId: "openai",
      model: "gpt-6-sol",
      reasoningEffort: "high",
    };
    await expect(
      service.repairModel("actor", "session", { expected, ...next }),
    ).resolves.toEqual(next);
    expect(session.codexThreadId).toBe("existing-thread");
    expect(session.status).toBe("COMPLETED");
    expect(prisma.sessionEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "session.model-selection",
          rawPayload: {
            previous: { ...expected, displayName: expected.model },
            effective: { ...next, displayName: "GPT-6 Sol" },
            actorId: "actor",
          },
        }),
      }),
    );
    await service.repairModel("actor", "session", { expected, ...next });
    expect(prisma.sessionEvent.create).toHaveBeenCalledTimes(1);
  });
  it("rejects a repair after the record changed or a turn started", async () => {
    const { session, service, prisma } = setup();
    const dto = {
      expected: {
        providerId: "anthropic",
        model: "stale",
        reasoningEffort: "high",
      },
      providerId: "openai",
      model: "gpt-6-sol",
      reasoningEffort: "high",
    };
    await expect(service.repairModel("actor", "session", dto)).rejects.toThrow(
      "selection changed",
    );
    session.status = "RUNNING";
    await expect(service.repairModel("actor", "session", dto)).rejects.toThrow(
      "idle session",
    );
    expect(prisma.proboxAiSession.update).not.toHaveBeenCalled();
  });
  it("resumes the existing provider thread with its saved model and effort", async () => {
    const h = setup("pilot-project");
    await h.service.acceptFollowUp(
      "actor",
      "session",
      "Follow up",
      randomUUID(),
    );
    await new Promise<void>((r) => setImmediate(r));
    expect(h.runner.start).toHaveBeenCalledWith(
      expect.objectContaining({
        threadId: "existing-thread",
        providerId: "anthropic",
        model: "claude-fable-5-1",
        reasoningEffort: "max",
        imageEditorActor: { projectId: "pilot-project", userId: "actor" },
      }),
      expect.any(Function),
    );
    expect(h.session.status).toBe("COMPLETED");
    expect(h.prisma.task.update).toHaveBeenLastCalledWith({
      where: { id: "task" },
      data: { status: "COMPLETED" },
    });
  });

  it("claims turns atomically before creating a second runner", async () => {
    const h = setup();
    await Promise.allSettled([
      h.service.acceptFollowUp("actor", "session", "One", randomUUID()),
      h.service.acceptFollowUp("actor", "session", "Two", randomUUID()),
    ]);
    await new Promise<void>((r) => setImmediate(r));
    expect(h.runner.start).toHaveBeenCalledTimes(1);
    expect(h.prisma.proboxAiTurn.create).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["openai", "gpt-6.3-astra", "persistent", ["text", "image", "audio"]],
    [
      "deepmind",
      "gemini-3.8-flash",
      "medium",
      ["text", "image", "audio", "video"],
    ],
    ["deepmind", "gemma-4-31b-it", "high", ["text", "image"]],
  ] as const)(
    "refreshes the input policy on an existing %s thread without a model edit",
    async (providerId, model, effort, inputs) => {
      const h = setup();
      Object.assign(h.session, {
        providerId,
        model,
        effectiveModel: model,
        effectiveReasoningEffort: effort,
        catalogSnapshot: {
          provider: { id: providerId, models: [{ id: model }] },
        },
      });
      await h.service.acceptFollowUp(
        "actor",
        "session",
        "Continue",
        randomUUID(),
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h.runner.start).toHaveBeenCalledWith(
        expect.objectContaining({
          providerId,
          model,
          reasoningEffort: effort,
          inputModalities: inputs,
        }),
        expect.any(Function),
      );
    },
  );

  it.each([
    [{ reasoningEffort: "low" }, "anthropic", "claude-fable-5-1", "low"],
    [{ model: "gpt-6-sol" }, "openai", "gpt-6-sol", "medium"],
  ] as const)(
    "runs a partial follow-up selection %j",
    async (selection, providerId, model, reasoningEffort) => {
      const h = setup();
      await h.service.acceptFollowUp(
        "actor",
        "session",
        "Follow up",
        randomUUID(),
        undefined,
        selection,
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h.runner.start).toHaveBeenCalledWith(
        expect.objectContaining({
          threadId: "existing-thread",
          providerId,
          model,
          reasoningEffort,
        }),
        expect.any(Function),
      );
    },
  );

  it("protects the accepted selection while a queued turn awaits dispatch", async () => {
    const h = setup();
    h.session.status = "QUEUED";
    await expect(
      h.service.acceptFollowUp(
        "actor",
        "session",
        "Another turn",
        randomUUID(),
        undefined,
        { model: "gpt-6-sol", reasoningEffort: "medium" },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(h.prisma.proboxAiSession.update).not.toHaveBeenCalled();
    expect(h.prisma.proboxAiTurn.create).not.toHaveBeenCalled();
  });

  it("treats a failed turn event as a failure even when the process exits zero", async () => {
    const h = setup();
    h.runner.start.mockImplementation(async (_options, event) => {
      await event({
        type: "turn.failed",
        payload: { error: { message: "provider error" } },
        rawLine: "",
      });
      return 0;
    });
    await h.service.acceptFollowUp("actor", "session", "Task", randomUUID());
    await new Promise<void>((r) => setImmediate(r));
    expect(h.session.status).toBe("FAILED");
    expect(h.prisma.task.update).toHaveBeenLastCalledWith({
      where: { id: "task" },
      data: { status: "FAILED" },
    });
  });

  it("persists the sanitized RPC rejection in the failed turn and archive", async () => {
    const h = setup();
    h.runner.start.mockRejectedValue(
      new RunnerRequestError({
        message: "Model unavailable\nAuthorization: secret",
        data: { prompt: "sensitive" },
      }),
    );
    await h.service.acceptFollowUp("actor", "session", "Task", randomUUID());
    await new Promise<void>((r) => setImmediate(r));
    const failure = { version: 1, message: "Model unavailable" };
    expect(h.session.status).toBe("FAILED");
    expect(h.prisma.sessionEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          type: "runner.error",
          turnId: h.turn.id,
          rawPayload: { projectionVersion: 1, failure },
          archivePayload: expect.objectContaining({ data: { failure } }),
        }),
      }),
    );
  });

  it("records spawn failures before publishing terminal state", async () => {
    const h = setup();
    h.runner.start.mockRejectedValue(new Error("spawn failed"));
    await h.service.acceptFollowUp("actor", "session", "Task", randomUUID());
    await new Promise<void>((r) => setImmediate(r));
    expect(h.session.status).toBe("FAILED");
    expect(h.prisma.sessionEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ type: "runner.error" }),
      }),
    );
    expect(
      h.prisma.sessionEvent.create.mock.invocationCallOrder[0],
    ).toBeLessThan(
      h.prisma.proboxAiSession.update.mock.invocationCallOrder.at(-1)!,
    );
  });
});
