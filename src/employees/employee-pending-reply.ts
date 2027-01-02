import type { EmployeeRun } from "@prisma/client";
import type { Tx } from "./employee-access";

// The user's next message may be a retraction. Only the primary conversation
// can interpret it. A quote of this brief or one of its replies identifies
// which work to hold. An unrelated message must not pause the entire agent.
export async function pendingOwnerReply(
  tx: Tx,
  run: Pick<EmployeeRun, "messageId" | "topicId" | "policyRevision">,
) {
  const [reply] = await tx.$queryRaw<{ id: string }[]>`
    SELECT w.id FROM "EmployeeMessage" m
    JOIN "EmployeeMessage" anchor ON anchor.id=m."replyToId" AND anchor."topicId"=m."topicId"
    JOIN "EmployeeRun" r ON r."messageId"=m.id
    JOIN "EmployeeWork" w ON w."runId"=r.id AND w.key='_route'
    WHERE m."topicId"=${run.topicId} AND m.role='owner'
      AND (anchor.id=${run.messageId} OR (anchor.role='employee' AND anchor."replyToId"=${run.messageId}))
      AND r."policyRevision"=${run.policyRevision} AND r.lane='chat'
      AND r.status NOT IN ('cancelled','superseded','completed','stopping')
      AND w.kind='route' AND w.state IN ('queued','leased','blocked')
      AND (w.target->>'readOnly') IS DISTINCT FROM 'true'
    ORDER BY m.sequence LIMIT 1`;
  return reply?.id;
}
