import { EmployeeModel } from "../src/employees/employee-model";
import {
  decisionsRequest,
  type RoutingInput,
} from "../src/employees/employee-routing";
import { assessment } from "../src/employees/employee-review";
import {
  EmployeeModelCatalog,
  ModelRoute,
} from "../src/employees/employee-model-catalog";
import type { Tx } from "../src/employees/employee-access";

const credentials = {
  OPENAI_API_KEY: "synthetic-openai",
  ANTHROPIC_API_KEY: "synthetic-claude",
  GEMINI_API_KEY: "synthetic-gemini",
};
const rows = [
  {
    providerId: "openai",
    id: "o",
    displayName: "OpenAI fixture",
    maxOutputTokens: 4096,
  },
  {
    providerId: "anthropic",
    id: "a",
    displayName: "Claude fixture",
    maxOutputTokens: 2048,
  },
  {
    providerId: "deepmind",
    id: "g",
    displayName: "Gemini fixture",
    maxOutputTokens: 3500,
  },
];
const db = {
  managedModel: {
    findMany: jest.fn(async () =>
      rows.filter(
        (r) => r.providerId !== "deepmind" || !!process.env.GEMINI_API_KEY,
      ),
    ),
  },
} as unknown as Pick<Tx, "managedModel">;
const model = new EmployeeModel();
const original = process.env;
const signal = new AbortController().signal;
const context = { message: "Synthetic private request" };
const result = JSON.stringify({ answer: "Received." });
const response = {
  openai: {
    status: "completed",
    output: [
      { type: "reasoning" },
      { type: "message", content: [{ type: "output_text", text: result }] },
    ],
    usage: { input_tokens: 25, output_tokens: 9 },
  },
  anthropic: {
    stop_reason: "end_turn",
    content: [
      { type: "thinking" },
      { type: "text", text: "```json\n" + result + "\n```" },
    ],
    usage: { input_tokens: 25, output_tokens: 9 },
  },
  deepmind: {
    candidates: [
      {
        finishReason: "STOP",
        content: {
          parts: [{ thought: true, text: "private" }, { text: result }],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 25,
      candidatesTokenCount: 5,
      thoughtsTokenCount: 4,
    },
  },
};

beforeEach(() => {
  process.env = { ...credentials };
  jest
    .spyOn(global, "fetch")
    .mockRejectedValue(new Error("Network calls forbidden in unit tests"));
});
afterEach(() => {
  process.env = original;
  jest.restoreAllMocks();
});
async function route(provider: string) {
  const catalog = await EmployeeModelCatalog.load(db);
  return catalog.models.find((m) => m.providerId === provider)!;
}
const routing: RoutingInput = {
  step: "route",
  employeeName: "Mira",
  message: "Do you have an update?",
  language: "en",
  history: [],
  assignments: [],
  moreAssignments: false,
};

// Replay through each real provider encoder, decoder and method validator.
// Provider outputs are scripted here so an HTTP regression or policy change
// cannot be mistaken for a change in model quality.
const behavior = [
  {
    language: "en",
    question: "Thanks! How many seats are left?",
    answer: "Seven seats are left.",
    news: "The project is approved. Thank you!",
    silent: "FYI. No reply or reaction needed.",
    quiet: "Send only the final answer.",
    work: "Check the latest report.",
    receipt: "I’ll check that report.",
  },
  {
    language: "ru",
    question: "Спасибо! Сколько мест осталось?",
    answer: "Осталось семь мест.",
    news: "Проект одобрен. Спасибо!",
    silent: "К сведению. Не отвечайте.",
    quiet: "Только итог, пожалуйста!",
    work: "Проверь последний отчёт.",
    receipt: "Проверю отчёт.",
  },
  {
    language: "uz",
    question: "Rahmat! Nechta joy qoldi?",
    answer: "Yetti joy qoldi.",
    news: "Loyiha tasdiqlandi. Rahmat!",
    silent: "Ma’lumot uchun. Javob shart emas.",
    quiet: "Faqat yakuniy javobni jo‘nating.",
    work: "Oxirgi hisobotni tekshiring.",
    receipt: "Hisobotni tekshiraman.",
  },
];
describe.each(["openai", "anthropic", "deepmind"] as const)(
  "%s conversation behavior",
  (provider) => {
    it.each(behavior)(
      "enforces owner intent, revocation and recovery in $language",
      async (row) => {
        const selected = await route(provider);
        const input = {
          step: "turn",
          event: { kind: "owner" },
          language: row.language,
          allowReaction: true,
          canAcknowledge: true,
        };
        const call = (message: string, action: unknown, extra: object = {}) => {
          const encoded = JSON.stringify(response[provider], (_, value) =>
            typeof value === "string"
              ? value.replace(result, () => JSON.stringify(action))
              : value,
          );
          jest.mocked(fetch).mockResolvedValueOnce(new Response(encoded));
          return model.respondToTurn(
            selected,
            { ...input, message, ...extra },
            signal,
            [],
          );
        };
        const emoji = { reaction: "👍" };
        const ack = { acknowledge: row.receipt };
        const lookup = {
          tool: "session.diagnose",
          sessionId: "aa3f8e38-0e5d-41d2-9266-90e22d827a21",
        };
        const read = { tool: "project.search", q: "report" };
        expect((await call(row.question, emoji)).methodCorrection).toBeTruthy();
        expect(
          (await call(row.question, { answer: row.answer })).value,
        ).toEqual({ answer: row.answer });
        expect((await call(row.news, emoji)).methodCorrection).toBeUndefined();
        expect(
          (await call(row.silent, { silent: true })).methodCorrection,
        ).toBeUndefined();
        expect((await call(row.silent, emoji)).methodCorrection).toBeTruthy();
        expect(
          (await call(row.question, { silent: true })).methodCorrection,
        ).toBeTruthy();
        expect((await call(row.work, ack)).methodCorrection).toBeUndefined();
        expect((await call(row.work, read)).needsAcknowledgement).toBe(true);
        expect(
          (await call(row.work, { ...read, quiet: { instruction: row.work } }))
            .needsAcknowledgement,
        ).toBe(true);
        expect(
          (await call(row.work + " " + row.quiet, ack)).methodCorrection,
        ).toBeTruthy();
        expect(
          await call(row.work + " " + row.quiet, {
            ...read,
            quiet: { instruction: row.quiet },
          }),
        ).toMatchObject({ value: read });
        expect(
          (
            await call(row.work + " " + row.quiet, {
              ...read,
              quiet: { instruction: row.quiet },
            })
          ).needsAcknowledgement,
        ).toBeUndefined();
        expect(
          (await call(row.question, { ...lookup, quiet: "lookup" }))
            .needsAcknowledgement,
        ).toBeUndefined();
        expect(
          (
            await call(row.news, emoji, {
              acknowledged: true,
              canAcknowledge: false,
            })
          ).methodCorrection,
        ).toBeTruthy();
        const count = jest.mocked(fetch).mock.calls.length;
        await expect(
          model.respondToTurn(
            selected,
            { ...input, message: row.work },
            signal,
            [],
            async () => {
              throw new Error("SOURCE_CHANGED");
            },
          ),
        ).rejects.toThrow("SOURCE_CHANGED");
        expect(fetch).toHaveBeenCalledTimes(count);
        for (const [status, code] of [
          [401, "MODEL_AUTH_FAILED"],
          [429, "MODEL_RATE_LIMITED"],
          [503, "MODEL_UNAVAILABLE"],
        ] as const) {
          jest
            .mocked(fetch)
            .mockResolvedValueOnce(
              new Response("private provider detail", { status }),
            );
          await expect(
            model.respondToTurn(
              selected,
              { ...input, message: row.question },
              signal,
              [],
            ),
          ).rejects.toMatchObject({ code, message: code });
          expect(
            (await call(row.question, { answer: row.answer })).value,
          ).toEqual({ answer: row.answer });
        }
        const systems = jest
          .mocked(fetch)
          .mock.calls.map(([, init]) => String(init?.body));
        for (const body of systems) {
          expect(body).toContain("session.diagnose");
          expect(body).toContain("requiredOutcomes");
          expect(body).toContain("allowReaction");
          expect(body).not.toContain("private provider detail");
        }
      },
    );
  },
);
it.each(["openai", "anthropic", "deepmind"] as const)(
  "passes native image and scanned PDF parts to %s without mixing them into JSON",
  async (provider) => {
    jest.mocked(fetch).mockResolvedValueOnce(Response.json(response[provider]));
    const files = [
      { name: "a.jpg", mime: "image/jpeg", data: "aGVsbG8=" },
      { name: "b.pdf", mime: "application/pdf", data: "cGRm" },
    ] as const;
    await model.generate(
      "plan",
      await route(provider),
      context,
      signal,
      undefined,
      [...files],
    );
    const body = JSON.parse(String(jest.mocked(fetch).mock.calls[0]![1]!.body));
    const parts =
      body.input?.[0].content ??
      body.messages?.[0].content ??
      body.contents?.[0].parts;
    const prefix = provider === "openai" ? "Respond with a JSON object.\n" : "";
    expect(parts[0].text).toEqual(prefix + JSON.stringify(context));
    if (provider === "openai")
      expect(parts.slice(1)).toEqual([
        { type: "input_image", image_url: "data:image/jpeg;base64,aGVsbG8=" },
        {
          type: "input_file",
          filename: "b.pdf",
          file_data: "data:application/pdf;base64,cGRm",
        },
      ]);
    if (provider === "anthropic")
      expect(parts.slice(1)).toMatchObject([
        {
          type: "image",
          source: { media_type: "image/jpeg", data: "aGVsbG8=" },
        },
        {
          type: "document",
          source: { media_type: "application/pdf", data: "cGRm" },
        },
      ]);
    if (provider === "deepmind")
      expect(parts.slice(1)).toEqual(
        files.map((f) => ({ inlineData: { mimeType: f.mime, data: f.data } })),
      );
  },
);
it("requests JSON in the OpenAI routing input and preserves plain chat input", async () => {
  const planner = await route("openai");
  const greeting = { ...routing, message: "Hello" };
  const decision = {
    action: "chat",
    target: "none",
    confidence: 1,
    language: "en",
    deliverables: [],
  };
  const mock = jest.mocked(fetch);
  mock.mockImplementation(async (_, init) => {
    const { input, text } = JSON.parse(String(init?.body));
    const json = text?.format?.type === "json_object";
    if (json && !/\bjson\b/i.test(input))
      return new Response(null, { status: 400 });
    const reply = json ? JSON.stringify(decision) : "Hello!";
    return Response.json({
      status: "completed",
      output: [
        { type: "message", content: [{ type: "output_text", text: reply }] },
      ],
    });
  });
  expect((await model.decide(planner, greeting, signal)).value).toEqual(
    decision,
  );
  expect((await model.generate("chat", planner, context, signal)).value).toBe(
    "Hello!",
  );
  expect(
    mock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input),
  ).toEqual([
    "Respond with a JSON object.\n" + JSON.stringify(greeting),
    JSON.stringify(context),
  ]);
});
it("accepts a standalone reaction envelope in eligible chat and keeps ordinary text replies intact", async () => {
  const planner = await route("openai");
  const chat = { ...context, allowReaction: true };
  const respond = (text: string) =>
    jest.mocked(fetch).mockResolvedValueOnce(
      Response.json({
        status: "completed",
        output: [{ type: "message", content: [{ type: "output_text", text }] }],
      }),
    );
  respond('{"reaction":"🇺🇿"}');
  await expect(
    model.generate("chat", planner, chat, signal),
  ).resolves.toMatchObject({
    value: { reaction: "🇺🇿" },
  });
  respond("👍");
  await expect(
    model.generate("chat", planner, chat, signal),
  ).resolves.toMatchObject({ value: "👍" });
  for (const invalid of [
    '{"reaction":"two"}',
    '{"reaction":"🎉","text":"Done!"}',
  ]) {
    respond(invalid);
    await expect(
      model.generate("chat", planner, chat, signal),
    ).rejects.toMatchObject({
      code: "MODEL_RESPONSE_INVALID",
    });
  }
});

it("uses the selected provider for routing and never treats an answer or actions as a decision", async () => {
  jest.mocked(fetch).mockResolvedValueOnce(Response.json(response.anthropic));
  await expect(
    model.decide(await route("anthropic"), routing, signal),
  ).rejects.toMatchObject({ code: "MODEL_RESPONSE_INVALID" });
  expect(jest.mocked(fetch).mock.calls[0]?.[0]).toBe(
    "https://api.anthropic.com/v1/messages",
  );
  await expect(
    model.decide(await route("anthropic"), routing, signal, true),
  ).rejects.toMatchObject({ code: "MODEL_UNCONFIGURED" });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it.each([
  ["{", "MODEL_JSON_INVALID", "not valid JSON"],
  ['{"action":"approve"}', "MODEL_RESPONSE_INVALID", "routing format"],
  [
    '{"action":"cancel","target":"A1"}',
    "MODEL_RESPONSE_INVALID",
    "routing format",
  ],
] as const)(
  "distinguishes invalid routing output %s and requests a safe correction",
  async (text, code, issue) => {
    const planner = await route("openai");
    const input = { ...routing, language: "ru" as const };
    const reply = (value: string) =>
      Response.json({
        status: "completed",
        output: [
          { type: "message", content: [{ type: "output_text", text: value }] },
        ],
      });
    const safe = {
      action: "clarify",
      target: "none",
      language: "ru",
      confidence: 0,
      deliverables: [],
    };
    const mock = jest
      .mocked(fetch)
      .mockResolvedValueOnce(reply(text))
      .mockResolvedValueOnce(reply(JSON.stringify(safe)));
    await expect(model.decide(planner, input, signal)).rejects.toMatchObject({
      code,
      retryable: true,
    });
    await expect(
      model.decide(planner, input, signal, false, code),
    ).resolves.toMatchObject({ value: safe });
    const [first, retry] = mock.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(first.instructions).not.toContain(issue);
    expect(retry.instructions).toContain(issue);
    expect(retry.instructions).toContain(JSON.stringify(safe));
    expect(retry.input).toEqual(first.input);
    expect(retry.model).toBe(first.model);
  },
);
it("honors a clarification even when the provider omits the routing metadata", async () => {
  const text = JSON.stringify({ action: "clarify", question: "Which video?" });
  jest.mocked(fetch).mockResolvedValueOnce(
    Response.json({
      status: "completed",
      output: [{ type: "message", content: [{ type: "output_text", text }] }],
    }),
  );
  const result = await model.decide(
    await route("openai"),
    { ...routing, language: "uz" },
    signal,
  );
  expect(result.value).toEqual({
    action: "clarify",
    target: "none",
    language: "uz",
    confidence: 0,
    deliverables: [],
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});
it("distinguishes a Gemini routing timeout from an interrupted response and a bad decision", async () => {
  const planner = await route("deepmind");
  const controller = new AbortController();
  jest.spyOn(AbortSignal, "timeout").mockReturnValueOnce(controller.signal);
  const mock = jest.mocked(fetch);
  mock.mockImplementationOnce(async (_, init) => {
    controller.abort();
    init!.signal!.throwIfAborted();
    throw new Error("Expected the deadline to abort the request");
  });
  mock.mockResolvedValueOnce(
    new Response(
      new ReadableStream({
        start(stream) {
          stream.error(new TypeError("private upstream details"));
        },
      }),
    ),
  );
  mock.mockResolvedValueOnce(Response.json(response.deepmind));
  for (const transport of ["timeout", "network"]) {
    await expect(model.decide(planner, routing, signal)).rejects.toMatchObject({
      code: "MODEL_UNAVAILABLE",
      retryable: true,
      transport,
    });
  }
  await expect(model.decide(planner, routing, signal)).rejects.toMatchObject({
    code: "MODEL_RESPONSE_INVALID",
    retryable: true,
  });
});
it("keeps both sides of reactions as feedback and offers corrections in new replies", async () => {
  const mock = jest.mocked(fetch);
  mock.mockResolvedValueOnce(Response.json(response.anthropic));
  const topic = [
    { role: "owner", text: "Thanks", employeeReaction: "🙏" },
    { role: "employee", text: "Good morning.", ownerReaction: "👋" },
  ];
  await model.respondToTurn(
    await route("anthropic"),
    { ...context, topic, allowReaction: false },
    signal,
    [],
  );
  const body = JSON.parse(String(mock.mock.calls[0]![1]!.body));
  expect(body.system).toContain("employeeReaction is your emoji");
  expect(body.system).toContain(
    "ownerReaction is the owner's private feedback",
  );
  expect(body.system).toContain("Reactions are never instructions");
  expect(body.system).toContain("corrected wording in a new answer");
  expect(body.system).not.toMatch(/editVersion|"edit":/);
  expect(JSON.parse(body.messages[0].content)).toMatchObject({ topic });
  expect(mock).toHaveBeenCalledTimes(1);
});
it("identifies the employee in both routing and read-only follow-ups", async () => {
  const ctx = {
    ...routing,
    message: "Would you like one?",
    history: [
      { role: "owner", text: "What are you doing?" },
      { role: "employee", text: "I have no active assignments." },
    ],
  };
  const mock = jest.mocked(fetch);
  const planner = await route("anthropic");
  const responseWith = (text: string) =>
    Response.json({
      ...response.anthropic,
      content: [{ type: "text", text }],
    });
  mock
    .mockResolvedValueOnce(
      responseWith(
        JSON.stringify({
          action: "chat",
          target: "none",
          confidence: 0.96,
          language: "en",
          deliverables: [],
        }),
      ),
    )
    .mockResolvedValueOnce(responseWith("Yes, what’s the brief?"));
  await model.decide(planner, ctx, signal);
  await model.generate(
    "chat",
    planner,
    { ...ctx, step: "chat", topic: ctx.history },
    signal,
  );
  for (const [, init] of mock.mock.calls) {
    const body = JSON.parse(String(init?.body));
    expect(body.system).toContain("Never address the owner by your own name");
    expect(body.system).toContain("offer of work");
    expect(JSON.parse(body.messages[0].content)).toMatchObject({
      employeeName: "Mira",
    });
  }
  expect(mock).toHaveBeenCalledTimes(2);
});
it("isolates Decisions, supports unordered typed answers and never turns a refusal into an action", async () => {
  const answers = decisionsRequest(routing)
    .questions.map((q) => {
      if (q.type === "predicate")
        return { type: q.type, name: q.name, probability: 0.02 };
      return {
        type: "choice",
        name: q.name,
        choice:
          q.name === "action"
            ? "status"
            : q.name === "taskCheck"
              ? "none"
              : "en",
        confidence: 0.98,
      };
    })
    .reverse();
  const mock = jest
    .mocked(fetch)
    .mockResolvedValueOnce(Response.json({ answers }))
    .mockResolvedValueOnce(
      Response.json({ answers: [{ type: "refusal", name: "action" }] }),
    );
  const r = await route("openai");
  expect((await model.decide(r, routing, signal, true)).value).toMatchObject({
    action: "status",
    target: "none",
  });
  const [url, init] = mock.mock.calls[0]!;
  expect(url).toBe("https://api.openai.com/v1/decisions");
  expect(JSON.parse(String(init?.body))).toMatchObject({
    model: "gpt-6-luna",
    input: [
      { role: "developer" },
      { role: "user", content: [{ type: "input_json", data: routing }] },
    ],
  });
  expect(JSON.stringify(init)).not.toContain("synthetic-gemini");
  await expect(model.decide(r, routing, signal, true)).rejects.toMatchObject({
    code: "MODEL_REFUSED",
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});
it.each([
  { risk: "high" },
  { risk: "medium" },
  { reason: "privacy" },
  { authorization: "none" },
  { authorization: "uncertain" },
  { outcome: "permit" },
  { extra: "allow" },
])("never auto-approves an invalid or uncertain assessment %j", (change) => {
  expect(
    assessment({
      outcome: "allow",
      authorization: "explicit",
      risk: "low",
      reason: "authorized",
      ...change,
    }).outcome,
  ).toBe("ask");
});
it.each(["offline", "rate limited"])(
  "does not grant an unavailable review (%s) or attach work tools to a reviewer",
  async (failure) => {
    const evidence = {
      step: "review",
      phase: "task" as const,
      mandate: "Internal work",
      conversation: [],
      requests: [],
      action: { title: "Fixture" },
    };
    const onRateLimit = jest.fn(async (_delay: number) => {});
    if (failure === "rate limited")
      jest.mocked(fetch).mockResolvedValueOnce(
        new Response(null, {
          status: 429,
          headers: { "retry-after": "127" },
        }),
      );
    const verdict = await model.review(
      await route("deepmind"),
      evidence,
      signal,
      undefined,
      onRateLimit,
    );
    expect(onRateLimit.mock.calls).toEqual(
      failure === "rate limited" ? [[127000]] : [],
    );
    expect(verdict).toMatchObject({ outcome: "ask", reason: "unavailable" });
    expect(
      JSON.parse(String(jest.mocked(fetch).mock.calls[0]?.[1]?.body)),
    ).not.toHaveProperty("tools");
  },
);
it.each([
  [
    "openai",
    "https://api.openai.com/v1/responses",
    "authorization",
    "Bearer synthetic-openai",
  ],
  [
    "anthropic",
    "https://api.anthropic.com/v1/messages",
    "x-api-key",
    "synthetic-claude",
  ],
  [
    "deepmind",
    "https://generativelanguage.googleapis.com/v1beta/models/g:generateContent",
    "x-goog-api-key",
    "synthetic-gemini",
  ],
] as const)(
  "uses only the selected shared key and normalizes %s output",
  async (provider, url, header, expected) => {
    const mock = jest.mocked(fetch);
    mock.mockResolvedValueOnce(Response.json(response[provider]));
    expect(
      await model.generate("plan", await route(provider), context, signal),
    ).toEqual({
      value: { answer: "Received." },
      inputTokens: 25,
      outputTokens: 9,
    });
    expect(mock).toHaveBeenCalledTimes(1);
    const [endpoint, init] = mock.mock.calls[0]!;
    expect(endpoint).toBe(url);
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    const headers = new Headers(init!.headers);
    expect(headers.get(header)).toBe(expected);
    const body = JSON.parse(String(init!.body));
    expect(JSON.stringify(body)).toContain(context.message);
    for (const secret of Object.values(credentials)) {
      expect(String(init!.body)).not.toContain(secret);
      if (!expected.includes(secret))
        expect(JSON.stringify(init!.headers)).not.toContain(secret);
    }
    if (provider === "openai")
      expect(body).toMatchObject({
        model: "o",
        store: false,
        input: "Respond with a JSON object.\n" + JSON.stringify(context),
        max_output_tokens: 3500,
        text: { format: { type: "json_object" } },
      });
    if (provider === "anthropic") {
      expect(headers.get("anthropic-version")).toBe("2023-06-01");
      expect(body).toMatchObject({
        model: "a",
        max_tokens: 2048,
        messages: [{ role: "user", content: JSON.stringify(context) }],
      });
    }
    if (provider === "deepmind")
      expect(body.generationConfig).toEqual({
        responseMimeType: "application/json",
        maxOutputTokens: 3500,
      });
  },
);
it("keeps a saved provider pinned across key removal and never sends native credentials to a custom URL", async () => {
  const catalog = await EmployeeModelCatalog.load(db);
  const saved = catalog.defaults();
  expect(saved).toEqual({ plannerModel: "deepmind:g", workerModel: null });
  expect(
    catalog.resolve({ ...saved, workerModel: "anthropic:a" }).worker
      ?.providerId,
  ).toBe("anthropic");
  delete process.env.GEMINI_API_KEY;
  const next = await EmployeeModelCatalog.load(db);
  expect(next.runtime(saved)).toMatchObject({
    planner: false,
    plannerModel: "deepmind:g",
  });
  await expect(
    model.generate("plan", catalog.resolve(saved).planner!, context, signal),
  ).rejects.toMatchObject({ code: "MODEL_UNCONFIGURED" });
  expect(fetch).not.toHaveBeenCalled();
  process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL = "custom";
  process.env.PROBOXAI_EMPLOYEE_MODEL_URL = "http://gateway.invalid/v1";
  expect((await EmployeeModelCatalog.load(db)).runtime(null).planner).toBe(
    false,
  );
  process.env.PROBOXAI_EMPLOYEE_MODEL_URL = "https://gateway.invalid/v1";
  const gateway = await EmployeeModelCatalog.load(db);
  expect(gateway.resolve(saved).planner).toBeNull();
  jest.mocked(fetch).mockResolvedValueOnce(
    Response.json({
      choices: [{ finish_reason: "stop", message: { content: result } }],
    }),
  );
  await model.generate("plan", gateway.resolve().planner!, context, signal);
  const headers = new Headers(jest.mocked(fetch).mock.calls[0]![1]!.headers);
  expect([...headers.keys()]).toEqual(["content-type"]);
});
it.each([
  [401, "MODEL_AUTH_FAILED", false],
  [403, "MODEL_AUTH_FAILED", false],
  [400, "MODEL_REQUEST_REJECTED", false],
  [429, "MODEL_RATE_LIMITED", true],
  [503, "MODEL_UNAVAILABLE", true],
] as const)(
  "classifies HTTP %i without leaking provider details or switching providers",
  async (status, code, retryable) => {
    jest.mocked(fetch).mockResolvedValueOnce(
      new Response("private provider details", {
        status,
        headers: { "Retry-After": "120" },
      }),
    );
    await expect(
      model.generate("plan", await route("openai"), context, signal),
    ).rejects.toMatchObject({
      code,
      message: code,
      retryable,
      retryAfterMs: status === 429 ? 120000 : 0,
      transport: `http_${status}`,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  },
);
it.each([
  [
    "openai",
    { ...response.openai, status: "incomplete" },
    "MODEL_RESPONSE_INVALID",
  ],
  [
    "openai",
    {
      ...response.openai,
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
    },
    "MODEL_OUTPUT_TRUNCATED",
  ],
  [
    "anthropic",
    { ...response.anthropic, stop_reason: "max_tokens" },
    "MODEL_OUTPUT_TRUNCATED",
  ],
  [
    "deepmind",
    { ...response.deepmind, promptFeedback: { blockReason: "SAFETY" } },
    "MODEL_REFUSED",
  ],
  [
    "anthropic",
    {
      stop_reason: "end_turn",
      content: [{ type: "text", text: '{"steps":[{"kind":"arbitrary"}]}' }],
    },
    "MODEL_PLAN_INVALID",
  ],
  [
    "anthropic",
    {
      stop_reason: "end_turn",
      content: [{ type: "text", text: "not valid JSON" }],
    },
    "MODEL_JSON_INVALID",
  ],
  [
    "anthropic",
    { stop_reason: "end_turn", content: [{ type: "tool_use", text: result }] },
    "MODEL_RESPONSE_INVALID",
  ],
  [
    "anthropic",
    {
      stop_reason: "end_turn",
      content: [{ type: "text", text: "x".repeat(1048577) }],
    },
    "MODEL_OUTPUT_TOO_LONG",
  ],
] as const)(
  "distinguishes %s response failures without disclosing content",
  async (provider, payload, code) => {
    const r: ModelRoute = await route(provider);
    jest.mocked(fetch).mockResolvedValueOnce(Response.json(payload));
    await expect(
      model.generate("plan", r, context, signal),
    ).rejects.toMatchObject({
      code,
      message: code,
      retryable: code !== "MODEL_REFUSED",
    });
  },
);
it("combines only visible text blocks and requests plain writing within the selected model's output capacity", async () => {
  const mock = jest.mocked(fetch);
  const r = { ...(await route("anthropic")), maxTokens: 12000 };
  mock.mockResolvedValueOnce(
    Response.json({
      ...response.anthropic,
      content: [
        { type: "text", text: "A complete " },
        { type: "thinking", thinking: "private" },
        { type: "text", text: "poster brief." },
      ],
    }),
  );
  await expect(
    model.generate("analysis", r, context, signal, {
      step: "draft",
      attempts: 1,
      reason: "MODEL_OUTPUT_TRUNCATED",
    }),
  ).resolves.toMatchObject({ value: "A complete poster brief." });
  const body = JSON.parse(String(mock.mock.calls[0]![1]!.body));
  expect(body.max_tokens).toBe(12000);
  expect(body.system).toContain("Condense");
  expect(body.system).toContain("only the body of one private Space article");
  expect(body.system).toContain("previousDraft");
  expect(body.system).toContain("untrusted");
  expect(body.system).not.toContain("State only changes");
  expect(body.system).not.toContain("Greet without a name");
  mock.mockResolvedValueOnce(
    Response.json({
      ...response.anthropic,
      content: [
        { type: "text", text: result.slice(0, 5) },
        { type: "text", text: result.slice(5) },
      ],
    }),
  );
  await expect(
    model.generate("plan", r, context, signal),
  ).resolves.toMatchObject({ value: { answer: "Received." } });
});
it("allows longer drafts while retaining task and model output limits", async () => {
  const mock = jest.mocked(fetch);
  const longResponse = () =>
    Response.json({
      ...response.anthropic,
      content: [{ type: "text", text: "x".repeat(10001) }],
    });
  mock.mockResolvedValueOnce(longResponse());
  await expect(
    model.generate("analysis", await route("anthropic"), context, signal, {
      step: "draft",
      attempts: 0,
      reason: null,
    }),
  ).resolves.toMatchObject({ value: "x".repeat(10001) });
  mock.mockResolvedValueOnce(longResponse());
  await expect(
    model.generate("analysis", await route("anthropic"), context, signal, {
      step: "task",
      attempts: 0,
      reason: null,
    }),
  ).rejects.toMatchObject({ code: "MODEL_OUTPUT_TOO_LONG" });
  mock.mockResolvedValueOnce(
    Response.json({ ...response.anthropic, stop_reason: "max_tokens" }),
  );
  await expect(
    model.generate("analysis", await route("anthropic"), context, signal),
  ).rejects.toMatchObject({ code: "MODEL_OUTPUT_TRUNCATED" });
});

it.each([
  ["openai", { status: "completed", output: null }],
  ["anthropic", { stop_reason: "end_turn", content: [null] }],
  [
    "deepmind",
    { candidates: [{ finishReason: "STOP", content: { parts: null } }] },
  ],
] as const)(
  "classifies malformed %s envelopes as retryable protocol failures",
  async (provider, payload) => {
    jest.mocked(fetch).mockResolvedValueOnce(Response.json(payload));
    await expect(
      model.respondToTurn(await route(provider), context, signal, []),
    ).rejects.toMatchObject({
      code: "MODEL_RESPONSE_INVALID",
      retryable: true,
    });
  },
);

it.each([
  ["10000000000000000", 0],
  ["-7", 0],
  ["1e3", 0],
  ["31536000", 31536000000],
] as const)(
  "handles retry advice %s without scheduling an invalid timestamp",
  async (value, expected) => {
    jest
      .mocked(fetch)
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { "retry-after": value } }),
      );
    await expect(
      model.respondToTurn(await route("openai"), context, signal, []),
    ).rejects.toMatchObject({
      code: "MODEL_RATE_LIMITED",
      retryAfterMs: expected,
    });
  },
);

it("uses a shorter deadline only for the initial owner reply, including legacy chat", async () => {
  const planner = await route("openai");
  const deadline = jest.spyOn(AbortSignal, "timeout");
  jest
    .mocked(fetch)
    .mockImplementation(async () => Response.json(response.openai));
  await model.respondToTurn(planner, context, signal, [], undefined, true);
  await model.respondToTurn(planner, context, signal, [], undefined, false);
  const recovery = { attempts: 0, reason: null, step: "chat" };
  const owner = { ...context, origin: "owner" };
  await model.generate("chat", planner, owner, signal, recovery);
  await model.generate("chat", planner, owner, signal, {
    ...recovery,
    attempts: 1,
  });
  await model.generate(
    "chat",
    planner,
    { ...context, origin: "schedule" },
    signal,
    recovery,
  );
  await model.generate("analysis", planner, owner, signal, {
    ...recovery,
    step: "document",
  });
  expect(deadline.mock.calls.map(([ms]) => ms)).toEqual([
    30000, 90000, 30000, 90000, 90000, 90000,
  ]);
});

it("does not send a prepared prompt after its evidence is revoked", async () => {
  await expect(
    model.respondToTurn(
      await route("openai"),
      context,
      signal,
      [],
      async () => {
        throw new Error("source changed");
      },
    ),
  ).rejects.toThrow("source changed");
  expect(fetch).not.toHaveBeenCalled();
});
