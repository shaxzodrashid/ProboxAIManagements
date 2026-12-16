import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import {
  contextPolicy,
  groupSelection,
  parseRequest,
  version,
} from "../src/plugins/context/contract";
import { strategy } from "../src/plugins/context/search";
import { excerpt } from "../src/plugins/context/presentation";
import { contextSelector, type Install } from "../src/plugins/plugin-types";
import { PluginWorker } from "../src/plugins/plugin-worker";
import { settingsFor } from "../src/plugins/plugin-settings";

const actor = { userId: randomUUID(), projectId: randomUUID() };
const install: Install = {
  selector: contextSelector,
  id: randomUUID(),
  version,
  approvals: [],
  inventory: {
    dependencies: [{ name: "proboxai", kind: "none" }],
    digest: "test",
    description: null,
    hooks: [],
    apps: [],
    appTemplates: [],
    skills: [],
    scheduledTasks: [],
    onboardingSkill: null,
  },
};
describe("ProboxAI Context contract", () => {
  it("keeps the model out of authorization and rejects invalid inputs before querying", () => {
    const parse = (args: unknown) =>
      parseRequest({ version, name: "search", arguments: args });
    for (const args of [
      null,
      [],
      { userId: actor.userId },
      { projectId: actor.projectId },
      { sources: ["secret"] },
      { sources: ["task", "task"] },
      { limit: 21 },
      { offset: -1 },
      { query: "\0" },
      { assignee: "task:" + randomUUID() },
      { assignee: "me", sources: ["message"] },
      { since: "2026-01-01" },
      { since: "2026-02-30T08:00:00Z" },
      { until: "2026-01-01T00:00:00Z", since: "2026-02-01T00:00:00Z" },
    ])
      expect(() => parse(args)).toThrow();
    expect(parse({ sources: ["thread"], limit: 5 }).name).toBe("search");
    expect(() =>
      parseRequest({ version, name: "delete", arguments: {} }),
    ).toThrow();
    expect(() =>
      parseRequest({ version: "stale", name: "overview", arguments: {} }),
    ).toThrow();
  });
  it("points excerpts into the original Unicode source after whitespace normalization", () => {
    const body =
      "📦" + "\n".repeat(750) + "Must match this phrase" + ".".repeat(310);
    const hit = excerpt(
      {
        body,
        title: "",
        type: "article",
        at: new Date(),
        id: "1",
        revision: "1",
        role: null,
        parent: null,
      },
      ["match this"],
    );
    expect(hit.excerpt).toContain("match this");
    expect(
      Array.from(body)
        .slice(hit.offset, hit.offset! + 360)
        .join(""),
    ).toBe(hit.excerpt);
  });
  it("requires an explicit group on its own line and a full reference for direct reads", () => {
    const group = randomUUID(),
      topic = randomUUID();
    expect(groupSelection("Example group:" + group)).toBeUndefined();
    expect(
      groupSelection("Search\r\ngroup:" + group + "/" + topic + "\r\nThanks"),
    ).toEqual({ id: group, topicId: topic });
    expect(groupSelection("group:" + group + "/wrong")).toBeUndefined();
    expect(
      strategy(actor.projectId, { query: "#S-017" }).direct?.types,
    ).toEqual(["thread"]);
    expect(
      strategy(actor.projectId, { query: '"TASK-17"' }).direct,
    ).toBeUndefined();
    expect(() => strategy(actor.projectId, { query: "task:abc" })).toThrow();
  });
  it("honors the native policy, including server-wide denial", () => {
    const p = {
      ...install,
      approvals: [
        { server: "proboxai", tool: "search", mode: "prompt" as const },
      ],
    };
    expect(contextPolicy(p, "overview")).toBe("approve");
    expect(contextPolicy(p, "search")).toBe("prompt");
    expect(settingsFor(actor, [p], [], []).config.join(" ")).toContain(
      '"approval_mode"="prompt"',
    );
    expect(
      contextPolicy(
        {
          ...p,
          approvals: [...p.approvals, { server: "proboxai", mode: "deny" }],
        },
        "search",
      ),
    ).toBe("deny");
    expect(contextPolicy({ ...p, version: "stale" })).toBe("deny");
  });
  it("mounts a read-only package in management and only the current socket in a Session worker", () => {
    const prior = process.env;
    process.env = { ...prior, PROBOXAI_PLUGIN_IMAGE: "local-fixture" };
    try {
      const worker = new PluginWorker(),
        cwd = resolve("sandbox"),
        contextSocket = resolve("socket");
      const management = worker.command(actor, ["plugin", "list", "--json"]);
      expect(management.args.join(" ")).toContain(
        "/opt/probox/marketplaces/proboxai,readonly",
      );
      expect(management.args.join(" ")).not.toContain(
        "/run/proboxai-context.sock",
      );
      const session = worker.command(actor, ["app-server"], {
        cwd,
        contextSocket,
      });
      expect(session.args.join(" ")).toContain(
        "source=" +
          contextSocket +
          ",target=/run/proboxai-context.sock,readonly",
      );
      expect(session.args.join(" ")).not.toMatch(
        /DATABASE_URL|PROBOXAI_E5_TOKEN/,
      );
      expect(() =>
        worker.command(actor, ["app-server"], { contextSocket }),
      ).toThrow();
      expect(() =>
        worker.command(actor, ["plugin", "list"], { cwd, contextSocket }),
      ).toThrow();
      const employee = { image: "worker", network: "fixture" };
      expect(() =>
        worker.command(actor, ["app-server"], { cwd, employee, contextSocket }),
      ).toThrow();
      expect(
        worker.command(actor, ["app-server"], { cwd, employee }).args.join(" "),
      ).not.toContain("proboxai-local");
    } finally {
      process.env = prior;
    }
  });
});
