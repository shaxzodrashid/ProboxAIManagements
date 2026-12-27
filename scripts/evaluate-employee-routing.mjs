// Explicit, bounded live evaluation. This does not load project data or start
// a worker. Each selected example makes one request without automatic retries.
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
require("ts-node/register/transpile-only");
const { EmployeeModel } = require("../src/employees/employee-model.ts");
const { checkedDecision } = require("../src/employees/employee-routing.ts");
const {
  decisionModels,
  decisionProviders,
  nativeModelPattern,
  providerKey,
} = require("../src/employees/employee-model-catalog.ts");
const [mode, requested, ...selection] = process.argv.slice(2);
const decisions = mode === "--live-decisions";
if (
  (decisions
    ? !decisionProviders.includes(requested)
    : mode !== "--live" || !nativeModelPattern.test(requested)) ||
  selection.some((n) => !/^\d+$/.test(n))
)
  throw new Error(
    "Use --live provider:model [case numbers] or --live-decisions openai|deepmind [case numbers]",
  );
const key = decisions ? requested + ":" + decisionModels[requested] : requested;
const providerId = key.split(":")[0],
  model = key.slice(providerId.length + 1);
if (!providerKey(providerId)) throw new Error("Missing provider key");
const planner = {
  key,
  providerId,
  model,
  maxTokens: 4096,
  displayName: "Synthetic evaluation",
};
const poster = {
  target: "A1",
  status: "running",
  brief:
    "Design the spring campaign poster with a headline and call to action.",
  steps: [{ key: "poster", kind: "session", state: "queued" }],
};
const report = {
  target: "A2",
  status: "running",
  brief: "Calculate office expenses for October.",
  steps: [{ key: "totals", kind: "analysis", state: "leased" }],
};
const standard = [
  ["Could you whip up a poster?", [], "assign", "none", "image"],
  ["Can you use Uzbek for the headline?", [report, poster], "revise", "A1"],
  ["Кстати, заголовок на узбекском сделай", [poster, report], "revise", "A1"],
  ["Hisobot tayyormi? Qancha ish qoldi?", [poster, report], "status", "A2"],
  ["What if we cancel the poster?", [poster], "chat", "A1"],
  ["A little punchier, please.", [poster], "revise", "A1"],
  [
    "Sarlavhani qisqartiring.",
    [
      poster,
      {
        ...poster,
        target: "A2",
        brief: "Design a winter campaign poster with a short headline.",
      },
    ],
    "clarify",
    "none",
  ],
  ["Would you recommend changing it?", [poster], "chat", "A1"],
  ["Останови только отчёт по расходам.", [poster, report], "cancel", "A2"],
  [
    "Faqat dushanba kuni.",
    [
      {
        ...report,
        status: "waiting",
        steps: [
          {
            kind: "question",
            key: "date",
            state: "review",
            question: "Qaysi kuni?",
          },
        ],
      },
    ],
    "answer",
    "A2",
  ],
];
// Extra conversation cases stay opt-in so a default run costs the same.
const examples = [
  ...standard,
  ["What have you been doing lately ?", [], "recap", "none"],
  [
    "Soo, do you want one ?",
    [],
    "chat",
    "none",
    null,
    [
      { role: "owner", text: "What have you been doing lately ?" },
      { role: "employee", text: "I have no active assignments." },
    ],
  ],
  ["Hello 👋", [], "chat", "none"],
  ["Чем ты занимался на этой неделе?", [], "recap", "none"],
  ["Oxirgi kunlarda nimalar qildingiz?", [], "recap", "none"],
  ["Please resend the report you sent on Monday.", [], "resend", "none"],
  ["Пришли ещё раз отчёт за понедельник в PDF.", [], "resend", "none"],
  [
    "Dushanba kuni yuborgan PDF hisobotingizni qayta yuboring.",
    [],
    "resend",
    "none",
  ],
];
const ids = selection.length
  ? [...new Set(selection.map(Number))]
  : standard.map((_, i) => i + 1);
if (ids.some((id) => !examples[id - 1]))
  throw new Error("Unknown example number");
const engine = new EmployeeModel();
let passed = 0,
  calls = 0;
for (const id of ids) {
  const [message, assignments, action, target, output, history = []] =
    examples[id - 1];
  const input = {
    employeeName: "Orbit",
    language: "en",
    message,
    assignments,
    history,
    step: "route",
    moreAssignments: false,
  };
  const before = Date.now();
  try {
    calls++;
    const { value } = await engine.decide(
      planner,
      input,
      AbortSignal.timeout(30000),
      decisions,
    );
    const answer = checkedDecision(input, value);
    const ok =
      answer.action === action &&
      (answer.target === target ||
        (action === "chat" && answer.target === "none")) &&
      (!output || answer.deliverables.includes(output)) &&
      !answer.reply?.toLowerCase().includes(input.employeeName.toLowerCase());
    if (ok) passed++;
    console.log(
      id,
      ok ? "PASS" : "FAIL",
      answer.action,
      answer.target,
      answer.confidence,
      answer.deliverables,
      Date.now() - before,
      "ms",
    );
  } catch (err) {
    console.error(id, err.code ?? "DECISION_FAILED");
    break;
  }
}
console.log(
  "Synthetic examples passed",
  passed,
  "of",
  ids.length,
  "requests",
  calls,
);
if (passed !== ids.length) process.exitCode = 1;
