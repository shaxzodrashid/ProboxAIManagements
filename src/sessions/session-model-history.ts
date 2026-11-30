import type { Prisma } from "@prisma/client";
import { record } from "./safe-session-event";

export function modelDisplayName(snapshot: unknown, model: string | null) {
  const models = record(record(snapshot).provider).models;
  if (Array.isArray(models)) {
    const name = models
      .map(record)
      .find((entry) => entry.id === model)?.displayName;
    if (typeof name === "string" && name) return name;
  }
  return model;
}

function identity(value: unknown) {
  const { providerId, model, displayName } = record(value);
  if (typeof providerId !== "string" || typeof model !== "string" || !model)
    return null;
  return {
    providerId,
    model,
    displayName:
      typeof displayName === "string" && displayName ? displayName : model,
  };
}

/** Idle edits become one confirmed transition when the next distinct turn is accepted. */
export async function sessionModelChanges(
  tx: Prisma.TransactionClient,
  sessionId: string,
) {
  const edits = await tx.sessionEvent.findMany({
    where: { sessionId, type: "session.model-selection" },
    select: { sequence: true, rawPayload: true },
    orderBy: { sequence: "asc" },
  });
  if (!edits.length) return [];
  const acceptances = await tx.sessionEvent.findMany({
    where: {
      sessionId,
      type: "session.state",
      turnId: { not: null },
      rawPayload: { path: ["turnStatus"], equals: "QUEUED" },
    },
    select: { id: true, turnId: true, sequence: true, createdAt: true },
    orderBy: { sequence: "asc" },
  });
  const seen = new Set<string>();
  const changes = [];
  let cursor = 0;
  for (const { id, turnId, sequence, createdAt } of acceptances) {
    if (!turnId || seen.has(turnId)) continue;
    const start = cursor;
    while (cursor < edits.length && edits[cursor]!.sequence < sequence)
      cursor++;
    if (seen.size && cursor > start) {
      const previous = identity(record(edits[start]!.rawPayload).previous);
      const effective = identity(
        record(edits[cursor - 1]!.rawPayload).effective,
      );
      if (
        previous &&
        effective &&
        (previous.model !== effective.model ||
          previous.providerId !== effective.providerId)
      )
        changes.push({ id, turnId, sequence, createdAt, previous, effective });
    }
    seen.add(turnId);
  }
  return changes;
}
