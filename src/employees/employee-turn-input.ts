import { fingerprint } from "./employee-contract";
import type { TurnRead } from "./employee-turn-contract";

export const turnWindow = 112000;

type Observation = { tool: string; result: unknown; repeated?: true };

// Keep only a moving window of observations in memory. Historical records
// remain available through their scoped tools. A repeated, unchanged read gets
// feedback first. Never treat the number of *different* reads as an error.
export class TurnReads {
  readonly trace: string[] = [];
  readonly recent: Observation[] = [];
  private readonly seen = new Map<string, number>();
  private readonly keys: string[] = [];
  private size = 0;

  append(input: TurnRead, result: unknown) {
    const key = fingerprint([
      Object.entries(input).sort(([a], [b]) => a.localeCompare(b)),
      result,
    ]);
    const count = (this.seen.get(key) ?? 0) + 1;
    if (count > 2) return false;
    this.seen.set(key, count);
    this.keys.push(key);
    this.trace.push(input.tool);
    const item: Observation = {
      tool: input.tool,
      result,
      ...(count > 1 ? { repeated: true } : {}),
    };
    this.recent.push(item);
    this.size += JSON.stringify(item).length;
    while (this.recent.length > 1 && this.size > 48000) {
      this.size -= JSON.stringify(this.recent.shift()).length;
      // A read can be requested again once its result has left the window.
      const expired = this.keys.shift()!;
      if (!this.keys.includes(expired)) this.seen.delete(expired);
    }
    return true;
  }
}

// The target is a soft working window, never an admission or execution limit.
// Keep the request, mandate, current observations and verification contract.
// Work keys and source receipts in the database remain authoritative.
export function turnInput(
  context: Record<string, unknown>,
  observations: Observation[],
  target = turnWindow,
) {
  const recent = observations.slice();
  const deps = ((context.dependencies ?? []) as Record<string, unknown>[]).map(
    (d) => ({ ...d }),
  );
  const view: Record<string, unknown> = {
    ...context,
    dependencies: deps,
    observations: recent,
  };
  const size = () => JSON.stringify(view).length;
  if (size() <= target) return view;
  view.partialContext = true;
  while (recent.length > 1 && size() > target) recent.shift();
  if (size() > target) {
    for (const d of deps) {
      delete d.sourceIds;
      if (typeof d.result === "string" && d.result.length > 600) {
        d.result = d.result.slice(0, 600);
        d.partial = true;
      }
    }
  }
  if (size() > target && Array.isArray(context.attachments)) {
    view.attachments = context.attachments.map((f) => ({
      id: f.id,
      name: f.name,
      mime: f.mime,
      visual: f.visual,
      libraryRevisionId: f.libraryRevisionId,
      partial: true,
    }));
  }
  for (const field of [
    "history",
    "topic",
    "pastDecisions",
    "goals",
    "sources",
    "relatedMessages",
    "memories",
  ]) {
    if (size() <= target) break;
    const rows = context[field];
    if (!Array.isArray(rows)) continue;
    const copy = rows.slice();
    view[field] = copy;
    while (copy.length > 1 && size() > target) {
      if (field === "history") copy.shift();
      else if (field === "topic") {
        const event = context.event as
          { replyToId?: string; id?: string } | undefined;
        const index = copy.findIndex(
          (row) => row.id !== event?.replyToId && row.id !== event?.id,
        );
        if (index < 0) break;
        copy.splice(index, 1);
      } else copy.pop();
    }
  }
  if (size() > target && deps.length) {
    view.dependencyCount = deps.length;
    const short = deps.map(
      ({ key, kind, state, artifactId, outputRevisionId, outputAttached }) => ({
        key,
        kind,
        state,
        artifactId,
        outputRevisionId,
        outputAttached,
        partial: true,
      }),
    );
    view.dependencies = short;
    while (short.length > 1 && size() > target)
      short.length = Math.ceil(short.length / 2);
  }
  return view;
}
