import type { EmployeeWork, ProjectEmployee } from "@prisma/client";
import type { Tx } from "../src/employees/employee-access";
import { workProgress, progressText } from "../src/employees/employee-chat";
import type { PlanStep } from "../src/employees/employee-contract";
import {
  failureCode,
  failureText,
  stepFailure,
} from "../src/employees/employee-failures";
import {
  contextSources,
  planningRows,
} from "../src/employees/employee-planning";
import {
  checkedDecision,
  parseDecision,
  type RoutingInput,
} from "../src/employees/employee-routing";
import type { SearchHit } from "../src/employees/employee-search";

const agent = {
  id: "private",
  capabilities: ["search", "analysis"],
} as ProjectEmployee;
const plan = {
  runId: "r",
  dependencies: [],
  sourceRefs: [],
  target: { deliverables: ["video"] },
} as unknown as EmployeeWork;
function search(key: string, instruction: string): PlanStep {
  return { kind: "search", key, instruction, title: key, dependencies: [] };
}
function hit(id: string, type = "message"): SearchHit {
  return { type, id, version: "1", title: id, at: "", href: "", excerpt: "" };
}

describe("Agent failure reporting", () => {
  it("accounts for all 41 displayed steps and can explain a planning failure without a provider", async () => {
    const done = (kind: string, i: number) => ({
      id: kind + i,
      key: kind + i,
      kind,
      state: "done",
      dependencies: [],
      interactions: [],
      artifactId: null,
      decision: null,
    });
    const work = [
      done("route", 0),
      ...Array.from({ length: 7 }, (_, i) => done("plan", i)),
      ...Array.from({ length: 32 }, (_, i) => done("search", i)),
      done("question", 0),
      {
        ...done("plan", 7),
        state: "blocked",
        result: "REPEATED_PLAN",
        attempts: 4,
      },
    ];
    const tx = {
      employeeRun: {
        findMany: async () => [
          {
            id: "r",
            revision: 1,
            status: "blocked",
            message: { text: "Recreate the video." },
            work,
            events: [],
          },
        ],
      },
    } as unknown as Tx;
    const progress = await workProgress(tx, agent, { initiativeId: "i" });
    expect(progress.items[0]).toMatchObject({
      completed: 40,
      steps: 41,
      step: "plan",
      status: "blocked",
      retryAt: null,
      failure: {
        stage: "plan",
        reason: "REPEATED_PLAN",
        attempts: 4,
        facts: {
          searchesCompleted: 32,
          questionsAnswered: 1,
          sessionsPlanned: 0,
          sessionsCreated: 0,
        },
      },
    });
    const text = progressText(progress, "en", "UTC");
    for (const fact of [
      "40/41",
      "repeating earlier steps",
      "32 searches",
      "received your clarification",
      "hadn’t started a specialist Session",
    ])
      expect(text).toContain(fact);
    expect(text).not.toMatch(/retry automatically|REPEATED_PLAN/);
    for (const language of ["ru", "uz"] as const) {
      const translated = progressText(progress, language, "UTC");
      expect(translated).toContain(failureText("REPEATED_PLAN", language));
      expect(translated).toContain("32");
      expect(translated).not.toMatch(/REPEATED_PLAN|searches/);
    }
    work.push({
      ...done("session", 0),
      artifactId: "session",
    } as unknown as (typeof work)[number]);
    expect(
      progressText(
        await workProgress(tx, agent, { initiativeId: "i" }),
        "en",
        "UTC",
      ),
    ).not.toContain("hadn’t started");
  });

  it("distinguishes an unconfirmed Session stop from a successful cancellation", async () => {
    const tx = {
      employeeRun: {
        findMany: async () => [
          {
            id: "stopped",
            status: "needs_verification",
            message: { text: "Prepare an export" },
            work: [],
          },
        ],
      },
    } as unknown as Tx;
    const progress = await workProgress(tx, agent, { initiativeId: "stopped" });
    expect(progress.items[0]).toMatchObject({
      status: "needs_verification",
      retryAt: null,
      failure: { stage: "session", reason: "SESSION_STOP_UNCONFIRMED" },
    });
    const text = progressText(progress, "en", "UTC");
    expect(text).toContain("couldn’t confirm");
    expect(text).not.toMatch(/retry automatically|Cancelled/);
  });

  it("keeps private error content and review proposals out of permanent messages", () => {
    for (const value of [
      "raw model payload",
      "toString",
      "__proto__",
      "MODEL_CUSTOMER_SPECIFIC",
    ]) {
      expect(failureCode(value)).toBeNull();
      expect(failureText(value, "en")).toContain(
        "don’t have a confirmed cause",
      );
      expect(failureText(value, "en")).not.toContain(value);
    }
    const result = "Confidential proposal text";
    expect(stepFailure({ decision: "deny", result })).toBe("OWNER_DECLINED");
    expect(stepFailure({ decision: "auto_denied", result })).toBe(
      "AUTO_DENIED",
    );
    expect(stepFailure({ decision: null, result })).toBeNull();
  });

  it("reports a failed branch while its independent sibling is still working", async () => {
    const row = {
      id: "r",
      status: "running",
      message: { text: "Two tasks" },
      work: [
        {
          kind: "search",
          key: "failed",
          state: "blocked",
          result: "SOURCE_CHANGED",
          interactions: [],
        },
        {
          kind: "analysis",
          key: "sibling",
          state: "leased",
          leaseUntil: new Date(Date.now() + 60000),
          interactions: [],
        },
      ],
    };
    const tx = {
      employeeRun: { findMany: async () => [row], count: async () => 1 },
    } as unknown as Tx;
    const progress = await workProgress(tx, agent);
    expect(progress.items[0]).toMatchObject({
      status: "running",
      step: "analysis",
      failure: { stage: "search", reason: "SOURCE_CHANGED" },
    });
    expect(progressText(progress, "en", "UTC")).toContain("A source changed");
  });
});

describe("Agent recovery and source selection", () => {
  it("reuses a prior search in a mixed plan and redirects dependent steps to the executed key", () => {
    const prior = [search("old", "O‘ZBEK   Video")];
    const step = { ...plan, dependencies: ["old"] };
    const proposed = search("again", " o'zbek video ");
    expect(
      planningRows(step, agent, { steps: [proposed] }, [], prior),
    ).toBeNull();
    const rows = planningRows(
      step,
      agent,
      {
        steps: [
          proposed,
          search("new", "new link"),
          {
            kind: "analysis",
            key: "read",
            instruction: "Write it up",
            title: "Review",
            dependencies: ["again", "new"],
          },
        ],
      },
      [],
      prior,
    );
    expect(rows?.map((r) => r.key)).toEqual(["new", "read"]);
    expect(rows?.[1]?.dependencies).toEqual(["old", "new"]);
    const duplicates = planningRows(
      plan,
      agent,
      { steps: [proposed, ...prior] },
      [],
      [],
    );
    expect(duplicates?.filter((r) => r.kind === "search")).toHaveLength(1);
  });

  it("stops new wording after two search rounds with no new evidence but accepts a new passage", () => {
    const refs = [hit("original")];
    const round = (emptySearches: number) =>
      ({
        ...plan,
        target: { searchOnly: true, emptySearches, deliverables: ["video"] },
        sourceRefs: refs,
      }) as unknown as EmployeeWork;
    const next = { steps: [search("fresh", "a new spelling")] };
    const first = planningRows(round(0), agent, next, refs, []);
    expect(first?.at(-1)?.target).toMatchObject({
      searchOnly: true,
      emptySearches: 1,
    });
    expect(
      planningRows(
        round(1),
        agent,
        next,
        [...refs, hit("memory", "memory")],
        [],
      ),
    ).toBeNull();
    const found = planningRows(
      round(1),
      agent,
      next,
      [{ ...refs[0]!, start: 75 }],
      [],
    );
    expect(found?.at(-1)?.target).toMatchObject({
      searchOnly: true,
      emptySearches: 0,
    });
    expect(
      planningRows(
        round(1),
        agent,
        {
          steps: [
            {
              kind: "question",
              instruction: "Which clip?",
              key: "ask",
              title: "File",
              dependencies: [],
            },
          ],
        },
        refs,
        [],
      ),
    ).not.toBeNull();
  });

  it("keeps the original upload, late video files and exact hits in the 16-source window", () => {
    const hits = Array.from({ length: 22 }, (_, i) => hit(String(i)));
    hits[16] = hit("file1", "file");
    hits[17] = hit("file2", "file");
    hits[19] = hit("job", "job");
    hits[20]!.match = "exact";
    hits[21] = hit("owner", "attachment");
    const selected = contextSources(
      { ...plan, sourceRefs: hits.slice(0, 19) } as unknown as EmployeeWork,
      hits,
    );
    expect(selected).toHaveLength(16);
    expect(selected.map((h) => h.id)).toEqual(
      expect.arrayContaining(["file1", "file2", "job", "20", "owner"]),
    );
    expect(hits[0]!.id).toBe("0");
  });

  it("accepts only the current turn's high-confidence upload labels on eligible actions", () => {
    const input: RoutingInput = {
      step: "route",
      employeeName: "Agent",
      message: "Use the clip I sent.",
      language: "en",
      history: [],
      assignments: [],
      moreAssignments: false,
      uploads: [
        { name: "one.mp4", type: "video/mp4", from: "Here", label: "U1" },
      ],
    };
    const raw = {
      action: "assign",
      target: "none",
      language: "en",
      confidence: 0.99,
      deliverables: ["video"],
      upload: "U1",
    };
    expect(checkedDecision(input, parseDecision(raw)).upload).toBe("U1");
    for (const upload of ["real-id", "U0", "U01", "U100", true])
      expect(() => parseDecision({ ...raw, upload })).toThrow();
    for (const patch of [
      { upload: "U2" },
      { confidence: 0.76 },
      { useLastReply: true },
      { action: "status", deliverables: [] },
      { deliverables: ["schedule"] },
    ])
      expect(
        checkedDecision(input, parseDecision({ ...raw, ...patch })).action,
      ).toBe("clarify");
    for (const change of [{ uploads: [] }, { attachmentCount: 1 }])
      expect(
        checkedDecision({ ...input, ...change }, parseDecision(raw)).action,
      ).toBe("clarify");
    const selected = {
      ...input,
      focus: "A1",
      assignments: [
        {
          target: "A1",
          brief: "Clip",
          status: "waiting",
          steps: [{ kind: "question", state: "review", key: "pick" }],
        },
      ],
    };
    const answer = parseDecision({
      ...raw,
      action: "answer",
      target: "A1",
      deliverables: [],
    });
    expect(checkedDecision(selected, answer)).toEqual(answer);
    selected.assignments[0]!.status = "needs_verification";
    expect(checkedDecision(selected, answer).action).toBe("clarify");
  });
});
