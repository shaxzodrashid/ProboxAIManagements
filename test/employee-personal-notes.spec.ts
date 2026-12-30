import { randomUUID } from "node:crypto";
import { noteFields } from "../src/employees/employee-note-contract";
import { progressDecision } from "../src/employees/employee-progress-contract";
import { parseTurnResponse } from "../src/employees/employee-turn-contract";

const finding = {
  title: "Seat count",
  text: "The balcony adds 35 seats.",
  category: "finding",
};

describe("personal notes from the primary agent", () => {
  it.each([
    "finding",
    "lesson",
    "preference",
    "decision",
    "pending",
    "rule",
    "fact",
    "procedure",
  ])(
    "accepts a bounded %s note without requiring an explicit memory operation",
    (category) => {
      const notes = [{ ...finding, category }];
      const reply = { answer: "We have room.", notes };
      expect(parseTurnResponse(reply)).toEqual(reply);
      expect(parseTurnResponse({ reaction: "👍", notes })).toEqual({
        reaction: "👍",
        notes,
      });
      expect(progressDecision({ send: false, notes })).toEqual({
        minutes: 60,
        update: null,
        notes,
      });
      expect(
        progressDecision({ send: true, update: "Done.", notes }),
      ).toMatchObject({ notes });
    },
  );

  it("keeps explicit owner changes separate from optional notes and keeps read calls pure", () => {
    const request = {
      answer: "Saved.",
      memory: {
        action: "remember",
        category: "rule",
        text: "Use metric units.",
      },
    };
    expect(parseTurnResponse({ ...request, notes: [finding] })).toEqual(
      request,
    );
    expect(() =>
      parseTurnResponse({ tool: "memory.search", notes: [finding] }),
    ).toThrow();
    const update = { ...finding, id: randomUUID(), revision: 2 };
    expect(noteFields({ notes: [update] })).toEqual({ notes: [update] });
  });

  it.each([
    { category: "authorization" },
    { title: " " },
    { title: "a".repeat(121) },
    { title: "API_KEY=private" },
    { text: "Bearer secret" },
    { text: "\u0000" },
    { text: "unpaired surrogate \ud800" },
    { text: "a".repeat(2001) },
    { text: "[REDACTED]" },
    { id: randomUUID() },
    { revision: 1 },
    { id: "wrong", revision: 1 },
    { id: randomUUID(), revision: 0 },
    { id: randomUUID(), revision: 1.2 },
    { id: randomUUID(), revision: Number.MAX_SAFE_INTEGER },
    { action: "forget" },
    { pinned: true },
    { agentAuthored: false },
    { employeeId: randomUUID() },
    { sourceMessageId: randomUUID() },
    { sourceRefs: [] },
  ])(
    "drops unsafe note %# without discarding the answer or a safe sibling",
    (fields) => {
      const notes = [{ ...finding, ...fields }, finding];
      expect(parseTurnResponse({ answer: "Safe.", notes })).toEqual({
        answer: "Safe.",
        notes: [finding],
      });
    },
  );

  it("drops malformed or oversized collections", () => {
    for (const notes of [null, {}, [], [null, false], Array(4).fill(finding)]) {
      expect(noteFields({ notes })).toEqual({});
    }
  });
});
