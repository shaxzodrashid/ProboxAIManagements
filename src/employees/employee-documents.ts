import { ConflictException } from "@nestjs/common";
import { historyText } from "../sessions/session-history";
import { type Tx } from "./employee-access";
import type { ProjectEmployee } from "@prisma/client";
import type { SourceRef } from "./employee-search";
import type { PreparedFile } from "./employee-attachments";
import { createHash } from "node:crypto";

export type DocumentTarget = { name: string };
export type ReadTarget = {
  attachmentId: string;
  offset?: number;
  column?: string;
  groupBy?: string;
};
const field = (x: unknown): x is string =>
  typeof x === "string" &&
  !!x.trim() &&
  x.length <= 120 &&
  !/[\p{Cc}\p{Cf}]/u.test(x);
export function documentTarget(v: unknown): DocumentTarget {
  const t = v as DocumentTarget;
  if (
    !t ||
    Object.keys(t).length !== 1 ||
    !field(t.name) ||
    !/^[\p{L}\p{N}_][\p{L}\p{N}_ .()-]*\.(?:md|txt|json|csv|tsv|pdf)$/u.test(
      t.name,
    ) ||
    /^(?:con|prn|aux|nul|com\d|lpt\d)\./i.test(t.name) ||
    historyText(t.name) !== t.name
  )
    throw new Error("Invalid document filename");
  return { name: t.name };
}
export function readTarget(v: unknown): ReadTarget {
  const t = v as ReadTarget;
  if (
    !t ||
    typeof t.attachmentId !== "string" ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(t.attachmentId) ||
    Object.keys(t).some(
      (k) => !["attachmentId", "column", "groupBy", "offset"].includes(k),
    ) ||
    (t.column !== undefined && !field(t.column)) ||
    (t.groupBy !== undefined && !field(t.groupBy)) ||
    (t.offset !== undefined &&
      (!Number.isSafeInteger(t.offset) ||
        t.offset < 0 ||
        t.offset > 240000 ||
        t.column ||
        t.groupBy))
  )
    throw new Error("Invalid file inspection");
  return { ...t };
}

// RFC 4180-style quoted fields, with either LF or CRLF. Reject ragged
// rows and malformed quoting rather than compute plausible but wrong totals.
function* records(text: string, separator: string) {
  let row: string[] = [],
    value = "",
    quoted = false,
    closed = false;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === undefined) throw new Error();
      if (c !== '"') value += c;
      else if (text[i + 1] === '"') {
        value += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (c === separator || c === "\n" || c === "\r" || c === undefined) {
      if (row.length >= 256) throw new Error();
      if (c === separator || row.length || value || closed) row.push(value);
      value = "";
      closed = false;
      if (c !== separator) {
        if (row.length) yield row;
        row = [];
        if (c === "\r" && text[i + 1] === "\n") i++;
      }
    } else if (closed) throw new Error();
    else if (c === '"') {
      if (value) throw new Error();
      quoted = true;
    } else value += c;
  }
}
const scale = 1000000000n;
function decimal(value: string) {
  const match = /^([+-]?)(\d{1,30})(?:\.(\d{1,9}))?$/.exec(value.trim());
  if (!match) throw new Error();
  return (
    (match[1] === "-" ? -1n : 1n) *
    (BigInt(match[2]!) * scale + BigInt((match[3] ?? "").padEnd(9, "0")))
  );
}
function formatDecimal(value: bigint) {
  const v = value < 0n ? -value : value;
  const fraction = (v % scale).toString().padStart(9, "0").replace(/0+$/, "");
  return (
    (value < 0n ? "-" : "") +
    (v / scale).toString() +
    (fraction ? "." + fraction : "")
  );
}
type Totals = {
  rows: number;
  missing: number;
  sum: bigint;
  min?: bigint;
  max?: bigint;
};
function addNumber(g: Totals, value: string) {
  if (!value.trim()) {
    g.missing++;
    return;
  }
  const n = decimal(value);
  g.sum += n;
  if (g.min === undefined || g.min > n) g.min = n;
  if (g.max === undefined || g.max < n) g.max = n;
}
const values = (g: Totals) => ({
  missing: g.missing,
  sum: formatDecimal(g.sum),
  min: g.min === undefined ? null : formatDecimal(g.min),
  max: g.max === undefined ? null : formatDecimal(g.max),
});
function table(text: string, separator: string) {
  const rows = records(text, separator);
  const names = rows.next().value?.map((v: string) => v.trim());
  if (
    !names?.length ||
    names.some((name: string) => !field(name)) ||
    new Set(names).size !== names.length
  )
    throw new Error();
  return { names, rows };
}
// Give chat the same arithmetic as the planner, even when the table has
// more rows than fit into the model's text passages.
export function tableProfile(text: string, mime: string) {
  if (mime !== "text/csv" && mime !== "text/tab-separated-values") return;
  try {
    const { names, rows } = table(text, mime === "text/csv" ? "," : "\t");
    const columns: (Totals | null)[] = names
      .slice(0, 32)
      .map(() => ({ rows: 0, missing: 0, sum: 0n }));
    let count = 0;
    for (const row of rows) {
      if (row.length !== names.length) return;
      count++;
      for (let i = 0; i < columns.length; i++) {
        const g = columns[i];
        if (!g) continue;
        try {
          addNumber(g, row[i]!);
        } catch {
          columns[i] = null;
        }
      }
    }
    return {
      rows: count,
      columns: names.length,
      numeric: columns
        .flatMap((g, i) =>
          g && g.min !== undefined ? [{ header: names[i], ...values(g) }] : [],
        )
        .slice(0, 10),
    };
  } catch {
    return;
  }
}
export function summarizeTable(text: string, separator: string, t: ReadTarget) {
  const { names, rows } = table(text, separator);
  const column = t.column ? names.indexOf(t.column) : -1,
    group = t.groupBy ? names.indexOf(t.groupBy) : -1;
  if ((t.column && column < 0) || (t.groupBy && group < 0)) throw new Error();
  const groups = new Map<string, Totals>();
  let count = 0;
  for (const row of rows) {
    if (row.length !== names.length) throw new Error();
    count++;
    const key = group < 0 ? "" : row[group]!;
    const g = groups.get(key) ?? { rows: 0, missing: 0, sum: 0n };
    g.rows++;
    if (column >= 0) addNumber(g, row[column]!);
    groups.set(key, g);
    if (groups.size > 50 || key.length > 100) throw new Error();
  }
  return {
    rows: count,
    groups: [...groups].map(([key, g]) => ({
      ...(t.groupBy ? { key } : {}),
      rows: g.rows,
      ...(t.column ? values(g) : {}),
    })),
  };
}
export async function inspectAttachment(
  tx: Tx,
  e: ProjectEmployee,
  refs: SourceRef[],
  t: ReadTarget,
) {
  const ref = refs.find(
    (r) => r.type === "attachment" && r.id === t.attachmentId,
  );
  if (!ref) throw new ConflictException("SOURCE_CHANGED");
  const f = await tx.employeeAttachment.findFirst({
    where: {
      id: ref.id,
      sha256: ref.version,
      message: { topic: { employeeId: e.id } },
    },
    select: { excerpt: true, name: true, truncated: true, mime: true },
  });
  if (!f) throw new ConflictException("SOURCE_CHANGED");
  const offset = t.offset ?? 0;
  if (!f.excerpt)
    return "No extracted text. Use the visual input if available.";
  if (t.offset !== undefined || (!t.column && !t.groupBy))
    return JSON.stringify({
      name: f.name,
      offset,
      text: f.excerpt.slice(offset, offset + 5000),
      characters: f.excerpt.length,
      truncated: f.truncated,
    });
  if (f.truncated)
    return "Table extraction is partial. Exact totals unavailable.";
  if (!["text/csv", "text/tab-separated-values"].includes(f.mime))
    return "Only CSV and TSV support grouping.";
  try {
    const summary = JSON.stringify({
      name: f.name,
      ...t,
      ...summarizeTable(f.excerpt, f.mime === "text/csv" ? "," : "\t", t),
    });
    if (summary.length <= 5800) return summary;
    return "Too many groups to report together. Try an overall total.";
  } catch {
    return "Could not verify the entire table. Check the exact headers, row widths, decimal format or grouping (50 groups maximum).";
  }
}
export function documentFile(name: string, body: string): PreparedFile {
  const ext = name.split(".").at(-1)!;
  const mime = (
    {
      txt: "text/plain",
      md: "text/markdown",
      csv: "text/csv",
      tsv: "text/tab-separated-values",
      json: "application/json",
    } as Record<string, string>
  )[ext];
  if (
    !mime ||
    !body.trim() ||
    body.includes("\0") ||
    historyText(body) !== body
  )
    throw new Error();
  if (ext === "json") JSON.parse(body);
  if (ext === "tsv" || ext === "csv") {
    let width = 0;
    for (const row of records(body, ext === "csv" ? "," : "\t")) {
      width ||= row.length;
      if (
        row.length !== width ||
        row.some(
          (v) => /^\s*[=+@-]/u.test(v) && !/^[-+]?\d+(\.\d+)?$/.test(v.trim()),
        )
      )
        throw new Error();
    }
    if (!width) throw new Error();
  }
  const bytes = Buffer.from(body);
  return {
    name,
    mime,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    libraryRevisionId: null,
    bytes,
    excerpt: body,
    preview: null,
    truncated: false,
  };
}
