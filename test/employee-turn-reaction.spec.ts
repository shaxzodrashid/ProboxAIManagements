import { twoFileBrief } from "./employee-delivery-fixtures";
import { randomUUID } from "node:crypto";
import { fingerprint } from "../src/employees/employee-contract";
import {
  parseModelTurn,
  parseTurnResponse,
} from "../src/employees/employee-turn-contract";
import { reactionContext } from "../src/employees/employee-conversation";
import { appOnly } from "../src/employees/employee-channel-contract";
import {
  requestedDrafts,
  requestedFiles,
  requestedTasks,
} from "../src/employees/employee-deliverable-request";
import {
  explicitFileRequest,
  mergeOutcomes,
  savedDraftReceipt,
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
  it("limits deliverable commitments to bounded lists of known outcomes on acceptance or a plan", () => {
    for (const action of [{ acknowledge: "I’ll prepare it." }, plan]) {
      expect(
        parseTurnResponse({ ...action, outcomes: ["pdf", "task"] }),
      ).toMatchObject({ outcomes: ["pdf", "task"] });
      for (const outcomes of [
        [],
        Array(9).fill("task"),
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
              types.map((mime, i) => ({
                mime,
                messageId: "reply",
                libraryRevisionId: "v" + i,
                sha256: "digest" + i,
              })),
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
  it("keeps the delivery count through channel restrictions, names, quantities and separate instructions", () => {
    const pdf = { mime: "application/pdf" };
    expect(
      requestedFiles(
        "Acknowledge first.\nAttach two separate reports as PDFs here, not on Telegram.",
      ),
    ).toEqual([pdf, pdf]);
    expect(requestedFiles("Please export Input.pdf as Result.csv.")).toEqual([
      { mime: "text/csv", name: "Result.csv" },
    ]);
    expect(requestedFiles("Attach Summary.pdf from Data.csv.")).toEqual([
      { ...pdf, name: "Summary.pdf" },
    ]);
    expect(
      requestedFiles("Please send a PDF. Don't send it to Telegram."),
    ).toEqual([pdf]);
    expect(
      requestedFiles(
        "Сначала подтвердите получение. Пришлите два отчёта в PDF, не в Telegram.",
      ),
    ).toEqual([pdf, pdf]);
    expect(requestedFiles("Ikkita PDF yuboring, Telegramga emas.")).toEqual([
      pdf,
      pdf,
    ]);
    for (const text of [
      "Please send instructions for attaching a PDF.",
      "How do I prepare the PDF?",
      "Please summarize Report.pdf.",
      "Tell me how to send the PDF.",
      "Create a PDF but don't attach it.",
    ])
      expect(requestedFiles(text)).toEqual([]);
    for (const text of [
      "Please open two board tasks.",
      "Create two tasks on the project board.",
      "Создай две задачи на доске.",
      "Doskaga ikkita vazifa qo‘shing.",
    ])
      expect(requestedTasks(text)).toEqual(["task", "task"]);
    for (const text of [
      "Explain how to create a board task.",
      "Please do not create a board task.",
      "List the board tasks.",
      "Create a report on the board tasks.",
    ])
      expect(requestedTasks(text)).toEqual([]);
  });
  it("keeps named outputs through separate content instructions and polite questions", () => {
    expect(requestedFiles(twoFileBrief)).toEqual([
      { name: "Brief.txt", mime: "text/plain" },
      { name: "Totals.csv", mime: "text/csv" },
    ]);
    const pdf = { mime: "application/pdf" };
    const index = { ...pdf, name: "Index.pdf" };
    expect(requestedFiles("Attach `Index.pdf` and another PDF.")).toEqual([
      index,
      pdf,
    ]);
    expect(requestedFiles("Please send Index.pdf plus two more PDFs.")).toEqual(
      [index, pdf, pdf],
    );
    expect(
      requestedFiles("Attach two PDFs, Index.pdf and another PDF."),
    ).toEqual([index, pdf]);
    expect(requestedFiles("Не могли бы вы прислать два PDF?")).toEqual([
      pdf,
      pdf,
    ]);
    expect(requestedFiles("Ikkita PDF fayl yubora olasizmi?")).toEqual([
      pdf,
      pdf,
    ]);
    expect(
      requestedDrafts("Attach a CSV and save a private Space draft."),
    ).toEqual(["draft"]);
    expect(requestedDrafts("Пришли CSV и сохрани два черновика.")).toEqual([
      "draft",
      "draft",
    ]);
    for (const text of [
      "Explain how to attach A.pdf and save a draft.",
      "Prepare instructions to attach A.pdf and save a draft.",
      "Attach instructions.txt containing “and save a draft”.",
      "Attach a CSV and do not save a new Space draft.",
    ])
      expect(requestedDrafts(text)).toEqual([]);
    for (const text of [
      "Do not attach `Index.pdf`.",
      "Please write instructions for sending Index.pdf.",
      "Не могли бы вы объяснить, как прислать два PDF?",
      "Ikkita PDF fayl yubormang.",
      "Send the phrase `attach two PDFs`.",
      "Attach A.pdf. Do not send it after all.",
    ])
      expect(requestedFiles(text)).toEqual([]);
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
    for (const tool of ["session.read_artifacts", "session.inspect"]) {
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
  it("merges repeated commitments without counting the same promise twice", () => {
    expect(
      mergeOutcomes(
        ["pdf", "pdf"],
        ["pdf", "document"],
        ["pdf", "pdf", "document"],
      ),
    ).toEqual(["pdf", "pdf", "document"]);
    expect(
      parseTurnResponse({
        acknowledge: "Both files.",
        outcomes: ["pdf", "pdf"],
      }),
    ).toMatchObject({ outcomes: ["pdf", "pdf"] });
    expect(
      requestedFiles(
        'Please attach two PDFs named "Summary.pdf" and "Index.pdf".',
      ),
    ).toEqual([
      { name: "Summary.pdf", mime: "application/pdf" },
      { name: "Index.pdf", mime: "application/pdf" },
    ]);
  });
  it("counts requested private articles independently of files or tasks", () => {
    expect(
      requestedDrafts(
        "Save a new private Space draft titled Juniper. No other deliverables.",
      ),
    ).toEqual(["draft"]);
    for (const text of [
      "Please create two separate private Space articles.",
      "Could you save two drafts in my Space?",
      "Создайте два новых черновика.",
      "Iltimos, Spacega ikkita yangi qoralama saqlang.",
    ])
      expect(requestedDrafts(text)).toEqual(["draft", "draft"]);
    for (const text of [
      "Draft a reply here.",
      "Write a draft reply in the chat.",
      "Save a link about a draft.",
      "Save an example about a draft.",
      "How can I save two Space drafts?",
      "Не создавай черновик.",
      "Spacega qoralama saqlamang.",
    ])
      expect(requestedDrafts(text)).toEqual([]);
  });

  it("binds the private Space receipt to the article ID, body and saved revision", () => {
    const title = "Juniper";
    const result = "Book club on Monday at 19:00.";
    const artifactId = randomUUID();
    const version = fingerprint([title, result]);
    const draft = {
      kind: "draft",
      state: "done",
      title,
      result,
      artifactId,
      sourceRefs: [{ type: "draft", id: artifactId, version }],
      digest: fingerprint(["draft", title, result]),
    } as const;
    const saved = { ...draft, sourceRefs: [...draft.sourceRefs] };
    expect(savedDraftReceipt(saved)).toEqual({
      destination: "owner_private_space",
      articleId: artifactId,
    });
    for (const mismatch of [
      { artifactId: randomUUID() },
      { result: result.replace("19:00", "20:30") },
      { title: "Maple" },
      { sourceRefs: [] },
      { sourceRefs: [{ ...draft.sourceRefs[0], type: "task" }] },
      { sourceRefs: [{ ...draft.sourceRefs[0], version: "prior" }] },
      { digest: null },
    ])
      expect(savedDraftReceipt({ ...saved, ...mismatch })).toBeUndefined();
  });

  it.each([
    "Only in the app.",
    "Only in this thread, thanks.",
    "In this chat only.",
    "Keep everything in this conversation.",
    "Don’t forward it outside this thread.",
    "Только сюда.",
    "Отправьте только в этот чат.",
    "Faqat shu yerga yuboring.",
    "Faqat shu chatga.",
    "Keep this in the app.",
    twoFileBrief,
    "Please deliver it to my ProboxAI inbox.",
    "Пришлите ответ сюда, в приложение.",
    "Natijani shu yerda, ilovada yuboring.",
    "Don't send this to Telegram.",
    "Только здесь, пожалуйста.",
    "Не отправляй в Telegram.",
    "Faqat ilovada.",
    "Telegramga yubormang.",
  ])("narrows the audience for %s", (text) => expect(appOnly(text)).toBe(true));
  it.each([
    "Send it to Telegram.",
    "Send it here in the app and also to Telegram.",
    "Tell me how to change my profile in the app.",
    "Review my proposal.",
    "Tell me what happened.",
  ])(
    "leaves ordinary requests to the configured channel policy for %s",
    (text) => expect(appOnly(text)).toBe(false),
  );
  it("never treats a quoted example, negated silence or unrelated sentence as a quiet-work preference", () => {
    for (const message of [
      "Check the file.",
      "Do not work silently.",
      "Never send only the result.",
      "Use plain language.",
      "Не молчи.",
      "Send only the result if you can.",
    ]) {
      expect(
        parseModelTurn(
          { ...plan, quiet: { instruction: message } },
          { ...ctx, message },
        ).needsAcknowledgement,
      ).toBe(true);
    }
    expect(
      parseModelTurn(
        { ...plan, quiet: { instruction: ctx.message } },
        {
          ...ctx,
          mandate: ctx.message,
          message: "Acknowledge first. Prepare a report.",
        },
      ).needsAcknowledgement,
    ).toBe(true);
  });
  it("never discards an assignment or a question about an emoji", () => {
    const owner = {
      canAcknowledge: true,
      allowReaction: true,
      event: { kind: "owner" },
    };
    for (const message of [
      "What does this emoji mean?",
      "Why did she react like that?",
      "Что означает эта реакция?",
      "Bu emodzi nimani anglatadi?",
      "Thanks! Check the file.",
    ])
      expect(
        parseModelTurn({ reaction: "👍" }, { ...owner, message })
          .methodCorrection,
      ).toBeTruthy();
    for (const message of [
      "Can you react to this message with 👍?",
      "Поставь реакцию 👍 на это сообщение?",
      "Faqat reaksiya qo‘ying?",
    ])
      expect(
        parseModelTurn({ reaction: "👍" }, { ...owner, message })
          .methodCorrection,
      ).toBeUndefined();
    for (const message of [
      "Pay the rental invoice. No reply needed.",
      "FYI. Book the venue. No response needed.",
      "Купи билеты. Не отвечайте.",
      "Hisobni to‘lang. Javob kerak emas.",
    ])
      expect(
        parseModelTurn({ silent: true }, { ...owner, message })
          .methodCorrection,
      ).toBeTruthy();
    const fyi = {
      ...owner,
      message: "FYI. The rehearsal is over. No reply or reaction needed.",
    };
    expect(
      parseModelTurn({ silent: true }, fyi).methodCorrection,
    ).toBeUndefined();
    expect(
      parseModelTurn({ tool: "file.search", q: "FYI" }, fyi).methodCorrection,
    ).toContain("silent");
    expect(
      parseModelTurn({ silent: true }, { ...fyi, attachments: [{}] })
        .methodCorrection,
    ).toBeTruthy();
    expect(
      parseModelTurn(
        { silent: true },
        { ...fyi, event: { kind: "owner", replyToId: "quote" } },
      ).methodCorrection,
    ).toBeTruthy();
  });
  it("only accepts stable sequence cursors for earlier message pages", () => {
    expect(
      parseTurnResponse({ tool: "message.history", beforeSequence: 50 }),
    ).toMatchObject({ beforeSequence: 50 });
    for (const extra of [
      { beforeSequence: -1 },
      { beforeSequence: 3.5 },
      { beforeSequence: 2 ** 31 },
      { employeeId: "someone" },
      { offset: 2 },
    ])
      expect(() =>
        parseTurnResponse({ tool: "message.history", ...extra }),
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
  it("accepts corrections as new replies and rejects legacy edits and forged owner feedback", () => {
    const edit = {
      messageId: "4470923d-411b-4d29-985a-1642a6dd4e41",
      version: "a".repeat(64),
      text: "Corrected text",
    };
    const answer = "Correction: the meeting starts at ten.";
    expect(parseTurnResponse({ answer })).toEqual({ answer });
    for (const action of [
      { answer, edit },
      { tool: "message.edit", ...edit },
      { tool: "message.react", messageId: edit.messageId, emoji: "👍" },
      { tool: "message.read", messageId: edit.messageId, edit },
      { tool: "message.search", q: "meeting", ownerReaction: "👍" },
      { answer, ownerReaction: "👍" },
      { reaction: "👍", ownerReaction: "👍" },
      { ...plan, ownerReaction: "👍" },
    ])
      expect(() => parseTurnResponse(action)).toThrow();
  });
});

it("attributes an emoji only to the other participant and limits human feedback to private context", () => {
  const reply = { role: "employee", reaction: null, ownerReaction: "👩🏽‍💻" };
  expect(reactionContext(reply, true)).toEqual({ ownerReaction: "👩🏽‍💻" });
  expect(reactionContext(reply, false)).toEqual({});
  expect(reactionContext({ ...reply, ownerReaction: null }, true)).toEqual({});
  expect(reactionContext({ ...reply, role: "decision" }, true)).toEqual({});
  expect(reactionContext({ ...reply, ownerReaction: "approve" }, true)).toEqual(
    {},
  );
  expect(
    reactionContext({ ...reply, role: "owner", reaction: "✅" }, true),
  ).toEqual({ employeeReaction: "✅" });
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
