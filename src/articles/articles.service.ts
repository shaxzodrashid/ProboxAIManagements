import { ConflictException, Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuthenticatedUser } from "../auth/auth.types";
import { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import { assertCurrentManagement } from "../prisma/current-management";
import {
  databaseOperationError,
  operationError,
} from "../openapi/operation-errors";
import { readDependency } from "../prisma/read-dependency";
import {
  ArrangeArticleDraftsDto,
  CreateArticleDraftDto,
  EditArticleDraftDto,
} from "./articles.dto";
import {
  DraftArticle,
  DraftForest,
  decodeForest,
  emptyForest,
  MAX_ARTICLE_TEXT_LENGTH,
  removeArticle,
  validateForest,
} from "./article-forest";
import { decodePublishedForest } from "./article-comparison";

const missing = () =>
  operationError(
    404,
    "ARTICLE_SCOPE_NOT_FOUND",
    "Article scope not found",
    "articleDrafts",
  );
@Injectable()
export class ArticlesService {
  constructor(private readonly prisma: PrismaService) {}
  private async scope(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    projectId: string,
    capability: string,
    write: boolean,
  ) {
    if (actor.type !== undefined && actor.type !== "access") throw missing();
    await lockWorkspace(tx, actor.workspaceId);
    await assertCurrentManagement(tx, actor.workspaceId, actor.id, capability);
    const project = await tx.project.findFirst({
      where: {
        id: projectId,
        workspaceId: actor.workspaceId,
        OR: [
          { creatorId: actor.id },
          { members: { some: { userId: actor.id } } },
        ],
      },
      select: { archivedAt: true, status: true },
    });
    if (!project) throw missing();
    if (write && (project.archivedAt || project.status === "DELETING"))
      throw operationError(
        409,
        "ARTICLE_PROJECT_INACTIVE",
        "Project lifecycle blocks article changes",
        "articleDrafts",
      );
  }
  private async load(
    tx: Prisma.TransactionClient,
    actor: AuthenticatedUser,
    projectId: string,
    forWrite = false,
  ) {
    const space = await tx.articleDraftSpace.findUnique({
      where: { projectId_ownerId: { projectId, ownerId: actor.id } },
    });
    return {
      ...(space ? decodeForest(space.forest, forWrite) : emptyForest()),
      revision: space?.revision ?? 0,
    };
  }
  read(actor: AuthenticatedUser, projectId: string, articleId?: string) {
    return readDependency("readArticleDrafts", () =>
      this.prisma.$transaction(async (tx) => {
        await this.scope(tx, actor, projectId, "projects.read", false);
        const space = await this.load(tx, actor, projectId);
        if (!articleId) return space;
        const article = space.articles.find((a) => a.id === articleId);
        if (!article) throw missing();
        const i = space.readingOrder.indexOf(articleId);
        return {
          ...article,
          revision: space.revision,
          previousId: space.readingOrder[i - 1] ?? null,
          nextId: space.readingOrder[i + 1] ?? null,
        };
      }),
    );
  }
  private async mutate(
    actor: AuthenticatedUser,
    projectId: string,
    revision: number,
    capability: string,
    change: (
      forest: DraftForest,
      tx: Prisma.TransactionClient,
    ) => void | Promise<void>,
  ) {
    try {
      return await this.prisma.$transaction(async (tx) => {
        await this.scope(tx, actor, projectId, capability, true);
        const current = await this.load(tx, actor, projectId, true);
        if (current.revision !== revision || revision >= 2147483646)
          throw operationError(
            409,
            "STALE_REVISION",
            "Reread the current private draft space before editing",
            "articleDrafts",
          );
        const forest: DraftForest = {
          format: 1,
          articles: current.articles,
          readingOrder: current.readingOrder,
        };
        await change(forest, tx);
        const key = { projectId, ownerId: actor.id };
        await persistForest(tx, key, forest, revision + 1);
        return { ...forest, revision: revision + 1 };
      });
    } catch (error) {
      databaseOperationError(error, "articleDrafts");
    }
  }
  // Internal broker has already locked the workspace and authorized articles.create.
  static async appendEmployeeDraft(
    tx: Prisma.TransactionClient,
    projectId: string,
    ownerId: string,
    employeeAuthorId: string,
    employeeAuthorName: string,
    article: { id: string; title: string; text: string },
    previous?: { title: string; text: string },
  ) {
    const key = { projectId, ownerId };
    const current = await tx.articleDraftSpace.findUnique({
      where: { projectId_ownerId: key },
    });
    const forest = current ? decodeForest(current.forest, true) : emptyForest();
    if (previous) {
      const saved = forest.articles.find((a) => a.id === article.id);
      if (
        !saved ||
        saved.title !== previous.title ||
        saved.text !== previous.text
      )
        throw new ConflictException("SOURCE_CHANGED");
      // Preserve navigation, parent, siblings and every earlier forest version.
      saved.title = article.title;
      saved.text = article.text;
    } else {
      forest.articles.push({ ...article, parentId: null });
      forest.readingOrder.push(article.id);
    }
    await persistForest(tx, key, forest, (current?.revision ?? 0) + 1, {
      employeeAuthorId,
      employeeAuthorName,
    });
    return article.id;
  }
  create(
    actor: AuthenticatedUser,
    projectId: string,
    revision: number,
    dto: CreateArticleDraftDto,
  ) {
    return this.mutate(
      actor,
      projectId,
      revision,
      "articles.create",
      async (forest, tx) => {
        const id = dto.id.toLowerCase();
        if (forest.articles.some((a) => a.id === id))
          throw operationError(
            409,
            "ARTICLE_ID_CONFLICT",
            "Draft identity already exists",
            "createArticleDraft",
          );
        const article = {
          id,
          title: dto.title,
          text: dto.text,
          parentId: null,
        };
        await placeDraft(tx, actor, projectId, article, dto);
        forest.articles.push(article);
        forest.readingOrder.push(id);
      },
    );
  }
  edit(
    actor: AuthenticatedUser,
    projectId: string,
    articleId: string,
    revision: number,
    dto: EditArticleDraftDto,
  ) {
    return this.mutate(
      actor,
      projectId,
      revision,
      "articles.edit",
      async (forest, tx) => {
        const article = forest.articles.find((a) => a.id === articleId);
        if (!article) throw missing();
        article.title = dto.title;
        article.text = dto.text;
        await placeDraft(tx, actor, projectId, article, dto);
      },
    );
  }
  remove(
    actor: AuthenticatedUser,
    projectId: string,
    articleId: string,
    revision: number,
  ) {
    return this.mutate(
      actor,
      projectId,
      revision,
      "articles.edit",
      (forest) => {
        if (!removeArticle(forest, articleId)) throw missing();
      },
    );
  }
  arrange(
    actor: AuthenticatedUser,
    projectId: string,
    revision: number,
    dto: ArrangeArticleDraftsDto,
  ) {
    return this.mutate(
      actor,
      projectId,
      revision,
      "articles.edit",
      (forest) => {
        const positions = dto.articles.map((a) => ({
          id: a.id.toLowerCase(),
          parentId: a.parentId?.toLowerCase() ?? null,
        }));
        if (
          positions.length !== forest.articles.length ||
          new Set(positions.map((a) => a.id)).size !== forest.articles.length ||
          positions.some((a) => !forest.articles.some((b) => b.id === a.id))
        )
          throw operationError(
            400,
            "ARTICLE_TREE_INVALID",
            "Placement must retain every current draft exactly once",
            "arrangeArticleDrafts",
          );
        forest.articles = positions.map((p) => {
          const article = forest.articles.find((a) => a.id === p.id)!;
          article.parentId = p.parentId;
          if (p.parentId) delete article.publishedParentId;
          return article;
        });
        forest.readingOrder = dto.readingOrder.map((id) => id.toLowerCase());
      },
    );
  }
}

async function placeDraft(
  tx: Prisma.TransactionClient,
  actor: AuthenticatedUser,
  projectId: string,
  article: DraftArticle,
  dto: EditArticleDraftDto,
) {
  const invalid = () =>
    operationError(
      400,
      "ARTICLE_TREE_INVALID",
      "Invalid article group",
      "articleDrafts",
    );
  if (dto.parentId && dto.publishedParentId) throw invalid();
  if (dto.parentId !== undefined) {
    article.parentId = dto.parentId?.toLowerCase() ?? null;
    if (article.parentId) delete article.publishedParentId;
  }
  if (dto.publishedParentId === undefined) return;
  const published = dto.publishedParentId?.toLowerCase() ?? null;
  // A publication may be removed after the draft was saved. A stale link
  // must not block unrelated edits or force a move without the author's input.
  if (published && published !== article.publishedParentId) {
    await assertCurrentManagement(
      tx,
      actor.workspaceId,
      actor.id,
      "projects.read",
    );
    const space = await tx.articlePublicationSpace.findUnique({
      where: { projectId },
      select: { forest: true },
    });
    if (!space) throw invalid();
    const tree = decodePublishedForest(space.forest);
    const parents = new Map(
      tree.articles.map(({ id, parentId }) => [id, parentId]),
    );
    let depth = 1;
    let current: string | null = published;
    while (current) {
      if (!parents.has(current) || current === article.id || ++depth > 8)
        throw invalid();
      current = parents.get(current)!;
    }
  }
  article.publishedParentId = published;
  if (published) article.parentId = null;
}

async function persistForest(
  tx: Prisma.TransactionClient,
  key: { projectId: string; ownerId: string },
  forest: DraftForest,
  revision: number,
  attribution?: { employeeAuthorId: string; employeeAuthorName: string },
) {
  // The retained format counts UTF-16 units, including drafts written by the
  // employee broker. Never commit a space that cannot be decoded on its next read.
  validateForest(forest);
  if (
    forest.articles.some(
      ({ title, text }) =>
        !title.length ||
        title.length > 200 ||
        text.length > MAX_ARTICLE_TEXT_LENGTH,
    )
  )
    throw operationError(
      400,
      "ARTICLE_CONTENT_INVALID",
      "Invalid draft length",
      "articleDrafts",
    );
  const json = forest as unknown as Prisma.InputJsonValue;
  await tx.articleDraftSpace.upsert({
    where: { projectId_ownerId: key },
    create: {
      ...key,
      projectRefId: key.projectId,
      ownerRefId: key.ownerId,
      revision,
      forest: json,
    },
    update: { revision, forest: json },
  });
  await tx.articleDraftRevision.create({
    data: { ...key, revision, forest: json, ...attribution },
  });
}
