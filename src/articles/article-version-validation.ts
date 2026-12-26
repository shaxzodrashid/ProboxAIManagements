import { ArticlePublishedVersion, ArticleReview, Prisma } from "@prisma/client";
import { isDeepStrictEqual } from "node:util";
import {
  decodeArticleComparison,
  decodeArticleVersionProvenance,
} from "./article-comparison";
import {
  type ResolutionBundle,
  resolutionDecision,
  resolutionInclude,
  resolutionUnavailable,
} from "./article-resolution-state";
export async function validatePublishedVersion(
  tx: Prisma.TransactionClient,
  v: ArticlePublishedVersion,
  projectId: string,
  invalidLegacy = resolutionUnavailable,
) {
  return validateLoadedVersion(
    v,
    projectId,
    {
      review: v.reviewId
        ? await tx.articleReview.findUnique({ where: { id: v.reviewId } })
        : null,
      resolutionReview:
        v.resolutionReviewId && !v.reviewId
          ? await tx.articleResolutionReview.findUnique({
              where: { id: v.resolutionReviewId },
              include: resolutionInclude,
            })
          : null,
    },
    invalidLegacy,
  );
}

// Tree reads load the same evidence in batches. Both paths verify the exact
// decision and provenance before any article text leaves the transaction.
export function validateLoadedVersion(
  v: ArticlePublishedVersion,
  projectId: string,
  evidence: {
    review: Pick<
      ArticleReview,
      "id" | "projectId" | "state" | "snapshot"
    > | null;
    resolutionReview: ResolutionBundle | null;
  },
  invalidLegacy = resolutionUnavailable,
) {
  if (v.number < 1) throw resolutionUnavailable();
  const comparison = decodeArticleComparison(v.comparison, v.documentId);
  if (v.reviewId) {
    if (v.resolutionReviewId) throw invalidLegacy();
    decodeArticleVersionProvenance(v.provenance, v.reviewId);
    const review = evidence.review;
    const snapshot = review?.snapshot as
      { format?: number; title?: unknown; text?: unknown } | undefined;
    if (
      !review ||
      review.id !== v.reviewId ||
      review.projectId !== projectId ||
      review.state !== "APPROVED" ||
      snapshot?.format !== 1 ||
      snapshot.title !== comparison.after.article!.title ||
      snapshot.text !== comparison.after.article!.text
    )
      throw invalidLegacy();
    return comparison;
  }
  if (!v.resolutionReviewId) throw resolutionUnavailable();
  const review = evidence.resolutionReview;
  if (
    !review ||
    review.id !== v.resolutionReviewId ||
    review.phase !== "APPROVED" ||
    review.projectId !== projectId ||
    review.documentId !== v.documentId
  )
    throw resolutionUnavailable();
  const decision = resolutionDecision(review);
  if (
    decision.state !== "APPROVED" ||
    !decision.comparison ||
    !isDeepStrictEqual(decision.comparison, comparison) ||
    !isDeepStrictEqual(v.provenance, {
      format: 2,
      resolutionReviewId: review.id,
      outcome: decision.outcome,
      round: decision.round,
      contributionIds: decision.materialization.contributionIds,
    })
  )
    throw resolutionUnavailable();
  return comparison;
}
