import { randomUUID } from "node:crypto";
import { parseTurnResponse } from "../src/employees/employee-turn-contract";
import { parseDecision } from "../src/employees/employee-routing";
import { sessionRevision } from "../src/employees/employee-session-change";
import type { ModelCatalogService } from "../src/sessions/model-catalog.service";

const sol = {
  providerId: "openai",
  model: "gpt-6.2-sol",
  reasoningEffort: "medium",
};
const astra = { ...sol, model: "gpt-6.3-astra" };
const poster = {
  key: "poster",
  kind: "session",
  state: "review",
  artifactId: null,
  target: {
    ...sol,
    taskId: "new",
    jobId: "new",
    plugin: "image-editor",
    inputRevisionIds: [],
    permissionMode: "approve-for-me",
    sandbox: "workspace-write",
  },
};
const providers = [
  {
    id: "openai",
    models: [
      {
        id: sol.model,
        displayName: "GPT-6.2 Sol",
        defaultReasoningEffort: "medium",
        supportedReasoningEfforts: ["low", "medium", "high"],
      },
      {
        id: astra.model,
        displayName: "GPT-6.3 Astra",
        defaultReasoningEffort: "low",
        supportedReasoningEfforts: ["low", "medium", "high"],
      },
    ],
  },
  {
    id: "anthropic",
    models: [
      {
        id: "other",
        displayName: "Other model",
        defaultReasoningEffort: "high",
        supportedReasoningEfforts: ["high"],
      },
    ],
  },
];
const catalog = {
  list: () => providers,
  resolve: jest.fn(),
} as unknown as ModelCatalogService;

describe("owner revisions of delegated Session settings", () => {
  it.each([
    "Use GPT-6.3 Astra",
    "Can you select GPT-6.3 Astra instead of 6.2 Sol ?",
    "Run the prompt on GPT-6.3 Astra instead of Sol",
    "Switch from GPT-6.2 Sol to GPT-6.3 Astra",
    "Please change the model to gpt-6.3-astra.",
  ])(
    "keeps the supported effort and resolves only the requested model for %s",
    (text) => {
      expect(
        sessionRevision(catalog, text, { model: sol.model }, [poster]),
      ).toEqual({
        key: "poster",
        selection: astra,
        settingsOnly: true,
      });
    },
  );

  it("selects only the specified step and preserves the model on effort changes", () => {
    const code = {
      ...poster,
      key: "code",
      target: {
        ...astra,
        taskId: "new",
        permissionMode: "ask-for-approval",
        sandbox: "read-only",
      },
    };
    expect(
      sessionRevision(
        catalog,
        "Set thinking effort to high",
        undefined,
        [poster, code],
        ["code"],
      ),
    ).toEqual({
      key: "code",
      selection: { ...astra, reasoningEffort: "high" },
      settingsOnly: true,
    });
    expect(() =>
      sessionRevision(catalog, "Use GPT-6.3 Astra", undefined, [poster, code]),
    ).toThrow("SESSION_SELECTION_AMBIGUOUS");
  });

  it.each([
    "Use GPT-6.3 Astra with high thinking effort",
    "Set the model to GPT-6.3 Astra and set reasoning effort to high",
  ])("applies both settings in one request for %s", (text) => {
    expect(
      sessionRevision(catalog, text, undefined, [poster])?.selection,
    ).toEqual({ ...astra, reasoningEffort: "high" });
  });

  it("applies a structured revision with additional content in the owner's language", () => {
    const change = {
      model: "GPT-6.3 Astra",
      reasoningEffort: "high",
      includeCorrection: true as const,
    };
    expect(
      sessionRevision(
        catalog,
        "Выбери Астру с высоким уровнем и замени фон.",
        change,
        [poster],
      ),
    ).toEqual({
      key: "poster",
      selection: { ...astra, reasoningEffort: "high" },
      settingsOnly: false,
    });
  });

  it("uses the new model's default only if the previous effort is unsupported", () => {
    expect(
      sessionRevision(catalog, "Use Other model", undefined, [poster])
        ?.selection,
    ).toEqual({
      providerId: "anthropic",
      model: "other",
      reasoningEffort: "high",
    });
    expect(() =>
      sessionRevision(
        catalog,
        "Switch providers too",
        { model: "other", reasoningEffort: "low" },
        [poster],
      ),
    ).toThrow("SESSION_SELECTION_UNAVAILABLE");
  });

  it.each([
    "Use high contrast",
    "Use version 2.0",
    "Use GPT-6.3 Astra as the headline",
    "Do not use GPT-6.3 Astra",
    "What effort is available?",
  ])("does not change settings for %s", (text) => {
    expect(sessionRevision(catalog, text, undefined, [poster])).toBeUndefined();
  });

  it("rejects an unavailable selection or a change to a started Session", () => {
    expect(() =>
      sessionRevision(catalog, "Use GPT-9.8 Unknown", undefined, [poster]),
    ).toThrow("SESSION_SELECTION_UNAVAILABLE");
    expect(() =>
      sessionRevision(
        catalog,
        "Set reasoning effort to impossible",
        undefined,
        [poster],
      ),
    ).toThrow("SESSION_SELECTION_UNAVAILABLE");
    expect(() =>
      sessionRevision(catalog, "Use GPT-6.3 Astra", undefined, [
        { ...poster, state: "leased", artifactId: randomUUID() },
      ]),
    ).toThrow("SESSION_SELECTION_LOCKED");
  });

  it("restricts both response contracts to explicit model and effort revisions", () => {
    const goal = {
      runId: randomUUID(),
      revision: 1,
      action: "revise",
      stepKey: "poster",
    };
    const route = {
      action: "revise",
      stepKey: "poster",
      target: "A1",
      confidence: 1,
      language: "en",
      deliverables: [],
    };
    const sessionChange = { model: astra.model, reasoningEffort: "high" };
    expect(
      parseTurnResponse({
        answer: "Updating.",
        goal: { ...goal, sessionChange },
      }),
    ).toMatchObject({ goal: { sessionChange } });
    expect(parseDecision({ ...route, sessionChange })).toMatchObject({
      sessionChange,
    });
    for (const invalid of [
      {},
      { includeCorrection: true },
      { model: "" },
      { ...sessionChange, permissionMode: "full-access" },
      { sandbox: "danger-full-access" },
    ]) {
      expect(() =>
        parseTurnResponse({
          answer: "OK",
          goal: { ...goal, sessionChange: invalid },
        }),
      ).toThrow();
      expect(() =>
        parseDecision({ ...route, sessionChange: invalid }),
      ).toThrow();
    }
    expect(() =>
      parseTurnResponse({
        answer: "OK",
        goal: { ...goal, action: "answer", sessionChange },
      }),
    ).toThrow();
    expect(() =>
      parseDecision({ ...route, action: "chat", sessionChange }),
    ).toThrow();
  });
});
