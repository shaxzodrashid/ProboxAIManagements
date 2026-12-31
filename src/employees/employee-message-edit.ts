import { ConflictException } from "@nestjs/common";
import type { Tx } from "./employee-access";
import type { InboxItem } from "./employee-conversation";
import { fingerprint } from "./employee-contract";
import { refsJson, sourceRefs, type SourceRef } from "./employee-search";
import type { TurnReply } from "./employee-turn-contract";

// Scope an edit to a specific owner reply and version, never an arbitrary ID.
// Existing external deliveries, shared evidence, decisions and attachments
// cannot be changed by a conversational correction.
export async function editableReply(
  tx: Tx,
  s: InboxItem,
  employeeId: string,
  id: string,
) {
  const target = s.target as {
    readOnly?: boolean;
    unavailableQuote?: boolean;
    quotedEditRevision?: number;
  } | null;
  if (
    s.kind !== "route" ||
    s.run.message.role !== "owner" ||
    s.run.message.replyToId !== id ||
    s.run.deliveryChannel !== "app" ||
    s.dependencies.length ||
    target?.readOnly ||
    target?.unavailableQuote ||
    target?.quotedEditRevision === undefined
  )
    return;
  const m = await tx.employeeMessage.findFirst({
    where: {
      id,
      topicId: s.run.topicId,
      topic: { employeeId },
      role: "employee",
      editRevision: target.quotedEditRevision,
      sequence: { lt: s.run.message.sequence },
      attachments: { none: {} },
      resultWork: {
        kind: "chat",
        state: "done",
        artifactId: null,
        decision: null,
        run: {
          status: "completed",
          lane: "chat",
          deliveryChannel: "app",
          telegramDeliveries: { none: {} },
        },
      },
    },
    select: {
      id: true,
      text: true,
      requestKey: true,
      editRevision: true,
      resultWork: {
        select: {
          id: true,
          runId: true,
          result: true,
          digest: true,
          sourceRefs: true,
          target: true,
        },
      },
    },
  });
  const work = m?.resultWork;
  const prior = sourceRefs(work?.sourceRefs);
  const receipt = work?.target as Record<string, unknown> | null;
  if (
    !m ||
    !work ||
    !work.result ||
    work.result.length > 6000 ||
    (prior.length ? !!m.text : work.result !== m.text) ||
    m.requestKey !== work.runId + ":result:" + work.id ||
    prior.some((ref) => ref.type !== "memory" && ref.type !== "experience") ||
    receipt?.resent ||
    receipt?.goal ||
    receipt?.memoryAction ||
    receipt?.editReceipt
  )
    return;
  return {
    m,
    work,
    prior,
    version: fingerprint([
      s.run.message.id,
      id,
      m.editRevision,
      work.digest,
      work.result,
      refsJson(prior),
    ]),
  };
}

export async function editReply(
  tx: Tx,
  s: InboxItem,
  employeeId: string,
  edit: NonNullable<TurnReply["edit"]>,
  refs: SourceRef[],
) {
  const original = await editableReply(tx, s, employeeId, edit.messageId);
  if (!original || original.version !== edit.version)
    throw new ConflictException("SOURCE_CHANGED");
  const { m, work, prior } = original;
  // Never turn a source-bound reply into freely readable text. The caller
  // validated the full evidence set in this workspace transaction.
  if (
    refs.some((ref) => ref.type !== "memory" && ref.type !== "experience") ||
    prior.some(
      (p) =>
        !refs.some(
          (r) => r.id === p.id && r.type === p.type && r.version === p.version,
        ),
    )
  )
    throw new ConflictException("SOURCE_CHANGED");
  const sources = refsJson(refs);
  const updated = await tx.employeeMessage.updateMany({
    where: { id: m.id, editRevision: m.editRevision, resultWorkId: work.id },
    data: {
      text: sources.length ? "" : edit.text,
      editRevision: { increment: 1 },
    },
  });
  if (!updated.count) throw new ConflictException("SOURCE_CHANGED");
  // Both projections must change atomically. Preserve the previous digest
  // and the owner request identity on the correction's own work receipt.
  await tx.employeeWork.update({
    where: { id: work.id },
    data: {
      result: edit.text,
      sourceRefs: sources,
      digest: fingerprint([edit.text, sources]),
    },
  });
  return {
    messageId: m.id,
    previousDigest: work.digest,
    editRevision: m.editRevision + 1,
  };
}
