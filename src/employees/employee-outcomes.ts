import { ConflictException } from "@nestjs/common";
import type { EmployeeWork } from "@prisma/client";
import type { Tx } from "./employee-access";
import { outputs, type Output } from "./employee-routing";
import { sessionTarget } from "./employee-session-policy";

export type Outcome = Output | "pdf";
export const isOutcome = (value: unknown): value is Outcome =>
  typeof value === "string" &&
  (value === "pdf" || Object.hasOwn(outputs, value));

export function requiredOutcomes(target: unknown) {
  const value = (target as { requiredOutcomes?: unknown } | null)
    ?.requiredOutcomes;
  return Array.isArray(value) ? value.filter(isOutcome) : [];
}

// An additional *restriction* for unambiguous create-and-attach commands.
// Never use a text match to grant a capability or initiate an action.
// Other deliverables come from the primary's typed acceptance or plan.
export function explicitFileRequest(text: string): Outcome[] {
  const line = text.trim().normalize("NFKC").toLowerCase();
  if (
    line.length > 600 ||
    !/\bpdf\b/.test(line) ||
    /[\r\n<>"“”«»]|(?:^|\s)(?:not|no|without|don['’]t|never|if|how to|instructions|tutorial|не|без|если|как|emas|agar|qanday)(?:\s|$)/u.test(
      line,
    )
  )
    return [];
  const english =
    /^(?:please\s+)?(?:create|prepare|generate|make|export|write)\s+[^.!?]*\bpdf\b[^.!?]*\b(?:attach|send|deliver)\b/.test(
      line,
    );
  const russian =
    /^(?:пожалуйста,?\s+)?(?:создай(?:те)?|подготовь(?:те)?|сделай(?:те)?)\s+[^.!?]*\bpdf\b[^.!?]*\s(?:прикрепи(?:те)?|отправь(?:те)?)(?:\s|[.!?]|$)/u.test(
      line,
    );
  const uzbek =
    /^(?:iltimos,?\s+)?[^.!?]*\bpdf\b[^.!?]*\b(?:tayyorla|yarat)(?:ng|ing)?\b[^.!?]*\b(?:biriktir|yubor)(?:ing)?\b/u.test(
      line,
    );
  return english || russian || uzbek ? ["pdf"] : [];
}

// Called inside the reply transaction after the native step receipts have
// been verified. A text claim or a file from another request cannot satisfy it.
export async function verifyOutcomes(
  tx: Tx,
  required: Outcome[],
  deps: EmployeeWork[],
  messageId: string,
  topicId: string,
  ownerMessageId: string,
) {
  if (!required.length) return;
  const actual = new Set<Outcome>();
  for (const step of deps) {
    if (step.state !== "done" || !step.artifactId) continue;
    if (step.kind === "session") {
      const plugin = sessionTarget(step.target).plugin;
      actual.add(
        plugin === "image-editor"
          ? "image"
          : plugin === "video"
            ? "video"
            : "session",
      );
    } else if (
      step.kind === "draft" ||
      step.kind === "schedule" ||
      step.kind === "task"
    )
      actual.add(step.kind);
  }
  if (required.includes("document") || required.includes("pdf")) {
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
        sha256: true,
        messageId: true,
        message: { select: { resultWorkId: true } },
      },
    });
    for (const file of files) {
      if (
        file.messageId !== messageId &&
        !documents.some(
          (d) =>
            d.id === file.message.resultWorkId &&
            d.artifactId === file.id &&
            d.digest === file.sha256,
        )
      )
        continue;
      if (file.mime === "application/pdf") actual.add("pdf");
      if (
        (file.mime === "application/pdf" && !required.includes("pdf")) ||
        file.mime === "application/json" ||
        file.mime.startsWith("text/")
      )
        actual.add("document");
    }
  }
  if (required.some((kind) => !actual.has(kind)))
    throw new ConflictException("DELIVERABLE_NOT_PLANNED");
}
