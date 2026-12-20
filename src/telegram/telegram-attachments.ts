import type { Message } from "grammy/types";

export const TELEGRAM_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export interface TelegramAttachment {
  fileId: string;
  name?: string;
  size?: number;
}

export function telegramAttachment(
  message: Message,
): TelegramAttachment | undefined {
  const photo = message.photo?.length
    ? message.photo.reduce((largest, candidate) =>
        candidate.width * candidate.height > largest.width * largest.height
          ? candidate
          : largest,
      )
    : undefined;
  if (photo) {
    return {
      fileId: photo.file_id,
      name: `photo-${message.message_id}.jpg`,
      size: photo.file_size,
    };
  }
  // Telegram voice messages have no original filename and may download as
  // .oga. Codex recognizes the Ogg container under .ogg. The Session runner
  // still checks the file header before attaching native audio.
  if (message.voice?.mime_type === "audio/ogg") {
    return {
      fileId: message.voice.file_id,
      name: `voice-${message.message_id}.ogg`,
      size: message.voice.file_size,
    };
  }
  const file =
    message.document ??
    message.video ??
    message.animation ??
    message.audio ??
    message.voice ??
    message.video_note;
  if (!file) return;
  return {
    fileId: file.file_id,
    name: "file_name" in file ? file.file_name : undefined,
    size: file.file_size,
  };
}
