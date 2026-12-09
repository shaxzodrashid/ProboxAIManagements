import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { browserProxyAllowed } from "../src/browser-sessions/browser-session.controller";
import { sessionAttachmentRoute } from "../src/browser-sessions/browser-session-uploads";
import { PluginWorker, workerDirectory } from "../src/plugins/plugin-worker";
import { label, nameKey } from "../src/library/library-policy";
import { workspacePaths } from "../src/library/library-workspace";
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
