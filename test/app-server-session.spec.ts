import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { AppServerSession } from "../src/sessions/app-server-session";
import { sessionMaxMinutes } from "../src/sessions/session-run-limits";
import type { RunnerEvent } from "../src/sessions/proboxai-runner.service";
import { requestsImageEditor } from "../src/sessions/image-editor-readiness";
import { safeRunnerEvent } from "../src/sessions/safe-session-event";
import { archiveRunnerEvent } from "../src/sessions/session-history";

function fixture(responses: Record<string, unknown> = {}, heldMethod?: string) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: jest.fn(),
  });
  const requests: Record<string, any>[] = [];
  const send = (v: unknown) =>
    !child.stdout.writableEnded && child.stdout.write(JSON.stringify(v) + "\n");
  child.stdin.on("data", (chunk: Buffer) => {
    const message = JSON.parse(chunk.toString()) as Record<string, any>;
    requests.push(message);
    if (!message.id || !message.method || message.method === heldMethod) return;
    queueMicrotask(() =>
      send({
        id: message.id,
        result:
          responses[message.method] ??
          (message.method.startsWith("thread/")
            ? { thread: { id: "thread" } }
            : {}),
      }),
    );
  });
  child.stdin.on("finish", () => child.stdout.end());
  return {
    child,
    requests,
    send,
    notify: (method: string, params: unknown) => send({ method, params }),
  };
}
const options = {
  sessionId: "s",
  cwd: "/workspace",
  sandbox: "read-only" as const,
  prompt: "fixture",
  providerId: "openai",
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

describe("Session time limits", () => {
  const minute = 60_000;
  const ids = { threadId: "thread", turnId: "turn" };
  beforeEach(() => {
    jest.useFakeTimers({
      doNotFake: ["nextTick", "queueMicrotask", "setImmediate"],
    });
    jest.replaceProperty(process, "env", { ...process.env });
    delete process.env.PROBOXAI_SESSION_MAX_MINUTES;
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it("bounds operator settings and falls back to the old cap on invalid values", () => {
    expect(sessionMaxMinutes()).toBe(720);
    for (const value of ["0", "-10", "1.5", "1441", "Infinity", "2h", "1e3"]) {
      process.env.PROBOXAI_SESSION_MAX_MINUTES = value;
      expect(sessionMaxMinutes()).toBe(120);
    }
    process.env.PROBOXAI_SESSION_MAX_MINUTES = " 1440 ";
    expect(sessionMaxMinutes()).toBe(1440);
  });

  async function start(heldMethod?: string, saveError?: Promise<void>) {
    const f = fixture({}, heldMethod);
    const events: RunnerEvent[] = [];
    const session = new AppServerSession(
      f.child as never,
      { ...options, providerId: "anthropic" },
      async (event) => {
        if (event.type === "runner.error" && saveError) await saveError;
        events.push(event);
      },
      async (item) => item,
    );
    const run = session.run();
    await tick();
    f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
    await tick();
    const interrupts = () =>
      f.requests.filter((r) => r.method === "turn/interrupt");
    const complete = async (status: string) => {
      f.notify("turn/completed", {
        threadId: "thread",
        turn: { id: "turn", status },
      });
      await tick();
      await jest.advanceTimersByTimeAsync(251);
      return run;
    };
    return { ...f, session, run, events, interrupts, complete };
  }

  it("lets a progressing render cross two hours and complete without a stop", async () => {
    const f = await start();
    f.notify("item/started", {
      ...ids,
      item: { id: "render", type: "commandExecution", status: "inProgress" },
    });
    await tick();
    await jest.advanceTimersByTimeAsync(119 * minute);
    f.notify("item/commandExecution/outputDelta", {
      ...ids,
      itemId: "render",
      delta: "Rendered frame 42",
    });
    await tick();
    await jest.advanceTimersByTimeAsync(2 * minute);
    expect(f.interrupts()).toHaveLength(0);
    await expect(f.complete("completed")).resolves.toBe(0);
    expect(f.events.at(-1)?.type).toBe("turn.completed");
    await jest.advanceTimersByTimeAsync(24 * 60 * minute);
    expect(f.interrupts()).toHaveLength(0);
  });

  it("measures inactivity from the last valid progress even when interruption is acknowledged", async () => {
    const f = await start();
    await jest.advanceTimersByTimeAsync(30 * minute);
    f.notify("item/completed", {
      ...ids,
      item: { id: "a", type: "agentMessage", text: "Working" },
    });
    await tick();
    await jest.advanceTimersByTimeAsync(119 * minute);
    expect(f.interrupts()).toHaveLength(0);
    for (const stale of [{ turnId: "old" }, { threadId: "foreign" }])
      f.notify("item/completed", {
        ...ids,
        ...stale,
        item: { id: "old", type: "agentMessage", text: "stale" },
      });
    f.notify("error", { ...ids, willRetry: true, error: { message: "retry" } });
    f.notify("thread/tokenUsage/updated", {
      ...ids,
      tokenUsage: { total: { totalTokens: 42 } },
    });
    await tick();
    await jest.advanceTimersByTimeAsync(minute);
    expect(f.interrupts()).toHaveLength(1);
    await expect(f.complete("interrupted")).resolves.toBe(1);
    expect(f.events.slice(-2)).toMatchObject([
      {
        type: "runner.error",
        payload: { code: "SESSION_RUN_IDLE_TIMEOUT", limitMinutes: 120 },
      },
      { type: "turn.failed" },
    ]);
  });

  it("preserves the deadline and partial usage when forced to terminate without a completion frame", async () => {
    process.env.PROBOXAI_SESSION_MAX_MINUTES = "180";
    const f = await start("turn/interrupt");
    f.child.kill.mockImplementationOnce(() => f.child.stdout.end());
    await jest.advanceTimersByTimeAsync(119 * minute);
    f.notify("item/completed", {
      ...ids,
      item: { id: "a", type: "agentMessage", text: "Working" },
    });
    f.notify("thread/tokenUsage/updated", {
      ...ids,
      tokenUsage: { total: { totalTokens: 123 } },
    });
    await tick();
    await jest.advanceTimersByTimeAsync(61 * minute + 9999);
    expect(f.interrupts()).toHaveLength(1);
    expect(f.child.kill).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await expect(f.run).resolves.toBe(1);
    expect(f.child.kill).toHaveBeenCalledTimes(1);
    expect(f.events.filter((event) => event.type === "runner.error")).toEqual([
      {
        type: "runner.error",
        payload: { code: "SESSION_RUN_TIME_LIMIT", limitMinutes: 180 },
        rawLine: "",
      },
    ]);
    expect(f.events.at(-1)).toMatchObject({
      type: "turn.failed",
      payload: { usage: { total_tokens: 123 }, incomplete: true },
    });
  });

  it("stops on time even if saving the reason is slow, then publishes failure in order", async () => {
    process.env.PROBOXAI_SESSION_MAX_MINUTES = "1";
    let saved!: () => void;
    const pending = new Promise<void>((resolve) => {
      saved = resolve;
    });
    const f = await start("turn/interrupt", pending);
    f.child.kill.mockImplementationOnce(() => f.child.stdout.end());
    await jest.advanceTimersByTimeAsync(minute + 10_000);
    expect(f.child.kill).toHaveBeenCalledTimes(1);
    expect(f.events.at(-1)?.type).toBe("turn.started");
    saved();
    await expect(f.run).resolves.toBe(1);
    expect(f.events.slice(-2).map((e) => e.type)).toEqual([
      "runner.error",
      "turn.failed",
    ]);
  });

  it("does not overwrite an explicit Stop with a simultaneous deadline", async () => {
    const f = await start();
    await jest.advanceTimersByTimeAsync(120 * minute - 1);
    expect(f.session.interrupt()).toBe(true);
    await jest.advanceTimersByTimeAsync(2);
    await expect(f.complete("interrupted")).resolves.toBe(1);
    expect(f.interrupts()).toHaveLength(1);
    expect(f.events.at(-1)?.type).toBe("turn.interrupted");
    expect(f.events.some((e) => e.type === "runner.error")).toBe(false);
  });

  it("does not fail an already completed turn during the final settle delay", async () => {
    process.env.PROBOXAI_SESSION_MAX_MINUTES = "1";
    const f = await start();
    await jest.advanceTimersByTimeAsync(minute - 1);
    await expect(f.complete("completed")).resolves.toBe(0);
    expect(f.events.at(-1)?.type).toBe("turn.completed");
  });

  it("reports the limit when a goal is waiting for its next native turn", async () => {
    process.env.PROBOXAI_SESSION_MAX_MINUTES = "1";
    const f = await start();
    f.notify("thread/goal/updated", {
      threadId: "thread",
      goal: { status: "active" },
    });
    await jest.advanceTimersByTimeAsync(minute - 1);
    await expect(f.complete("completed")).resolves.toBe(1);
    expect(f.events.slice(-2)).toMatchObject([
      {
        type: "runner.error",
        payload: { code: "SESSION_RUN_TIME_LIMIT", limitMinutes: 1 },
      },
      { type: "turn.failed" },
    ]);
  });
});

describe("terminal runner diagnostics", () => {
  const message =
    "Anthropic API: messages.1.content.0: Invalid `signature` in `thinking` block. The block is bound to a different conversation. The `tools` list differs from the one this block was created with.";
  const error = {
    message,
    additionalDetails: "private details",
    stack: "private stack",
    codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 400 } },
  };

  it.each(["notification", "completion", "both", "empty notification"])(
    "keeps the root error once when reported by %s",
    async (source) => {
      const f = fixture();
      const events: RunnerEvent[] = [];
      const run = new AppServerSession(
        f.child as never,
        { ...options, providerId: "anthropic" },
        async (event) => {
          events.push(event);
        },
        async (item) => item,
      ).run();
      await tick();
      const ids = { threadId: "thread", turnId: "turn" };
      f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
      f.notify("error", {
        ...ids,
        willRetry: true,
        error: { message: "retrying" },
      });
      f.notify("error", {
        ...ids,
        turnId: "earlier",
        error: { message: "stale" },
      });
      f.notify("error", {
        ...ids,
        threadId: "foreign",
        error: { message: "other" },
      });
      if (source !== "completion")
        f.notify("error", {
          ...ids,
          willRetry: false,
          error: source === "empty notification" ? {} : error,
        });
      f.notify("turn/completed", {
        threadId: "thread",
        turn: {
          id: "turn",
          status: "failed",
          error: source === "notification" ? null : error,
        },
      });
      await expect(run).resolves.toBe(1);
      const failures = events.filter((event) => event.type === "runner.error");
      const failure = { version: 1, message, httpStatusCode: 400 };
      expect(failures).toEqual([
        { type: "runner.error", payload: { failure }, rawLine: "" },
      ]);
      expect(safeRunnerEvent(failures[0]!).payload).toEqual({
        projectionVersion: 1,
        failure,
      });
      expect(archiveRunnerEvent(failures[0]!).data).toEqual({ failure });
      expect(events.at(-1)?.type).toBe("turn.failed");
    },
  );

  it("ignores subagent failures and retries that succeed", async () => {
    const f = fixture();
    const events: RunnerEvent[] = [];
    const run = new AppServerSession(
      f.child as never,
      options,
      async (event) => {
        events.push(event);
      },
      async (item) => item,
    ).run();
    await tick();
    f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
    f.notify("thread/started", {
      thread: { id: "child", parentThreadId: "thread" },
    });
    f.notify("turn/started", { threadId: "child", turn: { id: "sub" } });
    f.notify("error", {
      threadId: "child",
      turnId: "sub",
      willRetry: false,
      error,
    });
    f.notify("turn/completed", {
      threadId: "child",
      turn: { id: "sub", status: "failed", error },
    });
    f.notify("error", {
      threadId: "thread",
      turnId: "turn",
      willRetry: true,
      error,
    });
    f.notify("turn/completed", {
      threadId: "thread",
      turn: { id: "turn", status: "completed", error },
    });
    await expect(run).resolves.toBe(0);
    expect(events.some((event) => event.type === "agent.turn.completed")).toBe(
      true,
    );
    expect(events.some((event) => event.type === "runner.error")).toBe(false);
  });
});

describe("Gemini native recordings", () => {
  const model = "gemini-4-carbon";
  const gemini = {
    ...options,
    providerId: "deepmind",
    model,
    inputModalities: ["text", "image", "audio", "video"] as const,
  };
  const paths = ["clip.mp4", "sound.wav", "photo.jpg", "project.blend"].map(
    (name) => ".proboxai-attachments-sample/" + name,
  );
  const attachments = {
    paths,
    images: [paths[2]!],
    audio: [paths[1]!],
    video: [paths[0]!],
  };
  it("refuses a stale runner before sending a recording", async () => {
    const f = fixture({
      "model/list": { data: [{ model, inputModalities: ["text", "image"] }] },
    });
    const session = new AppServerSession(
      f.child as never,
      { ...gemini, attachments },
      async () => {},
      async (item) => item,
    );
    await expect(session.run()).rejects.toThrow("Gemini runner");
    expect(f.requests.map((r) => r.method)).toEqual([
      "initialize",
      "initialized",
      "model/list",
    ]);
    expect(JSON.stringify(f.requests)).not.toContain("clip.mp4");
    f.child.stdout.end();
  });
  it("does not send the prompt or files if the fork rejects a provider change", async () => {
    const f = fixture(
      {
        "model/list": {
          data: [{ model, inputModalities: gemini.inputModalities }],
        },
        "thread/resume": {
          thread: { id: "thread" },
          model: "claude-fable-5-2",
          modelProvider: "anthropic",
        },
      },
      "thread/settings/update",
    );
    const session = new AppServerSession(
      f.child as never,
      { ...gemini, threadId: "thread", reasoningEffort: "high", attachments },
      async () => {},
      async (item) => item,
    );
    const run = session.run();
    await tick();
    const resume = f.requests.find((r) => r.method === "thread/resume");
    expect(resume?.params).not.toHaveProperty("modelProvider");
    expect(resume?.params).not.toHaveProperty("model");
    const update = f.requests.find(
      (r) => r.method === "thread/settings/update",
    );
    expect(update?.params).toEqual({
      threadId: "thread",
      modelProvider: "deepmind",
      model,
      effort: "high",
    });
    f.send({
      id: update!.id,
      error: { code: -32602, message: "fixture rejection" },
    });
    await expect(run).rejects.toThrow("Codex rejected");
    expect(f.requests.some((r) => r.method === "turn/start")).toBe(false);
    expect(JSON.stringify(f.requests)).not.toContain("clip.mp4");
    f.child.stdout.end();
  });
  it("forwards local video, audio and images in order on a turn and a live edit", async () => {
    const f = fixture({
      "model/list": {
        data: [{ model, inputModalities: gemini.inputModalities }],
      },
    });
    const session = new AppServerSession(
      f.child as never,
      { ...gemini, attachments },
      async () => {},
      async (item) => item,
    );
    const run = session.run();
    await tick();
    f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
    await tick();
    await session.steer("Compare", "edit", {
      ...attachments,
      fingerprint: "fixture",
      onDispatch: jest.fn(),
    });
    for (const method of ["turn/start", "turn/steer"]) {
      expect(
        f.requests.find((req) => req.method === method)?.params.input,
      ).toEqual([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("project.blend"),
        }),
        { type: "localVideo", path: "/workspace/" + paths[0] },
        { type: "localAudio", path: "/workspace/" + paths[1] },
        { type: "localImage", path: "/workspace/" + paths[2] },
      ]);
    }
    f.notify("turn/completed", {
      threadId: "thread",
      turn: { id: "turn", status: "completed" },
    });
    await expect(run).resolves.toBe(0);
  });
});

describe("Astra Session inputs", () => {
  const model = "gpt-6.3-astra";
  it("rejects a launcher still using the old CLI before login", async () => {
    const f = fixture({
      initialize: { userAgent: "proboxai/0.169.0 (fixture)" },
    });
    const session = new AppServerSession(
      f.child as never,
      { ...options, model },
      async () => {},
      async (item) => item,
    );
    await expect(session.run("fixture-only")).rejects.toThrow(
      "multi-provider Codex",
    );
    expect(f.requests.map((r) => r.method)).toEqual(["initialize"]);
    f.child.stdout.end();
  });

  it("uses the mounted worker paths and file order on resume and live steering", async () => {
    const f = fixture({
      initialize: { userAgent: "proboxai/0.179.0 (fixture)" },
    });
    const paths = ["clip.wav", "movie.mp4", "photo.png"].map(
      (name) => ".proboxai-attachments-sample/" + name,
    );
    const attachments = { paths, images: [paths[2]!], audio: [paths[0]!] };
    const session = new AppServerSession(
      f.child as never,
      {
        ...options,
        model,
        threadId: "thread",
        attachments,
        reasoningEffort: "persistent",
      },
      async () => {},
      async (item) => item,
    );
    const run = session.run();
    await tick();
    f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
    await tick();
    await session.steer("Compare", "fixture", {
      ...attachments,
      fingerprint: "example",
      onDispatch: jest.fn(),
    });
    for (const method of ["turn/start", "turn/steer"]) {
      const request = f.requests.find((r) => r.method === method);
      expect(request?.params.input).toEqual([
        expect.objectContaining({
          type: "text",
          text: expect.stringContaining("movie.mp4"),
        }),
        { type: "localAudio", path: "/workspace/" + paths[0] },
        { type: "localImage", path: "/workspace/" + paths[2] },
      ]);
    }
    expect(
      f.requests.find((r) => r.method === "turn/start")?.params,
    ).toMatchObject({
      effort: "persistent",
      collaborationMode: { settings: { reasoning_effort: "persistent" } },
    });
    f.notify("turn/completed", {
      threadId: "thread",
      turn: { id: "turn", status: "completed" },
    });
    await expect(run).resolves.toBe(0);
  });
});

describe("project Codex account", () => {
  it.each([undefined, "thread"])(
    "reports a missing login before dispatch (%s)",
    async (threadId) => {
      const events: RunnerEvent[] = [];
      const f = fixture({
        "account/read": {
          requiresOpenaiAuth: true,
          account: null,
          userId: "private",
        },
      });
      const run = new AppServerSession(
        f.child as never,
        { ...options, projectAccount: true, threadId },
        async (event) => {
          events.push(event);
        },
        async (item) => item,
      );
      await expect(run.run()).resolves.toBe(1);
      expect(f.requests.map((request) => request.method)).toEqual([
        "initialize",
        "initialized",
        "account/read",
      ]);
      const error = events.find((event) => event.type === "runner.error")!;
      expect(error.payload).toEqual({ code: "CODEX_PROJECT_LOGIN_REQUIRED" });
      expect(
        safeRunnerEvent({
          ...error,
          payload: { ...error.payload, private: "hidden" },
        }).payload,
      ).toEqual({ projectionVersion: 1, code: "CODEX_PROJECT_LOGIN_REQUIRED" });
      expect(JSON.stringify(events)).not.toContain("private");
    },
  );

  it.each([
    ["openai", { requiresOpenaiAuth: true, account: { type: "chatgpt" } }],
    ["openai", { requiresOpenaiAuth: false, account: null }],
    ["openai", {}],
    ["anthropic", { requiresOpenaiAuth: true, account: null }],
  ] as const)(
    "keeps existing dispatch for %s with %j",
    async (providerId, result) => {
      const f = fixture({ "account/read": result });
      const run = new AppServerSession(
        f.child as never,
        { ...options, projectAccount: true, providerId },
        async () => {},
        async (item) => item,
      );
      const running = run.run();
      await tick();
      expect(f.requests.some((r) => r.method === "account/read")).toBe(
        providerId === "openai",
      );
      expect(f.requests.some((r) => r.method === "turn/start")).toBe(true);
      f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
      f.notify("turn/completed", {
        threadId: "thread",
        turn: { id: "turn", status: "completed" },
      });
      await expect(running).resolves.toBe(0);
    },
  );
});

describe("Image Editor turn readiness", () => {
  it.each([
    ["$image-editor@image-editor-local crop this picture", true],
    ["Use [@Image Editor](plugin://image-editor@image-editor-local)", true],
    ["Please edit this photo with Image Editor.", true],
    ["Is Image Editor available? If so, call `system_preflight`.", true],
    ["Call `image-editor.export_png`.", true],
    ["Summarize this document about Image Editor.", false],
    ["Tell me what this paragraph means.", false],
  ] as const)("determines editor use for %j", (prompt, expected) => {
    expect(requestsImageEditor(prompt)).toBe(expected);
  });

  it.each([undefined, "thread"])(
    "waits on the current Codex thread (%s)",
    async (threadId) => {
      const f = fixture({}, "mcpServerStatus/list");
      const run = new AppServerSession(
        f.child as never,
        {
          ...options,
          threadId,
          cwd: "/srv/apps/private-project",
          sandbox: "workspace-write",
          imageEditor: { selected: true, installed: true },
        },
        async () => {},
        async (item) => item,
      );
      const running = run.run();
      while (
        !f.requests.some((entry) => entry.method === "mcpServerStatus/list")
      )
        await tick();
      const check = f.requests.find(
        (entry) => entry.method === "mcpServerStatus/list",
      )!;
      expect(
        f.requests.find(
          (entry) =>
            entry.method === (threadId ? "thread/resume" : "thread/start"),
        )?.params.runtimeWorkspaceRoots,
      ).toEqual(["/srv/apps/private-project", "/workspace"]);
      expect(check.params).toEqual({
        threadId: "thread",
        serverName: "image-editor",
        detail: "toolsAndAuthOnly",
      });
      expect(f.requests.some((entry) => entry.method === "turn/start")).toBe(
        false,
      );
      f.send({
        id: check.id,
        result: {
          data: [
            {
              name: "image-editor",
              runtimeStatus: "connected",
              tools: { system_preflight: {} },
            },
          ],
        },
      });
      while (!f.requests.some((entry) => entry.method === "turn/start"))
        await tick();
      expect(
        f.requests.find((entry) => entry.method === "turn/start")?.params.input,
      ).toContainEqual({
        type: "mention",
        name: "image-editor",
        path: "plugin://image-editor@image-editor-local",
      });
      f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
      f.notify("turn/completed", {
        threadId: "thread",
        turn: { id: "turn", status: "completed" },
      });
      await expect(running).resolves.toBe(0);
    },
  );

  it.each([
    ["status_request_failed", "IMAGE_EDITOR_STARTUP_FAILED", null],
    [
      "tools_error",
      "IMAGE_EDITOR_STARTUP_FAILED",
      { toolsError: "private process error", runtimeStatus: "failed" },
    ],
    [
      "tools_error",
      "IMAGE_EDITOR_STARTUP_TIMED_OUT",
      { toolsError: "private connection timed out" },
    ],
    [
      "runtime_failed",
      "IMAGE_EDITOR_STARTUP_FAILED",
      { runtimeStatus: "failed" },
    ],
    ["server_missing", "IMAGE_EDITOR_TOOLS_UNAVAILABLE", { name: "other" }],
    ["empty_tools", "IMAGE_EDITOR_TOOLS_UNAVAILABLE", { tools: {} }],
  ] as const)(
    "reports only %s and %s before sending an editor request to the model",
    async (stage, code, status) => {
      const events: RunnerEvent[] = [];
      const f = fixture({}, "mcpServerStatus/list");
      const run = new AppServerSession(
        f.child as never,
        { ...options, imageEditor: { selected: true, installed: true } },
        async (event) => {
          events.push(event);
        },
        async (item) => item,
      );
      const running = run.run();
      await tick();
      const { id } = f.requests.find(
        (r) => r.method === "mcpServerStatus/list",
      )!;
      f.send(
        status
          ? { id, result: { data: [{ name: "image-editor", ...status }] } }
          : { id, error: { code: -32603, message: "private process error" } },
      );
      await expect(running).resolves.toBe(1);
      expect(events).toContainEqual({
        type: "runner.error",
        payload: { code, stage },
        rawLine: "",
      });
      expect(JSON.stringify(events)).not.toContain("private");
      expect(events.map((event) => event.type)).not.toContain("thread.started");
      expect(f.requests.some((entry) => entry.method === "turn/start")).toBe(
        false,
      );
    },
  );

  it("hands managed readiness timeouts to the dispatcher before submitting a turn", async () => {
    const f = fixture({
      "mcpServerStatus/list": {
        data: [
          { name: "image-editor", toolsError: "private connection timed out" },
        ],
      },
    });
    const save = jest.fn();
    const run = new AppServerSession(
      f.child as never,
      {
        ...options,
        managedWorkspaceId: "managed",
        imageEditor: { selected: true, installed: true },
      },
      save,
      async (item) => item,
    );
    await expect(run.run()).resolves.toBe(1);
    expect(run.startupFailure).toEqual({
      code: "IMAGE_EDITOR_STARTUP_TIMED_OUT",
      stage: "tools_error",
    });
    expect(save).not.toHaveBeenCalled();
    expect(f.requests.some((r) => r.method === "turn/start")).toBe(false);
  });

  it("does not wait for Image Editor on an unrelated request", async () => {
    const f = fixture({}, "mcpServerStatus/list");
    const run = new AppServerSession(
      f.child as never,
      { ...options, imageEditor: { selected: false, installed: true } },
      async () => {},
      async (item) => item,
    );
    const running = run.run();
    while (!f.requests.some((entry) => entry.method === "turn/start"))
      await tick();
    f.notify("mcpServer/startupStatus/updated", {
      threadId: "thread",
      name: "image-editor",
      status: "failed",
    });
    f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
    f.notify("turn/completed", {
      threadId: "thread",
      turn: { id: "turn", status: "completed" },
    });
    await expect(running).resolves.toBe(0);
    expect(
      f.requests.some((entry) => entry.method === "mcpServerStatus/list"),
    ).toBe(false);
  });

  it("can interrupt a turn while Image Editor is connecting", async () => {
    const f = fixture({}, "mcpServerStatus/list");
    const events: RunnerEvent[] = [];
    const run = new AppServerSession(
      f.child as never,
      { ...options, imageEditor: { selected: true, installed: true } },
      async (event) => {
        events.push(event);
      },
      async (item) => item,
    );
    const running = run.run();
    while (!f.requests.some((entry) => entry.method === "mcpServerStatus/list"))
      await tick();
    expect(run.interrupt()).toBe(true);
    await expect(running).resolves.toBe(1);
    expect(events.map((event) => event.type)).toContain("turn.interrupted");
    expect(f.requests.some((entry) => entry.method === "turn/start")).toBe(
      false,
    );
  });
});

describe("managed app-server streaming", () => {
  it("lists only the active root thread's background commands with credentials redacted", async () => {
    const f = fixture({
      "thread/backgroundTerminals/list": {
        data: [
          {
            itemId: "cmd1",
            command: "pnpm test --token password=fixture-secret",
            osPid: 123,
            cwd: "/private",
          },
        ],
        nextCursor: null,
      },
    });
    const session = new AppServerSession(
      f.child as never,
      options,
      async () => {},
      async (item) => item,
    );
    await expect(session.backgroundTerminals()).rejects.toThrow();
    const running = session.run();
    while (!f.requests.some((r) => r.method === "turn/start")) await tick();
    f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
    await tick();
    expect(await session.backgroundTerminals()).toEqual({
      terminals: [
        { id: "cmd1", command: "pnpm test --token password=[REDACTED]" },
      ],
      hasMore: false,
    });
    expect(
      f.requests.find((r) => r.method === "thread/backgroundTerminals/list")
        ?.params,
    ).toEqual({ threadId: "thread", limit: 50 });
    f.notify("turn/completed", {
      threadId: "thread",
      turn: { id: "turn", status: "completed" },
    });
    await expect(running).resolves.toBe(0);
  });
  it.each([
    [
      "ask-for-approval",
      "danger-full-access",
      "workspace-write",
      "on-request",
      "user",
    ],
    [
      "approve-for-me",
      "danger-full-access",
      "workspace-write",
      "on-request",
      "auto_review",
    ],
    [
      "full-access",
      "danger-full-access",
      "danger-full-access",
      "never",
      "user",
    ],
    ["full-access", "workspace-write", "workspace-write", "never", "user"],
    ["full-access", "read-only", "read-only", "never", "user"],
    [
      "approve-for-me",
      "read-only",
      "read-only",
      {
        granular: {
          sandbox_approval: false,
          request_permissions: false,
          mcp_elicitations: false,
        },
      },
      "auto_review",
    ],
  ] as const)(
    "applies %s within the %s sandbox on resume and turn start",
    async (
      permissionMode,
      sandbox,
      codexSandbox,
      approvalPolicy,
      approvalsReviewer,
    ) => {
      const f = fixture();
      const run = new AppServerSession(
        f.child as never,
        { ...options, permissionMode, sandbox, threadId: "thread" },
        async () => {},
        async (item) => item,
        { isolatedRunner: true },
      ).run();
      while (!f.requests.some((request) => request.method === "turn/start"))
        await tick();
      expect(
        f.requests.find((request) => request.method === "thread/resume")
          ?.params,
      ).toMatchObject({
        sandbox: codexSandbox,
        approvalPolicy,
        approvalsReviewer,
        ...(permissionMode === "approve-for-me"
          ? { config: { "features.guardian_approval": true } }
          : {}),
      });
      expect(
        f.requests.find((request) => request.method === "turn/start")?.params,
      ).toMatchObject({
        approvalPolicy,
        approvalsReviewer,
        ...(sandbox === "read-only"
          ? { sandboxPolicy: { type: "readOnly", networkAccess: false } }
          : {}),
      });
      f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
      f.notify("turn/completed", {
        threadId: "thread",
        turn: { id: "turn", status: "completed" },
      });
      await expect(run).resolves.toBe(0);
    },
  );
  it("delivers output before command completion, then replays complete file/MCP/image events", async () => {
    const f = fixture(),
      events: RunnerEvent[] = [];
    const running = new AppServerSession(
      f.child as never,
      options,
      async (e) => {
        events.push(structuredClone(e));
      },
      async (item) => item,
    ).run();
    while (!f.requests.some((r) => r.method === "turn/start")) await tick();
    f.notify("turn/started", { threadId: "thread", turn: { id: "turn" } });
    f.notify("item/started", {
      threadId: "thread",
      turnId: "turn",
      item: {
        type: "commandExecution",
        id: "cmd",
        command: "echo fixture",
        status: "inProgress",
        aggregatedOutput: null,
      },
    });
    f.notify("item/commandExecution/outputDelta", {
      threadId: "thread",
      turnId: "turn",
      itemId: "cmd",
      delta: "first line\n",
    });
    while (!events.some((e) => e.type === "item.updated")) await tick();
    expect(events.at(-1)?.payload.item).toMatchObject({
      id: "cmd",
      aggregated_output: "first line\n",
      status: "in_progress",
    });
    expect(events.some((e) => e.type === "item.completed")).toBe(false);
    f.notify("item/started", {
      threadId: "thread",
      item: {
        type: "mcpToolCall",
        id: "mcp",
        server: "files",
        tool: "read",
        arguments: { path: "a.ts" },
        status: "inProgress",
      },
    });
    f.notify("item/mcpToolCall/progress", {
      threadId: "thread",
      itemId: "mcp",
      message: "Reading file",
    });
    f.notify("item/commandExecution/outputDelta", {
      threadId: "other-thread",
      itemId: "cmd",
      delta: "wrong thread",
    });
    f.notify("item/completed", {
      threadId: "thread",
      item: {
        type: "commandExecution",
        id: "cmd",
        command: "echo fixture",
        status: "completed",
        aggregatedOutput: null,
        exitCode: 0,
      },
    });
    for (const item of [
      {
        type: "fileChange",
        id: "patch",
        changes: [
          { path: "a.ts", kind: { type: "update" }, diff: "-old\n+new" },
        ],
        status: "completed",
      },
      {
        type: "mcpToolCall",
        id: "mcp",
        tool: "read",
        arguments: { path: "a.ts" },
        result: { content: [{ type: "text", text: "new" }] },
        status: "completed",
      },
      { type: "imageView", id: "image", path: "/workspace/a.png" },
    ])
      f.notify("item/completed", { threadId: "thread", item });
    f.notify("turn/completed", {
      threadId: "thread",
      turn: { id: "turn", status: "completed" },
    });
    await expect(running).resolves.toBe(0);
    expect(
      events
        .filter((e) => e.type === "item.completed")
        .map((e) => (e.payload.item as any).type),
    ).toEqual([
      "command_execution",
      "file_change",
      "mcp_tool_call",
      "image_view",
    ]);
    expect(JSON.stringify(events)).not.toContain("wrong thread");
    expect(
      events.some((e) => (e.payload.item as any)?.progress === "Reading file"),
    ).toBe(true);
    expect(
      f.requests.find((r) => r.method === "thread/start")?.params,
    ).toMatchObject({
      sandbox: "read-only",
      approvalPolicy: {
        granular: {
          sandbox_approval: false,
          rules: false,
          skill_approval: false,
          request_permissions: false,
          mcp_elicitations: false,
        },
      },
    });
  });
  it("does not turn unexpected EOF into successful completion", async () => {
    const f = fixture();
    const running = new AppServerSession(
      f.child as never,
      options,
      async () => {},
      async (item) => item,
    ).run();
    f.child.stdout.end();
    await expect(running).rejects.toThrow("terminal turn event");
    expect(f.child.kill).toHaveBeenCalled();
  });
  it("rejects a broken startup pipe without leaving an unhandled stream error", async () => {
    const f = fixture();
    const running = new AppServerSession(
      f.child as never,
      options,
      async () => {},
      async (item) => item,
    ).run();
    f.child.stdin.emit("error", new Error("fixture broken pipe"));
    f.child.stdout.end();
    await expect(running).rejects.toThrow("fixture broken pipe");
  });
});

it("reviews only active workspace MCP tool calls, once per wire request", async () => {
  const f = fixture();
  const events: RunnerEvent[] = [];
  const connection = new AppServerSession(
    f.child as never,
    { ...options, sandbox: "workspace-write", threadId: "thread" },
    async (event) => {
      events.push(event);
    },
    async (item) => item,
    { workspaceMcpServer: "image-editor" },
  );
  const run = connection.run();
  while (!f.requests.some((r) => r.method === "turn/start")) await tick();
  for (const method of ["thread/resume", "turn/start"])
    expect(
      f.requests.find((r) => r.method === method)?.params.approvalPolicy,
    ).toMatchObject({
      granular: { mcp_elicitations: true, sandbox_approval: false },
    });
  f.notify("turn/started", { threadId: "thread", turn: { id: "main" } });
  const meta = {
    codex_approval_kind: "mcp_tool_call",
    tool_name: "workspace_register",
    tool_params: { root: "/workspace", token: "fixture-sensitive" },
    persist: ["session", "always"],
  };
  const request = (id: string, override: Record<string, unknown> = {}) =>
    f.send({
      id,
      method: "mcpServer/elicitation/request",
      params: {
        threadId: "thread",
        turnId: "main",
        mode: "form",
        serverName: "image-editor",
        requestedSchema: { type: "object", properties: {} },
        _meta: meta,
        ...override,
      },
    });
  const rejected = {
    stale: { turnId: "previous" },
    foreign: { threadId: "foreign" },
    unconfigured: { serverName: "other" },
    url: { mode: "url" },
    form: { _meta: {} },
    auth: { _meta: { ...meta, codex_approval_kind: "browser_auth" } },
    fields: {
      requestedSchema: {
        type: "object",
        properties: { name: { type: "string" } },
      },
    },
  };
  for (const [id, override] of Object.entries(rejected)) request(id, override);
  request("allow");
  request("deny");
  f.send({
    id: "shell",
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thread",
      turnId: "main",
      command: "echo hello",
    },
  });
  await tick();
  for (const id of Object.keys(rejected))
    expect(f.requests).toContainEqual({ id, result: { action: "decline" } });
  const [allow, deny, command] = connection.getInteractions();
  expect(allow).toMatchObject({
    kind: "mcp",
    summary: "image-editor.workspace_register",
    canApprove: true,
  });
  expect(JSON.parse(allow!.argumentsPreview!)).toEqual({
    root: "/workspace",
    token: "[REDACTED]",
  });
  expect(JSON.stringify(events)).not.toContain("fixture-sensitive");
  expect(connection.reply(command!.id, { decision: "accept" })).toBe(false);
  expect(connection.reply(allow!.id, { answers: { persist: "always" } })).toBe(
    false,
  );
  expect(connection.reply(allow!.id, { decision: "accept" })).toBe(true);
  expect(connection.reply(allow!.id, { decision: "accept" })).toBe(false);
  expect(connection.reply(deny!.id, { decision: "decline" })).toBe(true);
  expect(f.requests).toContainEqual({
    id: "allow",
    result: { action: "accept" },
  });
  expect(f.requests).toContainEqual({
    id: "deny",
    result: { action: "decline" },
  });
  request("cancelled");
  await tick();
  const cancelled = connection.getInteractions().find((i) => i.kind === "mcp")!;
  f.notify("serverRequest/resolved", {
    threadId: "thread",
    requestId: "cancelled",
  });
  await tick();
  expect(connection.reply(cancelled.id, { decision: "accept" })).toBe(false);
  f.notify("turn/completed", {
    threadId: "thread",
    turn: { id: "main", status: "completed" },
  });
  await expect(run).resolves.toBe(0);
});

const projectProfile = {
  thread: { id: "thread" },
  activePermissionProfile: { id: "probox_project" },
  sandbox: { type: "readOnly", networkAccess: false },
  runtimeWorkspaceRoots: [options.cwd],
};
it.each([
  { activePermissionProfile: null },
  { sandbox: { type: "workspaceWrite" } },
  { sandbox: { type: "readOnly", networkAccess: true } },
  { runtimeWorkspaceRoots: [options.cwd, "/unrelated"] },
])(
  "does not dispatch on an unverified project profile %j",
  async (mismatch) => {
    const f = fixture({ "thread/start": { ...projectProfile, ...mismatch } });
    const session = new AppServerSession(
      f.child as never,
      { ...options, employeeProject: true },
      async () => {},
      async (item) => item,
    );
    await expect(session.run()).rejects.toThrow(
      "Project permissions could not be verified",
    );
    f.child.stdout.end();
    expect(f.requests.some((r) => r.method === "turn/start")).toBe(false);
    expect(
      f.requests.find((r) => r.method === "thread/start")?.params,
    ).not.toHaveProperty("dynamicTools");
  },
);

it("keeps the project shell read-only and accepts a file call only once from the current root turn", async () => {
  const f = fixture({ "thread/start": projectProfile });
  const change = jest.fn(async (_args: unknown, active: () => boolean) => {
    expect(active()).toBe(true);
  });
  const session = new AppServerSession(
    f.child as never,
    { ...options, permissionMode: "full-access", projectChange: change },
    async () => {},
    async (item) => item,
    { isolatedRunner: true, linuxCli: "/opt/proboxai/codex/bin/codex" },
  );
  const run = session.run();
  await tick();
  expect(
    f.requests.find((r) => r.method === "thread/start")?.params,
  ).toMatchObject({
    permissions: "probox_project",
    config: {
      permissions: {
        probox_project: {
          filesystem: {
            "/opt/proboxai/codex/bin/codex": "read",
            ":workspace_roots": {
              ".": "read",
              "**/.env": "deny",
              "**/.ssh/**": "deny",
            },
          },
          network: { enabled: false },
        },
      },
    },
    approvalPolicy: {
      granular: { sandbox_approval: false, request_permissions: false },
    },
    dynamicTools: [{ type: "function", name: "project_change" }],
  });
  expect(
    f.requests.find((r) => r.method === "turn/start")?.params,
  ).toMatchObject({
    permissions: "probox_project",
  });
  const args = {
    operation: "create",
    path: "notes.txt",
    before: "",
    after: "hello",
  };
  const call = (id: string, overrides: Record<string, unknown> = {}) =>
    f.send({
      id,
      method: "item/tool/call",
      params: {
        tool: "project_change",
        arguments: args,
        threadId: "thread",
        turnId: "main",
        callId: id,
        ...overrides,
      },
    });
  call("early");
  f.notify("turn/started", { threadId: "thread", turn: { id: "main" } });
  f.notify("thread/started", {
    thread: { id: "child", parentThreadId: "thread" },
  });
  f.notify("turn/started", { threadId: "child", turn: { id: "sub" } });
  call("child", { threadId: "child", turnId: "sub" });
  call("wrong", { turnId: "earlier" });
  call("foreign", { namespace: "unrelated" });
  call("good");
  call("replay", { callId: "good" });
  await tick();
  expect(change).toHaveBeenCalledTimes(1);
  expect(change).toHaveBeenCalledWith(args, expect.any(Function));
  expect(f.requests.find((r) => r.id === "good")?.result).toMatchObject({
    success: true,
    contentItems: [{ type: "inputText" }],
  });
  for (const id of ["early", "child", "wrong", "foreign", "replay"])
    expect(f.requests.find((r) => r.id === id)?.error).toBeDefined();
  change.mockRejectedValueOnce(new Error("private filename"));
  call("failed");
  await tick();
  expect(f.requests.find((r) => r.id === "failed")?.result?.success).toBe(
    false,
  );
  expect(JSON.stringify(f.requests)).not.toContain("private filename");
  f.notify("turn/completed", {
    threadId: "child",
    turn: { id: "sub", status: "completed" },
  });
  f.notify("turn/completed", {
    threadId: "thread",
    turn: { id: "main", status: "completed" },
  });
  await expect(run).resolves.toBe(0);
  expect(change.mock.calls[0]![1]()).toBe(false);
});

it("offers offline checks only to the current delegated root and distinguishes a negative check from unavailable", async () => {
  const f = fixture({ "thread/start": projectProfile });
  const evidence = JSON.stringify({ kind: "static_web", passed: false });
  const build = jest.fn(async () =>
    JSON.stringify({ kind: "isolated_build", passed: true, exitCode: 0 }),
  );
  const check = jest.fn(async (_args: unknown, active: () => boolean) => {
    expect(active()).toBe(true);
    return evidence;
  });
  const session = new AppServerSession(
    f.child as never,
    {
      ...options,
      employeeProject: true,
      projectCheck: check,
      projectBuild: build,
    },
    async () => {},
    async (item) => item,
  );
  const run = session.run();
  await tick();
  expect(
    f.requests.find((r) => r.method === "thread/start")?.params,
  ).toMatchObject({
    permissions: "probox_project",
    dynamicTools: [
      {
        type: "function",
        name: "project_check",
        inputSchema: {
          additionalProperties: false,
          required: ["entry", "files", "button", "message"],
        },
      },
      {
        type: "function",
        name: "project_build",
        inputSchema: {
          additionalProperties: false,
          required: ["recipe", "entry", "files"],
        },
      },
    ],
  });
  const args = {
    entry: "index.html",
    files: ["style.css"],
    button: "",
    message: "",
  };
  const call = (id: string, overrides: Record<string, unknown> = {}) =>
    f.send({
      id,
      method: "item/tool/call",
      params: {
        tool: "project_check",
        arguments: args,
        threadId: "thread",
        turnId: "main",
        callId: id,
        ...overrides,
      },
    });
  call("early");
  f.notify("turn/started", { threadId: "thread", turn: { id: "main" } });
  call("other", { threadId: "other" });
  call("stale", { turnId: "old" });
  call("foreign", { namespace: "plugin" });
  call("write", { tool: "project_change" });
  call("negative");
  call("repeat", { callId: "negative" });
  await tick();
  expect(check).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledWith(args, expect.any(Function));
  for (const id of ["early", "other", "stale", "foreign", "write", "repeat"])
    expect(f.requests.find((r) => r.id === id)?.error).toBeDefined();
  expect(f.requests.find((r) => r.id === "negative")?.result).toEqual({
    success: true,
    contentItems: [{ type: "inputText", text: evidence }],
  });
  check.mockRejectedValueOnce(new Error("private renderer error"));
  call("unavailable");
  await tick();
  expect(f.requests.find((r) => r.id === "unavailable")?.result).toMatchObject({
    success: false,
    contentItems: [
      { text: expect.stringContaining("Project check unavailable") },
    ],
  });
  expect(JSON.stringify(f.requests)).not.toContain("private renderer error");
  call("isolated", {
    tool: "project_build",
    arguments: { entry: "check.js", recipe: "node-test", files: [] },
  });
  await tick();
  expect(build).toHaveBeenCalledTimes(1);
  call("isolated", { tool: "project_build" });
  call("foreign-build", { tool: "project_build", threadId: "foreign" });
  await tick();
  expect(build).toHaveBeenCalledTimes(1);
  f.notify("turn/completed", {
    threadId: "thread",
    turn: { id: "main", status: "completed" },
  });
  await expect(run).resolves.toBe(0);
  expect(check.mock.calls[0]![1]()).toBe(false);
});

it.each([
  { employeeProject: false },
  { employeeExecution: true },
  { managedWorkspaceId: "media" },
  { mode: "plan" as const },
  { sandbox: "workspace-write" as const },
])(
  "refuses offline checks in an invalid project tool scope %j",
  async (scope) => {
    const f = fixture();
    const session = new AppServerSession(
      f.child as never,
      {
        ...options,
        employeeProject: true,
        projectCheck: jest.fn(),
        projectBuild: jest.fn(),
        ...scope,
      },
      async () => {},
      async (item) => item,
    );
    await expect(session.run()).rejects.toThrow("Invalid project tool scope");
    f.child.stdout.end();
    expect(f.requests).toHaveLength(0);
  },
);

it("binds early child starts only after a parent confirms ownership", async () => {
  const f = fixture();
  const events: RunnerEvent[] = [];
  const session = new AppServerSession(
    f.child as never,
    options,
    async (event) => {
      events.push(event);
    },
    async (item) => item,
  );
  const run = session.run();
  await tick();
  f.notify("turn/started", { threadId: "thread", turn: { id: "main" } });
  const child = { threadId: "child", turn: { id: "sub" } };
  f.notify("turn/started", child);
  f.notify("turn/started", { threadId: "unrelated", turn: { id: "other" } });
  f.notify("item/completed", {
    threadId: "child",
    turnId: "sub",
    item: { type: "agentMessage", id: "early", text: "unverified data" },
  });
  await tick();
  expect(events.some((e) => e.type.startsWith("agent."))).toBe(false);
  const spawn = {
    threadId: "thread",
    turnId: "main",
    item: {
      type: "subAgentActivity",
      id: "spawn",
      kind: "started",
      agentThreadId: "child",
    },
  };
  f.notify("item/started", spawn);
  f.notify("turn/started", child);
  f.notify("item/completed", {
    threadId: "child",
    turnId: "sub",
    item: { type: "agentMessage", id: "reply", text: "verified response" },
  });
  f.notify("item/completed", spawn);
  f.notify("turn/completed", {
    threadId: "child",
    turn: { id: "sub", status: "completed" },
  });
  f.notify("turn/completed", {
    threadId: "thread",
    turn: { id: "main", status: "completed" },
  });
  await expect(run).resolves.toBe(0);
  expect(events.filter((e) => e.type === "agent.turn.started")).toHaveLength(1);
  expect(
    events.find((e) => e.type === "agent.message.completed")?.payload,
  ).toMatchObject({
    agentId: "child",
    parentAgentId: "thread",
    item: { text: "verified response" },
  });
  expect(JSON.stringify(events)).not.toMatch(/unverified data|unrelated/);
});

it("routes scoped interactive input and totals cumulative usage across nested agents once", async () => {
  const f = fixture();
  const events: RunnerEvent[] = [];
  const connection = new AppServerSession(
    f.child as never,
    {
      ...options,
      threadId: "thread",
      sandbox: "danger-full-access",
      permissionMode: "ask-for-approval",
    },
    async (event) => {
      events.push(structuredClone(event));
    },
    async (item) => item,
    { isolatedRunner: true },
  );
  const run = connection.run();
  while (!f.requests.some((request) => request.method === "turn/start"))
    await tick();
  const usage = (threadId: string, turnId: string, inputTokens: number) =>
    f.notify("thread/tokenUsage/updated", {
      threadId,
      turnId,
      tokenUsage: { total: { inputTokens, outputTokens: 0 } },
    });
  usage("thread", "before-resume", 100);
  f.notify("turn/started", { threadId: "thread", turn: { id: "main" } });
  f.notify("thread/started", {
    thread: { id: "child", parentThreadId: "thread" },
  });
  f.notify("thread/started", {
    thread: { id: "grandchild", parentThreadId: "child" },
  });
  f.notify("thread/started", {
    thread: { id: "external", parentThreadId: "outside" },
  });
  for (const id of ["child", "grandchild", "external"])
    f.notify("turn/started", { threadId: id, turn: { id: "turn-" + id } });
  usage("thread", "main", 110);
  usage("thread", "main", 120);
  usage("child", "turn-child", 5);
  usage("grandchild", "turn-grandchild", 3);
  usage("external", "turn-external", 1000);
  f.notify("turn/plan/updated", {
    threadId: "thread",
    turnId: "main",
    plan: [{ step: "Verify", status: "inProgress" }],
  });
  f.send({
    id: "question",
    method: "item/tool/requestUserInput",
    params: {
      threadId: "thread",
      turnId: "main",
      questions: [
        {
          id: "one",
          question: "Which?",
          options: [{ label: "A", description: "Option A" }],
        },
        { id: "two", question: "Why?" },
      ],
    },
  });
  f.send({
    id: "wrong-turn",
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thread",
      turnId: "stale",
      command: "echo stale",
    },
  });
  f.send({
    id: "approval",
    method: "item/commandExecution/requestApproval",
    params: {
      threadId: "thread",
      turnId: "main",
      command: "echo ok",
    },
  });
  while (connection.getInteractions().length < 2) await tick();
  const [question, approval] = connection.getInteractions();
  expect(question?.kind).toBe("question");
  expect(connection.reply(question!.id, { answers: { one: "#1" } })).toBe(
    false,
  );
  expect(
    connection.reply(question!.id, {
      answers: { one: "#1", two: "For testing" },
    }),
  ).toBe(true);
  expect(
    connection.reply(question!.id, {
      answers: { one: "#1", two: "Duplicate" },
    }),
  ).toBe(false);
  expect(connection.reply(approval!.id, { decision: "accept" })).toBe(true);
  const attachedEdit = {
    paths: [".proboxai-attachments-fixture/Edit plan.prproj"],
    images: [],
    fingerprint: "fixture-edit",
    onDispatch: jest.fn(),
  };
  await connection.steer("Keep testing", "steer-1", attachedEdit);
  await connection.steer("Keep testing", "steer-1", attachedEdit);
  expect(attachedEdit.onDispatch).toHaveBeenCalledTimes(1);
  expect(f.requests.filter((frame) => frame.method === "turn/steer")).toEqual([
    expect.objectContaining({
      params: expect.objectContaining({
        threadId: "thread",
        expectedTurnId: "main",
        input: [
          expect.objectContaining({
            type: "text",
            text: '@"./.proboxai-attachments-fixture/Edit plan.prproj"\n\nKeep testing',
          }),
        ],
      }),
    }),
  ]);
  expect(f.requests).toEqual(
    expect.arrayContaining([
      {
        id: "question",
        result: {
          answers: {
            one: { answers: ["A"] },
            two: { answers: ["For testing"] },
          },
        },
      },
      { id: "approval", result: { decision: "accept" } },
      { id: "wrong-turn", result: { decision: "decline" } },
    ]),
  );
  f.notify("item/completed", {
    threadId: "child",
    turnId: "turn-child",
    item: {
      id: "question-async",
      type: "agentMessage",
      delivery: "async",
      questions: [{ title: "Any feedback?" }],
    },
  });
  for (const id of ["grandchild", "child"])
    f.notify("turn/completed", {
      threadId: id,
      turn: { id: "turn-" + id, status: "completed" },
    });
  f.notify("turn/completed", {
    threadId: "thread",
    turn: { id: "main", status: "completed" },
  });
  await expect(run).resolves.toBe(0);
  expect(
    events.find((event) => event.type === "turn.completed")?.payload,
  ).toMatchObject({
    usage: { input_tokens: 28 },
    byAgent: expect.arrayContaining([
      {
        threadId: "child",
        parentThreadId: "thread",
        usage: { input_tokens: 5, output_tokens: 0 },
      },
      {
        threadId: "grandchild",
        parentThreadId: "child",
        usage: { input_tokens: 3, output_tokens: 0 },
      },
    ]),
    incomplete: false,
  });
  expect(
    events.some(
      (event) =>
        event.type === "question.async" && event.payload.agentId === "child",
    ),
  ).toBe(true);
  expect(events.some((event) => event.type === "plan.updated")).toBe(true);
  expect(JSON.stringify(events)).not.toContain("external");
});
