import { operationError } from "../openapi/operation-errors";

// Lengths in the editor and retained article format count UTF-16 code units.
export const MAX_ARTICLE_TEXT_LENGTH = 10_000_000;
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface ArticlePosition {
  id: string;
  parentId: string | null;
  publishedParentId?: string | null;
}
export interface DraftArticle extends ArticlePosition {
  title: string;
  text: string;
}
export interface DraftForest {
  format: 1;
  articles: DraftArticle[];
  readingOrder: string[];
}
export const emptyForest = (): DraftForest => ({
  format: 1,
  articles: [],
  readingOrder: [],
});

// Deleting a group never deletes its contents. The display order of surviving
// siblings and their independent reading sequence are both preserved.
export function removeArticle<T extends ArticlePosition>(
  forest: { articles: T[]; readingOrder: string[] },
  id: string,
) {
  const removed = forest.articles.find((article) => article.id === id);
  if (!removed) return false;
  forest.articles = forest.articles.filter((article) => article.id !== id);
  for (const article of forest.articles) {
    if (article.parentId !== id) continue;
    article.parentId = removed.parentId;
    if (removed.publishedParentId !== undefined)
      article.publishedParentId =
        removed.publishedParentId === article.id
          ? null
          : removed.publishedParentId;
  }
  forest.readingOrder = forest.readingOrder.filter((key) => key !== id);
  return true;
}

export function decodeForest(value: unknown, forWrite = false): DraftForest {
  try {
    const f = value as DraftForest;
    if (
      f?.format !== 1 ||
      !Array.isArray(f.articles) ||
      !Array.isArray(f.readingOrder)
    )
      throw invalid();
    if (
      forWrite &&
      Object.keys(f).some(
        (key) => !["format", "articles", "readingOrder"].includes(key),
      )
    )
      throw invalid();
    const forest: DraftForest = {
      format: 1,
      articles: f.articles.map((a) => {
        if (
          forWrite &&
          a &&
          Object.keys(a).some(
            (key) =>
              ![
                "id",
                "title",
                "text",
                "parentId",
                "publishedParentId",
              ].includes(key),
          )
        )
          throw invalid();
        if (
          typeof a?.id !== "string" ||
          !uuid.test(a.id) ||
          typeof a.title !== "string" ||
          a.title.length < 1 ||
          a.title.length > 200 ||
          typeof a.text !== "string" ||
          a.text.length > MAX_ARTICLE_TEXT_LENGTH ||
          (a.parentId !== null && typeof a.parentId !== "string")
        )
          throw invalid();
        return {
          id: a.id,
          title: a.title,
          text: a.text,
          parentId: a.parentId,
          ...(a.publishedParentId !== undefined && {
            publishedParentId: a.publishedParentId,
          }),
        };
      }),
      readingOrder: [...f.readingOrder],
    };
    validateForest(forest);
    return forest;
  } catch {
    throw operationError(
      409,
      "ARTICLE_FORMAT_UNAVAILABLE",
      "Stored draft format requires compatible handling; content has been preserved",
      "readArticleDrafts",
    );
  }
}
const invalid = () =>
  operationError(
    400,
    "ARTICLE_TREE_INVALID",
    "Invalid article forest or reading order",
    "validateArticleForest",
  );

// Parent hierarchy and reading sequence are deliberately independent.
export function validateForest(forest: {
  format: 1;
  articles: ArticlePosition[];
  readingOrder: string[];
}) {
  const parents = new Map(forest.articles.map((a) => [a.id, a.parentId]));
  if (
    forest.articles.length > 100 ||
    parents.size !== forest.articles.length ||
    forest.readingOrder.length !== parents.size ||
    new Set(forest.readingOrder).size !== parents.size ||
    forest.readingOrder.some((id) => !parents.has(id))
  )
    throw invalid();
  for (const article of forest.articles) {
    const published = article.publishedParentId;
    if (
      published != null &&
      (article.parentId !== null ||
        typeof published !== "string" ||
        !uuid.test(published) ||
        published === article.id)
    )
      throw invalid();
    // A cycle cannot reach a root within the eight-level bound.
    let current: string | null = article.id;
    for (let depth = 0; current !== null; depth++) {
      if (depth >= 8 || !parents.has(current)) throw invalid();
      current = parents.get(current)!;
    }
  }
}
