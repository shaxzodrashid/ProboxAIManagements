import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuthenticatedUser } from "../auth/auth.types";
import { PrismaService } from "../prisma/prisma.service";
import { articleScope } from "./article-scope";
import { readDependency } from "../prisma/read-dependency";
import {
  databaseOperationError,
  operationError,
} from "../openapi/operation-errors";
import { removeArticle } from "./article-forest";
import {
  decodePublishedForest,
  emptyPublishedForest,
} from "./article-comparison";
import { validateLoadedVersion } from "./article-version-validation";
import {
  resolutionInclude,
  resolutionUnavailable,
} from "./article-resolution-state";
const missing = () =>
  operationError(
    404,
    "ARTICLE_PUBLICATION_NOT_FOUND",
    "Published article scope unavailable",
    "articleCanonical",
  );
const scope = articleScope(missing, "removePublication");
@Injectable()
export class ArticleCanonicalService {
  constructor(private readonly prisma: PrismaService) {}

  // Remember only the PostgreSQL row versions that passed validation. A hit
  // requires the exact same head and *all* its evidence under the workspace
  // lock. Never retain article bodies, permissions, or responses here.
  private readonly verified = new Map<
    string,
    { stamp: string; expires: number; order: string[] }
  >();
  private async publishedTree(
    tx: Prisma.TransactionClient,
    projectId: string,
    selected?: string | null,
  ) {
    const space = await tx.articlePublicationSpace.findUnique({
      where: { projectId },
    });
    if (space && (!Number.isInteger(space.revision) || space.revision < 0))
      throw resolutionUnavailable();
    const forest = space
      ? decodePublishedForest(space.forest)
      : emptyPublishedForest();
    const revision = space?.revision ?? 0;
    const ids = forest.readingOrder;
    if (!ids.length) return { revision, forest, heads: [] };

    if (selected === null)
      return {
        revision,
        forest,
        heads: await this.validateHeads(tx, projectId, ids),
      };

    // The row identity (inserting transaction and physical tuple) changes
    // even on an evidence edit that leaves the forest revision unchanged.
    // Keep this list in sync with validateLoadedVersion and resolutionInclude.
    const prior = this.verified.get(projectId);
    const reuse = prior && prior.expires > performance.now();
    const detail = reuse ? (selected ?? null) : null;
    const rows = await tx.$queryRaw<
      {
        id: string;
        versionId: string;
        number: number;
        title: string | null;
        text: string | null;
        stamp: string;
      }[]
    >`
      SELECT d.id, v.id AS "versionId", v.number,
        CASE WHEN ${!!reuse && selected === undefined} OR d.id = ${detail}
          THEN v.comparison #>> '{after,article,title}' END AS title,
        CASE WHEN d.id = ${detail} THEN v.comparison #>> '{after,article,text}' END AS text,
        jsonb_build_array(d.id, v.id, v.xmin, v.ctid, l.xmin, l.ctid, r.xmin, r.ctid,
          (SELECT jsonb_agg(jsonb_build_array(c.xmin,c.ctid,x.xmin,x.ctid) ORDER BY c.id)
           FROM "ArticleProposalCandidate" c
           JOIN "ArticleProposalContribution" x ON x.id = c."contributionId"
           WHERE c."resolutionReviewId" = r.id),
          (SELECT jsonb_agg(jsonb_build_array(w.xmin,w.ctid,a.xmin,a.ctid,b.xmin,b.ctid)
                            ORDER BY w."userId", b.round)
           FROM "ArticleResolutionReviewer" w
           LEFT JOIN "ArticleResolutionApproval" a USING ("reviewId","userId")
           LEFT JOIN "ArticleResolutionBallot" b USING ("reviewId","userId")
           WHERE w."reviewId" = r.id)
        )::text AS stamp
      FROM "ArticleDocument" d
      JOIN "ArticlePublishedVersion" v ON v.id = d."headVersionId" AND v."documentId" = d.id
      LEFT JOIN "ArticleReview" l ON l.id = v."reviewId"
      LEFT JOIN "ArticleResolutionReview" r ON r.id = v."resolutionReviewId"
      WHERE d."projectId" = ${projectId} AND d.id = ANY(${ids}::text[])`;
    const stamp = JSON.stringify(rows.map((row) => row.stamp).sort());
    if (reuse && rows.length === ids.length && prior.stamp === stamp) {
      const byId = new Map(rows.map((row) => [row.id, row]));
      const heads = prior.order.flatMap((id) => {
        if (selected !== undefined && selected !== id) return [];
        const { versionId, number, title, text } = byId.get(id)!;
        if (title === null) throw resolutionUnavailable();
        return [{ id, versionId, number, article: { id, title, text } }];
      });
      return { revision, forest, heads };
    }

    const heads = await this.validateHeads(tx, projectId, ids);
    if (rows.length === ids.length && stamp.length <= 32768) {
      if (this.verified.size >= 64)
        this.verified.delete(this.verified.keys().next().value!);
      this.verified.set(projectId, {
        stamp,
        order: heads.map((head) => head.id),
        expires: performance.now() + 60_000,
      });
    }
    return { revision, forest, heads };
  }

  private async validateHeads(
    tx: Prisma.TransactionClient,
    projectId: string,
    ids: string[],
  ) {
    const documents = await tx.articleDocument.findMany({
      where: { projectId, id: { in: ids } },
      select: {
        id: true,
        head: {
          include: {
            review: {
              select: {
                id: true,
                projectId: true,
                state: true,
                snapshot: true,
              },
            },
            resolutionReview: { include: resolutionInclude },
          },
        },
      },
    });
    if (documents.length !== ids.length) throw resolutionUnavailable();
    return documents.map((d) => {
      if (!d.head || d.head.documentId !== d.id) throw resolutionUnavailable();
      const comparison = validateLoadedVersion(d.head, projectId, d.head);
      return {
        id: d.id,
        versionId: d.head.id,
        number: d.head.number,
        article: comparison.after.article!,
      };
    });
  }
  tree(actor: AuthenticatedUser, projectId: string) {
    return readDependency("readPublishedArticleTree", () =>
      this.prisma.$transaction(async (tx) => {
        await scope(tx, actor, projectId);
        const { revision, forest, heads } = await this.publishedTree(
          tx,
          projectId,
        );
        return {
          revision,
          forest,
          documents: heads.map(({ id, article }) => ({
            id,
            title: article.title,
          })),
        };
      }),
    );
  }
  read(actor: AuthenticatedUser, projectId: string, id: string) {
    return readDependency("readCanonicalArticle", () =>
      this.prisma.$transaction(async (tx) => {
        await scope(tx, actor, projectId);
        const { revision, forest, heads } = await this.publishedTree(
            tx,
            projectId,
            id.toLowerCase(),
          ),
          index = forest.readingOrder.indexOf(id.toLowerCase());
        if (index < 0) throw missing();
        const document = heads.find((d) => d.id === id.toLowerCase());
        if (!document) throw missing();
        if (document.article.text === null) throw resolutionUnavailable();
        return {
          documentId: document.id,
          versionId: document.versionId,
          number: document.number,
          forestRevision: revision,
          article: document.article,
          previousId: forest.readingOrder[index - 1] ?? null,
          nextId: forest.readingOrder[index + 1] ?? null,
        };
      }),
    );
  }
  async remove(
    actor: AuthenticatedUser,
    projectId: string,
    id: string,
    expectedRevision: number,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await scope(tx, actor, projectId, "removePublication");
        const { revision, forest, heads } = await this.publishedTree(
          tx,
          projectId,
          null,
        );
        if (revision !== expectedRevision || revision >= 2147483646)
          throw operationError(
            409,
            "STALE_REVISION",
            "Reread the published article tree before deleting",
            "removePublication",
          );
        if (!removeArticle(forest, id)) throw missing();
        await this.checkPendingWork(tx, projectId, id, revision);

        // Retain document identity and immutable versions. Reconciliation of an
        // old approval can only return its prior version, never restore this head.
        await tx.articleDocument.update({
          where: { id, projectId },
          data: { headVersionId: null },
        });
        await tx.articlePublicationSpace.update({
          where: { projectId, revision },
          data: {
            revision: { increment: 1 },
            forest: forest as unknown as Prisma.InputJsonValue,
          },
        });
        return {
          revision: revision + 1,
          forest,
          documents: heads
            .filter((head) => head.id !== id)
            .map(({ id, article }) => ({ id, title: article.title })),
        };
      });
    } catch (error) {
      databaseOperationError(error, "removePublication");
    }
  }
  private async checkPendingWork(
    tx: Prisma.TransactionClient,
    projectId: string,
    id: string,
    revision: number,
  ) {
    // Reviews freeze the entire tree. Queued text edits to other articles
    // are still safe because dispatch picks up the then-current tree.
    const review = await tx.articleResolutionReview.findFirst({
      where: {
        projectId,
        baseForestRevision: revision,
        phase: { in: ["RESOLVING", "DECIDED"] },
      },
      select: { id: true },
    });
    // Match the latest source revisions used by materialization, checking
    // structural changes in PostgreSQL without loading every article body.
    const queued = await tx.$queryRaw<{ id: string }[]>`
      WITH pending AS (
        SELECT c.id, c."documentId", x."sourceRevision",
          max(x."sourceRevision") OVER (
            PARTITION BY c."documentId", c."authorId", x."sourceArticleId"
          ) AS latest,
          x.comparison #> '{before,forest}' AS previous,
          x.comparison #> '{after,forest}' AS proposed
        FROM "ArticleProposalCandidate" c
        JOIN "ArticleProposalContribution" x ON x.id = c."contributionId"
        WHERE c."projectId" = ${projectId} AND c."submittedAt" IS NOT NULL
          AND c."resolutionReviewId" IS NULL AND c."coordinationRejectedAt" IS NULL
      )
      SELECT id FROM pending
      WHERE "sourceRevision" = latest
        AND ("documentId" = ${id} OR (
          previous IS DISTINCT FROM proposed
          AND (proposed -> 'readingOrder') ? ${id}
        ))
      LIMIT 1`;
    if (review || queued.length)
      throw operationError(
        409,
        "ARTICLE_QUEUE_BLOCKED",
        "Resolve pending article submissions and reviews before deleting",
        "removePublication",
      );
  }
}
