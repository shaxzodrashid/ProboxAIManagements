import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuthenticatedUser } from "../auth/auth.types";
import { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { assertCurrentManagement } from "../prisma/current-management";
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
@Injectable()
export class ArticleCanonicalService {
  constructor(private readonly prisma: PrismaService) {}
  private async scope(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    projectId: string,
  ) {
    if (actor.type !== undefined && actor.type !== "access") throw missing();
    await lockWorkspace(tx, actor.workspaceId);
    await assertCurrentManagement(
      tx,
      actor.workspaceId,
      actor.id,
      "projects.read",
    );
    const p = await tx.project.findFirst({
      where: {
        id: projectId,
        workspaceId: actor.workspaceId,
        OR: [
          { creatorId: actor.id },
          { members: { some: { userId: actor.id } } },
        ],
      },
      select: { creatorId: true, archivedAt: true, status: true },
    });
    if (!p) throw missing();
    return p;
  }
  private async publishedTree(tx: Prisma.TransactionClient, projectId: string) {
    const space = await tx.articlePublicationSpace.findUnique({
      where: { projectId },
    });
    if (space && (!Number.isInteger(space.revision) || space.revision < 0))
      throw resolutionUnavailable();
    const forest = space
      ? decodePublishedForest(space.forest)
      : emptyPublishedForest();
    const documents = await tx.articleDocument.findMany({
      where: { projectId, id: { in: forest.readingOrder } },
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
    if (documents.length !== forest.readingOrder.length)
      throw resolutionUnavailable();
    const heads = documents.map((d) => {
      if (!d.head || d.head.documentId !== d.id) throw resolutionUnavailable();
      const comparison = validateLoadedVersion(d.head, projectId, d.head);
      return {
        id: d.id,
        versionId: d.head.id,
        number: d.head.number,
        article: comparison.after.article!,
      };
    });
    return { revision: space?.revision ?? 0, forest, heads };
  }
  tree(actor: AuthenticatedUser, projectId: string) {
    return readDependency("readPublishedArticleTree", () =>
      this.prisma.$transaction(async (tx) => {
        await this.scope(tx, actor, projectId);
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
        await this.scope(tx, actor, projectId);
        const { revision, forest, heads } = await this.publishedTree(
            tx,
            projectId,
          ),
          index = forest.readingOrder.indexOf(id.toLowerCase());
        if (index < 0) throw missing();
        const document = heads.find((d) => d.id === id.toLowerCase());
        if (!document) throw missing();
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
        const project = await this.scope(tx, actor, projectId);
        if (project.creatorId !== actor.id) throw missing();
        await assertCurrentManagement(
          tx,
          actor.workspaceId,
          actor.id,
          "articles.edit",
        );
        if (project.archivedAt || project.status === "DELETING")
          throw operationError(
            409,
            "ARTICLE_PROJECT_INACTIVE",
            "Project lifecycle blocks article changes",
            "removePublication",
          );
        const { revision, forest, heads } = await this.publishedTree(
          tx,
          projectId,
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
