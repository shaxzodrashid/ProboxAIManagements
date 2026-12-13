// Poll the original message ID. This never submits or retries a brief.
import { PrismaClient } from "@prisma/client";
import { setTimeout as delay } from "node:timers/promises";
import { checkedMedia } from "../dist/employees/employee-output.js";
const messageId = process.argv[2];
if (!messageId || !/^[a-f0-9-]{36}$/.test(messageId))
  throw Error("Supply the original image brief message ID.");
const db = new PrismaClient();
let previous;
try {
  const until = Date.now() + 180000;
  while (true) {
    const run = await db.employeeRun.findUnique({
      where: { messageId },
      select: {
        id: true,
        status: true,
        calls: true,
        topic: { select: { employee: { select: { projectId: true } } } },
        work: {
          where: { kind: "session" },
          select: {
            id: true,
            state: true,
            result: true,
            artifactId: true,
            model: true,
          },
        },
      },
    });
    if (!run || run.work.length !== 1) throw Error("Image Session not found.");
    const step = run.work[0];
    const session = step.artifactId
      ? await db.proboxAiSession.findFirst({
          where: { id: step.artifactId, employeeWorkId: step.id },
          select: {
            id: true,
            status: true,
            recoveryReason: true,
            stopConfirmation: true,
            libraryBinding: { select: { checkpoint: true } },
          },
        })
      : null;
    const progress = JSON.stringify({
      run: run.id,
      status: run.status,
      step: step.state,
      model: step.model,
      calls: run.calls,
      session: session?.id,
      sessionStatus: session?.status,
      reason:
        session?.recoveryReason ??
        (/^[A-Z_]+$/.test(step.result ?? "") ? step.result : undefined),
    });
    if (progress !== previous) {
      console.log(progress);
      previous = progress;
    }
    if (step.state === "done") {
      if (
        session?.status !== "COMPLETED" ||
        session.stopConfirmation !== "LOCAL_EXIT_OBSERVED"
      )
        throw Error("The image process has no confirmed completion.");
      const file = checkedMedia(
        session.libraryBinding?.checkpoint,
        step.id,
        "image-editor",
      );
      const revision = await db.libraryRevision.findFirst({
        where: {
          projectId: run.topic.employee.projectId,
          sessionId: session.id,
          sha256: file.sha256,
          size: file.size,
          file: { trashDepth: 0 },
        },
        select: { id: true, entryId: true },
      });
      if (!revision) throw Error("No matching Project Files revision.");
      console.log(
        "IMAGE_DELIVERY=verified",
        JSON.stringify({ ...file, ...revision }),
      );
      break;
    }
    if (!["running", "queued"].includes(run.status) || Date.now() >= until) {
      console.log(
        "IMAGE_DELIVERY=unconfirmed. Inspect the original inbox item. Do not resubmit it.",
      );
      break;
    }
    await delay(3500);
  }
} finally {
  await db.$disconnect();
}
