import type { TelegramAgentDelivery } from "@prisma/client";
import type { InlineKeyboardMarkup, ReactionTypeEmoji } from "grammy/types";
import type { AttachmentMeta } from "../employees/employee-attachments";
import { fingerprint } from "../employees/employee-contract";
import { splitMessage } from "./telegram-rendering";
import type { Scope, Tx } from "../employees/employee-access";
import { unavailable } from "../employees/employee-access";
import { activeAgentChannel } from "../employees/employee-channels";
import type { AgentReview } from "./telegram-agent-review";

export async function agentScope(
  db: Tx,
  channelId: string,
  caller?: { actor: Scope; chatId: bigint },
  deliveryRunId?: string,
) {
  const channel = await db.telegramAgentChannel.findFirst({
    where: {
      id: channelId,
      disabledAt: null,
      chatId: caller?.chatId,
      employee: {
        ownerId: caller?.actor.id,
        workspaceId: caller?.actor.workspaceId,
        project: { status: "READY", archivedAt: null },
      },
    },
    select: {
      employeeId: true,
      chatId: true,
      verifiedAt: true,
      employee: {
        select: {
          ownerId: true,
          workspaceId: true,
          projectId: true,
          name: true,
          project: { select: { name: true } },
        },
      },
    },
  });
  if (
    !channel ||
    (await activeAgentChannel(db, channel.employeeId, deliveryRunId))?.id !==
      channelId
  )
    throw unavailable();
  const { employee: e, chatId, employeeId } = channel;
  return {
    actor: { id: e.ownerId, workspaceId: e.workspaceId },
    employeeId,
    projectId: e.projectId,
    channelId,
    verifiedAt: channel.verifiedAt,
    chatId,
    label: e.name + " · " + e.project.name,
  };
}

export function reviewOf(d: TelegramAgentDelivery): AgentReview | undefined {
  if (d.kind === "work" || d.kind === "interaction")
    return {
      kind: d.kind,
      id: d.targetId,
      revision: d.revision,
      version: d.version,
    };
}

// https://core.telegram.org/bots/api#reactiontypeemoji
// The app accepts any single emoji. Telegram has a fixed set of base forms.
// prettier-ignore
const reactions: readonly ReactionTypeEmoji["emoji"][] = [
  "👍", "👎", "❤", "🔥", "🥰", "👏", "😁", "🤔", "🤯", "😱", "🤬", "😢",
  "🎉", "🤩", "🤮", "💩", "🙏", "👌", "🕊", "🤡", "🥱", "🥴", "😍", "🐳",
  "❤‍🔥", "🌚", "🌭", "💯", "🤣", "⚡", "🍌", "🏆", "💔", "🤨", "😐", "🍓",
  "🍾", "💋", "🖕", "😈", "😴", "😭", "🤓", "👻", "👨‍💻", "👀", "🎃", "🙈",
  "😇", "😨", "🤝", "✍", "🤗", "🫡", "🎅", "🎄", "☃", "💅", "🤪", "🗿",
  "🆒", "💘", "🙉", "🦄", "😘", "💊", "🙊", "😎", "👾", "🤷‍♂", "🤷", "🤷‍♀", "😡",
];

export function agentReaction(value: string) {
  const base = value.replace(/[\uFE0E\uFE0F\p{Emoji_Modifier}]/gu, "");
  return reactions.find((emoji) => emoji === base);
}

// Freeze what was actually shown across rate-limit retries and check it
// again before accepting a decision, including the set of allowed buttons.
export function agentParts(
  label: string,
  prompt: { text: string; keyboard?: InlineKeyboardMarkup },
  files: AttachmentMeta[] = [],
) {
  const chunks = splitMessage(label + "\n\n" + prompt.text, 3900).filter((s) =>
    s.trim(),
  );
  const keyboard = prompt.keyboard?.inline_keyboard.some((row) => row.length)
    ? prompt.keyboard
    : undefined;
  return {
    chunks,
    keyboard,
    files,
    version: fingerprint([chunks, keyboard, files]),
  };
}
