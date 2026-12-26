import { isDeepStrictEqual } from "node:util";
import {
  ArticleComparison,
  decodeArticleComparison,
  decodePublishedForest,
  PublishedForest,
} from "./article-comparison";
type Edit = { start: number; end: number; lines: string[]; side: 0 | 1 };
const lines = (s: string) => s.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
// Stream exact line matches and a final end marker. The LCS table covers only
// the changed region, even when the common prefix spans millions of lines.
function* alignment(a: string[], b: string[]): Generator<[number, number]> {
  let prefix = 0,
    aEnd = a.length,
    bEnd = b.length;
  while (prefix < aEnd && prefix < bEnd && a[prefix] === b[prefix]) prefix++;
  while (aEnd > prefix && bEnd > prefix && a[aEnd - 1] === b[bEnd - 1]) {
    aEnd--;
    bEnd--;
  }
  const height = aEnd - prefix + 1,
    width = bEnd - prefix + 1;
  if (height * width > 1_000_000) throw new Error("TEXT_MERGE_CAPACITY");
  for (let i = 0; i < prefix; i++) yield [i, i];
  const dp = new Uint16Array(height * width);
  for (let i = height - 2; i >= 0; i--)
    for (let j = width - 2; j >= 0; j--)
      dp[i * width + j] =
        a[i + prefix] === b[j + prefix]
          ? 1 + dp[(i + 1) * width + j + 1]!
          : Math.max(dp[(i + 1) * width + j]!, dp[i * width + j + 1]!);
  let i = 0,
    j = 0;
  while (i < height - 1 && j < width - 1) {
    if (a[i + prefix] === b[j + prefix]) {
      yield [i++ + prefix, j++ + prefix];
    } else if (dp[(i + 1) * width + j]! >= dp[i * width + j + 1]!) i++;
    else j++;
  }
  for (let k = 0; k <= a.length - aEnd; k++) yield [aEnd + k, bEnd + k];
}

// Spread arguments to Array.push overflow the call stack on long articles.
function appendLines(
  target: string[],
  lines: string[],
  start = 0,
  end = lines.length,
) {
  for (let i = start; i < end; i++) target.push(lines[i]!);
}
function edits(base: string[], after: string[], side: 0 | 1): Edit[] {
  const result: Edit[] = [];
  let i = 0,
    j = 0;
  for (const [x, y] of alignment(base, after)) {
    if (x !== i || y !== j)
      result.push({ start: i, end: x, lines: after.slice(j, y), side });
    i = x + 1;
    j = y + 1;
  }
  return result;
}
function both(a: string[], b: string[]) {
  const result: string[] = [];
  let i = 0,
    j = 0;
  const append = (parts: string[]) => {
    if (!parts.length) return;
    if (result.length && !/[\r\n]$/.test(result[result.length - 1]!))
      result.push("\n");
    appendLines(result, parts);
  };
  for (const [x, y] of alignment(a, b)) {
    if (x > i) append(a.slice(i, x));
    if (y > j) append(b.slice(j, y));
    if (x < a.length) append([a[x]!]);
    i = x + 1;
    j = y + 1;
  }
  return result;
}
export function keepBothText(
  baseText: string,
  leftText: string,
  rightText: string,
) {
  if (leftText === rightText) return leftText;
  if (leftText === baseText) return rightText;
  if (rightText === baseText) return leftText;
  const base = lines(baseText),
    left = edits(base, lines(leftText), 0),
    right = edits(base, lines(rightText), 1),
    all = [...left, ...right].sort(
      (a, b) => a.start - b.start || a.end - b.end || a.side - b.side,
    );
  const result: string[] = [];
  let cursor = 0,
    index = 0;
  while (index < all.length) {
    const group = [all[index++]!];
    const start = group[0]!.start;
    let end = group[0]!.end;
    while (index < all.length) {
      const e = all[index]!;
      const overlaps =
        (e.start < end && e.end > start) ||
        (e.start === e.end && start === end && e.start === start);
      if (!overlaps) break;
      group.push(e);
      end = Math.max(end, e.end);
      index++;
    }
    appendLines(result, base, cursor, start);
    const render = (side: 0 | 1) => {
      const out: string[] = [];
      let at = start;
      for (const e of group.filter((e) => e.side === side)) {
        appendLines(out, base, at, e.start);
        appendLines(out, e.lines);
        at = e.end;
      }
      appendLines(out, base, at, end);
      return out;
    };
    const sides = new Set(group.map((e) => e.side));
    appendLines(
      result,
      sides.size === 1 ? render(group[0]!.side) : both(render(0), render(1)),
    );
    cursor = end;
  }
  appendLines(result, base, cursor);
  return result.join("");
}
function forestBoth(
  base: PublishedForest,
  a: PublishedForest,
  b: PublishedForest,
): PublishedForest {
  const same = (x: unknown, y: unknown) =>
    JSON.stringify(x) === JSON.stringify(y);
  if (same(a, b)) return a;
  const ids = a.articles.map((n) => n.id);
  if (!same([...ids].sort(), b.articles.map((n) => n.id).sort()))
    throw new Error("INCOMPATIBLE_FOREST");
  const articles = a.articles.map((n) => {
    const other = b.articles.find((v) => v.id === n.id)!,
      prior = base.articles.find((v) => v.id === n.id);
    if (n.parentId === other.parentId) return n;
    if (prior && n.parentId === prior.parentId) return other;
    if (prior && other.parentId === prior.parentId) return n;
    throw new Error("INCOMPATIBLE_PLACEMENT");
  });
  const readingOrder = same(a.readingOrder, b.readingOrder)
    ? a.readingOrder
    : same(a.readingOrder, base.readingOrder)
      ? b.readingOrder
      : same(b.readingOrder, base.readingOrder)
        ? a.readingOrder
        : null;
  if (!readingOrder) throw new Error("INCOMPATIBLE_ORDER");
  return decodePublishedForest({ format: 1, articles, readingOrder });
}
export function keepBothComparison(
  a: ArticleComparison,
  b: ArticleComparison,
  documentId: string,
): ArticleComparison {
  const before = a.before;
  if (!isDeepStrictEqual(before, b.before))
    throw new Error("INCOMPATIBLE_BASE");
  const left = a.after.article!,
    right = b.after.article!;
  return decodeArticleComparison(
    {
      format: 1,
      before,
      after: {
        format: 1,
        article: {
          id: documentId,
          title: keepBothText(
            before.article?.title ?? "",
            left.title,
            right.title,
          ),
          text: keepBothText(before.article?.text ?? "", left.text, right.text),
        },
        forest: forestBoth(before.forest, a.after.forest, b.after.forest),
      },
    },
    documentId,
  );
}
