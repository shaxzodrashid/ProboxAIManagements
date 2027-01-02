import { setTimeout as delay } from "node:timers/promises";
import type { EmployeeWorker } from "../src/employees/employee-worker";
import type { PrismaService } from "../src/prisma/prisma.service";

// A temporarily empty queue is not a terminal state. Respect the actual
// retry deadline, leave leases intact, and never launch a proposed Session.
export async function settleLiveRun(
  db: PrismaService,
  worker: EmployeeWorker,
  runId: string,
  proposalOnly = false,
) {
  const until = Date.now() + 90_000;
  for (let iteration = 0; iteration < 48; iteration++) {
    const run = await db.employeeRun.findUniqueOrThrow({
      where: { id: runId },
      include: { work: true },
    });
    if (proposalOnly && run.work.some((w) => w.kind === "session")) return run;
    if (
      [
        "completed",
        "blocked",
        "waiting",
        "cancelled",
        "superseded",
        "needs_verification",
      ].includes(run.status)
    )
      return run;
    if (Date.now() >= until) break;
    if (await worker.one()) continue;
    const retry = run.work
      .filter((w) => w.state === "queued" && +w.dueAt > Date.now())
      .sort((a, b) => +a.dueAt - +b.dueAt)[0];
    if (retry) {
      console.info("Scheduled retry", {
        kind: retry.kind,
        reason: retry.result?.match(/^[A-Z_]+$/u)?.[0],
      });
      if (+retry.dueAt >= until) break;
    }
    await delay(retry ? Math.max(50, +retry.dueAt - Date.now() + 10) : 100);
  }
  throw new Error("Synthetic run did not settle within its allowance");
}

// Test-only transport for the legacy conversation and scheduled probes,
// including the separate worker process. Never follow or log a provider URL.
export function syntheticTransport(
  route: string,
  fetcher: typeof fetch,
  allowance: number,
  fixture?: string,
): typeof fetch {
  const [provider, ...parts] = route.split(":");
  const model = parts.join(":");
  const endpoint =
    provider === "openai"
      ? "https://api.openai.com/v1/responses"
      : provider === "anthropic"
        ? "https://api.anthropic.com/v1/messages"
        : provider === "deepmind"
          ? "https://generativelanguage.googleapis.com/v1beta/models/" +
            encodeURIComponent(model) +
            ":generateContent"
          : null;
  if (
    !endpoint ||
    !model ||
    !Number.isSafeInteger(allowance) ||
    allowance < 1 ||
    allowance > 32 ||
    (fixture &&
      !/^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/u.test(fixture))
  )
    throw new Error("Invalid synthetic evaluation settings");
  return async (url, init) => {
    if (fixture && String(url) === fixture) return fetcher(url, init);
    if (
      String(url) !== endpoint ||
      allowance <= 0 ||
      init?.method !== "POST" ||
      init.redirect !== "error" ||
      typeof init.body !== "string"
    )
      throw new Error("Unexpected synthetic evaluation transport");
    const body = JSON.parse(init.body);
    const tokens =
      provider === "openai"
        ? body.max_output_tokens
        : provider === "anthropic"
          ? body.max_tokens
          : body.generationConfig?.maxOutputTokens;
    if (
      (provider === "openai" && body.store !== false) ||
      (provider !== "deepmind" && body.model !== model) ||
      !Number.isSafeInteger(tokens) ||
      tokens <= 0 ||
      tokens > 8192
    )
      throw new Error("Unexpected synthetic evaluation model");
    allowance--;
    return fetcher(url, init);
  };
}
