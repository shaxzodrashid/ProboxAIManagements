import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuthenticatedUser } from "../auth/auth.types";
import { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { assertCurrentManagement } from "../prisma/current-management";
import { readDependency } from "../prisma/read-dependency";
import { operationError } from "../openapi/operation-errors";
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
      select: { id: true },
    });
    if (!p) throw missing();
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
}
