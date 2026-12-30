import {
  metadataRunnerEvent as safeRunnerEvent,
  eventResponse,
  record,
  safeRunnerEvent as projectAppServerEvent,
} from "../src/sessions/safe-session-event";
import { runnerFailure } from "../src/sessions/runner-failure";
import { archiveRunnerEvent } from "../src/sessions/session-history";
import { checkpointUnavailable } from "../src/sessions/session-failures";

describe("bounded persisted session projection", () => {
  it.each([
    [checkpointUnavailable, "access_denied"],
    ["SESSION_OUTPUT_MISSING", "file_missing"],
  ])(
    "preserves only safe file checks for %s in the archive and live history",
    (code, stage) => {
      const event = {
        type: "runner.error",
        payload: { code, stage, message: "private", path: "/private/filename" },
        rawLine: "private",
      };
      expect(archiveRunnerEvent(event).data).toEqual({ code, stage });
      expect(projectAppServerEvent(event).payload).toEqual({
        projectionVersion: 1,
        code,
        stage,
      });
      expect(
        eventResponse({
          id: "e",
          type: event.type,
          projectionVersion: 1,
          rawPayload: event.payload,
        } as never).data,
      ).toEqual({ projectionVersion: 1, code, stage });
      expect(
        archiveRunnerEvent({
          ...event,
          payload: { ...event.payload, stage: "/private/filename" },
        }).data,
      ).toEqual({ code });
    },
  );
  it.each(["SESSION_RUN_TIME_LIMIT", "SESSION_RUN_IDLE_TIMEOUT"])(
    "retains only the public duration for %s in live, archived, and replayed diagnostics",
    (code) => {
      const event = {
        type: "runner.error",
        payload: {
          code,
          limitMinutes: 120,
          message: "private",
          stack: "private",
        },
        rawLine: "private",
      };
      const data = { code, limitMinutes: 120 };
      expect(archiveRunnerEvent(event).data).toEqual(data);
      expect(projectAppServerEvent(event).payload).toEqual({
        projectionVersion: 1,
        ...data,
      });
      expect(
        eventResponse({
          id: "e",
          type: event.type,
          projectionVersion: 1,
          rawPayload: event.payload,
        } as never).data,
      ).toEqual({ projectionVersion: 1, ...data });
      for (const limitMinutes of [0, 1441, 7.5, "120", null]) {
        expect(
          archiveRunnerEvent({
            ...event,
            payload: { ...event.payload, limitMinutes },
          }).data,
        ).toEqual({ code });
      }
    },
  );

  it("publishes only versioned, bounded runner error text and valid HTTP status", () => {
    const replay = (rawPayload: unknown, projectionVersion = 1) =>
      eventResponse({
        id: "e",
        type: "runner.error",
        projectionVersion,
        rawPayload,
      } as never).data;
    const detail = {
      version: 1,
      message: "Too many requests. Bearer private-token\nsensitive text",
      httpStatusCode: 429,
      headers: { cookie: "private" },
    };
    expect(replay({ failure: detail, stack: "private" })).toEqual({
      projectionVersion: 1,
      failure: {
        version: 1,
        message: "Too many requests. [REDACTED]",
        httpStatusCode: 429,
      },
    });
    expect(replay({ failure: { ...detail, version: 2 } })).toMatchObject({
      omitted: true,
    });
    expect(replay({ failure: detail }, 0)).toMatchObject({ omitted: true });
    expect(replay({ message: "private" })).toMatchObject({ omitted: true });
    expect(
      archiveRunnerEvent({
        type: "runner.error",
        payload: { failure: detail, stack: "private", message: "private" },
        rawLine: "private",
      }).data,
    ).toEqual({
      failure: {
        version: 1,
        message: "Too many requests. [REDACTED]",
        httpStatusCode: 429,
      },
    });
    expect(
      replay({ failure: { version: 1, message: {}, httpStatusCode: 999 } }),
    ).toMatchObject({ omitted: true });
    expect(runnerFailure({ message: "a".repeat(2048) })?.message).toHaveLength(
      1024,
    );
  });

  it("strips control sequences, provider envelopes, credentials, and hidden fields before storage", () => {
    const error = {
      message:
        'unexpected status 400: {"error":{"message":"Unsupported effort"},"prompt":"private"}',
      additionalDetails: "private",
      codexErrorInfo: { other: { httpStatusCode: 500 } },
    };
    expect(runnerFailure(error)).toEqual({
      version: 1,
      message: "unexpected status 400: Unsupported effort",
    });
    expect(
      runnerFailure(
        'Provider: {\n"error": {"message":"Max tokens must be < 8192"}\n}',
      )?.message,
    ).toBe("Provider: Max tokens must be < 8192");
    for (const detail of [
      "https://example.com/private?token=example",
      "-----BEGIN OPENSSH PRIVATE KEY-----private",
      "authorization: Basic private",
      "x-api-key: private",
      "ANTHROPIC_API_KEY=private",
      "Stack: private",
      "Failed to open /home/private/project.env",
      "postgres://private@example.test",
      "cookie: id=private",
      '{"prompt":"private"}',
      "\n    at /private/module.js",
    ]) {
      const result = runnerFailure({
        message: "\u001b[31mModel rejected\u001b[0m " + detail,
      });
      expect(result?.message).toContain("Model rejected");
      expect(result?.message).not.toContain("private");
      expect(result?.message).not.toContain("\u001b");
    }
  });

  it.each([
    ["IMAGE_EDITOR_STARTUP_FAILED", "status_request_failed"],
    ["IMAGE_EDITOR_STARTUP_FAILED", "runtime_failed"],
    ["IMAGE_EDITOR_STARTUP_TIMED_OUT", "tools_error"],
    ["IMAGE_EDITOR_TOOLS_UNAVAILABLE", "server_missing"],
    ["IMAGE_EDITOR_TOOLS_UNAVAILABLE", "empty_tools"],
  ])("discloses only the matching startup stage for %s (%s)", (code, stage) => {
    const event = {
      type: "runner.error",
      payload: {
        code,
        stage,
        message: "private",
        stack: "private",
        toolsError: "private",
      },
      rawLine: "private",
    };
    const projected = { projectionVersion: 1, code, stage };
    expect(projectAppServerEvent(event).payload).toEqual(projected);
    expect(archiveRunnerEvent(event).data).toEqual({ code, stage });
    expect(
      eventResponse({
        id: "e",
        type: event.type,
        projectionVersion: 1,
        rawPayload: event.payload,
      } as never).data,
    ).toEqual(projected);
    for (const invalid of [
      "private",
      [stage],
      { stage },
      "toString",
      code === "IMAGE_EDITOR_TOOLS_UNAVAILABLE" ? "tools_error" : "empty_tools",
    ]) {
      const bad = { ...event, payload: { ...event.payload, stage: invalid } };
      expect(projectAppServerEvent(bad).payload).toEqual({
        projectionVersion: 1,
        code,
      });
      expect(archiveRunnerEvent(bad).data).toEqual({ code });
    }
  });

  it.each([
    "IMAGE_EDITOR_STARTUP_FAILED",
    "MEDIA_WORKER_PROCESS_LIMIT",
    "MEDIA_WORKER_START_FAILED",
    "MANAGED_RUNNER_UNAVAILABLE",
    "IMAGE_EDITOR_RPC_FAILED",
    "IMAGE_MODEL_INVALID_CALL",
    "CODEX_ASTRA_RUNTIME_UNAVAILABLE",
    "CODEX_GEMINI_MEDIA_UNAVAILABLE",
    "INPUT_PERMISSION_DENIED",
  ])("retains %s and leaves out process diagnostics", (code) => {
    expect(
      archiveRunnerEvent({
        type: "runner.error",
        payload: { code, stderr: "private", message: "private" },
        rawLine: "private",
      }).data,
    ).toEqual({ code });
    expect(
      projectAppServerEvent({
        type: "runner.error",
        payload: {
          code,
          stage: "private",
          message: "private process error",
        },
        rawLine: "private process data",
      }),
    ).toEqual({
      type: "runner.error",
      payload: { projectionVersion: 1, code },
    });
  });
  const project = (type: string, payload: Record<string, unknown>) =>
    safeRunnerEvent({ type, payload, rawLine: "raw secret" });
  const command = (fields: Record<string, unknown>, type = "item.completed") =>
    project(type, {
      item: {
        id: "cmd_1",
        type: "command_execution",
        status: "completed",
        ...fields,
      },
    });
  it("publishes only the fixed label and terminal metadata while withholding all output", () => {
    expect(
      command({
        command: "pnpm test",
        exit_code: 1,
        aggregated_output: "password=private",
        cwd: "private",
      }).payload,
    ).toMatchObject({
      projectionVersion: 3,
      commandDetails: {
        policy: "STRICT_ALLOWLIST_V1",
        provisional: true,
        commandLabel: "pnpm test",
        commandState: "ALLOWLISTED",
        exitCode: 1,
        outputState: "OMITTED",
        runCompletion: "USE_SERVER_STATE",
      },
    });
    expect(
      JSON.stringify(
        command({
          command: "pnpm test",
          aggregated_output: "password=private",
          cwd: "private",
        }),
      ),
    ).not.toContain("private");
    expect(
      command({ command: "pnpm test", aggregated_output: "" }).payload,
    ).toMatchObject({ commandDetails: { outputState: "OMITTED" } });
  });
  it.each([
    "pnpm test --token=secret",
    "pnpm test; echo secret",
    "pnpm test\n",
    " pnpm test",
    "powershell -Command 'pnpm test'",
    "pnpm\u001b test",
  ])("does not infer safety from command %j", (value) => {
    expect(command({ command: value }).payload).toMatchObject({
      commandDetails: { commandLabel: null, commandState: "OMITTED" },
    });
    expect(JSON.stringify(command({ command: value }))).not.toContain(value);
  });
  it.each([null, "0", 0.1, 2147483648, -2147483649, NaN, Infinity])(
    "rejects malformed exit code %j",
    (exit_code) => {
      expect(command({ exit_code }).payload).toMatchObject({
        commandDetails: { exitCode: null },
      });
    },
  );
  it.each(["item.started", "item.updated"])(
    "does not infer terminal success from %s",
    (type) => {
      expect(
        command({ command: "pnpm test", exit_code: 0 }, type).payload,
      ).toMatchObject({ commandDetails: { exitCode: null } });
    },
  );
  it("withholds exit codes for declined or missing provider statuses", () => {
    for (const status of ["declined", undefined, "unknown", "in_progress"])
      expect(command({ status, exit_code: 0 }).payload).toMatchObject({
        commandDetails: { exitCode: null },
      });
  });
  it("revalidates persisted command details and never upgrades historical raw tools", () => {
    const base = {
      id: "e",
      sessionId: "s",
      turnId: "t",
      sequence: 1,
      type: "item.completed",
      createdAt: new Date(),
    };
    const payload = command({ command: "pnpm test", exit_code: 0 }).payload;
    const replay = eventResponse({
      ...base,
      projectionVersion: 3,
      rawPayload: { ...payload, private: "secret" },
    } as any);
    expect(replay.data).toEqual(payload);
    expect(replay.legacyProjection).toBe(false);
    const poisoned = {
      ...payload,
      commandDetails: {
        ...record(record(payload).commandDetails),
        commandLabel: "private command",
        exitCode: "0",
        output: "private output",
      },
    };
    expect(
      JSON.stringify(
        eventResponse({
          ...base,
          projectionVersion: 3,
          rawPayload: poisoned,
        } as any),
      ),
    ).not.toContain("private");
    for (const projectionVersion of [0, 1, 99]) {
      const old = eventResponse({
        ...base,
        projectionVersion,
        rawPayload: {
          ...payload,
          item: {
            id: "cmd_1",
            type: "command_execution",
            status: "completed",
            command: "pnpm test",
            exit_code: 0,
          },
        },
      } as any);
      expect(old.data.commandDetails).toBeUndefined();
      expect(JSON.stringify(old)).not.toContain("pnpm test");
    }
  });
  it("omits a fixed label if it matches a configured secret, including on replay", () => {
    const projected = command({ command: "pnpm test" }).payload;
    process.env.SESSION_TEST_SECRET = "pnpm test";
    try {
      expect(command({ command: "pnpm test" }).payload).toMatchObject({
        commandDetails: { commandLabel: null },
      });
      expect(
        eventResponse({
          id: "e",
          type: "item.completed",
          projectionVersion: 3,
          rawPayload: projected,
        } as any).data,
      ).toMatchObject({ commandDetails: { commandLabel: null } });
    } finally {
      delete process.env.SESSION_TEST_SECRET;
    }
  });
  it("does not trust new-version raw fields, missing statuses or mismatched tool types", () => {
    const raw = {
      item: { id: "cmd_1", type: "command_execution" },
      commandDetails: {
        policy: "STRICT_ALLOWLIST_V1",
        provisional: true,
        commandLabel: "pnpm test",
        exitCode: 0,
        output: "private",
      },
      command: "private",
    };
    const replay = (rawPayload: unknown, type = "item.completed") =>
      eventResponse({ id: "e", type, projectionVersion: 3, rawPayload } as any);
    expect(replay(raw).data).toMatchObject({
      commandDetails: { exitCode: null },
    });
    expect(JSON.stringify(replay(raw))).not.toContain("private");
    const mismatched = replay({
      ...raw,
      item: { type: "file_change", changes: "private" },
    });
    expect(mismatched.data.commandDetails).toBeUndefined();
    expect(JSON.stringify(mismatched)).not.toContain("private");
    expect(replay(raw, "session.state")).toMatchObject({
      type: "runner.omitted",
      source: "RUNNER",
      data: { omissionReason: "UNSUPPORTED_EVENT" },
    });
  });
  it("bounds assistant text and omits untrusted identifiers and unknown fields", () => {
    const p = project("item.completed", {
      item: {
        id: "C:/private/id",
        type: "agent_message",
        text: "a".repeat(20000),
        reasoning: "private",
        secret: "raw",
      },
    });
    expect(p.payload).toMatchObject({
      truncated: true,
      item: { id: null, text: "a".repeat(16384) },
    });
    expect(JSON.stringify(p)).not.toMatch(/private|secret|raw/);
  });
  it("redacts known environment secret values in assistant content", () => {
    process.env.SESSION_TEST_SECRET = "session-test-secret-value";
    try {
      expect(
        project("item.completed", {
          item: {
            id: "session-test-secret-value",
            type: "agent_message",
            text: "value session-test-secret-value",
          },
        }).payload,
      ).toMatchObject({ item: { id: null, text: "value [REDACTED]" } });
    } finally {
      delete process.env.SESSION_TEST_SECRET;
    }
  });
  it.each([
    "command_execution",
    "file_change",
    "mcp_tool_call",
    "collab_tool_call",
    "web_search",
  ])("excludes private %s details", (type) => {
    const p = project("item.completed", {
      item: {
        id: "valid_id",
        type,
        command: "private",
        arguments: { secret: "private" },
        output: "private",
        status: "completed",
      },
    });
    expect(p.payload).toMatchObject({
      omitted: true,
      omissionReason: "TOOL_DETAILS_EXCLUDED",
      item: { id: "valid_id", type, status: "completed" },
    });
    expect(JSON.stringify(p)).not.toContain("private");
  });
  it.each(["reasoning", "unknown"])("does not expose %s items", (type) => {
    expect(
      project("item.completed", { item: { type, text: "hidden" } }),
    ).toMatchObject({ type: "runner.omitted", payload: { omitted: true } });
  });
  it("cannot forge authoritative state with a runner event", () => {
    expect(
      project("session.state", {
        authoritative: true,
        sessionStatus: "COMPLETED",
      }),
    ).toMatchObject({ type: "runner.omitted" });
  });
  it("retains legacy sequence and attribution while projecting unknown payloads", () => {
    const e = eventResponse({
      id: "e",
      sessionId: "s",
      turnId: "t",
      sequence: 1,
      type: "session.state",
      rawPayload: { private: "hidden" },
      projectionVersion: 0,
      createdAt: new Date(),
    } as any);
    expect(e).toMatchObject({
      id: "e",
      sequence: 1,
      turnId: "t",
      legacyProjection: true,
      source: "RUNNER",
      type: "runner.omitted",
    });
  });
});
