import {
  resolutionInclude,
  ResolutionBundle,
  resolutionMaterialization,
  resolutionDecision,
  resolutionUnavailable as unavailable,
} from "./article-resolution-state";
import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { isDeepStrictEqual } from "node:util";
import {
  binaryConflictAlternatives,
  conflictVotingProgress,
} from "./article-conflict-vote";
import { AuthenticatedUser } from "../auth/auth.types";
import { PrismaService } from "../prisma/prisma.service";
import { articleScope } from "./article-scope";
import { readDependency } from "../prisma/read-dependency";
import {
  databaseOperationError,
  operationError,
} from "../openapi/operation-errors";
import { currentArticlePublicationBase } from "./article-publication-base";
import { promoteReviewedArticle } from "./article-promotion";
import { keepBothComparison } from "./article-keep-both";
import { pendingBatchLimit } from "./article-pending-batch";
import { eligibleArticleReviewers } from "./article-reviewer-selection";
import {
  ArticleMaterialization,
  AuthoredArticleChange,
  materializeArticleChanges,
  validateReviewerChoices,
} from "./article-materialization";
import {
  DispatchArticleResolutionDto,
  SetReviewerAlternativesDto,
  CastConflictBallotDto,
  CastArticleApprovalDto,
} from "./article-resolution.dto";
const action = "articleResolution";
const missing = () =>
  operationError(
    404,
    "ARTICLE_RESOLUTION_NOT_FOUND",
    "Reviewer resolution scope unavailable",
    action,
  );
const stale = () =>
  operationError(
    409,
    "STALE_REVISION",
    "Reread current contribution or own choice before continuing",
    action,
  );
const blocked = () =>
  operationError(
    409,
    "ARTICLE_QUEUE_BLOCKED",
    "An older submitted contribution or active review must go first",
    action,
  );
const scope = articleScope(missing, action);
@Injectable()
export class ArticleResolutionService {
  constructor(private readonly prisma: PrismaService) {}
  private async write<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) {
    try {
      return await this.prisma.$transaction(fn);
    } catch (error) {
      databaseOperationError(error, action);
    }
  }
  private async detail(
    tx: Prisma.TransactionClient,
    r: ResolutionBundle,
    actor: AuthenticatedUser,
    materialization = resolutionMaterialization(r),
  ) {
    const reviewer = r.reviewers.find((v) => v.userId === actor.id);
    let myChoices: SetReviewerAlternativesDto["choices"] | null = null;
    if (reviewer?.choiceVersion) {
      const choice = await tx.articleResolutionChoice.findUnique({
        where: {
          reviewId_userId_version: {
            reviewId: r.id,
            userId: actor.id,
            version: reviewer.choiceVersion,
          },
        },
      });
      if (!choice) throw unavailable();
      try {
        myChoices = validateReviewerChoices(
          materialization,
          choice.choices as unknown as SetReviewerAlternativesDto["choices"],
        );
      } catch {
        throw unavailable();
      }
    }
    const voting = this.voting(r, materialization);
    const decision = resolutionDecision(r, materialization);
    if (
      r.phase === "APPROVED" &&
      (!r.publishedVersion || decision.state !== "APPROVED")
    )
      throw unavailable();
    return {
      id: r.id,
      documentId: r.documentId,
      phase: r.phase,
      finalVotingAvailable:
        !materialization.conflicts.length && r.phase === "RESOLVING",
      materialization,
      combinedComparison: r.combinedComparison ?? null,
      reviewerIds: r.reviewers.map((v) => v.userId),
      myChoiceVersion: reviewer?.choiceVersion ?? null,
      myChoices,
      conflictVoting: voting,
      myBallots: (reviewer?.ballots ?? []).map((b) => ({
        round: b.round,
        option: b.option,
        revision: 1,
      })),
      approvalVoting: {
        available: !materialization.conflicts.length && r.phase === "RESOLVING",
        state: materialization.conflicts.length
          ? "NOT_APPLICABLE"
          : decision.state,
        myApproval: reviewer?.approval
          ? { approved: reviewer.approval.approved, revision: 1 }
          : null,
      },
      publication:
        r.phase === "APPROVED"
          ? {
              state: "PUBLISHED",
              versionId: r.publishedVersion!.id,
              number: r.publishedVersion!.number,
              reason: null,
            }
          : {
              state:
                decision.state === "APPROVED" && decision.comparison
                  ? "PENDING_COMPATIBILITY"
                  : "CLOSED",
              versionId: null,
              number: null,
              reason:
                decision.state === "APPROVED" && decision.comparison
                  ? "EXACT_PUBLISHED_BASE_REQUIRED"
                  : "NO_SUPPORTED_APPROVED_SNAPSHOT",
            },
    };
  }
  private voting(r: ResolutionBundle, materialization: ArticleMaterialization) {
    const alternatives = binaryConflictAlternatives(materialization);
    try {
      const decision = conflictVotingProgress(
        r.reviewers.map((v) => v.userId),
        r.reviewers.flatMap((v) =>
          (v.ballots ?? []).map((b) => ({
            userId: v.userId,
            option: b.option,
            round: b.round,
          })),
        ),
      );
      if (!alternatives.available && r.reviewers.some((v) => v.ballots?.length))
        throw unavailable();
      return {
        ...alternatives,
        ...decision,
        reason: alternatives.available ? decision.reason : alternatives.reason,
        allowedOptions: alternatives.available ? decision.allowedOptions : [],
        publicationAvailable: r.phase === "APPROVED",
      };
    } catch {
      throw unavailable();
    }
  }
  private async load(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    projectId: string,
    id: string,
    write = true,
  ) {
    const { creatorId } = await scope(tx, actor, projectId, write);
    const r = await tx.articleResolutionReview.findFirst({
      where: {
        id: id.toLowerCase(),
        projectId,
        ...(creatorId === actor.id
          ? {}
          : { reviewers: { some: { userId: actor.id } } }),
      },
      include: resolutionInclude,
    });
    if (!r) throw missing();
    return {
      r,
      materialization: resolutionMaterialization(r),
      reviewer: r.reviewers.find((v) => v.userId === actor.id),
    };
  }
  dispatch(
    actor: AuthenticatedUser,
    projectId: string,
    candidateId: string,
    revision: number,
    dto: DispatchArticleResolutionDto,
  ) {
    return this.write(async (tx) => {
      const p = await scope(tx, actor, projectId, true);
      if (p.creatorId !== actor.id) throw missing();
      const candidate = await tx.articleProposalCandidate.findFirst({
        where: { id: candidateId.toLowerCase(), projectId },
      });
      if (!candidate) throw missing();
      if (candidate.revision !== revision) throw stale();
      if (!candidate.submittedAt || candidate.resolutionReviewId)
        throw blocked();
      if (
        await tx.articleResolutionReview.findFirst({
          where: {
            projectId,
            documentId: candidate.documentId,
            phase: { notIn: ["APPROVED", "REJECTED", "RETURNED_FOR_REVISION"] },
          },
          select: { id: true },
        })
      )
        throw blocked();
      const candidates = await tx.articleProposalCandidate.findMany({
        where: {
          projectId,
          documentId: candidate.documentId,
          submittedAt: { not: null },
          resolutionReviewId: null,
          coordinationRejectedAt: null,
        },
        orderBy: { submittedSequence: "asc" },
        take: 101,
        include: { contribution: true },
      });
      if (candidates.length > 100)
        throw operationError(
          409,
          "ARTICLE_REVIEW_CAPACITY",
          "Review bundle exceeds supported contribution bound; all contributions preserved",
          action,
        );
      if (candidates[0]?.id !== candidate.id) throw blocked();
      const document = await tx.articleDocument.findFirst({
        where: { id: candidate.documentId, projectId },
      });
      if (!document) throw missing();
      const publicationSpace = await tx.articlePublicationSpace.findUnique({
        where: { projectId },
      });
      const before = await currentArticlePublicationBase(
        tx,
        document,
        projectId,
        publicationSpace,
      );
      const changes: AuthoredArticleChange[] = candidates.map((c) => {
        if (
          c.revision !== 1 ||
          !c.submittedSequence ||
          c.reachedReviewersAt ||
          c.contribution.documentId !== document.id ||
          c.authorId !== c.contribution.authorId
        )
          throw unavailable();
        return {
          id: c.contributionId,
          authorId: c.authorId,
          sourceArticleId: c.contribution.sourceArticleId,
          sourceRevision: c.contribution.sourceRevision,
          sequence: c.submittedSequence,
          comparison: c.contribution
            .comparison as unknown as AuthoredArticleChange["comparison"],
        };
      });
      const materialization = materializeArticleChanges(
        document.id,
        before,
        changes,
      );
      if (pendingBatchLimit(candidates))
        throw operationError(
          409,
          "ARTICLE_COORDINATION_REQUIRED",
          "At most two authors and two active versions may enter conflict review; combine work and resubmit",
          action,
        );
      let combinedComparison: Prisma.InputJsonValue | typeof Prisma.DbNull =
        Prisma.DbNull;
      if (materialization.conflicts.length) {
        const binary = binaryConflictAlternatives(materialization);
        if (!binary.available)
          throw operationError(
            409,
            "ARTICLE_COORDINATION_REQUIRED",
            "Two complete alternatives are required; coordinate one combined document",
            action,
          );
        try {
          combinedComparison = keepBothComparison(
            binary.alternatives[0]!.comparison,
            binary.alternatives[1]!.comparison,
            document.id,
          ) as unknown as Prisma.InputJsonValue;
        } catch {
          throw operationError(
            409,
            "ARTICLE_COMBINED_RESULT_INVALID",
            "A valid exact keep-both preview is required before review; coordinate incompatible title, placement or order changes",
            action,
          );
        }
      }
      const reviewerIds = await eligibleArticleReviewers(
        tx,
        actor,
        projectId,
        p.creatorId,
        dto.voterIds,
        missing,
        action,
      );
      const id = dto.id.toLowerCase();
      if (
        await tx.articleReview.findUnique({
          where: { id },
          select: { id: true },
        })
      )
        throw operationError(
          409,
          "ARTICLE_REVIEW_ID_CONFLICT",
          "Review identity already reserved",
          action,
        );
      await tx.articleResolutionReview.create({
        data: {
          id,
          headSequence: candidate.submittedSequence!,
          projectId,
          documentId: document.id,
          selectedById: actor.id,
          baseVersionId: document.headVersionId,
          baseForestRevision: publicationSpace?.revision ?? 0,
          before: before as unknown as Prisma.InputJsonValue,
          materialization: materialization as unknown as Prisma.InputJsonValue,
          combinedComparison,
          reviewers: { create: reviewerIds.map((userId) => ({ userId })) },
        },
        select: { id: true },
      });
      const frozen = await tx.articleProposalCandidate.updateMany({
        where: {
          id: { in: candidates.map((c) => c.id) },
          resolutionReviewId: null,
          revision: 1,
        },
        data: {
          resolutionReviewId: id,
          reachedReviewersAt: new Date(),
          revision: 2,
        },
      });
      if (frozen.count !== candidates.length) throw blocked();
      const r = await tx.articleResolutionReview.findUniqueOrThrow({
        where: { id },
        include: resolutionInclude,
      });
      return this.detail(tx, r, actor);
    });
  }
  read(actor: AuthenticatedUser, projectId: string, id: string) {
    return readDependency("readArticleResolution", () =>
      this.prisma.$transaction(async (tx) => {
        const { r, materialization } = await this.load(
          tx,
          actor,
          projectId,
          id,
          false,
        );
        return this.detail(tx, r, actor, materialization);
      }),
    );
  }
  list(actor: AuthenticatedUser, projectId: string, after?: string) {
    return readDependency("listArticleResolutions", () =>
      this.prisma.$transaction(async (tx) => {
        const p = await scope(tx, actor, projectId);
        const owner = p.creatorId === actor.id;
        let sequence = 0;
        if (after) {
          const anchor = await tx.articleResolutionReview.findFirst({
            where: {
              projectId,
              id: after.toLowerCase(),
              ...(owner ? {} : { reviewers: { some: { userId: actor.id } } }),
            },
            select: { headSequence: true },
          });
          if (!anchor) throw missing();
          sequence = anchor.headSequence;
        }
        // Project the title in PostgreSQL. A frozen review contains several
        // copies of the full text, none of which belong in a list response.
        const rows = await tx.$queryRaw<
          { id: string; documentId: string; phase: string; title: unknown }[]
        >`
          SELECT r.id, r."documentId", r.phase,
            CASE WHEN r.materialization @> jsonb_build_object('format', 1, 'documentId', r."documentId")
              THEN r.materialization #> '{fields,title}'
            END AS title
          FROM "ArticleResolutionReview" r
          WHERE r."projectId" = ${projectId} AND r."headSequence" > ${sequence}
            AND (${owner} OR EXISTS (
              SELECT 1 FROM "ArticleResolutionReviewer" v
              WHERE v."reviewId" = r.id AND v."userId" = ${actor.id}
            ))
          ORDER BY r."headSequence" LIMIT 51`;
        const page = rows.slice(0, 50);
        return {
          items: page.map(({ id, documentId, phase, title }) => ({
            id,
            documentId,
            phase,
            title:
              typeof title === "string" && title.length <= 200 ? title : null,
            finalVotingAvailable: false,
          })),
          nextAfter: rows.length > 50 ? page[page.length - 1]!.id : null,
        };
      }),
    );
  }
  choose(
    actor: AuthenticatedUser,
    projectId: string,
    id: string,
    version: number,
    dto: SetReviewerAlternativesDto,
  ) {
    return this.write(async (tx) => {
      const { r, materialization, reviewer } = await this.load(
        tx,
        actor,
        projectId,
        id,
      );
      if (!reviewer) throw missing();
      if (
        r.phase !== "RESOLVING" ||
        r.reviewers.some((v) => v.ballots?.length || v.approval)
      )
        throw operationError(
          409,
          "ARTICLE_BALLOTS_STARTED",
          "Reviewer preferences are closed once immutable ballots start",
          action,
        );
      if (reviewer.choiceVersion !== version) throw stale();
      const choices = validateReviewerChoices(materialization, dto.choices);
      if (version > 0) {
        const previous = await tx.articleResolutionChoice.findUnique({
          where: {
            reviewId_userId_version: {
              reviewId: r.id,
              userId: actor.id,
              version,
            },
          },
        });
        if (!previous) throw unavailable();
        if (isDeepStrictEqual(previous.choices, choices))
          return { choiceVersion: version, choices };
      }
      if (version >= 2147483646) throw unavailable();
      await tx.articleResolutionChoice.create({
        data: {
          reviewId: r.id,
          userId: actor.id,
          version: version + 1,
          choices: choices as unknown as Prisma.InputJsonValue,
        },
      });
      await tx.articleResolutionReviewer.update({
        where: { reviewId_userId: { reviewId: r.id, userId: actor.id } },
        data: { choiceVersion: version + 1 },
      });
      return { choiceVersion: version + 1, choices };
    });
  }
  vote(
    actor: AuthenticatedUser,
    projectId: string,
    id: string,
    revision: number,
    dto: CastConflictBallotDto,
  ) {
    return this.write(async (tx) => {
      const { r, materialization, reviewer } = await this.load(
        tx,
        actor,
        projectId,
        id,
      );
      if (!reviewer) throw missing();
      if (revision !== 0) throw stale();
      const round = dto.round ?? 1,
        previous = reviewer.ballots?.find((b) => b.round === round);
      if (previous) {
        if (previous.option !== dto.option)
          throw operationError(
            409,
            "ARTICLE_BALLOT_IMMUTABLE",
            "An immutable conflict ballot already exists",
            action,
          );
        return this.detail(tx, r, actor, materialization);
      }
      const progress = this.voting(r, materialization);
      if (dto.option === "KEEP_BOTH" && r.combinedComparison == null)
        throw operationError(
          409,
          "ARTICLE_KEEP_BOTH_PREVIEW_UNAVAILABLE",
          "This retained review has no immutable combined preview; content and ballots preserved",
          action,
        );
      if (
        r.phase !== "RESOLVING" ||
        !progress.available ||
        progress.round !== round ||
        !progress.allowedOptions.includes(dto.option)
      )
        throw operationError(
          409,
          "ARTICLE_CONFLICT_BALLOT_UNAVAILABLE",
          "Four-option voting needs two unambiguous complete alternatives; all contributions retained",
          action,
        );
      // The workspace write lock protects the electorate. Append only the
      // inserted ballot instead of rereading every frozen contribution.
      const ballot = await tx.articleResolutionBallot.create({
        data: { reviewId: r.id, userId: actor.id, option: dto.option, round },
      });
      reviewer.ballots.push(ballot);
      const outcome = this.voting(r, materialization);
      const phase =
        outcome.state === "FOR_REVISION"
          ? "RETURNED_FOR_REVISION"
          : outcome.state === "DECIDED"
            ? outcome.winner === "REJECT_BOTH"
              ? "REJECTED"
              : "DECIDED"
            : "RESOLVING";
      if (phase !== r.phase) {
        await tx.articleResolutionReview.update({
          where: { id: r.id },
          data: { phase },
          select: { id: true },
        });
        r.phase = phase;
      }
      if (phase === "DECIDED") await promoteReviewedArticle(tx, r);
      return this.detail(tx, r, actor, materialization);
    });
  }
  approve(
    actor: AuthenticatedUser,
    projectId: string,
    id: string,
    revision: number,
    dto: CastArticleApprovalDto,
  ) {
    return this.write(async (tx) => {
      const { r, materialization, reviewer } = await this.load(
        tx,
        actor,
        projectId,
        id,
      );
      if (!reviewer) throw missing();
      if (revision !== 0) throw stale();
      if (reviewer.approval) {
        if (reviewer.approval.approved !== dto.approved)
          throw operationError(
            409,
            "ARTICLE_BALLOT_IMMUTABLE",
            "An immutable approval ballot already exists",
            action,
          );
        return this.detail(tx, r, actor, materialization);
      }
      if (r.phase !== "RESOLVING" || materialization.conflicts.length)
        throw operationError(
          409,
          "ARTICLE_APPROVAL_UNAVAILABLE",
          "Only a frozen conflict-free comparison uses approval ballots",
          action,
        );
      reviewer.approval = await tx.articleResolutionApproval.create({
        data: { reviewId: r.id, userId: actor.id, approved: dto.approved },
      });
      const decision = resolutionDecision(r, materialization);
      if (decision.state === "APPROVED" || decision.state === "REJECTED") {
        r.phase = decision.state === "APPROVED" ? "DECIDED" : "REJECTED";
        await tx.articleResolutionReview.update({
          where: { id: r.id },
          data: { phase: r.phase },
          select: { id: true },
        });
        if (decision.state === "APPROVED") await promoteReviewedArticle(tx, r);
      }
      return this.detail(tx, r, actor, materialization);
    });
  }
  promote(actor: AuthenticatedUser, projectId: string, id: string) {
    return this.write(async (tx) => {
      const { r, materialization } = await this.load(tx, actor, projectId, id);
      const result = await promoteReviewedArticle(tx, r);
      const detail = await this.detail(tx, r, actor, materialization);
      return {
        ...detail,
        publication: {
          ...detail.publication,
          reason: "reason" in result ? result.reason : null,
        },
      };
    });
  }
}
