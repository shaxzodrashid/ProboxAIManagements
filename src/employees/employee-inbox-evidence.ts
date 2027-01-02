import type { EmployeeWork, ProjectEmployee } from "@prisma/client";
import type { Tx } from "./employee-access";
import { type AttachmentMeta, fileRef } from "./employee-attachments";
import { resentFiles } from "./employee-deliveries";
import type { messageLink } from "./employee-inbox-window";
import { mediaReceipts } from "./employee-revisions";
import { resolveSources, sourceRefs } from "./employee-search";
import { inboxSessions } from "./employee-session-policy";

type Link = ReturnType<typeof messageLink>;
type Result = Pick<EmployeeWork, "kind" | "sourceRefs" | "target">;

// Reads and reactions must agree on the current visibility of an agent
// message. A cached inbox row or an old reaction receipt cannot grant access.
export async function inboxEvidence<W extends Result>(
  tx: Tx,
  e: ProjectEmployee,
  grants: Set<string>,
  messages: Link[],
  results: Map<string, W>,
  files: AttachmentMeta[] = [],
  sessionIds: string[] = [],
) {
  const workSources = [
    ...results.values(),
    { sourceRefs: files.filter((f) => f.libraryRevisionId).map(fileRef) },
  ];
  const sessions = await inboxSessions(tx, e, grants, [
    ...sessionIds,
    ...workSources.flatMap((w) =>
      sourceRefs(w.sourceRefs).flatMap((ref) =>
        ref.type === "session" ? [ref.id] : [],
      ),
    ),
  ]);
  const resolve = await resolveSources(tx, e, grants, workSources, sessions);
  // Document replies share the file key but have native attachments.
  const isMediaNotice = (m: Link, w: W) => w.kind === "session" && m.fileNotice;
  const mediaNotices = new Map<string, W>();
  for (const m of messages) {
    if (!m.resultWorkId) continue;
    const work = results.get(m.resultWorkId);
    if (work && isMediaNotice(m, work)) mediaNotices.set(m.resultWorkId, work);
  }
  const receipts = await mediaReceipts(tx, e, mediaNotices);
  const resent = await resentFiles(tx, e, grants, messages, results);
  function readResult(m: Link) {
    if (!m.resultWorkId) return;
    const work = results.get(m.resultWorkId);
    if (
      !work ||
      (work.kind === "task_check" && !e.capabilities.includes("search"))
    )
      return;
    const refs = sourceRefs(work.sourceRefs);
    const sources = resolve(refs);
    const receipt = receipts.get(m.resultWorkId);
    const previous = resent.get(m.id);
    if (
      previous === null ||
      refs.length !== sources.length ||
      (isMediaNotice(m, work) && receipt?.messageId !== m.id)
    )
      return;
    return { work, sources, receipt, previous };
  }
  return { sessions, resolve, readResult };
}
