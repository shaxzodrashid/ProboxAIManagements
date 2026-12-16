import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { indexBatch } from "../src/employees/employee-index";
import { PrismaService } from "../src/prisma/prisma.service";
import { contextFixture } from "./context.fixture";
const url = process.env.PROBOXAI_CONTEXT_TEST_DATABASE;
const integration =
  url &&
  new URL(url).hostname === "127.0.0.1" &&
  new URL(url).pathname === "/context_test"
    ? describe
    : describe.skip;
integration("ProboxAI Context on PostgreSQL", () => {
  let db: PrismaService;
  let f: Awaited<ReturnType<typeof contextFixture>>;
  beforeAll(async () => {
    db = new PrismaService({ datasourceUrl: url });
    f = await contextFixture(db);
  });
  afterAll(async () => {
    await f?.socket.stop();
    await db?.$disconnect();
  });
  (process.env.EMPLOYEE_TEST_E5_PYTHON && process.env.EMPLOYEE_TEST_E5_MODEL
    ? it
    : it.skip)(
    "fuses real offline E5 hits, rejects stale content and falls back when the encoder stops",
    async () => {
      const previous = process.env;
      const portProbe = createServer();
      await new Promise<void>((ok) => portProbe.listen(0, "127.0.0.1", ok));
      const port = (portProbe.address() as AddressInfo).port;
      await new Promise<void>((ok) => portProbe.close(() => ok()));
      process.env = {
        ...previous,
        PROBOXAI_E5_TOKEN: randomUUID().replaceAll("-", ""),
        PROBOXAI_E5_PORT: String(port),
        PROBOXAI_SEARCH_MODE: "canary",
        PROBOXAI_SEARCH_PROJECTS: f.actor.projectId,
        PROBOXAI_E5_MIN_SCORE: "0.00001",
      };
      const child = spawn(
        process.env.EMPLOYEE_TEST_E5_PYTHON!,
        [
          "deploy/employee-search/worker.py",
          "--model-dir",
          process.env.EMPLOYEE_TEST_E5_MODEL!,
        ],
        {
          windowsHide: true,
          stdio: ["ignore", "pipe", "inherit"],
          env: { ...process.env },
        },
      );
      const closed = new Promise<void>((ok) => child.once("close", () => ok()));
      const id = randomUUID();
      try {
        await new Promise<void>((ok, fail) => {
          child.once("error", fail);
          child.once("exit", () => fail(new Error("Encoder failed to start")));
          child.stdout.once("data", () => ok());
        });
        await db.employeeMemory.create({
          data: {
            id,
            employeeId: f.employee,
            category: "fact",
            title: "Отдых",
            text: "План отпуска команды на лето.",
          },
        });
        expect(await indexBatch(db, f.employee)).toBeGreaterThan(0);
        const query = { query: "График отпусков", sources: ["memory"] };
        const result = await f.call("search", query);
        expect(result.mode).toBe("hybrid");
        expect(result.items[0]).toMatchObject({
          ref: "memory:" + id,
          match: "semantic",
        });
        expect(
          (await f.call("search", { query: "Delivery roadmap" })).items[0].ref,
        ).toBe("task:" + f.taskId);
        // A content change alone invalidates old vectors, even if a legacy
        // writer did not increment revision.
        await db.employeeMemory.update({
          where: { id },
          data: { text: "Replaced" },
        });
        expect(
          (await f.call("search", query)).items.map((i: any) => i.ref),
        ).not.toContain("memory:" + id);
        child.kill();
        await closed;
        expect(
          (await f.call("search", { query: "Delivery roadmap" })).mode,
        ).toBe("lexical");
      } finally {
        if (!child.killed) child.kill();
        await closed;
        process.env = previous;
        await db.employeeMemory.deleteMany({ where: { id } });
      }
    },
    150000,
  );
  it("retrieves a validated published Space article and pages through Unicode text", async () => {
    const overview = await f.call("overview");
    expect(overview.current).toHaveLength(2);
    const { items } = await f.call("search", { query: "o'zbek" });
    expect(items[0].ref).toBe("article:" + f.article);
    const { ref, version } = items[0];
    const first = await f.call("read", { ref, version });
    const last = await f.call("read", {
      ref,
      version,
      offset: first.nextOffset,
    });
    expect(first.text + last.text).toBe(f.published.text);
    expect(last.nextOffset).toBeNull();
    await expect(f.call("read", { ref, version: "stale" })).rejects.toThrow(
      "changed",
    );
    expect(
      (await f.call("search", { query: items[0].href })).items[0].ref,
    ).toBe(ref);
  });
  it("can open each advertised source by its exact returned reference and version", async () => {
    await db.proboxAiTurn.update({
      where: { id: f.turnId },
      data: { prompt: "group:" + f.group },
    });
    try {
      const overview = await f.call("overview");
      const page = await f.call("search", { limit: 20 });
      const types = new Set<string>();
      for (const hit of page.items) {
        const { ref, version } = hit;
        const item = await f.call("read", { ref, version });
        expect(item.ref).toBe(ref);
        types.add(ref.split(":")[0]);
        if (ref.startsWith("file:"))
          expect(item).toMatchObject({
            metadataOnly: true,
            folders: ["Library"],
          });
        if (ref.startsWith("message:")) expect(item.author).toBe(item.role);
        if (ref.startsWith("response:"))
          expect(item.incompleteSnapshots).toEqual([ref]);
        expect(JSON.stringify(item)).not.toMatch(
          /Forensic|never-export|Hidden execution|@example|objectKey|historyCutoff|requestKey/,
        );
      }
      expect([...types].sort()).toEqual(overview.sources.sort());
    } finally {
      await db.proboxAiTurn.update({
        where: { id: f.turnId },
        data: { prompt: "Delivery plan" },
      });
    }
  });
  it("keeps ordinary project search available without an employee profile", async () => {
    const perm = { roleId: f.roleId, permissionKey: "employees.manage-own" };
    await db.rolePermission.deleteMany({ where: perm });
    try {
      const result = await f.call("search", { query: "Shipping handbook" });
      expect(result.items[0].ref).toBe("article:" + f.article);
      expect(
        (await f.call("search", { sources: ["memory", "topic", "message"] }))
          .items,
      ).toEqual([]);
    } finally {
      await db.rolePermission.create({ data: perm });
    }
  });
  it("finds terms, multilingual synonyms, precise punctuation and near titles", async () => {
    for (const query of ["Shipping handbok", "цены", '"Ship confirmed!"']) {
      const { items } = await f.call("search", { query, sources: ["article"] });
      expect(items[0].ref).toBe("article:" + f.article);
    }
    const { items } = await f.call("search", { query: '"20%_off"' });
    expect(items).toHaveLength(1);
    expect(items[0].ref).toBe("draft:" + f.draft);
    expect(JSON.stringify(items)).not.toContain("never-export");
    expect((await f.call("search", { query: '"%"' })).items).toHaveLength(1);
    expect(
      (
        await f.call("search", {
          query: "delivery",
          since: "2099-01-01T00:00:00Z",
        })
      ).items,
    ).toHaveLength(0);
  });
  it("separates human tasks, local workflow, comments, and authorized transcripts", async () => {
    const t = await f.call("read", { ref: "task:" + f.taskId });
    expect(t).toMatchObject({
      column: "Planned",
      completed: false,
      priority: "HIGH",
      comments: 1,
      checklist: { total: 1 },
    });
    expect(t.assignees[0].name).toBe("Said Manager");
    expect((await f.call("read", { ref: "task:" + f.shared })).column).toBe(
      "Planned",
    );
    const replies = await f.call("timeline", { parent: t.ref });
    expect(replies.items[0].text).toBe("Remark on logistics");
    const result = await f.call("timeline", {
      parent: "thread:" + f.sessionId,
    });
    expect(result.items.map((i: any) => i.role)).toEqual(["user", "assistant"]);
    expect(result.incompleteSnapshots).toEqual(["response:" + f.response]);
    expect((await f.call("search", { within: t.ref })).items).toHaveLength(3);
    const shared = await f.call("search", {
      within: "task:" + f.shared,
      sources: ["thread"],
    });
    expect(shared.items).toEqual([]);
  });
  it("cannot leak private, deleted, unlinked or foreign content through the broker", async () => {
    const r = await f.call("search", { limit: 20 });
    expect(JSON.stringify(r)).not.toMatch(
      /Forensic|never-export|Hidden execution|\/private|Visible before/,
    );
    expect((await f.call("search", { query: "Forensic" })).items).toEqual([]);
    expect((await f.call("search", { query: f.foreignDraft })).items).toEqual(
      [],
    );
    await expect(
      f.call("read", { ref: "draft:" + f.foreignDraft }),
    ).rejects.toThrow("unavailable");
    await expect(
      f.call("timeline", { parent: "group:" + f.group }),
    ).rejects.toThrow("unavailable");
    await expect(f.call("search", { projectId: randomUUID() })).rejects.toThrow(
      "parameter",
    );
    await expect(
      f.call("search", {
        query: "/projects/" + randomUUID() + "/tasks?task=" + f.taskId,
      }),
    ).rejects.toThrow("unavailable");
  });
  it("reads surrounding employee messages in order without repeating a page boundary", async () => {
    const parent = "topic:" + f.topic;
    const recent = await f.call("timeline", { parent, limit: 2 });
    expect(recent.items.map((m: any) => m.text)).toEqual([
      "Rollout stage 1",
      "Rollout stage 2",
    ]);
    const before = await f.call("timeline", {
      parent,
      anchor: recent.before,
      direction: "before",
    });
    expect(before.items).toHaveLength(1);
    const around = await f.call("timeline", {
      parent,
      anchor: recent.before,
      direction: "around",
      limit: 3,
    });
    expect(around.items).toHaveLength(3);
    expect(around.items[2].role).toBe("decision");
  });
  it("honors group selection, frozen admission boundary and topic isolation", async () => {
    const ref = "group:" + f.group;
    const prompt = async (prompt: string) =>
      db.proboxAiTurn.update({ where: { id: f.turnId }, data: { prompt } });
    try {
      await prompt("Find details\n" + ref);
      const messages = await f.call("timeline", { parent: ref });
      expect(messages.items.map((m: any) => m.text)).toEqual([
        "Visible before admission",
        "Visible after admission",
      ]);
      const hits = await f.call("search", {
        sources: ["group_message"],
        query: "Visible",
      });
      expect(hits.items).toHaveLength(2);
      await prompt(ref + "/" + f.groupTopic);
      expect((await f.call("timeline", { parent: ref })).items).toHaveLength(1);
      await expect(f.call("read", { ref: hits.items[0].ref })).rejects.toThrow(
        "unavailable",
      );
    } finally {
      await prompt("Delivery plan");
    }
  });
  it("applies live denials and consumes each approval once for the exact arguments", async () => {
    const set = async (mode: "prompt" | "deny" | null) =>
      db.projectPlugin.update({
        where: { id: f.plugin.id },
        data: {
          approvals: mode ? [{ server: "proboxai", tool: "read", mode }] : [],
        },
      });
    const ref = "draft:" + f.draft;
    try {
      await set("prompt");
      await expect(f.call("read", { ref })).rejects.toThrow("unavailable");
      f.socket.approve("read", { ref });
      await expect(f.call("read", { ref, offset: 1 })).rejects.toThrow(
        "unavailable",
      );
      expect((await f.call("read", { ref })).ref).toBe(ref);
      await expect(f.call("read", { ref })).rejects.toThrow("unavailable");
      await set("deny");
      f.socket.approve("read", { ref });
      await expect(f.call("read", { ref })).rejects.toThrow("unavailable");
    } finally {
      await set(null);
    }
  });
  it("filters by current board and human assignee, pages deterministically and resolves short IDs", async () => {
    const args = {
      assignee: "me",
      taskState: "open",
      column: "PLANNED",
      limit: 1,
    };
    const first = await f.call("search", args);
    expect(first.items[0]).toMatchObject({
      completed: false,
      column: "Planned",
      priority: "HIGH",
    });
    expect(first.nextOffset).toBe(1);
    const second = await f.call("search", {
      ...args,
      offset: first.nextOffset,
    });
    expect(second.items[0].ref).not.toBe(first.items[0].ref);
    expect(second.nextOffset).toBeNull();
    expect(
      (await f.call("search", { ...args, taskState: "completed" })).items,
    ).toEqual([]);
    expect(
      (await f.call("search", { ...args, assignee: "person:" + f.peer })).items,
    ).toEqual([]);
    expect((await f.call("search", { column: "Other column" })).items).toEqual(
      [],
    );
    const digits = f.taskId.replace(/\D/g, "").slice(-3);
    const key =
      "TASK-" + (Number(digits) || f.taskId.slice(0, 4).toUpperCase());
    expect(
      (await f.call("search", { query: key })).items.map((r: any) => r.ref),
    ).toContain("task:" + f.taskId);
    expect(
      (await f.call("search", { query: "Delivery roadmap" })).items[0].ref,
    ).toBe("task:" + f.taskId);
    expect(
      (await f.call("search", { query: "Delivery roadmap", sources: ["turn"] }))
        .items,
    ).toHaveLength(1);
    expect(
      (
        await f.call("search", {
          query: '"Delivery roadmap"',
          sources: ["turn"],
        })
      ).items,
    ).toHaveLength(0);
  });
  it("reauthorizes individual source types, membership and the turn lease with the same socket open", async () => {
    for (const [permissionKey, source] of [
      ["employees.manage-own", "message"],
      ["sessions.read", "turn"],
      ["projects.files.read", "file"],
    ] as const) {
      const data = { roleId: f.roleId, permissionKey };
      const query = { sources: [source] };
      expect((await f.call("search", query)).items.length).toBeGreaterThan(0);
      await db.rolePermission.deleteMany({ where: data });
      try {
        expect((await f.call("search", query)).items).toEqual([]);
        expect((await f.call("overview")).sources).not.toContain(source);
      } finally {
        await db.rolePermission.create({ data });
      }
    }
    await db.projectMember.deleteMany({ where: f.actor });
    try {
      await expect(f.call("overview")).rejects.toThrow("unavailable");
    } finally {
      await db.projectMember.create({ data: f.actor });
    }
    const where = { id: f.sessionId };
    await db.proboxAiSession.update({
      where,
      data: { runOwner: randomUUID() },
    });
    try {
      await expect(f.call("overview")).rejects.toThrow("unavailable");
    } finally {
      await db.proboxAiSession.update({
        where,
        data: { runOwner: f.binding.runOwner },
      });
    }
  });
});
