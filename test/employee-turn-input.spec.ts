import { TurnReads, turnInput } from "../src/employees/employee-turn-input";

describe("primary agent working context", () => {
  it("retains owner rules and pinned notes under pressure from a large observation", () => {
    const pins = Array.from({ length: 8 }, (_, i) => ({
      id: i,
      pinned: true,
      category: "finding",
    }));
    const rule = {
      id: 9,
      category: "rule",
      pinned: false,
      agentAuthored: false,
    };
    const entries = [
      ...pins,
      { id: 10, category: "finding", pinned: false },
      rule,
    ];
    const view = turnInput(
      { memories: entries },
      [{ tool: "message.read", result: "x".repeat(16000) }],
      8000,
    );
    expect(view.memories).toEqual([...pins, rule]);
    expect(entries).toHaveLength(10);
  });
  it("keeps fresh observations and lets the agent reread an evicted page", () => {
    const reads = new TurnReads();
    const lookup = { tool: "message.read", messageId: "old", offset: 0 };
    const page = { text: "evidence ".repeat(500) };
    expect(reads.append(lookup, page)).toBe(true);
    expect(
      reads.append({ offset: 0, messageId: "old", tool: "message.read" }, page),
    ).toBe(true);
    expect(reads.recent.at(-1)?.repeated).toBe(true);
    expect(reads.append(lookup, page)).toBe(false);
    for (let offset = 1; offset <= 100; offset++) {
      expect(reads.append({ ...lookup, offset }, page)).toBe(true);
    }
    expect(reads.trace).toHaveLength(102);
    expect(reads.recent.length).toBeLessThan(12);
    expect(reads.append(lookup, page)).toBe(true);
    expect(reads.recent.at(-1)?.repeated).toBeUndefined();
  });

  it("stops alternating large identical reads even when evicted", () => {
    const reads = new TurnReads();
    const read = (offset: number) =>
      reads.append(
        { tool: "message.read", messageId: "a", offset },
        "x".repeat(30000),
      );
    expect([read(0), read(1), read(0), read(1), read(0)]).toEqual([
      true,
      true,
      true,
      true,
      false,
    ]);
    expect(read(2)).toBe(true);
  });

  it("recognizes changes to a previously requested result", () => {
    const reads = new TurnReads();
    for (let revision = 1; revision <= 15; revision++)
      expect(
        reads.append({ tool: "goal.inspect", runId: "g" }, { revision }),
      ).toBe(true);
    expect(reads.recent.every((o) => !o.repeated)).toBe(true);
  });

  it("replaces a stale status while retaining other pages and goals", () => {
    const reads = new TurnReads();
    const first = { tool: "goal.inspect", runId: "g", offset: 0 };
    reads.append({ tool: "goal.inspect", runId: "g" }, { stage: "verifying" });
    reads.append({ ...first, offset: 12 }, { stage: "queued" });
    reads.append({ ...first, runId: "other" }, { stage: "blocked" });
    const fresh = { filesInChat: [{ name: "report.md" }] };
    reads.append(first, fresh);
    expect(reads.recent.map((o) => o.result)).toEqual([
      { stage: "queued" },
      { stage: "blocked" },
      fresh,
    ]);
    expect(reads.trace).toHaveLength(4);
    expect(reads.append(first, fresh)).toBe(true);
    expect(reads.append(first, fresh)).toBe(false);
  });

  it("preserves the brief, quote, latest read and original evidence during compaction", () => {
    const context = {
      event: { id: "now", replyToId: "reply" },
      message: "Check the original request.",
      mandate: "Use the approved project evidence.",
      topic: [
        { id: "reply", text: "Original request" },
        { id: "noise", text: "other".repeat(3000) },
        { id: "now", text: "Follow-up" },
      ],
      dependencies: [
        {
          key: "source",
          result: "original".repeat(2000),
          kind: "subagent",
          sourceIds: ["record"],
        },
      ],
    };
    const before = structuredClone(context);
    const observations = [
      { tool: "work.read", result: "old".repeat(1000) },
      { tool: "work.read", result: "latest" },
    ];
    const view = turnInput(context, observations, 1600);
    expect(view).toMatchObject({
      partialContext: true,
      message: context.message,
      mandate: context.mandate,
      topic: [context.topic[0], context.topic[2]],
      dependencies: [{ key: "source", partial: true }],
      observations: [observations[1]],
    });
    expect(context).toEqual(before);
    expect(observations).toHaveLength(2);
    expect(turnInput(context, observations)).toEqual({
      ...before,
      observations,
    });
  });

  it("keeps the count when even the dependency keys need paging", () => {
    const dependencies = Array.from({ length: 1000 }, (_, i) => ({
      key: "item" + i,
      kind: "subagent",
      state: "done",
    }));
    const view = turnInput({ dependencies }, [], 1200);
    expect(view).toMatchObject({ partialContext: true, dependencyCount: 1000 });
    expect(JSON.stringify(view).length).toBeLessThanOrEqual(1200);
    expect(dependencies).toHaveLength(1000);
  });
});
