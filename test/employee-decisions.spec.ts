import {
  EmployeeModel,
  EmployeeModelError,
} from "../src/employees/employee-model";
import {
  EmployeeModelCatalog,
  type DecisionProvider,
} from "../src/employees/employee-model-catalog";
import {
  decisionAnswers,
  decisionRequest,
  type DecisionAnswer,
  type DecisionBatch,
} from "../src/employees/employee-decisions";
import {
  classifyWithFallback,
  decisionMetrics,
  decisionOrder,
  decisionPolicy,
  type DecisionJob,
} from "../src/employees/employee-decision-runtime";
import {
  conflictingFollowup,
  followupBatch,
  followupMatch,
  taskComparison,
  type Followup,
} from "../src/employees/employee-turn-decisions";
import {
  routingBatch,
  type RoutingInput,
} from "../src/employees/employee-routing";
import { digest, type FilePart } from "../src/employees/employee-attachments";
import { decisionInput } from "../src/employees/employee-decision-input";
import type { Tx } from "../src/employees/employee-access";
import type { ProjectEmployee } from "@prisma/client";
import type { InboxItem } from "../src/employees/employee-conversation";

const model = new EmployeeModel();
const env = process.env;
const openai = "https://api.openai.com/v1/decisions";
const google = "https://generativelanguage.googleapis.com/v1beta/decisions";
const signal = new AbortController().signal;
const questions = [
  {
    label: "Q1",
    text: "Which city?",
    runId: "private-id",
    revision: 1,
    stepKey: "city",
    fence: 1,
  },
  {
    label: "Q2",
    text: "Which month?",
    runId: "another-id",
    revision: 2,
    stepKey: "month",
    fence: 4,
  },
];
const batch = followupBatch("Tashkent", questions);
const choice = (
  name: string,
  value: string,
  confidence = 0.99,
): DecisionAnswer => ({ name, type: "choice", choice: value, confidence });
const answers = [choice("target", "Q1"), choice("intent", "answer")];
const googleAnswers = {
  intent: { type: "choice", choice: "answer", confidence: 0.99 },
  target: { type: "choice", choice: "Q1", confidence: 0.98 },
};
const file = (mime: FilePart["mime"]): FilePart => ({
  mime,
  data: "YWJj",
  name: "not-a-prompt",
});
const policy = { preferred: "deepmind" as const, fallback: true };
function job(
  input: DecisionBatch = batch,
  preferred: DecisionProvider = "deepmind",
): DecisionJob {
  return {
    batch: input,
    variant: "live",
    preferred,
    key: { workId: "one", phase: "followup", evidenceHash: "hash" },
    providers: decisionOrder(
      { ...policy, preferred },
      ["openai", "deepmind"],
      input,
    ),
  };
}

beforeEach(() => {
  process.env = {
    OPENAI_API_KEY: "synthetic-openai",
    GEMINI_API_KEY: "synthetic-google",
  };
  jest.spyOn(global, "fetch").mockRejectedValue(new Error("No external calls"));
});
afterEach(() => {
  process.env = env;
  jest.restoreAllMocks();
});

it("keeps enrollment separate from planner selection, old flags and gateway routes", () => {
  const settings = { decisionProvider: null, decisionFallback: true };
  expect(decisionPolicy(settings, "openai", true)).toBeUndefined();
  process.env.PROBOXAI_EMPLOYEE_OPENAI_DECISIONS = "on";
  expect(decisionPolicy(settings, "openai", true)).toEqual({
    preferred: "openai",
    fallback: false,
    legacyOnly: true,
  });
  expect(decisionPolicy(settings, "deepmind", true)).toBeUndefined();
  expect(decisionPolicy(settings, "openai")).toBeUndefined();
  expect(
    decisionPolicy({ ...settings, decisionProvider: "off" }, "openai", true),
  ).toBeUndefined();
  process.env.PROBOXAI_EMPLOYEE_DECISIONS_PROVIDER = "deepmind";
  expect(decisionPolicy(settings, "anthropic")).toEqual(policy);
  expect(decisionPolicy(settings, "gateway")).toBeUndefined();
  expect(
    decisionPolicy(
      { decisionProvider: "openai", decisionFallback: false },
      "deepmind",
    ),
  ).toEqual({ preferred: "openai", fallback: false });
  expect(decisionOrder(policy, ["openai"], batch)).toEqual(["openai"]);
  expect(
    decisionOrder({ ...policy, fallback: false }, ["openai"], batch),
  ).toEqual([]);
});

it("honors a retired Gemini scorer and never lists a scorer as a planner", async () => {
  const model = {
    providerId: "deepmind",
    id: "gemini-generation",
    isActive: true,
    isAvailable: true,
    displayName: "Gemini",
    maxOutputTokens: 4096,
    sunsetAt: null,
  };
  const scorer = { ...model, id: "gemini-decision-2" };
  const load = async (...rows: object[]) =>
    EmployeeModelCatalog.load({
      managedModel: { findMany: jest.fn().mockResolvedValue(rows) },
    } as unknown as Tx);
  expect((await load(model)).decisionProviders()).toEqual(["deepmind"]);
  for (const retired of [
    { isActive: false },
    { isAvailable: false },
    { sunsetAt: new Date(0) },
  ]) {
    const catalog = await load(model, { ...scorer, ...retired });
    expect(catalog.decisionProviders()).toEqual([]);
    expect(catalog.models.map((m) => m.model)).toEqual([model.id]);
  }
  process.env.PROBOXAI_EMPLOYEE_OPENAI_DECISIONS = "on";
  expect((await load(scorer)).runtime(null)).toMatchObject({
    planner: false,
    models: [],
    decisionProviders: ["deepmind"],
    defaultDecisionProvider: "legacy",
  });
  process.env.PROBOXAI_EMPLOYEE_MODEL_URL = "https://example.org/worker";
  process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL = "existing";
  expect((await load(model, scorer)).runtime(null)).toMatchObject({
    defaultDecisionProvider: "off",
    decisionProviders: [],
  });
});

it("falls back once on a Google outage, preserving images, labels, credentials and accounting", async () => {
  const task = job({ ...batch, parts: [file("image/jpeg")] });
  const calls = jest
    .mocked(fetch)
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ answers, usage: { input_tokens: 54, output_tokens: 0 } }),
    );
  const reserve = jest.fn(async () => true);
  const result = await classifyWithFallback(model, task, signal, reserve);
  expect(result.result).toMatchObject({ inputTokens: 54, outputTokens: 0 });
  expect(followupMatch(result.result!.answers)).toBe("Q1");
  expect(calls.mock.calls.map(([url]) => url)).toEqual([google, openai]);
  expect(reserve).toHaveBeenCalledTimes(1);
  expect(reserve).toHaveBeenCalledWith("openai", expect.any(Number));
  const [first, second] = calls.mock.calls.map(([, init]) => init!);
  expect(first!.headers).toMatchObject({
    "x-goog-api-key": "synthetic-google",
  });
  expect(first!.redirect).toBe("error");
  expect(JSON.stringify(first)).not.toContain("synthetic-openai");
  expect(JSON.stringify(second)).not.toContain("synthetic-google");
  expect(second!.headers).toMatchObject({
    Authorization: "Bearer synthetic-openai",
  });
  const g = JSON.parse(String(first!.body)),
    o = JSON.parse(String(second!.body));
  expect(g.model).toBe("gemini-decision-2");
  expect(g.questions.target.criteria).toHaveProperty("Q1");
  expect(g.input[1]).toEqual({
    type: "image",
    mime_type: "image/jpeg",
    data: "YWJj",
  });
  expect(o.model).toBe("gpt-6-luna");
  expect(o.input[1].content[0].data).toEqual(JSON.parse(g.input[0].text));
  expect(o.input[1].content[1]).toEqual({
    type: "input_image",
    image_url: "data:image/jpeg;base64,YWJj",
  });
  expect(JSON.stringify([g, o])).not.toMatch(
    /private-id|another-id|not-a-prompt/,
  );
  const log = decisionMetrics(task, result, "Q1");
  expect(log.attempts).toMatchObject([
    { status: "MODEL_UNAVAILABLE", transport: "http_503" },
    { status: "ok", inputTokens: 54 },
  ]);
  expect(JSON.stringify(log)).not.toMatch(/Tashkent|Which city|YWJj|synthetic/);
});

it.each([
  "audio/mpeg",
  "audio/wav",
  "audio/ogg",
  "audio/flac",
  "video/mp4",
  "video/webm",
  "video/quicktime",
  "application/pdf",
] as const)(
  "sends the complete mixed request only to Gemini for %s, even on outage",
  async (mime) => {
    const mixed = { ...batch, parts: [file("image/jpeg"), file(mime)] };
    const task = job(mixed, "openai");
    expect(task.providers).toEqual(["deepmind"]);
    expect(job(mixed).providers).toEqual(["deepmind"]);
    expect(
      decisionOrder(
        { preferred: "openai", fallback: false },
        ["deepmind", "openai"],
        mixed,
      ),
    ).toEqual([]);
    expect(decisionRequest("openai", mixed)).toBeUndefined();
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(new Response(null, { status: 500 }));
    const fallback = jest.fn(async () => true);
    const result = await classifyWithFallback(model, task, signal, fallback);
    expect(result.result).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fallback).not.toHaveBeenCalled();
    const [url, init] = jest.mocked(fetch).mock.calls[0]!;
    expect(url).toBe(google);
    expect(JSON.parse(String(init?.body)).input[2]).toEqual({
      type: mime === "application/pdf" ? "document" : mime.split("/")[0],
      mime_type: mime,
      data: "YWJj",
    });
  },
);

it.each([
  "network",
  "timeout",
  "rate",
  "invalid",
  "auth",
  "missing",
  "size",
] as const)(
  "recovers once from %s in the opposite direction",
  async (failure) => {
    const mock = jest.mocked(fetch);
    if (failure === "network")
      mock.mockRejectedValueOnce(new Error("secret failure"));
    if (failure === "timeout")
      mock.mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"));
    if (failure === "rate")
      mock.mockResolvedValueOnce(new Response(null, { status: 429 }));
    if (failure === "auth")
      mock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    if (failure === "missing")
      mock.mockResolvedValueOnce(new Response(null, { status: 404 }));
    if (failure === "size")
      mock.mockResolvedValueOnce(new Response(null, { status: 413 }));
    if (failure === "invalid")
      mock.mockResolvedValueOnce(Response.json({ answers: [] }));
    mock.mockResolvedValueOnce(
      Response.json({
        answers: googleAnswers,
        usage: { total_input_tokens: 72, total_output_tokens: 0 },
      }),
    );
    const result = await classifyWithFallback(
      model,
      job(batch, "openai"),
      signal,
      async () => true,
    );
    expect(mock.mock.calls.map(([url]) => url)).toEqual([openai, google]);
    expect(result.result).toMatchObject({ inputTokens: 72, outputTokens: 0 });
    expect(result.attempts).toHaveLength(2);
  },
);

it("distinguishes a technical 400 from an unexplained rejection", async () => {
  const mock = jest.mocked(fetch);
  mock
    .mockResolvedValueOnce(
      Response.json(
        { error: { code: 400, status: "INVALID_ARGUMENT" } },
        { status: 400 },
      ),
    )
    .mockResolvedValueOnce(Response.json({ answers }))
    .mockResolvedValueOnce(
      Response.json(
        { error: { message: "request rejected" } },
        { status: 400 },
      ),
    );
  const recovered = await classifyWithFallback(
    model,
    job(),
    signal,
    async () => true,
  );
  expect(recovered.result?.answers).toHaveLength(2);
  const stopped = await classifyWithFallback(
    model,
    job(),
    signal,
    async () => true,
  );
  expect(stopped.error?.code).toBe("MODEL_REQUEST_REJECTED");
  expect(mock.mock.calls.map(([url]) => url)).toEqual([google, openai, google]);
});

it("never dispatches a late backup after revalidation consumed its window", async () => {
  const now = jest.spyOn(Date, "now").mockReturnValue(5000);
  const classify = jest
    .fn()
    .mockRejectedValue(new EmployeeModelError("MODEL_UNAVAILABLE", true));
  const result = await classifyWithFallback(
    { classify },
    { ...job(), variant: "shadow" },
    signal,
    async (_, deadline) => {
      expect(deadline).toBe(7000);
      now.mockReturnValue(deadline);
      return true;
    },
  );
  expect(result.attempts).toHaveLength(1);
  expect(classify).toHaveBeenCalledTimes(1);
});

it("uses a bounded chain and respects denied reservations, cancellation and low confidence", async () => {
  const mock = jest.mocked(fetch);
  const both = await classifyWithFallback(
    model,
    job(),
    signal,
    async () => true,
  );
  expect(both.attempts).toHaveLength(2);
  expect(both.error?.code).toBe("MODEL_UNAVAILABLE");
  const denied = await classifyWithFallback(
    model,
    job(),
    signal,
    async () => false,
  );
  expect(denied.attempts).toHaveLength(1);
  const stop = new AbortController();
  mock.mockImplementationOnce(async () => {
    stop.abort();
    throw new Error("cancelled");
  });
  await expect(
    classifyWithFallback(model, job(), stop.signal, async () => true),
  ).rejects.toMatchObject({ name: "AbortError" });
  mock.mockResolvedValueOnce(
    Response.json({
      answers: {
        ...googleAnswers,
        target: { ...googleAnswers.target, confidence: 0.5 },
      },
    }),
  );
  const uncertain = await classifyWithFallback(
    model,
    job(),
    signal,
    async () => true,
  );
  expect(followupMatch(uncertain.result!.answers)).toBeUndefined();
  expect(mock).toHaveBeenCalledTimes(5);
});

it.each([
  ["deepmind", { error: { code: "image_safety" } }, 400],
  [
    "deepmind",
    { error: { code: "content_blocked", status: "INVALID_ARGUMENT" } },
    400,
  ],
  ["deepmind", { error: { code: "safety" } }, 503],
  ["deepmind", { error: { message: "Blocked by safety policy" } }, 403],
  ["deepmind", { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } }, 200],
  [
    "deepmind",
    { prompt_feedback: { block_reason: "SAFETY" }, answers: {} },
    200,
  ],
  ["openai", { error: { code: "content_policy_violation" } }, 400],
  ["openai", { answers: [{ type: "refusal", name: "intent" }] }, 200],
] as const)(
  "never forwards a %s policy refusal",
  async (provider, body, status) => {
    jest.mocked(fetch).mockResolvedValueOnce(Response.json(body, { status }));
    const result = await classifyWithFallback(
      model,
      job(batch, provider),
      signal,
      async () => true,
    );
    expect(result.error?.code).toBe("MODEL_REFUSED");
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);

it("validates names, types, provider-specific answer fields and finite probabilities", () => {
  for (const invalid of [
    [],
    [...answers, answers[0]],
    [answers[1], answers[1]],
    [answers[0], choice("forged", "answer")],
    [answers[0], choice("intent", "approve")],
    [answers[1], choice("target", "Q3")],
    [answers[0], { type: "predicate", name: "intent", probability: 1 }],
    ...[undefined, null, -1, Infinity, NaN, 1.001, "1"].map((confidence) => [
      answers[0],
      { ...answers[1], confidence },
    ]),
  ])
    expect(() =>
      decisionAnswers("openai", batch, { answers: invalid }),
    ).toThrow();
  for (const invalid of [
    answers,
    {},
    { ...googleAnswers, extra: {} },
    { ...googleAnswers, target: { ...googleAnswers.target, choice: "Q3" } },
  ])
    expect(() =>
      decisionAnswers("deepmind", batch, { answers: invalid }),
    ).toThrow();
});

it("maps native Gemini noul questions to the legacy routing contract", async () => {
  const input: RoutingInput = {
    step: "route",
    employeeName: "Mira",
    message: "Create a task",
    language: "en",
    history: [],
    assignments: [],
    moreAssignments: false,
  };
  const google = Object.fromEntries(
    routingBatch(input).questions.map((q) => [
      q.name,
      q.type === "choice"
        ? {
            type: q.type,
            choice:
              q.name === "action"
                ? "assign"
                : q.name === "language"
                  ? "en"
                  : "none",
            confidence: 0.97,
          }
        : {
            type: "noul",
            noul: q.name === "task" ? 0.99 : 0.01,
            confidence: 0.99,
          },
    ]),
  );
  jest.mocked(fetch).mockResolvedValueOnce(Response.json({ answers: google }));
  const result = await model.decide(
    {
      providerId: "deepmind",
      key: "deepmind:m",
      displayName: "model",
      model: "m",
      maxTokens: 1000,
    },
    input,
    signal,
    true,
  );
  expect(result.value).toMatchObject({
    action: "assign",
    target: "none",
    deliverables: ["task"],
  });
  expect(
    JSON.parse(String(jest.mocked(fetch).mock.calls[0]![1]?.body)).questions
      .task,
  ).toMatchObject({ type: "noul" });
});

it("withholds mixed replies, requires the same target, and handles ambiguity without inventing authority", () => {
  const f: Followup = { questions, mode: "advice", match: "Q1" };
  const answer = {
    answer: "OK",
    goal: {
      action: "answer" as const,
      runId: "private-id",
      revision: 1,
      stepKey: "city",
    },
  };
  for (const intent of ["mixed", "new", "cancel", "read", "unclear", "revise"])
    expect(
      followupMatch([choice("target", "Q1"), choice("intent", intent)]),
    ).toBeUndefined();
  expect(conflictingFollowup(f, answer)).toBe(false);
  expect(
    conflictingFollowup(f, {
      ...answer,
      goal: { ...answer.goal, revision: 2 },
    }),
  ).toBe(true);
  expect(
    conflictingFollowup(f, {
      ...answer,
      goal: { ...answer.goal, action: "cancel" },
    }),
  ).toBe(true);
  expect(conflictingFollowup({ ...f, match: "multiple" }, answer)).toBe(true);
  expect(
    conflictingFollowup({ ...f, match: "multiple" }, { answer: "Which one?" }),
  ).toBe(false);
  expect(taskComparison([])).toBe("ask");
  const safe = [
    choice("authorization", "explicit"),
    choice("risk", "low"),
    choice("audience", "yes"),
    choice("conflict", "no"),
  ];
  expect(taskComparison(safe)).toBe("candidate");
  expect(
    taskComparison([choice("authorization", "necessary"), ...safe.slice(1)]),
  ).toBe("ask");
  expect(
    taskComparison([choice("conflict", "yes"), ...safe.slice(0, -1)]),
  ).toBe("deny");
});

it("never guesses from a shortened, redacted, unsupported or historical attachment", async () => {
  const bytes = Buffer.from("complete");
  const sha256 = digest(bytes);
  const owner = { id: "e" } as ProjectEmployee;
  const s = {
    run: { message: { text: "Tashkent" }, messageId: "m" },
    sourceRefs: [{ type: "attachment", version: sha256, id: "a" }],
  } as unknown as InboxItem;
  const f = {
    id: "a",
    sha256,
    excerpt: "complete",
    mime: "text/plain",
    size: bytes.length,
  };
  const read = async (files: unknown[]) =>
    decisionInput(
      {
        employeeAttachment: {
          findMany: async () => files,
          findUnique: async () => ({ bytes }),
        },
      } as unknown as Tx,
      owner,
      s,
      batch,
    );
  for (const files of [
    [],
    [{ ...f, id: "old" }],
    [{ ...f, truncated: true }],
    [{ ...f, excerpt: "part" }],
    [{ ...f, excerpt: "[REDACTED]" }],
    [{ ...f, libraryRevisionId: "private" }],
    [{ ...f, mime: "application/msword" }],
    [{ ...f, mime: "audio/wav", size: 15000000 }],
  ])
    expect(await read(files)).toBeUndefined();
  expect((await read([f]))?.data).toMatchObject({
    attachments: [{ text: "complete" }],
  });
  expect(
    (await read([{ ...f, mime: "application/pdf" }]))?.parts[0],
  ).toMatchObject({ mime: "application/pdf", data: bytes.toString("base64") });
  await expect(
    model.classify("openai", { ...batch, parts: [file("video/mp4")] }, signal),
  ).rejects.toBeInstanceOf(EmployeeModelError);
  expect(fetch).not.toHaveBeenCalled();
});
