import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import type { RequestListener } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  initialCatalog,
  ModelCatalogService,
} from "../src/sessions/model-catalog.service";
import {
  ProboxAiRunner,
  RunnerEvent,
} from "../src/sessions/proboxai-runner.service";
import { WorkspacePathPolicy } from "../src/storage/workspace-path-policy.service";
import { geminiFixture } from "./gemini-endpoint.fixture";

const binary = process.env.PROBOXAI_GEMINI_TEST_BIN;
const integration = binary ? it : it.skip;

integration(
  "sends original mixed media to a local Gemini Interactions endpoint with the custom CLI",
  async () => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "probox-gemini-")),
    );
    const home = join(root, "profile");
    const cwd = join(root, "workspace");
    const catalog = join(root, "provider-models.json");
    const model = "gemini-3.8-flash";
    const prior = process.env;
    const runner = new ProboxAiRunner(new WorkspacePathPolicy());
    const received: {
      type: string;
      mime_type?: string;
      data?: string;
      text?: string;
    }[][] = [];
    const urls: string[] = [];
    const headers: Record<string, string | undefined>[] = [];
    const events: RunnerEvent[] = [];
    let claudeMessages: unknown;
    let server: Awaited<ReturnType<typeof geminiFixture>> | undefined;
    const handler: RequestListener = async (req, res) => {
      urls.push(req.url ?? "");
      if (req.method === "POST" && req.url?.startsWith("/v1/messages")) {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        claudeMessages = JSON.parse(
          Buffer.concat(chunks).toString("utf8"),
        ).messages;
        const reply = [
          {
            type: "message_start",
            message: {
              id: "msg_fixture",
              model: "claude-fable-5-2",
              usage: {
                input_tokens: 8,
                cache_creation_input_tokens: 0,
                cache_read_input_tokens: 0,
              },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "Claude answer" },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 3 },
          },
          { type: "message_stop" },
        ];
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.end(
          reply
            .map(
              (e) =>
                "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n",
            )
            .join(""),
        );
        return;
      }
      if (
        req.method !== "POST" ||
        req.url?.split("?")[0] !== "/v1beta/interactions"
      ) {
        res.writeHead(404).end();
        return;
      }
      headers.push({
        key: String(req.headers["x-goog-api-key"]),
        revision: String(req.headers["api-revision"]),
      });
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      received.push(
        body.input
          .filter((step: { type: string }) => step.type === "user_input")
          .flatMap((step: { content: unknown[] }) => step.content),
      );
      const interaction = {
        id: "fixture-" + received.length,
        model,
        status: "in_progress",
      };
      const frames = [
        { event_type: "interaction.created", interaction },
        {
          event_type: "step.start",
          index: 0,
          step: { type: "model_output", content: [] },
        },
        {
          event_type: "step.delta",
          index: 0,
          delta: { type: "text", text: "Local answer" },
        },
        { event_type: "step.stop", index: 0 },
        {
          event_type: "interaction.completed",
          interaction: {
            ...interaction,
            status: "completed",
            usage: {
              total_input_tokens: 11,
              total_output_tokens: 4,
              total_tokens: 15,
            },
          },
        },
      ];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(
        frames
          .map((frame) => "data: " + JSON.stringify(frame) + "\n\n")
          .join(""),
      );
    };
    try {
      await mkdir(home);
      const directory = ".proboxai-attachments-test";
      await mkdir(join(cwd, directory), { recursive: true });
      server = await geminiFixture(root, handler);
      await writeFile(
        catalog,
        JSON.stringify({ schemaVersion: 1, models: initialCatalog }),
      );
      await writeFile(
        join(home, "config.toml"),
        [
          'model_provider="deepmind"',
          'model="' + model + '"',
          'cli_auth_credentials_store="file"',
          "[features]",
          "enable_request_compression=false",
        ].join("\n"),
      );
      const make = (name: string, args: string[]) => {
        const path = join(cwd, directory, name);
        execFileSync(
          "ffmpeg",
          [
            "-nostdin",
            "-loglevel",
            "error",
            ...args,
            "-t",
            "0.25",
            "-threads",
            "1",
            path,
          ],
          { windowsHide: true },
        );
        return directory + "/" + name;
      };
      const sound = [
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=330:sample_rate=24000",
      ];
      const audio = make("voice.wav", sound);
      const photo = make("photo.png", [
        "-f",
        "lavfi",
        "-i",
        "color=size=48x48:rate=2",
        "-frames:v",
        "1",
      ]);
      const movie = make("film.mp4", [
        ...sound,
        "-f",
        "lavfi",
        "-i",
        "color=size=64x48:rate=8",
        "-c:v",
        "mpeg4",
        "-c:a",
        "aac",
      ]);
      const expected = [
        {
          type: "audio",
          mime_type: "audio/wav",
          data: (await readFile(join(cwd, audio))).toString("base64"),
        },
        {
          type: "video",
          mime_type: "video/mp4",
          data: (await readFile(join(cwd, movie))).toString("base64"),
        },
      ];
      process.env = {
        PATH: prior.PATH,
        SystemRoot: prior.SystemRoot,
        WINDIR: prior.WINDIR,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: home,
        TEMP: prior.TEMP,
        TMP: prior.TMP,
        GEMINI_API_KEY: "test-only-fixture",
        ANTHROPIC_API_KEY: "test-only-anthropic",
        PROBOXAI_BIN: binary,
        CODEX_PROVIDER_CATALOG: catalog,
        PROBOXAI_ALLOWED_WORKSPACE_ROOTS: root,
        ...server.env,
      };
      const launcher = runner as unknown as {
        safeEnvironment(): NodeJS.ProcessEnv;
      };
      const environment = launcher.safeEnvironment();
      jest
        .spyOn(launcher, "safeEnvironment")
        .mockReturnValue({ ...environment, ...server.env });
      const inputs = new ModelCatalogService(catalog)
        .list("deepmind")[0]!
        .models.find((m) => m.id === model)!.inputModalities;
      const base = {
        sessionId: randomUUID(),
        cwd,
        providerId: "deepmind",
        model,
        reasoningEffort: "medium",
        sandbox: "read-only" as const,
        inputModalities: inputs,
        archiveToDatabase: true,
        prompt: "Compare the recording and the film",
      };
      const collect = async (event: RunnerEvent) => {
        events.push(event);
      };
      const run = async (threadId?: string) => {
        const code = await runner.start(
          {
            ...base,
            turnId: randomUUID(),
            threadId,
            ...(threadId
              ? { prompt: "Continue" }
              : { attachmentPaths: [audio, photo, movie] }),
          },
          collect,
        );
        if (code !== 0)
          throw new Error(
            "Local Gemini turn failed: " +
              JSON.stringify({
                urls,
                events: events.map((e) => e.type),
                diagnostics: events
                  .filter((e) => e.type === "runner.stderr")
                  .map((e) => String(e.payload.text).slice(0, 450)),
              }),
          );
        const parts = received.at(-1) ?? [];
        expect(parts.some((part) => part.type === "image" && part.data)).toBe(
          true,
        );
        expect(
          parts.some(
            (part) => part.type === "text" && part.text?.includes(base.prompt),
          ),
        ).toBe(true);
        expect(
          parts.filter((p) => p.type === "audio" || p.type === "video"),
        ).toEqual(expected);
      };
      await run();
      const id = events.find((e) => e.type === "thread.started")?.payload
        .thread_id;
      expect(typeof id).toBe("string");
      await run(String(id));
      await expect(
        runner.start(
          {
            ...base,
            threadId: String(id),
            turnId: randomUUID(),
            providerId: "anthropic",
            model: "claude-fable-5-2",
            reasoningEffort: "high",
            inputModalities: ["text", "image"],
            prompt: "Review the prior text.",
          },
          collect,
        ),
      ).resolves.toBe(0);
      const transcript = JSON.stringify(claudeMessages);
      expect(transcript).toContain(base.prompt);
      expect(transcript).toContain("Review the prior text.");
      for (const part of expected) expect(transcript).not.toContain(part.data);
      expect(transcript).not.toMatch(/data:(audio|video)\//);
      // Exercise the public CLI flags separately from turn/start and thread/resume.
      const direct = promisify(execFile)(
        binary!,
        [
          "exec",
          "--skip-git-repo-check",
          "--sandbox",
          "read-only",
          "--audio",
          join(cwd, audio),
          "--video",
          join(cwd, movie),
          "Inspect these clips",
        ],
        { cwd, env: process.env, timeout: 60_000, windowsHide: true },
      );
      direct.child.stdin?.end();
      await direct;
      expect(
        received
          .at(-1)
          ?.filter((p) => p.type === "audio" || p.type === "video"),
      ).toEqual(expected);
      expect(headers).toEqual(
        Array(3).fill({ key: "test-only-fixture", revision: "2026-05-20" }),
      );
      expect(JSON.stringify(events)).not.toMatch(
        /data:(audio|video)\/|test-only-fixture|test-only-anthropic/,
      );
    } finally {
      runner.onModuleDestroy();
      process.env = prior;
      jest.restoreAllMocks();
      await server?.close();
      await rm(root, { recursive: true, force: true, maxRetries: 8 });
    }
  },
  210_000,
);
