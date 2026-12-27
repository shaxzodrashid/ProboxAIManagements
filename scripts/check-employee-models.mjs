// Run from the built API release with the worker's environment.
// No briefs, user settings or projects are read, and no database rows are written.
import { PrismaClient } from "@prisma/client";
import { EmployeeModelCatalog } from "../dist/employees/employee-model-catalog.js";
import {
  EmployeeModel,
  EmployeeModelError,
} from "../dist/employees/employee-model.js";

const [mode, ...requested] = process.argv.slice(2);
if (mode && mode !== "--live") {
  console.error(
    "Usage: node scripts/check-employee-models.mjs [--live [provider:model ...]]",
  );
  process.exit(2);
}
const db = new PrismaClient();
try {
  const catalog = await EmployeeModelCatalog.load(db);
  const { planner, worker } = catalog.resolve();
  const { defaultDecisionProvider, decisionProviders } = catalog.runtime(null);
  console.log(
    "Decision provider default",
    defaultDecisionProvider,
    "eligible providers",
    decisionProviders.join(", ") || "none",
  );
  const routes = new Map(catalog.models.map((r) => [r.key, r]));
  for (const route of [planner, worker])
    if (route) routes.set(route.key, route);
  console.log(
    "Default planner",
    planner?.key ?? "unconfigured",
    "worker",
    worker?.key ?? "unconfigured",
  );
  const defaults = [];
  if (planner?.providerId === "gateway") {
    defaults.push(planner.key);
    if (worker) defaults.push(worker.key);
  } else {
    for (const provider of ["openai", "anthropic", "deepmind"]) {
      const available = catalog.models.filter((r) => r.providerId === provider);
      const route = planner?.providerId === provider ? planner : available[0];
      console.log(
        provider,
        available.length,
        "eligible models",
        route?.key ?? "check shared key and catalog",
      );
      if (route) defaults.push(route.key);
    }
  }
  if (mode !== "--live") {
    console.log("Configuration only. Use --live for synthetic model calls.");
    if (!planner || !worker) process.exitCode = 1;
  } else {
    const checks = new Set(requested.length ? requested : defaults);
    if (!checks.size) process.exitCode = 1;
    for (const key of checks) {
      const route = routes.get(key);
      if (!route) {
        console.error("Requested model is missing or unavailable.");
        process.exitCode = 1;
        continue;
      }
      try {
        const result = await new EmployeeModel().generate(
          "plan",
          route,
          {
            employeeName: "Synthetic check",
            mandate: "Respond briefly.",
            capabilities: [],
            remainingCalls: 0,
            message:
              "Respond to this simple greeting with the exact answer PROBOX_READY.",
          },
          AbortSignal.timeout(45000),
        );
        if (result.value?.answer !== "PROBOX_READY")
          throw new EmployeeModelError("MODEL_RESPONSE_INVALID");
        console.log(key, "PASS");
      } catch (error) {
        console.error(
          key,
          error instanceof EmployeeModelError ? error.code : "CHECK_FAILED",
        );
        process.exitCode = 1;
      }
    }
  }
} catch {
  console.error(
    "Employee catalog check failed. Check the database and release build.",
  );
  process.exitCode = 1;
} finally {
  await db.$disconnect();
}
