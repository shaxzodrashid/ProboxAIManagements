import { setTimeout as delay } from "node:timers/promises";
import { PrismaService } from "../prisma/prisma.service";
import { indexBatch } from "./employee-index";
import { searchMode } from "./employee-encoder";

async function main() {
  const db = new PrismaService();
  const signal = new AbortController();
  for (const event of ["SIGTERM", "SIGINT"] as const)
    process.once(event, () => signal.abort());
  const projects = (process.env.PROBOXAI_SEARCH_PROJECTS ?? "")
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p && searchMode(p) !== "lexical");
  if (!projects.length) throw new Error("Configure a pilot project first");
  try {
    do {
      const employees = await db.projectEmployee.findMany({
        where: {
          paused: false,
          projectId: { in: projects },
          capabilities: { has: "search" },
        },
        select: { id: true },
      });
      let published = 0;
      for (const e of employees) {
        if (signal.signal.aborted) break;
        try {
          published += await indexBatch(db, e.id, signal.signal);
        } catch {
          if (process.argv.includes("--once")) process.exitCode = 1;
          if (!signal.signal.aborted)
            console.warn("Employee search indexing deferred");
        }
      }
      if (published)
        console.log(
          JSON.stringify({
            event: "employee_search_indexed",
            sources: published,
          }),
        );
      if (!published && process.argv.includes("--once")) break;
      await delay(published ? 50 : 15000, undefined, {
        signal: signal.signal,
      }).catch(() => {});
    } while (!signal.signal.aborted);
  } finally {
    await db.$disconnect();
  }
}
void main().catch(() => {
  console.error("Employee search indexer unavailable");
  process.exitCode = 1;
});
