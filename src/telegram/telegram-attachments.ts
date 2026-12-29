import type { Message } from "grammy/types";
import { extname } from "node:path";

export const TELEGRAM_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export interface TelegramAttachment {
  fileId: string;
  name?: string;
  size?: number;
}

// Telegram sometimes omits the original filename and getFile can return
// a generic path. These are naming hints only. The agent and Session both
// check the downloaded bytes before passing media to a model.
const extensions = new Map([
  ["application/ogg", "ogg"],
  ["audio/ogg", "ogg"],
  ["audio/opus", "ogg"],
  ["audio/mpeg", "mp3"],
  ["audio/mp3", "mp3"],
  ["audio/wav", "wav"],
  ["audio/x-wav", "wav"],
  ["audio/flac", "flac"],
  ["video/mp4", "mp4"],
  ["video/webm", "webm"],
  ["video/quicktime", "mov"],
  ["image/gif", "gif"],
  ["image/jpeg", "jpg"],
  ["image/png", "png"],
  ["image/webp", "webp"],
  ["application/pdf", "pdf"],
  [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "docx",
  ],
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "xlsx"],
  [
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "pptx",
  ],
  ["text/csv", "csv"],
  ["text/plain", "txt"],
]);

export function telegramAttachment(
  message: Message,
): TelegramAttachment | undefined {
  const photo =
    !message.live_photo && message.photo?.length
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
  // Animation also has a compatibility document, live photo a static photo.
  // Prefer the original moving media, and count each message only once.
  for (const [kind, file, fallback] of [
    ["voice", message.voice, "ogg"],
    ["video-note", message.video_note, "mp4"],
    ["live-photo", message.live_photo, "mp4"],
    ["animation", message.animation, "mp4"],
    ["video", message.video, "mp4"],
    ["audio", message.audio, undefined],
    ["document", message.document, undefined],
  ] as const) {
    if (!file) continue;
    const mime =
      "mime_type" in file &&
      file.mime_type?.split(";")[0]?.trim().toLowerCase();
    const extension = mime ? extensions.get(mime) : fallback;
    let name = "file_name" in file ? file.file_name || undefined : undefined;
    if (extension && !extname(name ?? ""))
      name = (name ?? `${kind}-${message.message_id}`) + "." + extension;
    return { fileId: file.file_id, name, size: file.file_size };
  }
}
