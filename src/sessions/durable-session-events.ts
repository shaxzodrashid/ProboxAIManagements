import { Prisma } from "@prisma/client";
import { ProboxAiRunner } from "./proboxai-runner.service";
import { record } from "./safe-session-event";

/** Caller holds the session lock; sequence/hash and payload commit in the same transaction. */
export async function appendSessionEvent(
  tx: Prisma.TransactionClient,
  sessionId: string,
  turnId: string | null,
  type: string,
  payload: Prisma.InputJsonValue,
  archive?: {
    payload: Prisma.InputJsonValue;
    hash: string;
    policyVersion: number;
  },
) {
  const { lastSequence: sequence } = await tx.proboxAiSession.update({
    where: { id: sessionId },
    data: { lastSequence: { increment: 1 } },
    select: { lastSequence: true },
  });
  const previous = await tx.sessionEvent.findFirst({
    where: { sessionId },
    orderBy: { sequence: "desc" },
    select: { payloadHash: true },
  });
  const { projectionVersion, item } = record(payload);
  return tx.sessionEvent.create({
    select: { sequence: true, type: true },
    data: {
      sessionId,
      turnId,
      sequence,
      type,
      rawPayload: payload,
      ...(archive
        ? {
            archivePayload: archive.payload,
            archiveHash: archive.hash,
            archivePolicyVersion: archive.policyVersion,
          }
        : {}),
      projectionVersion:
        projectionVersion === 4
          ? 4
          : ["item.started", "item.updated", "item.completed"].includes(type) &&
              projectionVersion === 3 &&
              record(item).type === "command_execution"
            ? 3
            : type === "item.completed" && projectionVersion === 2
              ? 2
              : 1,
      previousHash: previous?.payloadHash,
      payloadHash: ProboxAiRunner.hash(
        JSON.stringify(payload),
        previous?.payloadHash,
      ),
    },
  });
}
