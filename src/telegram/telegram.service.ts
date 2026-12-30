import {
  BadRequestException,
  Injectable,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from "@nestjs/common";
import { Bot, InputFile } from "grammy";
import { InlineKeyboardMarkup, ReactionTypeEmoji } from "grammy/types";
import { AuthOtpPurpose } from "@prisma/client";
import { AuthLocale } from "../auth/auth.dto";
import { setTimeout as delay } from "node:timers/promises";
import { posix } from "node:path";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { receiveAttachment } from "../sessions/session-attachments";
import {
  TELEGRAM_ATTACHMENT_BYTES,
  type TelegramAttachment,
} from "./telegram-attachments";

// grammY's raw API forwards new Bot API methods even before its types include them.
interface WidgetApi {
  sendWidget(
    payload: {
      chat_id: string;
      html: string;
      chat_data?: string;
      allow_queries: true;
      caption: string;
      reply_markup?: InlineKeyboardMarkup;
    },
    signal: AbortSignal,
  ): Promise<{ message_id: number }>;
  answerWidgetQuery(
    payload: { widget_query_id: string; data: string },
    signal: AbortSignal,
  ): Promise<true>;
}

export type AgentPart =
  | { text: string; keyboard?: InlineKeyboardMarkup }
  | { name: string; bytes: Buffer };

@Injectable()
export class TelegramService {
  private readonly bot?: Bot;
  private readonly sends = new Map<string, Promise<unknown>>();
  constructor() {
    if (process.env.TELEGRAM_BOT_TOKEN)
      this.bot = new Bot(process.env.TELEGRAM_BOT_TOKEN);
  }
  async sendText(chatId: bigint, text: string) {
    if (!this.bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    await this.bot.api.sendMessage(chatId.toString(), text);
  }
  get configured() {
    return Boolean(this.bot);
  }

  async downloadSessionAttachment(
    directory: string,
    attachment: TelegramAttachment,
  ) {
    const bot = this.bot;
    if (!bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    const tooLarge = () =>
      new PayloadTooLargeException(
        "Telegram can download files up to 20 MB. Use AI Sessions on the web for larger files.",
      );
    if ((attachment.size ?? 0) > TELEGRAM_ATTACHMENT_BYTES) throw tooLarge();
    const signal = AbortSignal.timeout(45_000);
    try {
      const file = await bot.api.getFile(
        attachment.fileId,
        signal as unknown as Parameters<typeof bot.api.getFile>[1],
      );
      if ((file.file_size ?? 0) > TELEGRAM_ATTACHMENT_BYTES) throw tooLarge();
      const path = file.file_path?.split("/");
      if (
        !path?.length ||
        path.some((part) => !part || part === "." || part === "..")
      )
        throw new Error("Telegram file path unavailable");
      const response = await fetch(
        `https://api.telegram.org/file/bot${bot.token}/${path.map(encodeURIComponent).join("/")}`,
        { redirect: "error", signal },
      );
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        throw new Error("Telegram file unavailable");
      }
      if (
        Number(response.headers.get("content-length")) >
        TELEGRAM_ATTACHMENT_BYTES
      ) {
        await response.body.cancel();
        throw tooLarge();
      }
      let bytes = 0;
      return await receiveAttachment(
        directory,
        attachment.name ?? posix.basename(file.file_path!),
        Readable.fromWeb(response.body as ReadableStream<Uint8Array>),
        (size) => {
          bytes += size;
          if (bytes > TELEGRAM_ATTACHMENT_BYTES) throw tooLarge();
        },
      );
    } catch (error) {
      if (
        error instanceof PayloadTooLargeException ||
        (typeof error === "object" &&
          error !== null &&
          "description" in error &&
          typeof error.description === "string" &&
          /file is too big/i.test(error.description))
      )
        throw tooLarge();
      // The download URL includes the bot token.
      throw new BadRequestException(
        "Could not download the Telegram file. Send it again or use AI Sessions on the web.",
      );
    }
  }

  get widgetsEnabled() {
    return this.configured && process.env.TELEGRAM_WIDGETS_ENABLED === "true";
  }

  async sendWidget(
    chatId: bigint,
    html: string,
    caption: string,
    keyboard?: InlineKeyboardMarkup,
    data?: string,
  ) {
    if (!this.widgetsEnabled || !this.bot) return null;
    const api = this.bot.api.raw as unknown as WidgetApi;
    try {
      return await this.queued(
        chatId,
        () =>
          api.sendWidget(
            {
              chat_id: chatId.toString(),
              html,
              caption,
              chat_data: data,
              allow_queries: true,
              reply_markup: keyboard,
            },
            AbortSignal.timeout(5000),
          ),
        0,
      );
    } catch {
      // A widget is optional for delivery. Avoid retries after an uncertain send.
      return null;
    }
  }

  async answerWidgetQuery(id: string, data: string) {
    if (!this.bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    const api = this.bot.api.raw as unknown as WidgetApi;
    await api.answerWidgetQuery(
      { widget_query_id: id, data },
      AbortSignal.timeout(4000),
    );
  }

  // The durable dispatcher owns retries. Recheck the recipient *after* waiting
  // behind other bot messages, immediately before the actual outbound call.
  async sendNotification(
    chatId: bigint,
    text: string,
    keyboard: InlineKeyboardMarkup | undefined,
    stillCurrent: () => Promise<boolean>,
  ) {
    const bot = this.bot;
    if (!bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    return this.queued(
      chatId,
      async () => {
        if (!(await stillCurrent())) return false;
        await bot.api.sendMessage(chatId.toString(), text, {
          reply_markup: keyboard,
          link_preview_options: { is_disabled: true },
        });
        return true;
      },
      0,
    );
  }

  async sendMessage(
    chatId: bigint,
    text: string,
    keyboard?: InlineKeyboardMarkup,
    format?: { markdown: string; replyTo?: number },
  ) {
    if (!this.bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    return this.queued(chatId, async () => {
      const options = {
        reply_markup: keyboard,
        link_preview_options: { is_disabled: true },
        reply_parameters: format?.replyTo
          ? { message_id: format.replyTo, allow_sending_without_reply: true }
          : undefined,
      };
      if (format) {
        try {
          return await this.bot!.api.sendMessage(
            chatId.toString(),
            format.markdown,
            {
              ...options,
              parse_mode: "MarkdownV2",
            },
          );
        } catch (error) {
          const failure = error as {
            error_code?: number;
            description?: string;
          };
          if (
            failure.error_code !== 400 ||
            !/can't parse entities|wrong http url|message is too long|message text is empty/i.test(
              failure.description ?? "",
            )
          )
            throw error;
        }
      }
      return this.bot!.api.sendMessage(chatId.toString(), text, options);
    });
  }

  async deleteMessage(chatId: bigint, messageId: number) {
    if (!this.bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    await this.bot.api.deleteMessage(chatId.toString(), messageId);
  }

  async editMessage(
    chatId: bigint,
    messageId: number,
    text: string,
    keyboard?: InlineKeyboardMarkup,
  ) {
    if (!this.bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    return this.queued(chatId, async () => {
      try {
        return await this.bot!.api.editMessageText(
          chatId.toString(),
          messageId,
          text,
          {
            reply_markup: keyboard,
            link_preview_options: { is_disabled: true },
          },
        );
      } catch (error) {
        const failure = error as { error_code?: number; description?: unknown };
        if (
          failure.error_code === 400 &&
          typeof failure.description === "string" &&
          /^Bad Request: message is not modified(?:$|:)/.test(
            failure.description,
          )
        )
          return;
        throw error;
      }
    });
  }

  async answerCallback(id: string, text?: string) {
    if (!this.bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    await this.bot.api.answerCallbackQuery(id, text ? { text } : undefined);
  }

  async sendDocument(chatId: bigint, bytes: Buffer, name: string) {
    if (!this.bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    await this.queued(chatId, () =>
      this.bot!.api.sendDocument(chatId.toString(), new InputFile(bytes, name)),
    );
  }

  // Only the durable relay retries rejections. Permission and receipt checks
  // must run after waiting for other messages to this private chat.
  async setAgentReaction(
    chatId: bigint,
    messageId: number,
    emoji: ReactionTypeEmoji["emoji"],
    stillCurrent: () => Promise<boolean>,
  ) {
    const bot = this.bot;
    if (!bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    return this.queued(
      chatId,
      async () => {
        if (!(await stillCurrent())) return false;
        return bot.api.setMessageReaction(chatId.toString(), messageId, [
          { type: "emoji", emoji },
        ]);
      },
      0,
    );
  }

  async sendAgentPart(
    chatId: bigint,
    part: AgentPart,
    stillCurrent: () => Promise<boolean>,
    replyTo?: number,
  ) {
    const bot = this.bot;
    if (!bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    return this.queued(
      chatId,
      async () => {
        if (!(await stillCurrent())) return null;
        const reply_parameters = replyTo
          ? { message_id: replyTo, allow_sending_without_reply: true }
          : undefined;
        const sent =
          "bytes" in part
            ? await bot.api.sendDocument(
                chatId.toString(),
                new InputFile(part.bytes, part.name),
                { reply_parameters },
              )
            : await bot.api.sendMessage(chatId.toString(), part.text, {
                reply_markup: part.keyboard,
                reply_parameters,
                link_preview_options: { is_disabled: true },
              });
        return sent.message_id;
      },
      0,
    );
  }

  private async queued<T>(
    chatId: bigint,
    send: () => Promise<T>,
    retries = 2,
  ): Promise<T> {
    const key = chatId.toString();
    const previous = this.sends.get(key) ?? Promise.resolve();
    const result = previous.then(async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          return await send();
        } catch (error) {
          const retry = error as {
            error_code?: number;
            parameters?: { retry_after?: number };
          };
          if (
            retry.error_code !== 429 ||
            attempt >= retries ||
            !retry.parameters?.retry_after ||
            retry.parameters.retry_after > 60
          )
            throw error;
          await delay(retry.parameters.retry_after * 1000);
        }
      }
    });
    const tail = result.catch(() => undefined).then(() => delay(1100));
    this.sends.set(key, tail);
    void tail.then(() => {
      if (this.sends.get(key) === tail) this.sends.delete(key);
    });
    return result;
  }
  async sendOtp(
    chatId: bigint,
    code: string,
    locale: AuthLocale,
    purpose: AuthOtpPurpose,
  ) {
    if (!this.bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    await this.bot.api.sendMessage(
      chatId.toString(),
      otpMessage(locale, purpose, code),
      { parse_mode: "HTML" },
    );
  }
  async sendStepUpOtp(chatId: bigint, code: string, locale: AuthLocale) {
    if (!this.bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    const labels = {
      EN: "ProboxAI: confirm a sensitive action on your signed-in device. Your verification code (valid for five minutes):",
      RU: "ProboxAI: подтвердите важное действие на устройстве с активным сеансом. Код подтверждения (действителен пять минут):",
      UZ: "ProboxAI: hisobga kirilgan qurilmada muhim amalni tasdiqlang. Tasdiqlash kodi (besh daqiqa amal qiladi):",
    };
    await this.bot.api.sendMessage(
      chatId.toString(),
      `${labels[locale]} <span class="tg-spoiler">${code}</span>`,
      { parse_mode: "HTML" },
    );
  }
  async requestContact(chatId: string) {
    if (!this.bot)
      throw new ServiceUnavailableException("Telegram bot is not configured");
    await this.bot.api.sendMessage(
      chatId,
      "Share your own phone contact to activate your ProboxAI account.",
      {
        reply_markup: {
          keyboard: [
            [{ text: "Share my phone number", request_contact: true }],
          ],
          resize_keyboard: true,
          one_time_keyboard: true,
        },
      },
    );
  }
}

export function otpMessage(
  locale: AuthLocale,
  purpose: AuthOtpPurpose,
  code: string,
) {
  const hiddenCode = `<tg-spoiler>${code}</tg-spoiler>`;
  const registration = purpose === AuthOtpPurpose.REGISTRATION;
  const messages: Record<AuthLocale, string> = {
    [AuthLocale.UZ]: registration
      ? `Hurmatli foydalanuvchi, ProboxAI platformasida ro‘yxatdan o‘tish uchun tasdiqlash kodingiz: ${hiddenCode}\n\nKod 1 daqiqa davomida amal qiladi. Uni hech kimga bermang.`
      : `Hurmatli foydalanuvchi, ProboxAI parolini tiklash uchun tasdiqlash kodingiz: ${hiddenCode}\n\nKod 1 daqiqa davomida amal qiladi. Uni hech kimga bermang.`,
    [AuthLocale.RU]: registration
      ? `Уважаемый пользователь, код подтверждения для регистрации на платформе ProboxAI: ${hiddenCode}\n\nКод действителен в течение 1 минуты. Никому его не сообщайте.`
      : `Уважаемый пользователь, код подтверждения для сброса пароля ProboxAI: ${hiddenCode}\n\nКод действителен в течение 1 минуты. Никому его не сообщайте.`,
    [AuthLocale.EN]: registration
      ? `Dear user, your verification code for registration on the ProboxAI platform is: ${hiddenCode}\n\nThe code is valid for 1 minute. Do not share it with anyone.`
      : `Dear user, your verification code for resetting your ProboxAI password is: ${hiddenCode}\n\nThe code is valid for 1 minute. Do not share it with anyone.`,
  };
  return messages[locale];
}
