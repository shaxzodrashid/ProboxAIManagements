import { randomUUID } from "node:crypto";
import { validatePlan } from "../src/employees/employee-contract";
import { sessionTarget } from "../src/employees/employee-session-policy";
import { validateSelection } from "../src/employees/employee-session-options";
import { ModelCatalogService } from "../src/sessions/model-catalog.service";
import { assignmentDigest } from "../src/employees/employee-tools";
import { interactionKey } from "../src/employees/employee-interactions";

const catalog = new ModelCatalogService();
const selected = catalog.resolve("openai");
const target = {
  taskId: randomUUID(),
  providerId: selected.providerId,
  model: selected.effectiveModel,
  reasoningEffort: selected.effectiveReasoningEffort,
  permissionMode: "ask-for-approval",
};
function plan(t: unknown) {
  return validatePlan({
    steps: [
      {
        key: "inspect",
        kind: "session",
        title: "Inspect",
        instruction: "Check project files",
        dependencies: [],
        target: t,
      },
    ],
  });
}
it("accepts all three permission modes without requiring a sandbox or job", () => {
  for (const permissionMode of [
    "ask-for-approval",
    "approve-for-me",
    "full-access",
  ]) {
    const choice = { ...target, permissionMode };
    const parsed = sessionTarget(choice);
    expect(parsed).toEqual({
      ...choice,
      sandbox: "workspace-write",
      inputRevisionIds: [],
    });
    expect(() => validateSelection(catalog, parsed)).not.toThrow();
    expect(plan(choice)).toMatchObject({ steps: [{ target: parsed }] });
  }
});
it.each([
  { permissionMode: undefined },
  { reasoningEffort: undefined },
  { model: undefined },
  { providerId: undefined },
  { permissionMode: "bypass" },
  { providerId: "gateway" },
  { cwd: "/another-project" },
  { sandbox: "danger-full-access" },
  { plugin: "video" },
  { inputRevisionIds: [randomUUID()] },
  { attachmentIds: [randomUUID()] },
  { jobId: randomUUID(), inputRevisionIds: [], permissionMode: "full-access" },
])(
  "rejects incomplete settings, injected paths and incompatible project or media options %j",
  (overrides) => {
    expect(() => plan({ ...target, ...overrides })).toThrow();
  },
);
it("reads earlier managed assignments without allowing new ones to skip selection", () => {
  const old = {
    taskId: target.taskId,
    jobId: randomUUID(),
    inputRevisionIds: [],
  };
  expect(sessionTarget(old)).toEqual(old);
  expect(() => plan(old)).toThrow();
});
it("refuses incompatible provider, model and effort without substituting defaults", () => {
  for (const change of [
    { providerId: "deepmind" },
    { model: "unpublished-model" },
    { reasoningEffort: "not-supported" },
  ])
    expect(() =>
      validateSelection(catalog, sessionTarget({ ...target, ...change })),
    ).toThrow("SESSION_SELECTION_UNAVAILABLE");
});
it("binds each setting and the shared board destination to the reviewed assignment", () => {
  const proposed = (changes: object, board = "board-a") =>
    assignmentDigest(
      sessionTarget({ ...target, ...changes }),
      "Review",
      undefined,
      board,
    );
  for (const change of [
    { model: "other" },
    { reasoningEffort: "other" },
    { permissionMode: "full-access" },
    { providerId: "anthropic" },
    { sandbox: "read-only" },
  ])
    expect(proposed(change)).not.toBe(proposed({}));
  expect(proposed({}, "board-b")).not.toBe(proposed({}));
});
it("binds a one-time decision to the visible tool arguments and live eligibility", () => {
  const request = {
    id: randomUUID(),
    threadId: randomUUID(),
    turnId: randomUUID(),
    expiresAt: new Date().toISOString(),
    kind: "mcp" as const,
    canApprove: true,
    summary: "tasks.read",
    argumentsPreview: '{"task":"A"}',
  };
  expect(interactionKey(request)).not.toEqual(
    interactionKey({ ...request, argumentsPreview: '{"task":"B"}' }),
  );
  expect(interactionKey(request)).not.toEqual(
    interactionKey({ ...request, canApprove: false }),
  );
});
