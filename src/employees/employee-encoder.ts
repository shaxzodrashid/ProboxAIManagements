export const generation =
  "e5-uz-v3:cd44f8a160515d4065bb2f2712167346522a1d75:fp32:lex1:chunk1";
export type SearchMode = "lexical" | "shadow" | "canary";
export function searchMode(projectId: string): SearchMode {
  const mode = process.env.PROBOXAI_SEARCH_MODE;
  if (mode !== "shadow" && mode !== "canary") return "lexical";
  const projects = (process.env.PROBOXAI_SEARCH_PROJECTS ?? "")
    .split(",")
    .map((p) => p.trim().toLowerCase());
  return projects.includes(projectId) ? mode : "lexical";
}
export interface EncodedChunk {
  index: number;
  start: number;
  end: number;
  vector: number[];
}
export function validEmbedding(v: unknown): v is number[] {
  return (
    Array.isArray(v) &&
    v.length === 768 &&
    v.every(Number.isFinite) &&
    Math.abs(v.reduce((sum, x) => sum + x * x, 0) - 1) < 0.001
  );
}
export async function encode(
  kind: "query" | "passage",
  texts: string[],
  signal?: AbortSignal,
  scope?: string,
): Promise<EncodedChunk[]> {
  const port = Number(process.env.PROBOXAI_E5_PORT ?? 8997);
  const token = process.env.PROBOXAI_E5_TOKEN;
  if (
    !token ||
    !/^[a-zA-Z0-9_-]{32,256}$/.test(token) ||
    !Number.isInteger(port) ||
    port < 1024 ||
    port > 65535
  )
    throw new Error("Encoder unavailable");
  const timeout = AbortSignal.timeout(kind === "query" ? 1600 : 120000);
  const response = await fetch("http://127.0.0.1:" + port + "/encode", {
    method: "POST",
    redirect: "error",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ generation, kind, texts, scope }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (
    !response.ok ||
    Number(response.headers.get("content-length")) > 16000000
  ) {
    await response.body?.cancel();
    throw new Error("Encoder unavailable");
  }
  const result = (await response.json()) as {
    generation?: string;
    chunks?: EncodedChunk[];
  };
  if (
    result.generation !== generation ||
    !Array.isArray(result.chunks) ||
    !result.chunks.length ||
    result.chunks.length > (kind === "query" ? 1 : 768)
  )
    throw new Error("Encoder generation mismatch");
  const lengths = texts.map((t) => Array.from(t).length);
  const ends = texts.map(() => 0);
  for (const c of result.chunks) {
    if (
      !c ||
      !Number.isInteger(c.index) ||
      c.index < 0 ||
      c.index >= texts.length ||
      !Number.isInteger(c.start) ||
      !Number.isInteger(c.end) ||
      c.start < 0 ||
      c.start > ends[c.index]! ||
      c.end <= ends[c.index]! ||
      c.end <= c.start ||
      c.end > lengths[c.index]! ||
      !validEmbedding(c.vector)
    )
      throw new Error("Invalid encoding");
    ends[c.index] = c.end;
  }
  if (ends.some((end, i) => end !== lengths[i]))
    throw new Error("Incomplete encoding");
  return result.chunks;
}
