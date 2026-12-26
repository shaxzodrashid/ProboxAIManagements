import { ConflictException, Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { AuthenticatedUser } from "../auth/auth.types";
import { PrismaService } from "../prisma/prisma.service";
import { articleScope } from "./article-scope";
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
const scope = articleScope(missing, "articleDrafts");
@Injectable()
export class ArticlesService {
  constructor(private readonly prisma: PrismaService) {}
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
        await scope(tx, actor, projectId);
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
        await scope(tx, actor, projectId, true, capability);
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
        const byId = new Map(forest.articles.map((a) => [a.id, a]));
        if (
          positions.length !== byId.size ||
          new Set(positions.map((a) => a.id)).size !== byId.size ||
          positions.some((a) => !byId.has(a.id))
        )
          throw operationError(
            400,
            "ARTICLE_TREE_INVALID",
            "Placement must retain every current draft exactly once",
            "arrangeArticleDrafts",
          );
        forest.articles = positions.map((p) => {
          const article = byId.get(p.id)!;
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
  // Send one copy of the forest. Journal exactly the JSONB stored in the
  // live row, without sending either large write result back to Node.
  const { projectId, ownerId } = key;
  const saved = await tx.$executeRaw`
    WITH saved AS (
      INSERT INTO "ArticleDraftSpace" ("projectId", "ownerId", "projectRefId", "ownerRefId", revision, forest)
      VALUES (${projectId}, ${ownerId}, ${projectId}, ${ownerId}, ${revision}, ${JSON.stringify(forest)}::jsonb)
      ON CONFLICT ("projectId", "ownerId") DO UPDATE
      SET revision = EXCLUDED.revision, forest = EXCLUDED.forest
      RETURNING "projectId", "ownerId", revision, forest
    )
    INSERT INTO "ArticleDraftRevision"
      ("projectId", "ownerId", revision, forest, "employeeAuthorId", "employeeAuthorName")
    SELECT "projectId", "ownerId", revision, forest,
      ${attribution?.employeeAuthorId ?? null}, ${attribution?.employeeAuthorName ?? null}
    FROM saved
    ON CONFLICT ("projectId", "ownerId", revision) DO NOTHING`;
  if (saved !== 1)
    throw operationError(
      409,
      "CONSTRAINT_CONFLICT",
      "The operation conflicts with an existing record",
      "articleDrafts",
    );
}
