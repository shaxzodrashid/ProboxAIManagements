import { randomUUID } from "node:crypto";
import { ProjectEmployee } from "@prisma/client";
import {
  browserTarget,
  admittedBrowserPage,
} from "../src/employees/employee-browser";
import { validatePlan } from "../src/employees/employee-contract";
import {
  chatGreeting,
  understood,
} from "../src/employees/employee-conversation";
import {
  activityText,
  messageMode,
  nextRetry,
  progressText,
} from "../src/employees/employee-chat";
import { validEmbedding, searchMode } from "../src/employees/employee-encoder";
import {
  lexicalKey,
  termsOf,
  featureAlias,
} from "../src/employees/employee-terms";
import {
  checkedDecision,
  parseDecision,
  readDecisions,
  decisionsRequest,
  type RoutingInput,
} from "../src/employees/employee-routing";
import { lookup } from "../src/employees/employee-search";

describe("Employee chat, retrieval and tool contracts", () => {
  it("supports exact read-only task questions without commands or arbitrary query fields", () => {
    const lookup = {
      action: "lookup",
      target: "none",
      deliverables: [],
      language: "ru",
      confidence: 0.95,
      taskCheck: "my_today",
    };
    expect(parseDecision(lookup)).toEqual(lookup);
    for (const input of [
      { action: "assign" },
      { query: "different topic" },
      { stepKey: "a" },
      { taskCheck: "delete" },
    ])
      expect(() => parseDecision({ ...lookup, ...input })).toThrow();
    const step = {
      key: "board",
      title: "Deadlines",
      instruction: "List overdue tasks",
      kind: "task_check",
      dependencies: [],
      target: { filter: "my_overdue" },
    };
    expect(validatePlan({ steps: [step] })).toMatchObject({ steps: [step] });
    expect(() =>
      validatePlan({
        steps: [{ ...step, target: { ...step.target, owner: "someone else" } }],
      }),
    ).toThrow();
  });
  it("distinguishes a future retry from routine Session checks", () => {
    const now = new Date(1);
    const dueAt = new Date(2000);
    for (const result of [
      "MODEL_RATE_LIMITED",
      "DEPENDENCY_UNAVAILABLE",
      "EMPLOYEE_EXECUTOR_UNAVAILABLE",
    ]) {
      expect(nextRetry({ result, dueAt }, now)).toBe(dueAt);
      expect(nextRetry({ result, dueAt }, dueAt)).toBeNull();
    }
    for (const result of [
      null,
      "VERIFY_SESSION_CHECKPOINT",
      "SAVING_SESSION_OUTPUT",
      "an old response",
    ])
      expect(nextRetry({ result, dueAt }, now)).toBeNull();
  });
  it("describes the actual outcome and never calls a pending export a failure", () => {
    const status = (reason: string) =>
      progressText(
        {
          total: 1,
          items: [
            {
              id: "run",
              revision: 1,
              updatedAt: new Date(0),
              status: reason === "SAVING_SESSION_OUTPUT" ? "queued" : "blocked",
              brief: "Export the latest draft",
              completed: 1,
              steps: 2,
              review: 0,
              question: false,
              step: "session",
              retryAt: null,
              reason,
            },
          ],
        },
        "en",
        "UTC",
      );
    expect(status("SAVING_SESSION_OUTPUT")).toContain("file is being saved");
    expect(status("SAVING_SESSION_OUTPUT")).not.toMatch(/blocked|retry/i);
    expect(status("MODEL_REFUSED")).toContain("model declined");
    expect(status("MODEL_JSON_INVALID")).toContain("usable result");
    expect(status("OTHER_INTERNAL_CODE")).not.toContain("OTHER_INTERNAL_CODE");
  });
  it("respects the owner's language, avoids echoing the brief, and distinguishes private downloads", () => {
    const text = "Mening vazifalarimni tekshiring";
    expect(understood(text, "uz", false, text)).not.toContain(text);
    expect(understood(text, "uz", false, "Vazifalaringizni tekshiraman.")).toBe(
      "Vazifalaringizni tekshiraman.",
    );
    expect(
      understood(text, "uz", false, "Read https://external.example"),
    ).not.toContain("https");
    const recap = activityText(
      { total: 0, items: [], paused: true },
      [
        {
          kind: "download",
          at: new Date("2026-12-21T00:00:00Z"),
          brief: "Plan",
        },
      ],
      "en",
      "UTC",
      true,
    );
    expect(recap).toContain("private download");
    expect(recap).toContain("paused");
    expect(recap).not.toMatch(/Project Files|free for/);
  });
  it.each([
    ["Hi Dotcom! 👋", "Hi! 👋"],
    ["Привет, **Dotcom**! Чем помочь?", "Привет! Чем помочь?"],
    ["Salom, DOTCOM!", "Salom!"],
    ["Hi! I’m Dotcom.", "Hi! I’m Dotcom."],
    ["Hello Dotcomers!", "Hello Dotcomers!"],
    ["Hi Dotcom team!", "Hi Dotcom team!"],
    ["Hello Alice! Dotcom here.", "Hello Alice! Dotcom here."],
  ])(
    "avoids misaddressing a greeting without changing other uses of an employee name in %s",
    (raw, expected) => {
      expect(chatGreeting(raw, "Dotcom")).toBe(expected);
    },
  );
  it.each([
    "What if I cancel the launch?",
    "Bu nimani anglatadi?",
    "Что означает этот термин?",
    "Can you create a new campaign poster?",
    "Could you whip up a poster?",
    "Can you use Uzbek for the headline?",
    "A little punchier, please.",
    "Кстати, заголовок на узбекском сделай",
    "Poster tayyorlab bera olasizmi?",
    "How is that poster coming along?",
    "Hozir nima qilyapsiz?",
    "Какой статус?",
    "What have you been doing lately ?",
    "Soo, do you want one ?",
  ])(
    "sends natural language to the semantic router regardless of form: %s",
    (text) => {
      expect(messageMode({ requestId: randomUUID(), text }, "owner").mode).toBe(
        "route",
      );
    },
  );
  it("keeps explicit commands, work, chat, schedules and revisions deterministic", () => {
    const q = { requestId: randomUUID(), text: "/status" };
    expect(messageMode(q, "owner").mode).toBe("status");
    expect(messageMode({ ...q, reviseRunId: randomUUID() }, "owner").mode).toBe(
      "work",
    );
    expect(messageMode(q, "schedule").mode).toBe("work");
    expect(messageMode({ ...q, mode: "work" }, "owner").mode).toBe("work");
    expect(
      messageMode({ ...q, text: "Go ahead", mode: "chat" }, "owner").mode,
    ).toBe("chat");
    expect(() =>
      messageMode({ ...q, mode: "work", focusRunId: randomUUID() }, "owner"),
    ).toThrow();
  });
  it.each([
    [
      "en",
      "Dec 14",
      "I saved a file in Project Files",
      "free for a new assignment",
    ],
    ["ru", "14 дек", "сохранил файл в проекте", "готов к новому заданию"],
    [
      "uz",
      "14",
      "loyiha fayllariga fayl saqladim",
      "yangi topshiriq olishga tayyorman",
    ],
  ] as const)(
    "reports local dates and availability for a %s recap",
    (language, date, delivery, availability) => {
      const recap = activityText(
        { total: 0, items: [] },
        [
          {
            kind: "file",
            at: new Date("2026-12-13T20:05Z"),
            brief: "Poster [test](hidden)",
          },
        ],
        language,
        "Asia/Tashkent",
        true,
      );
      expect(recap).toContain(date);
      expect(recap).toContain(delivery);
      expect(recap).toContain(availability);
      expect(recap).toContain("Poster \\[test\\]");
    },
  );
  const input: RoutingInput = {
    step: "route",
    employeeName: "Orbit",
    message: "Change that",
    language: "en",
    focus: "A1",
    history: [],
    moreAssignments: false,
    assignments: [
      {
        target: "A1",
        status: "running",
        brief: "Poster",
        steps: [{ key: "a", kind: "session", state: "working" }],
      },
      { target: "A2", status: "waiting", brief: "Report", steps: [] },
    ],
  };
  const edit = {
    action: "revise",
    target: "A1",
    confidence: 0.96,
    language: "en",
    deliverables: [],
  };
  it("keeps an explicit clarification inert even when the model adds a question, choices or action fields", () => {
    const decision = parseDecision({
      ...edit,
      action: "clarify",
      language: "uz",
      question: "Which video?",
      options: [{ label: "Guess" }],
      reply: "Already done!",
      upload: "U1",
      resolvesChange: true,
      deliverables: ["video"],
    });
    expect(decision).toEqual({
      action: "clarify",
      target: "none",
      confidence: 0.96,
      language: "uz",
      deliverables: [],
    });
    expect(checkedDecision(input, decision)).toEqual(decision);
    expect(() =>
      parseDecision({ ...edit, question: "Which video?" }),
    ).toThrow();
  });
  it.each([
    { target: "none" },
    { target: "A2" },
    { target: randomUUID() },
    { action: "cancel", confidence: 0.91 },
    { action: "answer" },
    { stepKey: "unrelated" },
    { confidence: 0.67 },
    { action: "assign" },
  ])("cannot mutate work on an unsafe target %j", (change) => {
    expect(
      checkedDecision(input, parseDecision({ ...edit, ...change })).action,
    ).toEqual("clarify");
  });
  it.each([
    { action: "approve" },
    { action: "__proto__" },
    { stepKey: 42 },
    { confidence: NaN },
    { confidence: 1.1 },
    { deliverables: ["send"] },
    { tools: ["run"] },
  ])("rejects non-contract output %j", (change) => {
    expect(() => parseDecision({ ...edit, ...change })).toThrow();
  });
  it("binds optional Decisions answers by name and preserves the weaker target confidence", () => {
    const request = decisionsRequest(input);
    const answers = request.questions.map((q) =>
      q.type === "choice"
        ? {
            type: q.type,
            name: q.name,
            choice:
              q.name === "action"
                ? "revise"
                : q.name === "target"
                  ? "A1"
                  : "en",
            confidence: q.name === "target" ? 0.6 : 0.98,
          }
        : { type: q.type, name: q.name, probability: 0.02 },
    );
    const decision = readDecisions(input, { answers: answers.reverse() });
    expect(decision).toMatchObject({ target: "A1", confidence: 0.6 });
    expect(checkedDecision(input, decision).action).toBe("clarify");
    expect(() => readDecisions(input, { answers: answers.slice(1) })).toThrow();
    expect(() =>
      readDecisions(input, { answers: answers.concat(answers) }),
    ).toThrow();
  });
  it("uses a named exact task scope only on a confident lookup in the optional classifier", () => {
    const read = (choice: string, confidence: number, action = "lookup") =>
      readDecisions(input, {
        answers: decisionsRequest(input).questions.map((q) =>
          q.type === "choice"
            ? {
                type: q.type,
                name: q.name,
                choice:
                  q.name === "action"
                    ? action
                    : q.name === "taskCheck"
                      ? choice
                      : q.name === "target"
                        ? "none"
                        : "uz",
                confidence: q.name === "taskCheck" ? confidence : 0.99,
              }
            : { type: q.type, name: q.name, probability: 0.01 },
        ),
      });
    expect(read("my_today", 0.93)).toMatchObject({
      action: "lookup",
      taskCheck: "my_today",
      language: "uz",
    });
    expect(read("my_today", 0.71)).not.toHaveProperty("taskCheck");
    expect(read("my_today", 1, "chat")).not.toHaveProperty("taskCheck");
    expect(read("none", 1)).not.toHaveProperty("taskCheck");
    expect(() => read("invalid", 1)).toThrow();
  });
  it("preserves Uzbek suffixes, normalizes Unicode and recognizes a precise feature alias", () => {
    expect(termsOf("O‘quvchi O'quvchi oʻquvchi O’quvchi gʼalaba")).toEqual([
      "o'quvchi",
      "g'alaba",
    ]);
    expect(lexicalKey(" ＦＯＯ  БАР ")).toBe("foo бар");
    expect(featureAlias("Give guidance while an agent runs?")).toBe(
      "live steering",
    );
  });
  it("constrains links to their explicit project, source and Session", () => {
    const projectId = randomUUID(),
      session = randomUUID(),
      turn = randomUUID();
    const e = { projectId } as ProjectEmployee;
    const q =
      "/projects/" +
      projectId +
      "/sessions?sessionId=" +
      session +
      "&turn=" +
      turn;
    expect(lookup({ q }, e)).toMatchObject({
      exact: true,
      sessionId: session,
      id: turn,
      types: new Set(["turn"]),
    });
    expect(lookup({ q, sessionId: randomUUID() }, e).invalid).toBe(true);
    expect(lookup({ q, type: "article" }, e).invalid).toBe(true);
    expect(
      lookup({ q }, { projectId: randomUUID() } as ProjectEmployee).invalid,
    ).toBe(true);
  });
  it("rejects a wrong dimension, a different norm and a non-finite embedding", () => {
    const unit = [1, ...Array(767).fill(0)];
    expect(validEmbedding(unit)).toBe(true);
    expect(validEmbedding(unit.slice(1))).toBe(false);
    expect(validEmbedding(unit.map(() => 0))).toBe(false);
    expect(validEmbedding([NaN, ...unit.slice(1)])).toBe(false);
  });
  it("admits only operator-selected projects, exact owner URLs and read-only browser actions", () => {
    const prior = process.env;
    const p = randomUUID();
    process.env = {
      ...prior,
      PROBOXAI_SEARCH_PROJECTS: p,
      PROBOXAI_SEARCH_MODE: "canary",
      PROBOXAI_EMPLOYEE_BROWSER_HOSTS: "example.com",
      PROBOXAI_EMPLOYEE_BROWSER_PYTHON: process.execPath,
    };
    try {
      expect(searchMode(p)).toBe("canary");
      expect(searchMode(randomUUID())).toBe("lexical");
      const target = {
        url: "https://example.com/guide",
        actions: [{ kind: "find", text: "Pricing" }],
      };
      expect(
        admittedBrowserPage(browserTarget(target), "Read " + target.url),
      ).toBeTruthy();
      expect(() =>
        admittedBrowserPage(
          browserTarget(target),
          "Read https://example.com/guide2",
        ),
      ).toThrow();
      expect(() =>
        admittedBrowserPage(
          browserTarget({ url: "https://elsewhere.example/" }),
          "https://elsewhere.example/",
        ),
      ).toThrow();
      for (const url of [
        "file:///guide",
        "http://example.com/",
        "https://127.0.0.1/",
        "https://localhost/",
        "https://user@example.com/",
        "https://example.com/?q=private",
      ])
        expect(() => browserTarget({ url })).toThrow();
      const step = {
        key: "read",
        kind: "browser",
        title: "Read guide",
        instruction: "Check pricing",
        dependencies: [],
        target,
      };
      expect(validatePlan({ steps: [step] })).toEqual({ steps: [step] });
      expect(() =>
        validatePlan({
          steps: [
            {
              ...step,
              target: { ...target, actions: [{ kind: "submit", text: "OK" }] },
            },
          ],
        }),
      ).toThrow();
    } finally {
      process.env = prior;
    }
  });
});
