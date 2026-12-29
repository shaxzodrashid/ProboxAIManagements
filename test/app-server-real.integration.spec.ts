import { randomUUID } from "node:crypto";
import {
  access,
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  realpath,
} from "node:fs/promises";
import { createServer, ServerResponse } from "node:http";
import { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import sharpModule = require("sharp");
import { initialCatalog } from "../src/sessions/model-catalog.service";
import {
  ProboxAiRunner,
  RunnerEvent,
} from "../src/sessions/proboxai-runner.service";
import { WorkspacePathPolicy } from "../src/storage/workspace-path-policy.service";
import * as imageEditorPilot from "../src/sessions/image-editor-pilot";
import {
  receiveAttachment,
  withAttachmentTemp,
  WorkspaceAttachments,
} from "../src/sessions/session-attachments";

const binary = process.env.PROBOXAI_APP_SERVER_TEST_BIN;
const integration = binary ? it : it.skip;
const sharp = sharpModule as unknown as typeof sharpModule.default;

function response(
  stream: ServerResponse,
  id: string,
  output: Record<string, unknown>,
  inputTokens: number,
) {
  const events = [
    { type: "response.created", response: { id } },
    { type: "response.output_item.done", item: output },
    {
      type: "response.completed",
      response: {
        id,
        usage: {
          input_tokens: inputTokens,
          output_tokens: 3,
          total_tokens: inputTokens + 3,
          input_tokens_details: { cached_tokens: 2 },
          output_tokens_details: { reasoning_tokens: 1 },
        },
      },
    },
  ];
  stream.writeHead(200, { "Content-Type": "text/event-stream" });
  stream.end(
    events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
  );
}

integration.each([
  "chat continuity",
  "native goal",
  "MCP approval",
  "Image Editor startup failure",
  "unrelated turn with a failing Image Editor",
  "sandbox ceiling",
  "attachments",
  "Astra audio and persistent reasoning",
] as const)(
  "runs %s through the real App Server",
  async (scenario) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "proboxai-real-app-server-")),
    );
    const home = join(root, "codex");
    const cwd = join(root, "workspace");
    await mkdir(home);
    await mkdir(cwd);
    const bodies: string[] = [];
    const paths: string[] = [];
    const toolCalls: unknown[] = [];
    const editorDown =
      scenario === "Image Editor startup failure" ||
      scenario === "unrelated turn with a failing Image Editor";
    let held: ServerResponse | undefined;
    let interruptRequest: (() => void) | undefined;
    let prompted = false;
    let spawned = false;
    let parentPlanned = false;
    let finishChild!: () => void;
    const childCompleted = new Promise<void>((resolve) => {
      finishChild = resolve;
    });
    let arrive!: () => void;
    const upstreamRequest = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const server = createServer(async (request, res) => {
      paths.push(request.url ?? "");
      if (
        request.url === "/mcp" &&
        (scenario === "MCP approval" || editorDown)
      ) {
        if (request.method !== "POST") {
          res.writeHead(405).end();
          return;
        }
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (rpc.id === undefined) {
          res.writeHead(202).end();
          return;
        }
        if (rpc.method === "initialize") {
          if (editorDown) {
            res.writeHead(503).end("Fixture MCP startup failed");
            return;
          }
          // This server becomes ready after the ordinary optional startup grace.
          await new Promise((resolve) => setTimeout(resolve, 1600));
        }
        const tool = {
          name: "workspace_register",
          description: "Register the fixture workspace",
          inputSchema: {
            type: "object",
            properties: { root: { type: "string" } },
            required: ["root"],
          },
          annotations: {
            readOnlyHint: false,
            destructiveHint: true,
            openWorldHint: false,
          },
        };
        const result =
          rpc.method === "initialize"
            ? {
                protocolVersion: rpc.params.protocolVersion,
                serverInfo: { name: "image-editor", version: "1" },
                capabilities: { tools: {} },
              }
            : rpc.method === "tools/list"
              ? { tools: [tool] }
              : { content: [{ type: "text", text: "registered" }] };
        if (rpc.method === "tools/call") toolCalls.push(rpc.params.arguments);
        res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
        return;
      }
      if (!request.url?.split("?")[0]?.endsWith("/responses")) {
        res.writeHead(404);
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk as Buffer);
      bodies.push(Buffer.concat(chunks).toString("utf8"));
      if (bodies.length === 1 && scenario === "chat continuity") {
        held = res;
        arrive();
        return;
      }
      const body = bodies.at(-1)!;
      if (scenario === "sandbox ceiling" && [1, 3].includes(bodies.length)) {
        const file = bodies.length === 1 ? "allowed.txt" : "blocked.txt";
        const request = JSON.parse(body) as {
          tools: Array<{ name: string; tools?: Array<{ name: string }> }>;
        };
        const shell = request.tools
          .flatMap<{ name: string; namespace: string | undefined }>(
            (tool) =>
              tool.tools?.map(({ name }) => ({
                name,
                namespace: tool.name,
              })) ?? [{ name: tool.name, namespace: undefined }],
          )
          .find(
            ({ name }) => name === "exec_command" || name === "shell_command",
          );
        if (!shell) {
          res
            .writeHead(500)
            .end("The fixture model did not advertise a shell tool");
          return;
        }
        const argument = shell.name === "exec_command" ? "cmd" : "command";
        response(
          res,
          `shell-${bodies.length}`,
          {
            type: "function_call",
            name: shell.name,
            ...(shell.namespace && { namespace: shell.namespace }),
            call_id: file,
            arguments: JSON.stringify({ [argument]: `echo fixture > ${file}` }),
          },
          10,
        );
        return;
      }
      if (scenario === "MCP approval" && bodies.length <= 2) {
        response(
          res,
          `mcp-${bodies.length}`,
          {
            type: "function_call",
            namespace: "mcp__image_editor",
            name: "workspace_register",
            call_id: `register-${bodies.length}`,
            arguments: JSON.stringify({ root: "/workspace" }),
          },
          10,
        );
        return;
      }
      if (
        body.includes("Check interruption") ||
        body.includes("Verify goal-only dispatch")
      ) {
        interruptRequest?.();
        return;
      }
      if (body.includes("Check sub-agent plan") && !spawned) {
        spawned = true;
        response(
          res,
          "parent-spawn",
          {
            type: "function_call",
            call_id: "spawn-child-check",
            name: "spawn_agent",
            namespace: "collaboration",
            arguments: JSON.stringify({
              message: "Child-only verification",
              task_name: "verification",
            }),
          },
          10,
        );
        return;
      }
      // A child inherits the spawn call in its history. Only the parent can
      // check off the result, and only after the child has actually finished.
      if (
        body.includes("spawn-child-check") &&
        !request.headers["x-openai-subagent"] &&
        !parentPlanned
      ) {
        parentPlanned = true;
        await childCompleted;
        response(
          res,
          "parent-planning",
          {
            type: "function_call",
            call_id: "parent-update",
            name: "update_plan",
            arguments: JSON.stringify({
              plan: [{ step: "Check child result", status: "completed" }],
            }),
          },
          8,
        );
        return;
      }
      if (body.includes("Check Plan Mode") && !prompted) {
        prompted = true;
        response(
          res,
          "plan-question",
          {
            type: "function_call",
            call_id: "ask-plan",
            name: "request_user_input",
            arguments: JSON.stringify({
              questions: [
                {
                  id: "choice",
                  header: "Proceed",
                  question: "How should I proceed?",
                  options: [
                    { label: "Quick", description: "Use the short route." },
                    { label: "Thorough", description: "Use the full route." },
                  ],
                },
              ],
            }),
          },
          12,
        );
        return;
      }
      response(
        res,
        `response-${bodies.length}`,
        {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          id: `msg-${bodies.length}`,
          content: [{ type: "output_text", text: "Controlled answer" }],
        },
        19,
      );
    });
    // The built-in provider probes WebSockets. This fixture serves HTTP SSE.
    server.on("upgrade", (_request, socket) => {
      socket.end(
        "HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const port = (server.address() as AddressInfo).port;
    const astra = scenario === "Astra audio and persistent reasoning";
    const model = astra ? "gpt-6.3-astra" : "gpt-5.5";
    // Managed sessions require an active provider and a readable catalog.
    const catalog = join(root, "provider-models.json");
    await writeFile(
      catalog,
      JSON.stringify({
        schemaVersion: 1,
        models: initialCatalog.filter((row) => row.providerId === "openai"),
      }),
    );
    const config = [
      `model = "${model}"`,
      `openai_base_url = "http://127.0.0.1:${port}/v1"`,
      'cli_auth_credentials_store = "file"',
      "check_for_update_on_startup = false",
      "mcp_optional_startup_grace_ms = 1000",
      "[features]",
      "enable_request_compression = false",
      ...(scenario === "sandbox ceiling" && process.platform === "win32"
        ? ["[windows]", 'sandbox = "unelevated"']
        : []),
    ].join("\n");
    await writeFile(join(home, "config.toml"), config);
    // An environment key makes the runner pin the production OpenAI URL.
    // Confine the dummy key and loopback URL to this temporary profile.
    await writeFile(
      join(home, "auth.json"),
      JSON.stringify({ OPENAI_API_KEY: "fixture-runner-key" }),
      { mode: 0o600 },
    );
    const prior = process.env;
    const runner = new ProboxAiRunner(new WorkspacePathPolicy());
    process.env = {
      PATH: prior.PATH,
      NODE_ENV: "test",
      HOME: home,
      USERPROFILE: home,
      SystemRoot: prior.SystemRoot,
      TMPDIR: root,
      TEMP: root,
      TMP: root,
      CODEX_HOME: home,
      PROBOXAI_BIN: binary,
      PROBOXAI_ALLOWED_WORKSPACE_ROOTS: root,
      PROBOXAI_ISOLATED_RUNNER: "false",
      CODEX_PROVIDER_CATALOG: catalog,
    };
    const options = {
      sessionId: randomUUID(),
      turnId: randomUUID(),
      cwd: await realpath(cwd),
      archiveToDatabase: true,
      sandbox: "read-only" as const,
      providerId: "openai",
      model,
      reasoningEffort: "low",
      prompt: "Controlled initial request",
    };
    const events: RunnerEvent[] = [];
    let watchdog: NodeJS.Timeout | undefined;
    const collect = async (event: RunnerEvent) => {
      events.push(event);
      if (event.type === "agent.turn.completed") finishChild();
      watchdog?.refresh();
    };
    let phase = "initial provider request";
    const timeout = new Promise<never>((_resolve, reject) => {
      watchdog = setTimeout(
        () =>
          reject(
            new Error(
              "Timed out waiting for " +
                phase +
                ": " +
                JSON.stringify(paths) +
                " " +
                JSON.stringify(events.map((event) => event.type)) +
                " " +
                JSON.stringify(
                  events
                    .filter((event) => event.type === "runner.stderr")
                    .map((event) => event.payload.text),
                ),
            ),
          ),
        24000,
      );
    });
    try {
      if (
        scenario === "attachments" ||
        scenario === "Astra audio and persistent reasoning"
      ) {
        // 100 ms of mono PCM16 silence at 24 kHz.
        const wav = Buffer.alloc(4844);
        wav.write("RIFF");
        wav.writeUInt32LE(wav.length - 8, 4);
        wav.write("WAVEfmt ", 8);
        wav.writeUInt32LE(16, 16);
        wav.writeUInt16LE(1, 20);
        wav.writeUInt16LE(1, 22);
        wav.writeUInt32LE(24000, 24);
        wav.writeUInt32LE(48000, 28);
        wav.writeUInt16LE(2, 32);
        wav.writeUInt16LE(16, 34);
        wav.write("data", 36);
        wav.writeUInt32LE(wav.length - 44, 40);
        const attachmentPaths = await withAttachmentTemp(async (directory) => {
          const image = await sharp({
            create: { width: 8, height: 8, channels: 3, background: "blue" },
          })
            .png()
            .toBuffer();
          const photo = await receiveAttachment(
            directory,
            "image.png",
            Readable.from(image),
            () => {},
          );
          const project = await receiveAttachment(
            directory,
            "Edit plan.prproj",
            Readable.from(Buffer.from("controlled project data")),
            () => {},
          );
          const sound = await receiveAttachment(
            directory,
            "voice.wav",
            Readable.from(wav),
            () => {},
          );
          return new WorkspaceAttachments([photo, project, sound]).save(
            options.cwd,
          );
        });
        await expect(
          Promise.race([
            timeout,
            runner.start(
              {
                ...options,
                ...(astra
                  ? {
                      reasoningEffort: "persistent",
                      inputModalities: ["text", "image", "audio"] as const,
                    }
                  : {}),
                attachmentPaths,
              },
              collect,
            ),
          ]),
        ).resolves.toBe(0);
        const request = JSON.parse(bodies.at(-1)!);
        const input = request.input as {
          role?: string;
          content?: { type: string; text?: string; image_url?: string }[];
        }[];
        const content = input.flatMap((item) =>
          item.role === "user" ? (item.content ?? []) : [],
        );
        const tags = content.find(({ text }) =>
          text?.includes("Controlled initial request"),
        );
        expect(tags?.text).toContain(
          `@./${attachmentPaths[0]}\n@"./${attachmentPaths[1]}"\n@./${attachmentPaths[2]}\n\nControlled initial request`,
        );
        const audio = content.filter((part) => part.type === "input_audio");
        if (astra) {
          expect(request.model).toBe("gpt-6.3-astra");
          expect(audio).toEqual([
            expect.objectContaining({
              audio_url: "data:audio/wav;base64," + wav.toString("base64"),
            }),
          ]);
          // The fork maps the App Server effort to disabled on the wire and
          // supplies the persistent instructions through its own runtime.
          expect(request.reasoning?.effort).toBe("disabled");
          expect(bodies.at(-1)).toContain("<persistent_mode>");
          expect(JSON.stringify(events)).not.toContain("data:audio/");
        } else expect(audio).toEqual([]);
        expect(content).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              type: "input_image",
              image_url: expect.stringMatching(/^data:image\//),
            }),
          ]),
        );
        return;
      }
      if (scenario === "sandbox ceiling") {
        const writable = runner.start(
          {
            ...options,
            sandbox: "workspace-write",
            permissionMode: "full-access",
          },
          collect,
        );
        await expect(Promise.race([timeout, writable])).resolves.toBe(0);
        const writeResult = (body: string, callId: string) =>
          (JSON.parse(body).input as Record<string, unknown>[]).find(
            (item) =>
              item.type === "function_call_output" && item.call_id === callId,
          )?.output;
        expect(JSON.stringify(writeResult(bodies[1]!, "allowed.txt"))).toMatch(
          /exited with code 0/i,
        );
        await expect(access(join(cwd, "allowed.txt"))).resolves.toBeUndefined();
        const threadId = String(
          events.find((event) => event.type === "thread.started")?.payload
            .thread_id,
        );
        phase = "read-only resume";
        const readOnly = runner.start(
          {
            ...options,
            turnId: randomUUID(),
            threadId,
            prompt: "Attempt a write after changing the sandbox to read-only",
            permissionMode: "full-access",
          },
          collect,
        );
        await expect(Promise.race([timeout, readOnly])).resolves.toBe(0);
        expect(bodies).toHaveLength(4);
        expect(JSON.stringify(writeResult(bodies[3]!, "blocked.txt"))).toMatch(
          /denied|read.only|sandbox|rejected|operation not permitted/i,
        );
        expect(
          events.filter((event) => event.type === "interaction.requested"),
        ).toEqual([]);
        await expect(access(join(cwd, "blocked.txt"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        return;
      }
      if (scenario === "MCP approval" || editorDown) {
        // Stand in for the Linux pilot mount with a local, inert MCP server.
        const pilot = jest
          .spyOn(imageEditorPilot, "imageEditorPilotOverride")
          .mockResolvedValue(
            `mcp_servers.image-editor={url="http://127.0.0.1:${port}/mcp"}`,
          );
        try {
          if (editorDown) {
            const editorRequested = scenario === "Image Editor startup failure";
            const run = runner.start(
              {
                ...options,
                sandbox: "workspace-write",
                prompt: editorRequested ? "Use Image Editor." : options.prompt,
              },
              collect,
            );
            if (editorRequested) {
              await expect(Promise.race([timeout, run])).resolves.toBe(1);
              expect(events).toContainEqual({
                type: "runner.error",
                payload: {
                  code: "IMAGE_EDITOR_STARTUP_FAILED",
                  stage: expect.stringMatching(
                    /^(tools_error|runtime_failed|status_request_failed)$/,
                  ),
                },
                rawLine: "",
              });
              expect(bodies).toHaveLength(0);
              expect(events.map((event) => event.type)).not.toContain(
                "thread.started",
              );
              expect(
                runner.stopObservation(options.sessionId, options.turnId),
              ).toBe("LOCAL_EXIT_OBSERVED");
              const followUp = runner.start(
                {
                  ...options,
                  sandbox: "workspace-write",
                  turnId: randomUUID(),
                },
                collect,
              );
              await expect(Promise.race([timeout, followUp])).resolves.toBe(0);
            } else await expect(Promise.race([timeout, run])).resolves.toBe(0);
            expect(bodies).toHaveLength(1);
            expect(events.map((event) => event.type)).toContain(
              "turn.completed",
            );
            expect(paths).toContain("/mcp");
            expect(toolCalls).toHaveLength(0);
            return;
          }
          const decisions = ["accept", "decline"] as const;
          let prompts = 0;
          const run = runner.start(
            {
              ...options,
              sandbox: "workspace-write",
              prompt: "Use Image Editor to register the workspace.",
            },
            async (event) => {
              await collect(event);
              if (event.type !== "interaction.requested") return;
              const connection = runner.connection(
                options.sessionId,
                options.turnId,
              )!;
              const [interaction] = connection.getInteractions();
              expect(interaction).toMatchObject({
                kind: "mcp",
                summary: expect.stringContaining("workspace_register"),
                canApprove: true,
              });
              expect(JSON.parse(interaction!.argumentsPreview!)).toEqual({
                root: "/workspace",
              });
              expect(toolCalls).toHaveLength(prompts);
              expect(
                connection.reply(interaction!.id, {
                  decision: decisions[prompts++],
                }),
              ).toBe(true);
            },
          );
          await expect(Promise.race([timeout, run])).resolves.toBe(0);
          expect(prompts).toBe(2);
          expect(toolCalls).toEqual([{ root: "/workspace" }]);
          return;
        } finally {
          pilot.mockRestore();
        }
      }
      if (scenario === "native goal") {
        phase = "goal-only provider request";
        const goalTurnId = randomUUID();
        const goalRequest = new Promise<void>((resolve) => {
          interruptRequest = resolve;
        });
        const goalRun = runner.start(
          {
            ...options,
            turnId: goalTurnId,
            mode: "goal",
            prompt: "Verify goal-only dispatch",
          },
          collect,
        );
        await Promise.race([
          timeout,
          goalRequest,
          goalRun.then(() => {
            throw new Error("The goal did not start a provider turn");
          }),
        ]);
        const goalSession = runner.connection(options.sessionId, goalTurnId);
        await expect(
          Promise.race([timeout, goalSession?.goal()]),
        ).resolves.toMatchObject({
          objective: "Verify goal-only dispatch",
          status: "active",
        });
        expect(
          events.some(
            (event) =>
              event.type === "turn.started" && event.payload.mode === "goal",
          ),
        ).toBe(true);
        expect(runner.interrupt(options.sessionId, goalTurnId)).toBe(true);
        await expect(Promise.race([timeout, goalRun])).resolves.toBe(1);
        return;
      }
      const first = runner.start(options, collect);
      await Promise.race([
        timeout,
        upstreamRequest,
        first.then(() => {
          throw new Error(
            JSON.stringify(
              events.map(({ type, payload }) => ({ type, payload })),
            ),
          );
        }),
      ]);
      phase = "steer";
      const connection = runner.connection(options.sessionId, options.turnId)!;
      await expect(
        Promise.race([
          timeout,
          connection.steer("Add the verification detail", randomUUID()),
        ]),
      ).resolves.toBeDefined();
      phase = "goal";
      await expect(
        Promise.race([
          timeout,
          connection.goal({
            objective: "Local test goal",
            status: "paused",
            tokenBudget: 500,
          }),
        ]),
      ).resolves.toMatchObject({ status: "paused", tokenBudget: 500 });
      response(
        held!,
        "response-1",
        {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          id: "msg-1",
          content: [{ type: "output_text", text: "First response" }],
        },
        11,
      );
      phase = "initial turn completion";
      await expect(Promise.race([timeout, first])).resolves.toBe(0);
      const threadId = String(
        events.find((event) => event.type === "thread.started")?.payload
          .thread_id,
      );
      const firstUsage = events.findLast(
        (event) => event.type === "turn.completed",
      )?.payload.usage;
      expect(
        bodies.some((body) => body.includes("Add the verification detail")),
      ).toBe(true);
      // Newer builds cancel the in-flight response on steering. Older builds
      // can account for that response before sending the steered follow-up.
      const firstInput = (firstUsage as { input_tokens: number }).input_tokens;
      expect([19, 30]).toContain(firstInput);
      expect(firstUsage).toMatchObject({
        output_tokens: firstInput === 19 ? 3 : 6,
      });
      phase = "resumed turn completion";
      await expect(
        Promise.race([
          timeout,
          runner.start(
            {
              ...options,
              turnId: randomUUID(),
              threadId,
              prompt: "Controlled follow-up",
              reasoningEffort: "medium",
            },
            collect,
          ),
        ]),
      ).resolves.toBe(0);
      expect(
        events.findLast((event) => event.type === "thread.started")?.payload
          .thread_id,
      ).toBe(threadId);
      expect(
        events.findLast((event) => event.type === "turn.completed")?.payload
          .usage,
      ).toMatchObject({ input_tokens: 19 });
      expect(bodies.at(-1)).toContain("Controlled follow-up");
      expect(bodies.at(-1)).toContain('"effort":"medium"');
      phase = "Plan Mode question";
      const planTurnId = randomUUID();
      let requestArrival!: (event: RunnerEvent) => void;
      const question = new Promise<RunnerEvent>((resolve) => {
        requestArrival = resolve;
      });
      const plan = runner.start(
        {
          ...options,
          turnId: planTurnId,
          threadId,
          mode: "plan",
          prompt: "Check Plan Mode",
        },
        async (event) => {
          await collect(event);
          if (event.type === "interaction.requested") requestArrival(event);
        },
      );
      const request = await Promise.race([
        timeout,
        question,
        plan.then(() => {
          throw new Error("Plan turn completed without asking its question");
        }),
      ]);
      expect(
        runner
          .connection(options.sessionId, planTurnId)
          ?.reply(String(request.payload.id), {
            answers: { choice: "#2" },
          }),
      ).toBe(true);
      phase = "Plan Mode completion";
      await expect(Promise.race([timeout, plan])).resolves.toBe(0);
      expect(bodies.at(-1)).toContain("Thorough");
      expect(
        events.some((event) => event.type === "interaction.resolved"),
      ).toBe(true);

      phase = "sub-agent activity";
      events.length = 0;
      await expect(
        Promise.race([
          timeout,
          runner.start(
            {
              ...options,
              sessionId: randomUUID(),
              turnId: randomUUID(),
              prompt: "Check sub-agent plan",
            },
            collect,
          ),
        ]),
      ).resolves.toBe(0);
      const child = events.find((event) => event.type === "agent.started");
      expect(child?.payload).toMatchObject({
        agentId: expect.any(String),
        parentAgentId: expect.any(String),
      });
      expect(
        events.find((event) => event.type === "agent.message.completed")
          ?.payload.agentId,
      ).toBe(child?.payload.agentId);
      expect(
        events.find((event) => event.type === "plan.updated")?.payload.plan,
      ).toEqual([{ step: "Check child result", status: "completed" }]);
      expect(
        events.findLast((event) => event.type === "turn.completed")?.payload,
      ).toMatchObject({
        usage: { input_tokens: 56 },
        byAgent: expect.arrayContaining([
          expect.objectContaining({
            threadId: child?.payload.agentId,
            usage: expect.objectContaining({ input_tokens: 19 }),
          }),
        ]),
        incomplete: false,
      });

      phase = "native interrupt";
      const interruptTurnId = randomUUID();
      const nextRequest = new Promise<void>((resolve) => {
        interruptRequest = resolve;
      });
      const interrupted = runner.start(
        {
          ...options,
          turnId: interruptTurnId,
          threadId,
          prompt: "Check interruption",
        },
        collect,
      );
      await Promise.race([
        timeout,
        nextRequest,
        interrupted.then(() => {
          throw new Error("Turn ended before interrupt was sent");
        }),
      ]);
      expect(runner.interrupt(options.sessionId, interruptTurnId)).toBe(true);
      await expect(interrupted).resolves.toBe(1);
      expect(events.some((event) => event.type === "turn.interrupted")).toBe(
        true,
      );
      expect(runner.stopObservation(options.sessionId, interruptTurnId)).toBe(
        "LOCAL_EXIT_OBSERVED",
      );
    } finally {
      clearTimeout(watchdog);
      runner.onModuleDestroy();
      process.env = prior;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      });
    }
  },
  65000,
);
