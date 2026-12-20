import { mkdtemp, realpath, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PluginWorker } from "../src/plugins/plugin-worker";
import * as codex from "../src/sessions/official-codex";
import { nativeAttachments } from "../src/sessions/session-attachments";
import { modelInputs } from "../src/sessions/model-input";
import {
  ModelCatalogService,
  initialCatalog,
} from "../src/sessions/model-catalog.service";

describe("native Session inputs", () => {
  let root: string;
  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "probox-inputs-")));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    jest.restoreAllMocks();
  });

  it("handles old publications and rejects unrecognized or misattributed capabilities", async () => {
    const file = join(root, "models.json");
    const catalog = new ModelCatalogService(file);
    const publish = (inputModalities?: unknown) =>
      writeFile(
        file,
        JSON.stringify({
          schemaVersion: 1,
          models: [{ ...initialCatalog[0], inputModalities }],
        }),
      );
    await publish();
    expect(catalog.list()[0]!.models[0]!.inputModalities).toEqual([
      "text",
      "image",
    ]);
    await publish(["text", "video"]);
    expect(() => catalog.list()).toThrow("catalog is unavailable");
    for (const inputs of [
      null,
      [],
      ["image"],
      ["text", "text"],
      ["text", "audio"],
    ])
      expect(() => modelInputs("anthropic", "gpt-6.3-astra", inputs)).toThrow();
    const selection = new ModelCatalogService().resolve(
      "openai",
      "gpt-6.3-astra",
    );
    expect(selection.catalogSnapshot.provider).toMatchObject({
      models: expect.arrayContaining([
        expect.objectContaining({
          id: "gpt-6.3-astra",
          inputModalities: ["text", "image", "audio"],
        }),
      ]),
    });
  });

  it("passes only recognized audio, keeping other uploads and oversized files as references", async () => {
    const dir = await mkdtemp(join(root, ".proboxai-attachments-"));
    const examples = [
      ["voice.WAV", "RIFF....WAVEfmt "],
      ["voice.mp3", "ID3........."],
      ["voice.m4a", "....ftypM4A "],
      ["voice.webm", "\x1a\x45\xdf\xa3webm....A_OPUS"],
      ["voice.ogg", "OggS....OpusHead"],
      ["clip.webm", "\x1a\x45\xdf\xa3webm....V_VP9A_OPUS"],
      ["clip.ogg", "OggS....theoraOpusHead"],
      ["clip.mp4", "....ftypM4A "],
      ["fake.wav", "not a recording"],
      ["silent.mp3", ""],
      ["large.wav", "RIFF....WAVEfmt "],
    ] as const;
    const paths: string[] = [];
    for (const [name, bytes] of examples) {
      await writeFile(join(dir, name), bytes, "latin1");
      paths.push(dir.slice(root.length + 1) + "/" + name);
    }
    await truncate(join(dir, "large.wav"), 37.5 * 1024 * 1024);
    expect(await nativeAttachments(root, paths, ["text", "audio"])).toEqual({
      paths,
      images: [],
      audio: paths.slice(0, 5),
    });
    expect(await nativeAttachments(root, paths)).toEqual({ paths, images: [] });
    expect(await nativeAttachments(root, paths, ["text"])).toEqual({
      paths,
      images: [],
    });
    await expect(
      nativeAttachments(root, ["../outside.wav"], ["text"]),
    ).rejects.toThrow("unavailable");
  });

  it("activates verified Gemini models only and keeps preconfigured Claude media inactive", () => {
    const policy = ["text", "image", "audio", "video"];
    const google = new ModelCatalogService().list("deepmind")[0]!.models;
    expect(
      google.filter((m) => m.inputModalities.includes("video")),
    ).toHaveLength(7);
    for (const model of google) {
      expect(model.inputModalities).toEqual(
        model.id.startsWith("gemini-") ? policy : ["text", "image"],
      );
    }
    expect(modelInputs("anthropic", "claude-fable-5-2", policy)).toEqual([
      "text",
      "image",
    ]);
    expect(
      modelInputs("anthropic", "claude-future", ["text", "video"]),
    ).toEqual(["text"]);
    expect(
      modelInputs("deepmind", "gemini-4-argon", ["text", "video"]),
    ).toEqual(["text", "video"]);
    expect(() => modelInputs("deepmind", "gemma-4-31b-it", policy)).toThrow();
    expect(() => modelInputs("openai", "gpt-6.3-astra", policy)).toThrow();
  });

  it("distinguishes audio and video WebM and keeps unrecognized or disabled media as paths", async () => {
    const dir = await mkdtemp(join(root, ".proboxai-attachments-"));
    const examples = [
      ["voice.webm", "\x1a\x45\xdf\xa3webm....A_OPUS"],
      ["film.webm", "\x1a\x45\xdf\xa3webm....V_VP9A_OPUS"],
      ["intro.mp4", "....ftypisom....vide"],
      ["capture.MOV", "....ftypqt  ...."],
      ["fake.mp4", "not a recording"],
      ["music.flac", "fLaC........"],
      ["voice.ogg", "OggS....OpusHead"],
      ["movie.avi", "RIFF....AVI "],
    ] as const;
    const paths = [];
    for (const [name, bytes] of examples) {
      await writeFile(join(dir, name), bytes, "latin1");
      paths.push(dir.slice(root.length + 1) + "/" + name);
    }
    const audio = [paths[0], paths[5], paths[6]];
    const video = [paths[1], paths[2], paths[3], paths[7]];
    for (const inputs of [
      ["text", "audio", "video"],
      ["text", "video"],
      ["text", "audio"],
      ["text"],
    ] as const) {
      const result = await nativeAttachments(root, paths, inputs, "deepmind");
      expect(result).toEqual({
        paths,
        images: [],
        ...(inputs.some((i) => i === "audio") ? { audio } : {}),
        ...(inputs.some((i) => i === "video") ? { video } : {}),
      });
    }
  });

  it("keeps the fork for management and mounts only the Linux bundle for Astra sessions", () => {
    jest.replaceProperty(process, "env", {
      ...process.env,
      PROBOXAI_PLUGIN_IMAGE: "fixture",
    });
    const cli = jest.spyOn(codex, "officialCodex").mockReturnValue({
      root: resolve("linux-bundle"),
      bin: resolve("linux-bundle/bin/codex"),
    });
    const worker = new PluginWorker();
    const actor = { userId: "owner", projectId: "project" };
    const args = ["app-server", "--listen", "stdio://"];
    const regular = worker.command(actor, args, { cwd: root });
    expect(regular.args[regular.args.indexOf("--entrypoint") + 1]).toBe(
      "codex",
    );
    expect(cli).not.toHaveBeenCalled();
    const cmd = worker.command(actor, args, {
      astra: true,
      cwd: root,
      contextSocket: resolve("socket"),
    });
    expect(cli).toHaveBeenCalledWith("linux");
    expect(cmd.args).toContain(
      "type=bind,source=" +
        resolve("linux-bundle") +
        ",target=/opt/proboxai/codex-astra,readonly",
    );
    expect(cmd.args[cmd.args.indexOf("--entrypoint") + 1]).toBe(
      "/opt/proboxai/codex-astra/bin/codex",
    );
    expect(cmd.args.join(" ")).toContain(
      "target=/run/proboxai-context.sock,readonly",
    );
    expect(() =>
      worker.command(actor, ["plugin", "list"], { astra: true, cwd: root }),
    ).toThrow();
    expect(() =>
      worker.command(actor, args, {
        astra: true,
        cwd: root,
        employee: { image: "fixture", network: "fixture" },
      }),
    ).toThrow();
  });
});
