// Read-only app2 preflight. Never print prompts, provider keys or tool arguments.
import { PrismaClient } from "@prisma/client";
import { readdirSync } from "node:fs";
import { employeeExecutor } from "../dist/employees/employee-session-policy.js";

const db = new PrismaClient();
const migrations = [
  "20261213000000_employee_chat_memory_search",
  "20261213010000_employee_and_library_identity",
  "20261214000000_employee_action_review",
  "20261228020000_employee_priorities",
  "20261228030000_employee_progress",
  "20261229000000_telegram_project_agents",
  "20261229010000_user_locale",
  "20261230000000_employee_personal_memory",
  "20261230010000_media_session_dispatch",
  "20261231000000_employee_issue_reports",
  "20270101000000_employee_owner_reactions",
  "20270101000100_employee_conversation_reliability",
  "20270101000200_employee_project_path_sources",
  "20270102000000_employee_delivery_binding",
  "20270102010000_employee_deletion_versions",
  "20270102020000_employee_issue_links",
];
const mode = process.argv[2] ?? "inspect";
try {
  if (!["inspect", "idle", "ready"].includes(mode))
    throw Error("Unknown rollout phase");
  const expected = new Set(
    readdirSync(new URL("../prisma/migrations/", import.meta.url), {
      withFileTypes: true,
    })
      .filter((d) => d.isDirectory())
      .map((d) => d.name),
  );
  const history =
    await db.$queryRaw`SELECT migration_name,finished_at,rolled_back_at FROM "_prisma_migrations"`;
  const applied = new Set(
    history
      .filter((r) => r.finished_at && !r.rolled_back_at)
      .map((r) => r.migration_name),
  );
  const pending = [...expected].filter((name) => !applied.has(name));
  if (
    migrations.some((name) => !expected.has(name)) ||
    history.some((r) => !r.finished_at && !r.rolled_back_at) ||
    [...applied].some((name) => !expected.has(name)) ||
    pending.some((name) => !migrations.includes(name)) ||
    (mode === "ready" && pending.length)
  )
    throw Error(
      "Unexpected migration history. Pending: " +
        (pending.join(", ") || "none") +
        ". Check prisma migrate status.",
    );

  const [turns, leases, schedules, jobs] = await db.$transaction(
    [
      db.proboxAiTurn.count({
        where: { status: { in: ["RUNNING", "QUEUED"] } },
      }),
      db.employeeWork.count({
        where: { state: "leased", leaseUntil: { gt: new Date() } },
      }),
      db.employeeSchedule.count({
        where: { enabled: true, employee: { paused: false } },
      }),
      db.$queryRaw`
      SELECT r.id AS "runId",e."projectId",e.paused,w.kind,w.state,
        CASE WHEN w.result IN ('CALL_BUDGET_EXHAUSTED','DAILY_BUDGET_EXHAUSTED',
            'MODEL_UNAVAILABLE','MODEL_RATE_LIMITED','MODEL_RESPONSE_INVALID','MODEL_UNCONFIGURED')
            AND w."artifactId" IS NULL AND w.decision IS NULL
          THEN w.result ELSE NULL END AS "legacyWait",
        w."dueAt",w.attempts
      FROM "EmployeeWork" w JOIN "EmployeeRun" r ON r.id=w."runId"
        JOIN "EmployeeTopic" t ON t.id=r."topicId" JOIN "ProjectEmployee" e ON e.id=t."employeeId"
      WHERE r."policyRevision"=e.revision AND r.status IN ('queued','running','waiting','blocked')
        AND (w.state IN ('queued','leased') OR
          (w.state='blocked' AND w."artifactId" IS NULL AND w.decision IS NULL AND w.result IN
            ('CALL_BUDGET_EXHAUSTED','DAILY_BUDGET_EXHAUSTED','MODEL_UNAVAILABLE',
             'MODEL_RATE_LIMITED','MODEL_RESPONSE_INVALID','MODEL_UNCONFIGURED')))
      ORDER BY r.id,w."dueAt",w.id`,
    ],
    { isolationLevel: "RepeatableRead" },
  );
  console.log(
    "Migrations applied:",
    applied.size,
    "pending:",
    pending.join(", ") || "none",
  );
  console.log(
    "Active turns:",
    turns,
    "live employee leases:",
    leases,
    "enabled schedules:",
    schedules,
  );
  console.log(
    "Isolated Session executor configuration:",
    employeeExecutor()
      ? "present, still needs a live test"
      : "missing or incomplete",
  );
  if (mode !== "ready") {
    console.log(
      "Open steps, including dependencies and paused work:",
      jobs.length,
    );
    for (const job of jobs) console.log(JSON.stringify(job));
    console.log(
      "Unpaused legacy waits eligible for release:",
      jobs.filter((j) => j.legacyWait && !j.paused).length,
    );
    console.log(
      "Unpaused work can incur provider charges when consumers restart.",
    );
    if (mode === "idle" && (turns || leases))
      throw Error("Wait for active work to finish and rerun.");
    if (mode === "idle" && process.env.PROBOXAI_EMPLOYEE_WORKER === "off")
      throw Error(
        "This installation uses separate consumers. Drain and coordinate them before migrating.",
      );
  }
} catch (error) {
  console.error(
    error?.constructor === Error
      ? error.message
      : "Unable to inspect the employee database. Check the release environment and DB access.",
  );
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
