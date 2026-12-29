import { PayloadTooLargeException } from "@nestjs/common";
import type { Message } from "grammy/types";
import { attachmentLimits } from "../employees/employee-attachments";
import {
  type IncomingAttachment,
  withAttachmentTemp,
} from "../sessions/session-attachments";
import type { TelegramAttachment } from "./telegram-attachments";
import type { TelegramService } from "./telegram.service";

// Stickers belong to agent conversations. Keep them out of Session task intake.
export function telegramAgentSticker(
  message: Message,
): TelegramAttachment | undefined {
  const sticker = message.sticker;
  if (!sticker) return;
  if (sticker.is_animated) {
    // TGS is outside the agent file formats. Use Telegram's image preview,
    // when available, with its real extension from getFile.
    const preview = sticker.thumbnail;
    if (preview) return { fileId: preview.file_id, size: preview.file_size };
    return;
  }
  return {
    fileId: sticker.file_id,
    name: `sticker-${message.message_id}.${sticker.is_video ? "webm" : "webp"}`,
    size: sticker.file_size,
  };
}

export function telegramAgentInput(message: Message): string {
  if (message.contact) return "";
  if (message.text) return message.text;
  if (message.caption?.trim()) return message.caption;
  // Uncaptioned files normally trigger the agent's read-only inspection.
  // Direct notes are conversational. A forwarded recording is still a file.
  if (
    (message.voice || message.video_note) &&
    !message.forward_origin &&
    !message.via_bot
  )
    return `Please reply to my ${message.voice ? "voice" : "video"} message in the language I use. If you cannot understand the recording, ask me to send text.`;
  if (message.sticker) {
    const { is_animated, emoji, thumbnail } = message.sticker;
    const label = !is_animated
      ? "Sticker"
      : thumbnail
        ? "Animated sticker preview"
        : "Animated sticker emoji";
    return emoji ? `${label} · ${emoji}` : "";
  }
  const location = message.venue?.location ?? message.location;
  if (location) {
    const place = message.venue
      ? `${message.venue.title} · ${message.venue.address}`
      : "Location";
    return `${place} · ${location.latitude}, ${location.longitude}`;
  }
  if (message.poll) {
    const { question, options } = message.poll;
    return [
      `Poll · ${question}`,
      ...options.map((o) => `• ${o.text} (${o.voter_count})`),
    ].join("\n");
  }
  if (message.checklist) {
    const { title, tasks } = message.checklist;
    return [
      `Checklist · ${title}`,
      ...tasks.map((t) => `${t.completion_date ? "☑" : "☐"} ${t.text}`),
    ].join("\n");
  }
  if (message.dice) return `${message.dice.emoji} ${message.dice.value}`;
  return "";
}

function checkSizes(files: { size?: number }[]) {
  if (
    files.length > attachmentLimits.count ||
    files.some((f) => (f.size ?? 0) > attachmentLimits.perFile) ||
    files.reduce((n, f) => n + (f.size ?? 0), 0) > attachmentLimits.total
  )
    throw new PayloadTooLargeException(
      "Attach up to 6 files, 12 MiB each and 24 MiB in total.",
    );
}

export async function withAgentAttachments<T>(
  telegram: Pick<TelegramService, "downloadSessionAttachment">,
  attachments: TelegramAttachment[],
  send: (files: IncomingAttachment[]) => Promise<T>,
): Promise<T> {
  if (!attachments.length) return send([]);
  checkSizes(attachments);
  return withAttachmentTemp(async (directory) => {
    const files: IncomingAttachment[] = [];
    for (const attachment of attachments) {
      files.push(
        await telegram.downloadSessionAttachment(directory, attachment),
      );
      // file_size is optional. Stop at the first excess even on albums
      // where no sizes were provided or the metadata understated the bytes.
      checkSizes(files);
    }
    return send(files);
  });
}
