import { BadRequestException } from "@nestjs/common";
import { employeeAccess, type Scope, type Tx } from "./employee-access";
import { fingerprint } from "./employee-contract";
import { EmployeeModelCatalog } from "./employee-model-catalog";
import { pluginDirectory } from "./employee-plugins";

export const inboxViews = ["all", "conversation", "settings"];
export type InboxView = "all" | "conversation" | "settings";
export function inboxView(input: unknown): InboxView {
  if (input === undefined || input === "all") return "all";
  if (input === "settings" || input === "conversation") return input;
  throw new BadRequestException("Unknown employee view");
}

// Use the same repeatable-read view for the permission check, cursor and rows.
// A new employee or changed grants invalidate even a previously empty inbox.
export async function inboxHead(
  tx: Tx,
  actor: Scope,
  projectId: string,
  view: InboxView = "all",
) {
  const grants = await employeeAccess(tx, actor, projectId);
  const e = await tx.projectEmployee.findUnique({
    where: { projectId_ownerId: { projectId, ownerId: actor.id } },
    include: { inboxClock: true },
  });
  const catalog = await EmployeeModelCatalog.load(tx);
  // Plugin changes do not write to the agent inbox clock. Scope the
  // projection to Settings so ordinary conversation polling stays cheap.
  const pluginConnections =
    view === "settings"
      ? await pluginDirectory(tx, { projectId, userId: actor.id })
      : null;
  // Expiration changes the readable source set without a database write.
  const expiry = e
    ? await tx.employeeMemory.findFirst({
        where: { employeeId: e.id, expiresAt: { gt: new Date() } },
        orderBy: { expiresAt: "asc" },
        select: { expiresAt: true },
      })
    : null;
  const epoch = fingerprint([
    "employee-v5",
    expiry?.expiresAt,
    view,
    actor.workspaceId,
    actor.id,
    projectId,
    e?.id,
    [...grants].sort(),
    catalog.runtime(null),
    pluginConnections,
    !!process.env.PROBOXAI_PLUGIN_IMAGE,
  ]);
  const clock = e?.inboxClock;
  const revision = clock
    ? view === "conversation"
      ? clock.conversationRevision
      : view === "settings"
        ? clock.settingsRevision
        : clock.revision
    : 0n;
  return {
    grants,
    e,
    catalog,
    pluginConnections,
    cursor: epoch + "." + revision,
    nextExpiry: expiry?.expiresAt?.getTime() ?? Infinity,
    changes(after?: string, refreshRuns?: string) {
      if (
        typeof after !== "string" ||
        !/^[a-f0-9]{64}\.\d{1,19}$/.test(after) ||
        !after.startsWith(epoch + ".")
      )
        return;
      const baseline = BigInt(after.slice(65));
      if (baseline > revision) return;
      const gap =
        revision === baseline ? 0n : (clock?.revision ?? 0n) - baseline;
      const history = e?.inboxClock?.history ?? [];
      if (gap < 0n || gap > history.length) return;
      const keys = new Set(history.slice(0, Number(gap)));
      if (keys.has("reset")) return;
      // Expiry can change a projected lease or review state without a write.
      // These hints can only select rows within the authorized run window.
      if (refreshRuns !== undefined) {
        if (
          typeof refreshRuns !== "string" ||
          refreshRuns.length > 61 * 37 ||
          !/^[a-f0-9-]{36}(,[a-f0-9-]{36}){0,60}$/.test(refreshRuns)
        )
          throw new BadRequestException("Invalid employee run list");
        for (const id of refreshRuns.split(",")) keys.add("r:" + id);
      }
      const ids = (prefix: string) =>
        [...keys]
          .filter((key) => key.startsWith(prefix))
          .map((key) => key.slice(2));
      const messageIds = keys.has("sources") ? undefined : ids("m:");
      const runIds =
        keys.has("sources") || keys.has("runs") ? undefined : ids("r:");
      return {
        settings: keys.has("settings"),
        schedules: view !== "conversation" && keys.has("schedules"),
        messages: view !== "settings" && messageIds?.length !== 0,
        runs: view !== "settings" && runIds?.length !== 0,
        messageIds,
        runIds,
      };
    },
  };
}
