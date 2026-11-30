import { randomBytes } from "node:crypto";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import {
  credentialValues,
  seal,
  unseal,
  profileId,
  Install,
} from "../src/plugins/plugin-types";
import { PluginWorker } from "../src/plugins/plugin-worker";
import { PluginConnections } from "../src/plugins/plugin-connections";
import {
  dependencyPolicy,
  dependencySetup,
  settingsFor,
} from "../src/plugins/plugin-settings";
import { browserProxyAllowed } from "../src/browser-sessions/browser-session.controller";

const a = { projectId: "a", userId: "alice" },
  b = { ...a, userId: "bob" },
  other = { ...a, projectId: "another" };
const p: Install = {
  id: "install",
  selector: "sample@test",
  version: "1",
  approvals: [
    { server: "docs", tool: "delete", mode: "deny" },
    { server: "docs", tool: "search", mode: "approve" },
  ],
  inventory: {
    digest: "x",
    description: null,
    skills: [],
    hooks: [],
    apps: [],
    appTemplates: [],
    scheduledTasks: [],
    onboardingSkill: null,
    dependencies: [
      { name: "docs", kind: "bearer", url: "https://vendor.example/mcp" },
    ],
  },
};
describe("project plugin grants", () => {
  const prevKey = process.env.PROBOXAI_PLUGIN_CREDENTIAL_KEY,
    prevImage = process.env.PROBOXAI_PLUGIN_IMAGE,
    prevCallback = process.env.PROBOXAI_PLUGIN_CALLBACK_URL;
  beforeEach(() => {
    process.env.PROBOXAI_PLUGIN_CREDENTIAL_KEY =
      randomBytes(32).toString("base64url");
    process.env.PROBOXAI_PLUGIN_IMAGE = "probox-test";
    process.env.PROBOXAI_PLUGIN_CALLBACK_URL =
      "https://probox.example/api/v1/plugins/oauth/callback";
  });
  afterEach(() => {
    for (const [key, value] of Object.entries({
      PROBOXAI_PLUGIN_CREDENTIAL_KEY: prevKey,
      PROBOXAI_PLUGIN_IMAGE: prevImage,
      PROBOXAI_PLUGIN_CALLBACK_URL: prevCallback,
    })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  it("authenticates the project, owner, installation and dependency as encryption context", () => {
    const encrypted = seal(a, p.id, "docs", { value: "personal" });
    expect(unseal(a, p.id, "docs", encrypted)).toEqual({ value: "personal" });
    for (const actor of [b, other])
      expect(() => unseal(actor, p.id, "docs", encrypted)).toThrow();
    expect(() => unseal(a, "reinstalled", "docs", encrypted)).toThrow();
    expect(() => unseal(a, p.id, "different", encrypted)).toThrow();
  });
  it("makes a separate native credential volume per owner and per project", () => {
    const worker = new PluginWorker();
    const commands = [a, b, other].map((actor) =>
      worker.command(actor, ["app-server"]),
    );
    for (const [i, actor] of [a, b, other].entries()) {
      expect(commands[i]!.args.join(" ")).toContain(profileId(actor));
      for (const otherActor of [a, b, other].filter((v) => v !== actor))
        expect(commands[i]!.args.join(" ")).not.toContain(
          profileId(otherActor),
        );
      expect(commands[i]!.args).not.toContain("PROBOXAI_PLUGIN_CREDENTIAL_KEY");
    }
  });
  it("keeps secrets out of arguments and applies project-level and individual tool policy", () => {
    const grant = {
      pluginId: p.id,
      dependency: "docs",
      sealed: seal(a, p.id, "docs", { value: "alice-private-value" }),
    };
    const mine = settingsFor(a, [p], [grant], ["stale@other"]);
    expect(Object.values(mine.env)).toEqual(["Bearer alice-private-value"]);
    expect(mine.config.join(" ")).not.toContain("alice-private-value");
    const rendered = mine.config.join(" ");
    for (const value of [
      '"stale@other"={"enabled"=false}',
      '"default_tools_approval_mode"="prompt"',
      '"search"={"approval_mode"="approve"}',
      '"disabled_tools"=["delete"]',
    ])
      expect(rendered).toContain(value);
    const theirs = settingsFor(b, [p], [], []);
    expect(theirs.env).toEqual({});
    expect(theirs.config.join(" ")).toContain('"docs"={"enabled"=false');
  });
  it("accepts only credential fields declared by the server", () => {
    expect(
      credentialValues(
        { name: "x", kind: "environment", variables: ["VENDOR_TOKEN"] },
        { VENDOR_TOKEN: "value" },
      ),
    ).toEqual({ VENDOR_TOKEN: "value" });
    expect(() =>
      credentialValues(
        { name: "x", kind: "basic" },
        { username: "us:er", password: "p" },
      ),
    ).toThrow();
    expect(() =>
      credentialValues(
        { name: "x", kind: "bearer" },
        { value: "ok", header: "arbitrary" },
      ),
    ).toThrow();
    expect(() =>
      credentialValues(
        { name: "x", kind: "custom_header" },
        { value: "key\r\nextra" },
      ),
    ).toThrow();
  });
  it("preserves the stricter project policy when two packages contribute the same hosted connector", () => {
    const app = { name: "shared", kind: "hosted" as const };
    const first = {
      ...p,
      inventory: { ...p.inventory, dependencies: [app] },
      approvals: [{ server: "shared", mode: "approve" as const }],
    };
    const second = {
      ...first,
      id: "two",
      selector: "other@test",
      approvals: [{ server: "shared", tool: "delete", mode: "deny" as const }],
    };
    // The project rule also applies when only the first package is eligible for this user.
    const config = settingsFor(a, [first], [], [], undefined, [
      first,
      second,
    ]).config.find((v) => v.startsWith("apps="));
    expect(config).toContain('"default_tools_approval_mode"="prompt"');
    expect(config).toContain('"delete"={"enabled"=false}');
    expect(dependencyPolicy([first, second], first, app)).toMatchObject({
      default: {
        mode: "prompt",
        sources: [{ selector: second.selector, scope: "default" }],
      },
      tools: [
        {
          tool: "delete",
          mode: "deny",
          sources: [{ selector: second.selector, scope: "tool" }],
        },
      ],
    });
    const blocked: Install = {
      ...first,
      approvals: [
        { server: "shared", mode: "deny" },
        { server: "shared", tool: "delete", mode: "approve" },
      ],
    };
    expect(dependencyPolicy([blocked], blocked, app).tools[0]).toMatchObject({
      tool: "delete",
      mode: "deny",
      sources: [{ scope: "server" }],
    });
    expect(dependencySetup("hosted", true, true, true).reason).toBe(
      "server_denied",
    );
    expect(dependencySetup("hosted", true, false, true).nextAction).toBe(
      "check_connection",
    );
    expect(dependencySetup("none", false, false, false).reason).toBe(
      "worker_unconfigured",
    );
  });
  it("binds OAuth to the callback path, initiating principal, installation and one-time receipt", async () => {
    const callback = process.env.PROBOXAI_PLUGIN_CALLBACK_URL! + "/vendor";
    const url = new URL("https://vendor.example/authorize");
    url.searchParams.set("state", "opaque-state");
    url.searchParams.set("redirect_uri", callback);
    const stdin = new PassThrough(),
      stdout = new PassThrough(),
      stderr = new PassThrough();
    const proc = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      kill: jest.fn(),
    });
    const native = new PluginConnections({
      launch: () => {
        setImmediate(() => stdout.write(url.href + "\n"));
        return proc;
      },
    } as unknown as PluginWorker);
    try {
      const login = await native.oauth(a, p.id, "docs", {
        config: [],
        env: {},
      });
      expect(() => native.get(b, login.attemptId)).toThrow();
      expect(() => native.get(other, login.attemptId)).toThrow();
      expect(() =>
        native.receive("wrong", { state: "opaque-state", code: "fixture" }),
      ).toThrow();
      const result = native.receive("vendor", {
        state: "opaque-state",
        code: "fixture",
        iss: "https://vendor.example",
      });
      expect(() =>
        native.receive("vendor", { state: "opaque-state", code: "fixture" }),
      ).toThrow();
      await expect(
        native.finish(b, login.attemptId, result.receipt!),
      ).rejects.toThrow();
      await expect(
        native.finish(a, login.attemptId, "incorrect"),
      ).rejects.toThrow();
      const read = new Promise<string>((ok) =>
        stdin.once("data", (v) => ok(v.toString())),
      );
      const finished = native.finish(a, login.attemptId, result.receipt!);
      const relayed = new URL((await read).trim());
      expect(relayed.searchParams.get("iss")).toBe("https://vendor.example");
      expect(relayed.searchParams.get("code")).toBe("fixture");
      proc.emit("close", 0);
      await expect(finished).resolves.toMatchObject({ pluginId: p.id });
      await expect(
        native.finish(a, login.attemptId, result.receipt!),
      ).rejects.toThrow();
    } finally {
      native.onModuleDestroy();
    }
  });
  it("admits only the documented project plugin routes to the browser gateway", () => {
    const id = "12345678-1234-4abc-8123-1234567890ab",
      root = "projects/" + id + "/plugins";
    expect(browserProxyAllowed("GET", root + "/catalog")).toBe(true);
    expect(browserProxyAllowed("PUT", root + "/" + id + "/approvals")).toBe(
      true,
    );
    expect(
      browserProxyAllowed("POST", root + "/" + id + "/connections/linear"),
    ).toBe(true);
    expect(browserProxyAllowed("PUT", root + "/account/login")).toBe(false);
    expect(browserProxyAllowed("POST", "plugins/oauth/callback")).toBe(false);
  });
});
