import { PayloadTooLargeException } from "@nestjs/common";
import type { Message } from "grammy/types";
import { access } from "node:fs/promises";
import { Readable } from "node:stream";
import {
  attachmentLimits,
  prepareAttachments,
} from "../src/employees/employee-attachments";
import { receiveAttachment } from "../src/sessions/session-attachments";
import {
  telegramAgentInput,
  telegramAgentSticker,
  withAgentAttachments,
} from "../src/telegram/telegram-agent-input";
import {
  telegramAttachment,
  type TelegramAttachment,
} from "../src/telegram/telegram-attachments";

const message = (content: object) =>
  ({ message_id: 14, ...content }) as Message;
const file = { file_id: "file", file_size: 16 };

describe("Telegram project agent input", () => {
  it.each([
    [{ voice: file }, "voice-14.ogg"],
    [
      { voice: { ...file, mime_type: "audio/ogg; codecs=opus" } },
      "voice-14.ogg",
    ],
    [{ video_note: file }, "video-note-14.mp4"],
    [{ video: { ...file, mime_type: "video/quicktime" } }, "video-14.mov"],
    [{ video: { ...file, file_name: "Demo.mp4" } }, "Demo.mp4"],
    [{ audio: { ...file, mime_type: "audio/mpeg" } }, "audio-14.mp3"],
    [
      {
        document: {
          ...file,
          file_name: "report",
          mime_type: "application/pdf",
        },
      },
      "report.pdf",
    ],
    [
      {
        animation: { ...file, mime_type: "image/gif" },
        document: { file_id: "compat" },
      },
      "animation-14.gif",
    ],
    [
      {
        live_photo: file,
        photo: [{ file_id: "still", width: 80, height: 80 }],
      },
      "live-photo-14.mp4",
    ],
  ] as const)(
    "retains the Telegram original and a usable name for %j",
    (content, name) => {
      expect(telegramAttachment(message(content))).toEqual({
        fileId: "file",
        name,
        size: 16,
      });
    },
  );

  it("distinguishes direct spoken messages from forwarded files and keeps captions verbatim", () => {
    expect(telegramAgentInput(message({ text: "Are you there?" }))).toBe(
      "Are you there?",
    );
    expect(telegramAgentInput(message({ voice: file }))).toContain(
      "voice message",
    );
    expect(telegramAgentInput(message({ video_note: file }))).toContain(
      "video message",
    );
    expect(
      telegramAgentInput(
        message({ voice: file, caption: "Write a transcript" }),
      ),
    ).toBe("Write a transcript");
    expect(
      telegramAgentInput(
        message({ video_note: file, forward_origin: { type: "user" } }),
      ),
    ).toBe("");
    expect(
      telegramAgentInput(message({ voice: file, via_bot: { id: 42 } })),
    ).toBe("");
    expect(telegramAgentInput(message({ document: file }))).toBe("");
  });

  it("uses real sticker files or the animated sticker preview only in project agent chat", () => {
    const sticker = message({ sticker: { ...file, emoji: "👏" } });
    expect(telegramAttachment(sticker)).toBeUndefined();
    expect(telegramAgentSticker(sticker)?.name).toBe("sticker-14.webp");
    expect(telegramAgentInput(sticker)).toContain("👏");
    expect(
      telegramAgentSticker(message({ sticker: { ...file, is_video: true } }))
        ?.name,
    ).toBe("sticker-14.webm");
    const animated = message({
      sticker: {
        ...file,
        is_animated: true,
        emoji: "👏",
        thumbnail: { file_id: "preview" },
      },
    });
    expect(telegramAgentSticker(animated)?.fileId).toBe("preview");
    expect(telegramAgentInput(animated)).toContain("preview");
  });

  it("passes user-shared content without serializing contacts or service events", () => {
    const location = { latitude: 41.31, longitude: 69.28 };
    expect(telegramAgentInput(message({ location }))).toContain("41.31, 69.28");
    expect(
      telegramAgentInput(
        message({
          location,
          venue: { title: "Office", address: "12 West", location },
        }),
      ),
    ).toContain("Office · 12 West");
    expect(
      telegramAgentInput(
        message({
          poll: {
            question: "When?",
            options: [{ text: "Today", voter_count: 5 }],
          },
        }),
      ),
    ).toContain("Today (5)");
    expect(
      telegramAgentInput(
        message({
          checklist: {
            title: "Release",
            tasks: [{ text: "Build", completion_date: 32 }],
          },
        }),
      ),
    ).toContain("☑ Build");
    expect(
      telegramAgentInput(message({ dice: { emoji: "🎲", value: 4 } })),
    ).toBe("🎲 4");
    expect(
      telegramAgentInput(message({ contact: { phone_number: "+9981234" } })),
    ).toBe("");
    expect(
      telegramAgentInput(
        message({ pinned_message: { text: "Private message" } }),
      ),
    ).toBe("");
  });

  it("stages voice and round video in order for the same validator as the app and removes the files", async () => {
    const voice = telegramAttachment(message({ voice: file }))!;
    const video = telegramAttachment(message({ video_note: file }))!;
    const bytes = [
      Buffer.from("OggS....OpusHead"),
      Buffer.from("....ftypisom...."),
    ];
    const telegram = {
      downloadSessionAttachment: jest.fn(
        (directory: string, attachment: TelegramAttachment) =>
          receiveAttachment(
            directory,
            attachment.name!,
            Readable.from([attachment === voice ? bytes[0] : bytes[1]]),
            () => {},
          ),
      ),
    };
    const parsed = await withAgentAttachments(
      telegram,
      [voice, video],
      prepareAttachments,
    );
    expect(parsed.map((f) => [f.mime, f.bytes])).toEqual([
      ["audio/ogg", bytes[0]],
      ["video/mp4", bytes[1]],
    ]);
    await expect(
      access(telegram.downloadSessionAttachment.mock.calls[0]![0]),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects known count, per-file and total excess before starting downloads", async () => {
    const telegram = { downloadSessionAttachment: jest.fn() };
    const send = jest.fn();
    const max = { fileId: "doc", size: attachmentLimits.perFile };
    for (const files of [
      Array(7).fill({ fileId: "doc" }),
      [{ ...max, size: max.size + 1 }],
      [max, max, { ...max, size: 1 }],
    ]) {
      await expect(withAgentAttachments(telegram, files, send)).rejects.toThrow(
        PayloadTooLargeException,
      );
    }
    expect(telegram.downloadSessionAttachment).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("checks actual sizes during a download batch and stops before sending partial data", async () => {
    const telegram = {
      downloadSessionAttachment: jest
        .fn()
        .mockResolvedValue({ size: attachmentLimits.perFile }),
    };
    const send = jest.fn();
    await expect(
      withAgentAttachments(telegram, Array(5).fill({ fileId: "doc" }), send),
    ).rejects.toThrow(PayloadTooLargeException);
    expect(telegram.downloadSessionAttachment).toHaveBeenCalledTimes(3);
    expect(send).not.toHaveBeenCalled();
    await expect(
      access(telegram.downloadSessionAttachment.mock.calls[0][0]),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not treat renamed invalid media as a valid recording and cleans up on failure", async () => {
    const telegram = {
      downloadSessionAttachment: jest.fn(
        (directory: string, attachment: TelegramAttachment) =>
          receiveAttachment(
            directory,
            attachment.name!,
            Readable.from(["invalid media bytes"]),
            () => {},
          ),
      ),
    };
    await expect(
      withAgentAttachments(
        telegram,
        [telegramAttachment(message({ voice: file }))!],
        prepareAttachments,
      ),
    ).rejects.toThrow("Attach readable");
    await expect(
      access(telegram.downloadSessionAttachment.mock.calls[0]![0]),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });
});
