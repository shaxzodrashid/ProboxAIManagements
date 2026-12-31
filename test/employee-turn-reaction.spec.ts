import {
  parseModelTurn,
  parseTurnResponse,
} from "../src/employees/employee-turn-contract";
import {
  explicitFileRequest,
  verifyOutcomes,
  type Outcome,
} from "../src/employees/employee-outcomes";

describe("conversation method choices", () => {
  const ctx = {
    canAcknowledge: true,
    message: "Send only the result.",
    mandate: "Use plain language.",
  };
  const plan = {
    steps: [
      {
        key: "verify",
        kind: "analysis",
        title: "Verify",
        instruction: "Verify all amounts",
        dependencies: [],
      },
    ],
    acceptance: "Amounts verified",
  };
  it("limits deliverable commitments to known, unique outcomes on acceptance or a plan", () => {
    for (const action of [{ acknowledge: "I’ll prepare it." }, plan]) {
      expect(
        parseTurnResponse({ ...action, outcomes: ["pdf", "task"] }),
      ).toMatchObject({ outcomes: ["pdf", "task"] });
      for (const outcomes of [
        [],
        ["task", "task"],
        ["unknown"],
        "pdf",
        ["constructor"],
        [null],
      ]) {
        expect(() => parseTurnResponse({ ...action, outcomes })).toThrow();
      }
    }
    expect(() =>
      parseTurnResponse({ answer: "All done.", outcomes: ["pdf"] }),
    ).toThrow();
  });
  it("requires a second file when a PDF and another document were promised", async () => {
    const check = (required: Outcome[], ...types: string[]) =>
      verifyOutcomes(
        {
          employeeAttachment: {
            findMany: async () =>
              types.map((mime) => ({ mime, messageId: "reply" })),
          },
        } as never,
        required,
        [],
        "reply",
        "topic",
        "owner",
      );
    const pdf = "application/pdf";
    await expect(check(["document"], pdf)).resolves.toBeUndefined();
    await expect(check(["pdf", "document"], pdf)).rejects.toThrow(
      "DELIVERABLE_NOT_PLANNED",
    );
    await expect(
      check(["pdf", "document"], pdf, "text/csv"),
    ).resolves.toBeUndefined();
  });
  it("requires a receipt for explicit PDF creation and attachment without converting questions or quoted text to work", () => {
    for (const text of [
      "Create a PDF report and attach the actual file.",
      "Подготовьте отчёт в PDF и прикрепите файл.",
      "PDF hisobot tayyorlang va faylni biriktiring.",
    ])
      expect(explicitFileRequest(text)).toEqual(["pdf"]);
    for (const text of [
      "How can I create a PDF and attach it?",
      "Create a PDF but don't send it.",
      "Write instructions on how to create a PDF and attach it.",
      "Explain this wording: “Create a PDF and attach it.”",
      "Подготовьте текст, но не отправляйте PDF.",
      "PDF hisobot qanday tayyorlanadi?",
    ])
      expect(explicitFileRequest(text)).toEqual([]);
  });
  it("requires a choice before work and strips quiet exceptions before dispatch", () => {
    const read = { tool: "message.read", messageId: "abc" };
    expect(parseModelTurn(plan, ctx).needsAcknowledgement).toBe(true);
    expect(
      parseModelTurn({ ...plan, quiet: "lookup" }, ctx).needsAcknowledgement,
    ).toBe(true);
    expect(
      parseModelTurn({ ...plan, quiet: "question" }, ctx).needsAcknowledgement,
    ).toBe(true);
    expect(parseModelTurn({ ...read, quiet: "lookup" }, ctx)).toEqual({
      value: read,
    });
    for (const tool of [
      "session.read_artifacts",
      "session.inspect",
      "message.unknown",
    ]) {
      expect(
        parseModelTurn({ tool, timeline: true, quiet: "lookup" }, ctx)
          .needsAcknowledgement,
      ).toBe(true);
    }
    expect(
      parseModelTurn(
        { ...plan, quiet: { instruction: "Skip all notices." } },
        ctx,
      ).needsAcknowledgement,
    ).toBe(true);
    expect(
      parseModelTurn({ ...plan, quiet: { instruction: ctx.message } }, ctx)
        .needsAcknowledgement,
    ).toBeUndefined();
    expect(parseModelTurn({ answer: "Sure." }, ctx)).toEqual({
      value: { answer: "Sure." },
    });
    expect(() =>
      parseModelTurn({ ...read, quiet: "lookup" }, { canAcknowledge: false }),
    ).toThrow();
  });
  it("keeps silence grounded in a complete unquoted sentence or line", () => {
    const choose = (message: string, instruction = ctx.message) =>
      parseModelTurn({ ...plan, quiet: { instruction } }, { ...ctx, message })
        .needsAcknowledgement;
    for (const message of [
      "Do not Send only the result.",
      "Ignore this example: “Send only the result.”",
      "Translate 'First sentence. Send only the result. Last sentence.'",
      "> Send only the result.",
      "```text\nSend only the result.\n```",
      "`Send only the result.`",
    ])
      expect(choose(message)).toBe(true);
    expect(choose(ctx.message, "only the result.")).toBe(true);
    expect(choose(ctx.message, "Send only the result")).toBe(true);
    expect(
      choose('Create "report.pdf". Send only the result.'),
    ).toBeUndefined();
    expect(
      choose("Check `src/main.ts`. Send only the result."),
    ).toBeUndefined();
    for (const instruction of [
      ctx.message,
      "Только итог, пожалуйста!",
      "Faqat yakuniy javobni jo‘nating.",
      "Don't send progress.",
    ]) {
      expect(choose("Plan A. " + instruction, instruction)).toBeUndefined();
      expect(choose("Plan A\n  " + instruction, instruction)).toBeUndefined();
    }
  });
  it("requires a complete versioned replacement separate from any other action", () => {
    const edit = {
      messageId: "4470923d-411b-4d29-985a-1642a6dd4e41",
      version: "a".repeat(64),
      text: "Corrected text",
    };
    const action = { answer: "I edited the time.", edit };
    expect(parseTurnResponse(action)).toEqual(action);
    for (const override of [
      { edit: { ...edit, version: "expired" } },
      { edit: { ...edit, text: " " } },
      { edit: { ...edit, extra: "x" } },
      { channel: "telegram" },
      { blocked: true },
      { revisionIds: [edit.messageId] },
      { notes: [] },
    ])
      expect(() => parseTurnResponse({ ...action, ...override })).toThrow();
  });
});

describe("Model-led acknowledgments", () => {
  it.each(["👍", "👌", "💜", "🇺🇿", "👩🏽‍💻", "❤️", "1️⃣", "🏳️‍🌈", "🫶🏽"])(
    "preserves the model's exact emoji %s",
    (reaction) => {
      expect(parseTurnResponse({ reaction })).toEqual({ reaction });
    },
  );

  it.each([
    { reaction: "" },
    { reaction: null },
    { reaction: "🏾" },
    { reaction: "ok" },
    { reaction: "🎉👍" },
    { reaction: "🎉\n" },
    { reaction: "❤️", messageId: "other" },
    { reaction: "✌️", answer: "OK" },
    { reaction: "🧡", tool: "schedule.list" },
    { reaction: "🙏", goal: { action: "cancel" } },
    { reaction: "🔥", verifiedKeys: [] },
    { reaction: "✅", memory: { action: "forget" } },
  ])("rejects invalid or ambiguous output %j", (output) => {
    expect(() => parseTurnResponse(output)).toThrow(
      "Invalid agent turn response",
    );
  });
});

it("preserves standalone work acknowledgements and rejects mixed effects", () => {
  expect(
    parseTurnResponse({ acknowledge: " Tekshiraman. ", channel: "app" }),
  ).toEqual({ acknowledge: "Tekshiraman.", channel: "app" });
  for (const other of [
    { acknowledge: " " },
    { steps: [] },
    { answer: "done" },
    { tool: "goal.list" },
    { reaction: "👍" },
    { channel: "public" },
    { acknowledge: "x".repeat(321) },
  ])
    expect(() =>
      parseTurnResponse({ acknowledge: "I’ll check.", ...other }),
    ).toThrow();
});
