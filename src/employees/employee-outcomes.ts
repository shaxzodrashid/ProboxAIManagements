import { ConflictException } from "@nestjs/common";
import type { EmployeeWork } from "@prisma/client";
import type { Tx } from "./employee-access";
import { outputs, type Output } from "./employee-routing";
import { sessionTarget } from "./employee-session-policy";
import { fingerprint } from "./employee-contract";
import { sourceRefs } from "./employee-search";
import {
  fileOutcomes,
  requestedFiles,
  type FileRequirement,
} from "./employee-deliverable-request";

export type Outcome = Output | "pdf";
export const isOutcome = (value: unknown): value is Outcome =>
  typeof value === "string" &&
  (value === "pdf" || Object.hasOwn(outputs, value));

export function requiredOutcomes(target: unknown) {
  const value = (target as { requiredOutcomes?: unknown } | null)
    ?.requiredOutcomes;
  return Array.isArray(value) ? value.filter(isOutcome) : [];
}

export const explicitFileRequest = (text: string) =>
  fileOutcomes(requestedFiles(text));

// An acknowledgement and a plan may promise the same files. Preserve the
// largest count promised in any one turn, including repeated item types.
export function mergeOutcomes(...commitments: Outcome[][]) {
  const merged: Outcome[] = [];
  const counts = new Map<Outcome, number>();
  for (const items of commitments) {
    const seen = new Map<Outcome, number>();
    for (const item of items) {
      const n = (seen.get(item) ?? 0) + 1;
      seen.set(item, n);
      if (n > (counts.get(item) ?? 0)) {
        counts.set(item, n);
        merged.push(item);
      }
    }
  }
  return merged;
}

// A successful generation alone is insufficient. The worker has also
// reauthorized these references against the owner's current draft forest.
export function savedDraftReceipt(
  step: Pick<
    EmployeeWork,
    | "kind"
    | "state"
    | "artifactId"
    | "title"
    | "result"
    | "digest"
    | "sourceRefs"
  >,
) {
  if (
    step.kind !== "draft" ||
    step.state !== "done" ||
    !step.artifactId ||
    !step.result ||
    step.digest !== fingerprint(["draft", step.title, step.result])
  )
    return;
  const version = fingerprint([step.title, step.result]);
  if (
    !sourceRefs(step.sourceRefs).some(
      (r) =>
        r.type === "draft" && r.id === step.artifactId && r.version === version,
    )
  )
    return;
  return { destination: "owner_private_space", articleId: step.artifactId };
}

function incomplete(): never {
  throw new ConflictException("DELIVERABLE_NOT_PLANNED");
}

// Called inside the reply transaction after verification of each native
// receipt and reauthorization of the selected library revisions.
export async function verifyOutcomes(
  tx: Tx,
  required: Outcome[],
  deps: EmployeeWork[],
  messageId: string,
  topicId: string,
  ownerMessageId: string,
  expectedFiles: FileRequirement[] = [],
) {
  const pending = mergeOutcomes(required, fileOutcomes(expectedFiles));
  if (!pending.length) return;
  const seen = new Set<string>();
  function consume(kind: Outcome) {
    const index = pending.indexOf(kind);
    if (index !== -1) pending.splice(index, 1);
  }
  for (const step of deps) {
    if (step.state !== "done" || !step.artifactId || seen.has(step.artifactId))
      continue;
    seen.add(step.artifactId);
    if (step.kind === "session") {
      const plugin = sessionTarget(step.target).plugin;
      if (plugin) {
        if (!step.result || seen.has(step.result)) continue;
        seen.add(step.result);
      }
      consume(
        plugin === "image-editor"
          ? "image"
          : plugin === "video"
            ? "video"
            : "session",
      );
    } else if (step.kind === "draft") {
      if (savedDraftReceipt(step)) consume("draft");
    } else if (step.kind === "schedule" || step.kind === "task")
      consume(step.kind);
  }
  if (pending.includes("document") || pending.includes("pdf")) {
    const documents = deps.filter(
      (w) => w.kind === "document" && w.state === "done" && w.artifactId,
    );
    const files = await tx.employeeAttachment.findMany({
      where: {
        message: {
          role: "employee",
          topicId,
          replyToId: ownerMessageId,
          OR: [
            { id: messageId },
            { resultWorkId: { in: documents.map((w) => w.id) } },
          ],
        },
        size: { gt: 0 },
        OR: [{ bytes: { not: null } }, { libraryRevisionId: { not: null } }],
      },
      select: {
        id: true,
        mime: true,
        name: true,
        sha256: true,
        messageId: true,
        libraryRevisionId: true,
        message: { select: { resultWorkId: true, requestKey: true } },
      },
      orderBy: [{ messageId: "asc" }, { position: "asc" }],
    });
    // Documents point to stored bytes. Check them in place without copying
    // the files through the worker or accepting a stale metadata hash.
    const native = files.filter((f) => !f.libraryRevisionId).map((f) => f.id);
    const readable = new Set(
      native.length
        ? (
            await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "EmployeeAttachment"
      WHERE id=ANY(${native}::text[]) AND size=octet_length(bytes)
        AND sha256=encode(sha256(bytes), 'hex') FOR SHARE`
          ).map((f) => f.id)
        : [],
    );
    const distinct = new Map<string, (typeof files)[number]>();
    for (const file of files) {
      if (file.messageId === messageId) {
        // Only prepared, inspected library files may enter the final message.
        if (!file.libraryRevisionId) continue;
      } else if (
        !readable.has(file.id) ||
        !documents.some(
          (d) =>
            d.id === file.message.resultWorkId &&
            file.message.requestKey === d.runId + ":file:" + d.id &&
            d.artifactId === file.id &&
            d.digest === file.sha256,
        )
      )
        continue;
      if (
        !file.mime.startsWith("text/") &&
        !["application/pdf", "application/json"].includes(file.mime)
      )
        continue;
      if (!distinct.has(file.sha256)) distinct.set(file.sha256, file);
    }
    const remaining = [...distinct.values()];
    // Match specific names first, then formats, then generic documents.
    const named = [...expectedFiles].sort(
      (a, b) => Number(!!b.name) - Number(!!a.name),
    );
    for (const expected of named) {
      const index = remaining.findIndex(
        (f) =>
          f.mime === expected.mime &&
          (!expected.name || expected.name === f.name),
      );
      if (index < 0) incomplete();
      remaining.splice(index, 1);
      consume(expected.mime === "application/pdf" ? "pdf" : "document");
    }
    remaining.sort(
      (a, b) =>
        Number(b.mime === "application/pdf") -
        Number(a.mime === "application/pdf"),
    );
    for (const file of remaining) {
      if (file.mime === "application/pdf" && pending.includes("pdf"))
        consume("pdf");
      else consume("document");
    }
  }
  if (pending.length) incomplete();
}
