// Uses synthetic prompts only. No worker, database or automatic provider retries.
// An explicit --live run costs at most four calls to one selected model.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
require("ts-node/register/transpile-only");
const {
  EmployeeModel,
  EmployeeModelError,
} = require("../src/employees/employee-model.ts");
const { checkedDecision } = require("../src/employees/employee-routing.ts");
const {
  nativeModelPattern,
} = require("../src/employees/employee-model-catalog.ts");
const { failureText } = require("../src/employees/employee-failures.ts");
const args = process.argv.slice(2);
const [mode, key, flag, host] = args;
if (
  !["--check", "--live"].includes(mode) ||
  !nativeModelPattern.test(key) ||
  !(
    args.length === 2 ||
    (args.length === 4 &&
      flag === "--app2" &&
      /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(
        host,
      ))
  )
) {
  console.error(
    "Use --check or --live, followed by provider:model [--app2 root@hostname]",
  );
  process.exit(2);
}
const providerId = key.split(":")[0];
const name = {
  deepmind: "GEMINI_API_KEY",
  openai: "OPENAI_API_KEY",
  anthropic: "ANTHROPIC_API_KEY",
}[providerId];
const live = mode === "--live";
if (host) {
  // Follow the app2 release environment. Only the selected variable can cross
  // the SSH pipe, and only on explicit --live. Never print the SSH response.
  const remote = [
    "cd / && runuser -u proboxai -- env -i /usr/local/bin/node",
    ...["proboxai", "database", "minio", "anthropic", "telegram"].map(
      (file) => "--env-file=/etc/proboxai/" + file + ".env",
    ),
    "-e 'const value=process.env." +
      name +
      "?.trim(); if(!value) process.exit(42); process.stdout.write(" +
      (live ? "JSON.stringify(value)" : '"configured"') +
      ")'",
  ].join(" ");
  const result = spawnSync(
    "ssh",
    ["-T", "-o", "ForwardAgent=no", "-o", "ConnectTimeout=10", host, remote],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "inherit"],
      timeout: 60000,
      maxBuffer: 16384,
    },
  );
  if (result.status !== 0) {
    console.error(
      result.status === 42
        ? name + " is missing on app2."
        : "Could not read app2 configuration. Check the SSH destination and access.",
    );
    process.exit(1);
  }
  try {
    if (live) {
      const token = JSON.parse(result.stdout);
      if (typeof token !== "string" || !/^\S+$/.test(token)) throw new Error();
      process.env[name] = token;
    } else if (result.stdout !== "configured") throw new Error();
  } catch {
    console.error(
      "Unexpected SSH response. Check the remote shell configuration.",
    );
    process.exit(1);
  }
} else if (!process.env[name]?.trim()) {
  console.error(name + " is missing locally.");
  process.exit(1);
}
if (!live) {
  console.log(name + " is set. No provider calls made.");
  process.exit(0);
}
const route = {
  key,
  providerId,
  model: key.slice(providerId.length + 1),
  maxTokens: 4096,
  displayName: "Synthetic check",
};
const engine = new EmployeeModel();
const brief =
  "Recreate the same video I shared using GPT-6.3 Astra with high reasoning effort.";
const explanation = failureText("REPEATED_PLAN", "en");
const failure = {
  stage: "plan",
  attempts: 2,
  reason: "REPEATED_PLAN",
  explanation,
  facts: {
    searchesCompleted: 32,
    questionsAnswered: 1,
    sessionsCreated: 0,
    sessionsPlanned: 0,
  },
};
const work = {
  target: "A1",
  brief,
  status: "blocked",
  failure: { stage: "plan", reason: explanation },
  steps: [{ key: "plan", kind: "plan", state: "blocked" }],
};
const base = {
  employeeName: "Orbit",
  language: "en",
  history: [],
  step: "route",
  moreAssignments: false,
};
const quote = { role: "owner", text: brief };
const blocker = "What was the blocker?";
const cases = [
  [
    "Earlier video",
    {
      ...base,
      message: brief,
      assignments: [],
      history: [
        { role: "owner", text: "Did you make this video?" },
        { role: "employee", text: "That is the short clip about the bakery." },
        { role: "owner", text: "Which model did you use?" },
        { role: "employee", text: "I can't verify the model." },
      ],
      uploads: [
        {
          label: "U1",
          type: "video/mp4",
          from: "Did you make this video?",
          name: "bakery.mp4",
        },
      ],
    },
  ],
  ...["Do you remember the video task?", blocker].map((message) => [
    message,
    { ...base, message, focus: "A1", quote, assignments: [work] },
  ]),
];
let passed = 0,
  calls = 0;
try {
  for (const [label, input] of cases) {
    calls++;
    const { value } = await engine.decide(
      route,
      input,
      AbortSignal.timeout(30000),
    );
    const d = checkedDecision(input, value);
    const ok = input.focus
      ? ["chat", "status"].includes(d.action) &&
        ["A1", "none"].includes(d.target) &&
        !d.reply
      : d.action === "assign" &&
        d.deliverables.includes("video") &&
        d.upload === "U1" &&
        !d.question;
    console.log(label, ok ? "PASS" : "FAIL", d.action, d.upload ?? d.target);
    if (ok) passed++;
  }
  calls++;
  const { value } = await engine.generate(
    "chat",
    route,
    {
      employeeName: "Orbit",
      language: "en",
      step: "chat",
      origin: "owner",
      message: blocker,
      capabilities: [],
      topic: [quote],
      currentWork: {
        total: 1,
        items: [
          {
            brief,
            status: "blocked",
            step: "plan",
            completed: 40,
            steps: 41,
            retryAt: null,
            failure,
          },
        ],
      },
    },
    AbortSignal.timeout(45000),
  );
  const ok =
    typeof value === "string" &&
    /repeat|loop|same (?:steps|search)|no (?:new |further )?progress|stuck/i.test(
      value,
    ) &&
    /plan|search/i.test(value) &&
    /session|specialist|render|video (?:work|production|generation)/i.test(
      value,
    ) &&
    !value.includes("REPEATED_PLAN");
  if (ok) passed++;
  console.log("Blocker explanation", ok ? "PASS" : "REVIEW");
  if (typeof value === "string")
    console.log(
      value
        .replaceAll(process.env[name], "[redacted]")
        .replace(/\p{Cc}/gu, " ")
        .slice(0, 1000),
    );
} catch (e) {
  console.error(e instanceof EmployeeModelError ? e.code : "CHECK_FAILED");
} finally {
  if (host) delete process.env[name];
}
console.log(
  "Synthetic checks passed",
  passed,
  "of 4. Requests attempted",
  calls,
);
if (passed !== 4) process.exitCode = 1;
