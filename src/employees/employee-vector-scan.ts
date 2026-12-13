import { Prisma } from "@prisma/client";
import type { Tx } from "./employee-access";
import { generation } from "./employee-encoder";

export type Candidate = {
  type: string;
  id: string;
  hash: string;
  revision: string;
  ordinal: number;
  start: number;
  end: number;
};
export type Score = Candidate & { score: number };
type Vector = { values: Float32Array; length: number };

// Authorization is always computed from the live source rows first. The cache
// holds only immutable numerical payloads, partitioned by sponsor and generation.
// No prompts, document text, rankings or grants survive here.
const cache = new Map<string, Vector>();
const maxCached = 8192; // 24 MiB of float data per process.
let expiration: NodeJS.Timeout | undefined;
function retain(key: string, v: Vector) {
  if (!expiration) {
    expiration = setTimeout(() => {
      cache.clear();
      expiration = undefined;
    }, 120000);
    expiration.unref();
  }
  if (cache.size >= maxCached) cache.delete(cache.keys().next().value!);
  cache.set(key, v);
}
function vectorKey(employee: string, d: Candidate) {
  return [
    employee,
    d.type,
    d.id,
    generation,
    d.revision,
    d.hash,
    d.ordinal,
  ].join("\0");
}
export function dropVectors(employee: string, type: string, id: string) {
  const prefix = [employee, type, id, ""].join("\0");
  for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
}
function unpack(bytes: Uint8Array): Vector {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  // PostgreSQL 1D binary real[] header followed by (length, float4) pairs.
  if (
    data.length !== 20 + 768 * 8 ||
    data.readUInt32BE(0) !== 1 ||
    data.readUInt32BE(8) !== 700
  )
    throw new Error("Invalid embedding storage");
  const values = new Float32Array(768);
  let norm = 0;
  for (let i = 0; i < 768; i++) {
    const value = data.readFloatBE(24 + i * 8);
    values[i] = value;
    norm += value * value;
  }
  if (!Number.isFinite(norm) || Math.abs(norm - 1) > 0.001)
    throw new Error("Invalid stored norm");
  return { values, length: Math.sqrt(norm) };
}

export async function portableScan(
  tx: Tx,
  employee: string,
  scope: Prisma.Sql,
  candidates: Prisma.Sql,
  query: number[],
  limit: number,
) {
  const best = new Map<string, Score>();
  const queryNorm = Math.sqrt(query.reduce((sum, n) => sum + n * n, 0));
  function score(row: Candidate, vec: Vector) {
    let dot = 0;
    for (let i = 0; i < 768; i++) dot += vec.values[i]! * query[i]!;
    const score = dot / (vec.length * queryNorm);
    const key = row.type + ":" + row.id;
    const prior = best.get(key);
    if (
      !prior ||
      score > prior.score ||
      (score === prior.score && row.ordinal < prior.ordinal)
    )
      best.set(key, { ...row, score });
  }
  let cursor: Prisma.Sql = Prisma.empty;
  for (;;) {
    const page = await tx.$queryRaw<Candidate[]>(Prisma.sql`
      SELECT type,id,revision,hash,ordinal,start,"end" FROM (${candidates}) ranked
      ${cursor} ORDER BY type,id,ordinal LIMIT 4096`);
    const missing: Candidate[] = [];
    for (const row of page) {
      const vector = cache.get(vectorKey(employee, row));
      if (vector) score(row, vector);
      else missing.push(row);
    }
    for (let i = 0; i < missing.length; i += 512) {
      const batch = missing.slice(i, i + 512);
      const bytes = await tx.$queryRaw<
        { n: number; bytes: Uint8Array }[]
      >(Prisma.sql`
        SELECT v.n,array_send(c.embedding) AS bytes FROM "EmployeeSearchChunk" c
        JOIN jsonb_to_recordset(${JSON.stringify(batch.map((d, n) => ({ ...d, n })))}::jsonb)
          AS v(n int,type text,id text,revision text,hash text,ordinal int)
          ON c.type=v.type AND c."sourceId"=v.id AND c.ordinal=v.ordinal
          AND c.version=v.revision AND c."contentHash"=v.hash WHERE ${scope}`);
      if (bytes.length !== batch.length)
        throw new Error("Index changed during scan");
      for (const item of bytes) {
        const row = batch[item.n]!;
        const data = unpack(item.bytes);
        retain(vectorKey(employee, row), data);
        score(row, data);
      }
    }
    if (page.length < 4096) break;
    const last = page.at(-1)!;
    cursor = Prisma.sql`WHERE (type,id,ordinal)>(${last.type},${last.id},${last.ordinal})`;
  }
  return [...best.values()]
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.type.localeCompare(b.type) ||
        a.id.localeCompare(b.id),
    )
    .slice(0, limit);
}
