import { ConflictException } from "@nestjs/common";
import { isDeepStrictEqual } from "node:util";
import type { EmployeeWork } from "@prisma/client";
import type { Tx } from "./employee-access";
import type { InboxItem } from "./employee-conversation";
import { isNewImage } from "./employee-delegation";
import type { ReviewEvidence } from "./employee-review";

// Same plan, prerequisites, selected inputs, tool, permissions and destination.
// Only the visible titles and instructions differ. The worker has checked the
// shared dependencies and source versions before assembling this proposal.
export function matchesImageReview(s: EmployeeWork, w: EmployeeWork) {
  return (
    w.runId === s.runId &&
    !w.decision &&
    isNewImage(w) &&
    isDeepStrictEqual(s.target, w.target) &&
    isDeepStrictEqual(s.dependencies, w.dependencies) &&
    isDeepStrictEqual(s.contextMessageIds, w.contextMessageIds) &&
    isDeepStrictEqual(s.sourceRefs, w.sourceRefs)
  );
}

export async function imagePeers(tx: Tx, s: InboxItem) {
  if (s.run.message.role !== "owner" || s.digest || !isNewImage(s)) return [];
  const candidates = await tx.employeeWork.findMany({
    where: {
      runId: s.runId,
      id: { not: s.id },
      kind: "session",
      state: { in: ["queued", "leased"] },
      attempts: 0,
      digest: null,
      artifactId: null,
      result: null,
      decision: null,
      dueAt: { lte: new Date() },
    },
    orderBy: { id: "asc" },
  });
  return candidates.filter((w) => matchesImageReview(s, w)).slice(0, 7);
}

// The queue may already have handed out several claims. Preparation runs under
// the workspace lock. Reserve the exact proposals before releasing that lock,
// fencing any unstarted claims. A non-null digest excludes in-flight reviews.
export async function reserveImages(
  tx: Tx,
  s: InboxItem,
  request: ReviewEvidence,
) {
  if (!request.includeImageExport) return [];
  await tx.employeeWork.update({
    where: { id: s.id },
    data: { digest: request.digest },
  });
  return Promise.all(
    [...request.peerDigests].map(([id, digest]) =>
      tx.employeeWork.update({
        where: {
          id,
          runId: s.runId,
          digest: null,
          state: { in: ["queued", "leased"] },
        },
        data: {
          digest,
          state: "leased",
          leaseUntil: s.leaseUntil,
          fence: { increment: 1 },
        },
        select: { id: true, fence: true },
      }),
    ),
  );
}

export async function lockedImages(
  tx: Tx,
  s: InboxItem,
  claims: { id: string; fence: number }[],
) {
  if (!claims.length) return [];
  const fences = new Map(claims.map((c) => [c.id, c.fence]));
  const peers = await tx.$queryRaw<EmployeeWork[]>`
    SELECT * FROM "EmployeeWork" WHERE id=ANY(${[...fences.keys()]}::text[])
      AND "runId"=${s.runId} AND state='leased' AND "leaseUntil">clock_timestamp()
    ORDER BY id FOR UPDATE`;
  if (
    peers.length !== claims.length ||
    peers.some((w) => w.fence !== fences.get(w.id) || !matchesImageReview(s, w))
  )
    throw new ConflictException("SESSION_ASSIGNMENT_CHANGED");
  return peers;
}
