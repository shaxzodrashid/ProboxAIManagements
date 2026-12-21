import type { Prisma } from "@prisma/client";

// Only trusted domain code publishes. The business write and the web/Telegram
// outbox entry commit together, including when a standalone worker produces it.
export async function publishNotification(
  tx: Prisma.TransactionClient,
  event: {
    workspaceId: string;
    userId: string;
    eventType: string;
    dedupeKey: string;
    payload: Prisma.InputJsonObject;
  },
) {
  await tx.notificationDelivery.createMany({
    data: [{ ...event, dueAt: new Date(Date.now() + 20_000) }],
    skipDuplicates: true,
  });
}
