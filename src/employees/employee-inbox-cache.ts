import type { ProjectEmployee } from "@prisma/client";
import { validStatusEmoji } from "../accounts/custom-status";
import type { RedisCache } from "../cache/redis-cache";
import type { Tx } from "./employee-access";
import { fingerprint } from "./employee-contract";
import {
  type InboxMessage,
  linkedRuns,
  messageWindow,
  runOrder,
} from "./employee-inbox-window";

type ConversationWindow = {
  scope: string;
  messages: InboxMessage[];
  replies: [string, string][];
  runIds: string[];
  openWorkCount: number;
};

const nullableText = (s: unknown) => s === null || typeof s === "string";

function validMessage(m: InboxMessage) {
  return (
    !!m &&
    typeof m.id === "string" &&
    typeof m.topicId === "string" &&
    Number.isSafeInteger(m.sequence) &&
    typeof m.role === "string" &&
    typeof m.kind === "string" &&
    typeof m.authorName === "string" &&
    typeof m.text === "string" &&
    (m.telegramStatus == null ||
      ["queued", "sent", "partial", "failed", "unknown"].includes(
        m.telegramStatus,
      )) &&
    (m.reaction === null ||
      (m.role === "owner" && validStatusEmoji(m.reaction))) &&
    Number.isSafeInteger(m.reactionRevision) &&
    m.reactionRevision >= 0 &&
    (m.ownerReaction === null ||
      (m.role === "employee" &&
        m.reactionRevision > 0 &&
        validStatusEmoji(m.ownerReaction))) &&
    nullableText(m.replyToId) &&
    typeof m.createdAt === "string" &&
    Number.isFinite(Date.parse(m.createdAt)) &&
    nullableText(m.resultWorkId) &&
    typeof m.fileNotice === "boolean" &&
    nullableText(m.answerKey)
  );
}

function validWindow(
  value: unknown,
  scope: string,
): value is ConversationWindow {
  const w = value as ConversationWindow | null;
  return (
    w?.scope === scope &&
    Array.isArray(w.messages) &&
    w.messages.length <= 60 &&
    w.messages.every(validMessage) &&
    Array.isArray(w.replies) &&
    w.replies.length <= w.messages.length &&
    w.replies.every(
      (pair) =>
        Array.isArray(pair) &&
        pair.length === 2 &&
        pair.every((v) => typeof v === "string"),
    ) &&
    Array.isArray(w.runIds) &&
    w.runIds.length <= 60 &&
    w.runIds.every((id) => typeof id === "string") &&
    Number.isSafeInteger(w.openWorkCount) &&
    w.openWorkCount >= 0
  );
}

// Call only after inboxHead has checked current membership and grants inside
// this same snapshot. Its cursor includes the permission epoch and the durable
// conversation revision. The TTL only reclaims old windows. Never cache the
// final response: a source can disappear or a lease expire without a new run.
export async function conversationWindow(
  cache: RedisCache,
  tx: Tx,
  e: Pick<ProjectEmployee, "workspaceId" | "ownerId" | "projectId" | "id">,
  cursor: string,
) {
  const key = [e.workspaceId, e.ownerId, e.projectId, e.id, cursor];
  const scope = fingerprint(key);
  return cache.remember<ConversationWindow>(
    {
      namespace: "employee.conversation.v1",
      key,
      ttlSeconds: 30,
      accept: (value): value is ConversationWindow => validWindow(value, scope),
    },
    async () => {
      const [{ messages }, order] = await Promise.all([
        messageWindow(tx, e.id, null),
        runOrder(tx, e.id, null),
      ]);
      const links = await linkedRuns(tx, e.id, messages);
      return {
        scope,
        messages,
        replies: links.map((l): [string, string] => [l.messageId, l.id]),
        ...order,
      };
    },
  );
}
