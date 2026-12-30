import { randomUUID } from "node:crypto";
import { link, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { browserProxyAllowed } from "../src/browser-sessions/browser-session.controller";
import { sessionAttachmentRoute } from "../src/browser-sessions/browser-session-uploads";
import { PluginWorker, workerDirectory } from "../src/plugins/plugin-worker";
import { hash, label, nameKey } from "../src/library/library-policy";
import {
  checkpoint,
  mediaCheckpoint,
  prepareWorkspace,
  verificationStage,
  workspacePaths,
} from "../src/library/library-workspace";
import { checkedMedia, inspectMedia } from "../src/employees/employee-output";
import { mediaFile } from "../src/employees/employee-tools";
describe("managed library boundaries", () => {
  const p = randomUUID(),
    s = randomUUID(),
    base = "projects/" + p + "/library";
  it("normalizes sibling names and rejects nonportable path components", () => {
    expect(nameKey(label("  Ｐoster  "))).toBe(nameKey("poster"));
    expect(label("O‘zbekcha")).toBe("O‘zbekcha");
    for (const value of [
      "",
      ".",
      "..",
      "NUL.txt",
      "one/two",
      "bad" + String.fromCharCode(4),
    ])
      expect(() => label(value)).toThrow();
  });
  it("only exposes the intended browser methods and upload routes", () => {
    expect(browserProxyAllowed("GET", base + "/choices")).toBe(true);
    expect(
      browserProxyAllowed("POST", base + "/jobs/" + s + "/approvals"),
    ).toBe(true);
    expect(
      browserProxyAllowed("POST", base + "/revisions/" + s + "/download"),
    ).toBe(false);
    expect(browserProxyAllowed("DELETE", base + "/entries/" + s)).toBe(false);
    expect(
      sessionAttachmentRoute("POST", base + "/intents/" + s + "/bytes"),
    ).toBe(true);
    expect(
      sessionAttachmentRoute("POST", base + "/intents/" + s + "/save"),
    ).toBe(false);
  });
  it("binds only the selected scratch directory and overlays read-only inputs at each alias", () => {
    const image = process.env.PROBOXAI_PLUGIN_IMAGE;
    process.env.PROBOXAI_PLUGIN_IMAGE = "fixture-editor";
    try {
      const cwd = resolve("fixture", "private", s, "work"),
        inputs = resolve(cwd, "..", "inputs");
      const cmd = new PluginWorker().command(
        { projectId: p, userId: randomUUID() },
        ["app-server"],
        {
          cwd,
          writable: true,
          managedInputs: inputs,
          imageEditorWorkspace: true,
        },
      );
      for (const alias of new Set(["/workspace", workerDirectory(cwd)])) {
        expect(cmd.args).toContain(
          "type=bind,source=" + cwd + ",target=" + alias,
        );
        expect(cmd.args).toContain(
          "type=bind,source=" +
            inputs +
            ",target=" +
            alias +
            "/inputs,readonly",
        );
      }
      expect(
        cmd.args.filter((x) =>
          x.startsWith("type=bind,source=" + resolve(cwd, "..") + ","),
        ).length,
      ).toBe(0);
    } finally {
      if (image === undefined) delete process.env.PROBOXAI_PLUGIN_IMAGE;
      else process.env.PROBOXAI_PLUGIN_IMAGE = image;
    }
  });
  it("rejects a managed workspace under a legacy execution root", () => {
    const prev = process.env.PROBOXAI_MANAGED_WORKSPACE_ROOT,
      old = process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS;
    try {
      process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS = resolve("fixture");
      process.env.PROBOXAI_MANAGED_WORKSPACE_ROOT = resolve(
        "fixture",
        "managed",
      );
      expect(() => workspacePaths(s)).toThrow("outside engineering roots");
    } finally {
      if (prev === undefined)
        delete process.env.PROBOXAI_MANAGED_WORKSPACE_ROOT;
      else process.env.PROBOXAI_MANAGED_WORKSPACE_ROOT = prev;
      if (old === undefined)
        delete process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS;
      else process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS = old;
    }
  });
});

describe("managed workspace verification", () => {
  const env = process.env;
  let root: string, key: string, dir: string;
  beforeEach(async () => {
    root = await mkdtemp(join(await realpath(tmpdir()), "probox-receipt-"));
    process.env = {
      ...env,
      PROBOXAI_MANAGED_WORKSPACE_ROOT: join(root, "managed"),
      PROBOXAI_ALLOWED_WORKSPACE_ROOTS: join(root, "projects"),
    };
    key = randomUUID();
    dir = await prepareWorkspace(key, null, 1, []);
  });
  afterEach(async () => {
    process.env = env;
    await rm(root, { recursive: true, force: true });
  });

  it("still requires every file and an unchanged directory hash to resume", async () => {
    const note = join(dir, "notes.txt");
    await writeFile(note, "first");
    const full = await checkpoint(dir);
    expect(full).toMatchObject({ schema: 1, files: 1, bytes: 5 });
    expect(await prepareWorkspace(key, full, 2, [])).toBe(dir);
    await writeFile(note, "other");
    await expect(prepareWorkspace(key, full, 3, [])).rejects.toThrow(
      /checkpoint/,
    );
    await link(note, join(dir, "second.txt"));
    await expect(checkpoint(dir)).rejects.toThrow(/regular file/);
  });

  it("binds a video to one file and keeps legacy media receipts readable", async () => {
    const id = randomUUID(),
      name = mediaFile("video", id);
    const bytes = Buffer.concat(
      ["ftyp", "moov", "mdat"].map((box) =>
        Buffer.concat([
          Buffer.from([0, 0, 0, 9]),
          Buffer.from(box),
          Buffer.from([1]),
        ]),
      ),
    );
    await writeFile(join(dir, name), bytes);
    const output = await inspectMedia(key, id, "video");
    expect(output).toEqual({ name, size: bytes.length, sha256: hash(bytes) });
    const full = await checkpoint(dir);
    const receipt = mediaCheckpoint(output);
    for (const value of [receipt, { ...full, output }]) {
      expect(checkedMedia(value, id, "video")).toEqual(output);
      expect(() => checkedMedia(value, randomUUID(), "video")).toThrow(
        "SESSION_OUTPUT_MISSING",
      );
      expect(() => checkedMedia(value, id, "image-editor")).toThrow(
        "SESSION_OUTPUT_MISSING",
      );
    }
    // Even supplying the right directory digest cannot turn the scoped receipt into a resume token.
    await expect(
      prepareWorkspace(key, { ...receipt, sha256: full.sha256 }, 2, []),
    ).rejects.toThrow(/checkpoint/);
    await link(join(dir, name), join(dir, "duplicate.mp4"));
    await expect(inspectMedia(key, id, "video")).rejects.toThrow(
      /regular file/,
    );
  });

  it("classifies denied file access without retaining a path", () => {
    expect(
      verificationStage({ code: "EACCES", path: "/private/notes" }, false),
    ).toBe("access_denied");
    expect(
      verificationStage({ code: "EPERM", path: "/private/export" }, true),
    ).toBe("access_denied");
  });
});
