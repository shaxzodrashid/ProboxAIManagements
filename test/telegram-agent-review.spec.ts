import {
  agentReviews,
  answerAgentReview,
  renderAgentReview,
  type AgentReview,
} from "../src/telegram/telegram-agent-review";
import type { EmployeesService } from "../src/employees/employees.service";

const actor = { id: "owner", workspaceId: "workspace" };
const token = "c52f4b13-4b1f-46eb-ab1c-a03548780ce7";
const question = {
  id: "color",
  question: "Which color?",
  options: [
    { label: "Green", description: "Matches the logo" },
    { label: "Blue", description: "" },
  ],
};
const work = {
  id: "step",
  fence: 7,
  state: "review",
  kind: "task",
  title: "Order stock",
  destination: "Backlog",
  digest: "current-digest",
  result: "Buy five units",
  interactions: [],
};
const child = {
  id: "request",
  state: "pending",
  kind: "question",
  version: 2,
  expiresAt: new Date(Date.now() + 600_000),
  questions: [question],
};
const assignment = {
  ...work,
  kind: "session",
  target: {
    model: "model",
    permissionMode: "ask-for-approval",
    sandbox: "workspace-write",
    taskId: "new",
    attachmentIds: ["upload"],
  },
};
const session = (request = {}) => ({
  ...assignment,
  state: "working",
  interactions: [{ ...child, ...request }],
});

function fixture(step: object = work, status = "waiting") {
  const snapshot = {
    employee: { paused: false, revision: 6 },
    runs: [{ status, policyRevision: 6, revision: 3, work: [step] }],
  } as unknown as Awaited<ReturnType<EmployeesService["snapshot"]>>;
  const employees = { decide: jest.fn(), answerChild: jest.fn() };
  const reviews = agentReviews(snapshot);
  const review = reviews[0]!;
  return {
    ...employees,
    reviews,
    render: () => renderAgentReview(snapshot, review, token),
    send: (
      input: { text: string } | { action: string },
      expected: AgentReview = review,
      channel?: { channelId: string; chatId: bigint },
    ) =>
      answerAgentReview(
        employees as unknown as EmployeesService,
        actor,
        "project",
        snapshot,
        expected,
        input,
        channel,
      ),
  };
}

describe("Telegram project agent decisions", () => {
  it("keeps proposal, destination and version together and requires an explicit button", async () => {
    const h = fixture();
    const { text, keyboard } = h.render();
    expect(text).toContain("Visible to project members · Backlog");
    expect(text).toContain(work.result);
    expect(keyboard.inline_keyboard.flat()).toEqual([
      { text: "Create task", callback_data: `ar:${token}:approve` },
      { text: "Decline", callback_data: `ar:${token}:deny` },
    ]);
    await expect(h.send({ text: "yes" })).rejects.toThrow();
    await expect(h.send({ action: "o1" })).rejects.toThrow();
    expect(h.decide).not.toHaveBeenCalled();
    await h.send({ action: "approve" });
    expect(h.decide).toHaveBeenCalledWith(actor, "project", "step", {
      expectedRevision: 3,
      expectedFence: 7,
      decision: "approve",
    });
  });

  it("shows schedule timing and the exact design under review", () => {
    const schedule = fixture({
      ...work,
      kind: "schedule",
      result: "Review stock each Monday · 11:00 (Asia/Tashkent)",
    }).render();
    expect(schedule.text).toContain("11:00 (Asia/Tashkent)");
    expect(schedule.keyboard.inline_keyboard[0]![0]!.text).toBe(
      "Enable schedule",
    );
    const design = fixture({
      ...work,
      kind: "design_review",
      designUrl: "https://www.figma.com/design/project/design",
    }).render();
    expect(design.text).toContain(
      "https://www.figma.com/design/project/design",
    );
    expect(design.keyboard.inline_keyboard[0]![0]!.text).toBe("Approve design");
  });

  it("passes the original channel binding through to both decision transactions", async () => {
    const channel = { channelId: "original", chatId: 42n };
    const task = fixture();
    await task.send({ action: "approve" }, undefined, channel);
    expect(task.decide).toHaveBeenCalledWith(
      actor,
      "project",
      "step",
      expect.any(Object),
      channel,
    );
    const child = fixture(session());
    await child.send({ text: "1" }, undefined, channel);
    expect(child.answerChild).toHaveBeenCalledWith(
      actor,
      "project",
      "request",
      expect.any(Object),
      channel,
    );
  });

  it("shows permissions and private file scope for assignments, distinct from export review", () => {
    const launch = fixture(assignment).render();
    expect(launch.text).toContain("visible to project members");
    expect(launch.text).toContain("ask-for-approval · workspace-write");
    expect(launch.text).toContain("Private uploads · upload");
    expect(launch.keyboard.inline_keyboard[0]![0]!.text).toBe("Start Session");
    const save = fixture({
      ...assignment,
      href: "/projects/selected/sessions?sessionId=linked",
      target: { plugin: "video", jobId: "folder" },
      result: "VERIFY_SESSION_CHECKPOINT",
    }).render();
    expect(save.text).toContain("Project folder · folder");
    expect(save.keyboard.inline_keyboard[0]![0]!.text).toBe("Save export");
    const forged = fixture({
      ...assignment,
      result: "VERIFY_SESSION_CHECKPOINT",
    }).render();
    expect(forged.keyboard.inline_keyboard[0]![0]!.text).toBe("Decline");
  });

  it("supports the agent's numbered options and typed custom answers", async () => {
    const h = fixture({ ...work, kind: "question", question });
    const { text, keyboard } = h.render();
    expect(text).toContain("#1 · Green — Matches the logo");
    expect(keyboard.inline_keyboard[1]![0]).toEqual({
      text: "2. Blue",
      callback_data: `ar:${token}:o2`,
    });
    await expect(h.send({ action: "approve" })).rejects.toThrow();
    await expect(h.send({ action: "o3" })).rejects.toThrow();
    await expect(h.send({ text: "x".repeat(3001) })).rejects.toThrow();
    expect(h.decide).not.toHaveBeenCalled();
    await h.send({ action: "o2" });
    expect(h.decide).toHaveBeenLastCalledWith(actor, "project", "step", {
      expectedRevision: 3,
      expectedFence: 7,
      decision: "answer",
      option: 2,
    });
    await h.send({ text: " Purple " });
    expect(h.decide).toHaveBeenLastCalledWith(actor, "project", "step", {
      expectedRevision: 3,
      expectedFence: 7,
      decision: "answer",
      answer: "Purple",
    });
  });

  it("binds a single Session option to its question and rejects invalid answers", async () => {
    const h = fixture(session());
    expect(h.render().keyboard.inline_keyboard.flat()).toHaveLength(2);
    for (const input of [
      { action: "deny" },
      { action: "o3" },
      { text: "Purple" },
    ])
      await expect(h.send(input)).rejects.toThrow();
    expect(h.answerChild).not.toHaveBeenCalled();
    await h.send({ action: "o1" });
    expect(h.answerChild).toHaveBeenCalledWith(actor, "project", "request", {
      expectedRevision: 3,
      expectedVersion: 2,
      answers: { color: "#1" },
    });
  });

  it("sends all Session answers together in order without exposing question IDs in commands", async () => {
    const h = fixture(
      session({
        questions: [
          question,
          { id: "notes", question: "Anything else?", options: [] },
        ],
      }),
    );
    expect(h.render().text).toContain("Q2 · Anything else?");
    await expect(h.send({ action: "o2" })).rejects.toThrow();
    await expect(h.send({ text: "1" })).rejects.toThrow();
    await expect(h.send({ text: "2\n" + "a".repeat(2001) })).rejects.toThrow();
    expect(h.answerChild).not.toHaveBeenCalled();
    await h.send({ text: "2\nUse the logo." });
    expect(h.answerChild).toHaveBeenCalledWith(actor, "project", "request", {
      expectedRevision: 3,
      expectedVersion: 2,
      answers: { color: "#2", notes: "Use the logo." },
    });
  });

  it.each(["command", "file", "mcp"])(
    "shows the Session %s disclosure before a one-time approval",
    async (kind) => {
      const summary = "Do this\n" + JSON.stringify({ details: "all details" });
      const h = fixture(session({ kind, summary }));
      expect(h.render().text).toContain(summary);
      await h.send({ action: "approve" });
      expect(h.answerChild).toHaveBeenCalledWith(actor, "project", "request", {
        expectedRevision: 3,
        expectedVersion: 2,
        decision: "accept",
      });
    },
  );

  it.each([null, "token [REDACTED]", "secret=never-send", "x".repeat(3001)])(
    "keeps incomplete disclosures decline-only",
    async (summary) => {
      const h = fixture(session({ kind: "mcp", summary }));
      const { text, keyboard } = h.render();
      expect(text).not.toContain("never-send");
      expect(keyboard.inline_keyboard.flat()).toEqual([
        { text: "Decline", callback_data: `ar:${token}:deny` },
      ]);
      await expect(h.send({ action: "approve" })).rejects.toThrow();
      expect(h.answerChild).not.toHaveBeenCalled();
      await h.send({ action: "deny" });
      expect(h.answerChild).toHaveBeenCalledWith(actor, "project", "request", {
        expectedRevision: 3,
        expectedVersion: 2,
        decision: "decline",
      });
    },
  );

  it("never upgrades a stale reference or applies it to another kind of request", async () => {
    const h = fixture();
    for (const change of [
      { id: "other" },
      { version: 6 },
      { revision: 1 },
      { kind: "interaction" as const },
    ])
      await expect(
        h.send({ action: "approve" }, { ...h.reviews[0]!, ...change }),
      ).rejects.toThrow("expired or changed");
    expect(h.decide).not.toHaveBeenCalled();
    const stale = fixture(session({ version: 3 }));
    await expect(
      stale.send({ action: "o1" }, fixture(session()).reviews[0]!),
    ).rejects.toThrow();
    expect(stale.answerChild).not.toHaveBeenCalled();
    for (const status of [
      "stopping",
      "needs_verification",
      "paused",
      "completed",
      "superseded",
    ])
      expect(fixture(work, status).reviews).toEqual([]);
    expect(fixture({ ...work, state: "stale" }).reviews).toEqual([]);
    expect(fixture(session({ state: "authorized" })).reviews).toEqual([]);
    expect(fixture(session({ expiresAt: new Date(0) })).reviews).toEqual([]);
  });
});
