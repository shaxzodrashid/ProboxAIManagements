import { BadRequestException, Injectable } from "@nestjs/common";
import type {
  TelegramAgentDelivery,
  TelegramConversation,
} from "@prisma/client";
import { InlineKeyboard } from "grammy";
import type { Message } from "grammy/types";
import { randomUUID } from "node:crypto";
import type { AuthenticatedUser } from "../auth/auth.types";
import { Permissions as P } from "../authorization/permission.catalog";
import { employeeAccess, unavailable } from "../employees/employee-access";
import { activeAgentChannel } from "../employees/employee-channels";
import { EmployeesService } from "../employees/employees.service";
import { PrismaService } from "../prisma/prisma.service";
import { lockWorkspace } from "../prisma/workspace-lock";
import type { TelegramAttachment } from "./telegram-attachments";
import {
  telegramAgentInput,
  telegramAgentSticker,
  withAgentAttachments,
} from "./telegram-agent-input";
import {
  agentReviews,
  answerAgentReview,
  renderAgentReview,
} from "./telegram-agent-review";
import { agentParts, agentScope, reviewOf } from "./telegram-agent-scope";
import { requirePermissions } from "./telegram-identity.service";
import { telegramTurnRequestId } from "./telegram-turn-request";
import { TelegramService } from "./telegram.service";

interface Input {
  actor: AuthenticatedUser;
  chatId: bigint;
  telegramUserId: bigint;
  state: TelegramConversation;
  updateId: number;
  callback?: string;
  callbackMessageId?: number;
  command?: string;
  incoming?: Message;
  messageIds: number[];
  text: string;
  attachments: TelegramAttachment[];
}
const expired = () =>
  new BadRequestException(
    "That agent request is no longer available. Use /agent and /pending.",
  );
const pageSize = 12;
@Injectable()
export class TelegramAgentBot {
  constructor(
    private readonly db: PrismaService,
    private readonly employees: EmployeesService,
    private readonly telegram: TelegramService,
  ) {}

  async handle(input: Input): Promise<boolean> {
    const {
      actor,
      chatId,
      telegramUserId,
      state,
      command,
      callback,
      incoming,
      callbackMessageId,
    } = input;
    const [action, id, choice] = callback?.split(":") ?? [];
    const selected = state.agentChannelId;
    const replyTo = incoming?.reply_to_message?.message_id;
    const privateChat = chatId > 0 && chatId === telegramUserId;
    if (!privateChat) {
      if (
        selected ||
        action === "ar" ||
        action === "ag" ||
        action === "ao" ||
        command === "/agent"
      )
        throw unavailable();
      return false;
    }
    if (command === "/agent" || action === "agent-list") {
      await this.list(actor, chatId, Number(id));
      return true;
    }
    if (action === "ag" && id) {
      await this.select(actor, chatId, id);
      return true;
    }
    if (command === "/agentoff" || action === "ao") {
      const channelId = action === "ao" ? id : selected;
      if (!channelId)
        throw new BadRequestException("Choose an agent with /agent first.");
      await this.disable(actor, chatId, channelId);
      return true;
    }
    if ((selected && command === "/pending") || action === "agent-pending") {
      const channelId = action === "agent-pending" ? id : selected;
      if (!channelId) throw expired();
      await this.pending(actor, chatId, channelId);
      return true;
    }
    if (selected && (command === "/status" || action === "status")) {
      const scope = await agentScope(this.db, selected, { actor, chatId });
      await employeeAccess(this.db, actor, scope.projectId);
      await this.info(chatId, scope.label, selected);
      return true;
    }
    if (callback && action !== "ar") return false;
    // Native replies take precedence over the current conversation, including
    // when another project or an ordinary AI Session has since been selected.
    let receipt: TelegramAgentDelivery | null = null;
    if (action === "ar" || replyTo) {
      const messageId = action === "ar" ? callbackMessageId : replyTo;
      if (!Number.isSafeInteger(messageId) || !messageId) throw expired();
      receipt = await this.db.telegramAgentDelivery.findFirst({
        where: {
          telegramIds: { has: BigInt(messageId) },
          channel: { chatId },
          ...(action === "ar" ? { id: id ?? "" } : {}),
        },
      });
      if (
        action === "ar" &&
        (!receipt ||
          !choice ||
          !reviewOf(receipt) ||
          receipt.telegramIds.at(-1) !== BigInt(messageId) ||
          receipt.status !== "sent")
      )
        throw expired();
      if (receipt && reviewOf(receipt) && receipt.status !== "sent")
        throw expired();
      if (!receipt && selected && replyTo && !command?.startsWith("/"))
        throw new BadRequestException(
          "I can’t match that reply to an agent. Choose /agent and send a new message, or use /pending for an open request.",
        );
    }
    if (!receipt && (!selected || !incoming || command?.startsWith("/")))
      return false;
    const channelId = receipt?.channelId ?? selected;
    if (!channelId) return false;
    const { projectId, employeeId, label } = await agentScope(
      this.db,
      channelId,
      {
        actor,
        chatId,
      },
    );
    await employeeAccess(this.db, actor, projectId);
    const sticker = incoming && telegramAgentSticker(incoming);
    const attachments = sticker ? [sticker] : input.attachments;
    let replyToId = receipt?.targetId;
    const review = receipt && reviewOf(receipt);
    if (receipt && review) {
      const run = await this.db.employeeRun.findFirst({
        where: {
          id: receipt.runId,
          topic: { employeeId },
          revision: review.revision,
        },
        select: { messageId: true },
      });
      if (!run) throw expired();
      const snapshot = await this.employees.snapshot(
        actor,
        projectId,
        run.messageId,
        undefined,
        "conversation",
      );
      const prompt = renderAgentReview(snapshot, review, receipt.id);
      if (receipt.contentHash !== agentParts(label, prompt).version)
        throw expired();
      if (
        choice &&
        !prompt.keyboard.inline_keyboard
          .flat()
          .some(
            (button) =>
              "callback_data" in button && button.callback_data === callback,
          )
      )
        throw expired();
      if (!attachments.length) {
        if (!choice && !incoming?.text)
          throw new BadRequestException("Reply with text or choose a button.");
        const confirmation = await answerAgentReview(
          this.employees,
          actor,
          projectId,
          snapshot,
          review,
          choice ? { action: choice } : { text: incoming!.text! },
          { channelId, chatId },
        );
        await this.telegram.sendMessage(chatId, confirmation);
        return true;
      }
      // Only an agent question supports an answer with evidence. Delegate it
      // through the normal quoted-message flow, never interpret media as consent.
      if (review.kind !== "work") throw expired();
      replyToId = snapshot.messages?.find(
        (m) => m.kind === "question" && m.workId === review.id,
      )?.id;
      if (!replyToId)
        throw new BadRequestException(
          "Use the approval buttons on that request.",
        );
    }
    if (!incoming) return false;
    const text =
      input.messageIds.length > 1 ? input.text : telegramAgentInput(incoming);
    if (!text.trim() && !attachments.length) {
      await this.telegram.sendMessage(
        chatId,
        "Send a message, photo, voice note, round video or supported file.",
      );
      return true;
    }
    if (text.length > 8000 || text.includes("\0"))
      throw new BadRequestException("Send at most 8000 characters.");
    const language = incoming.from?.language_code?.split("-")[0];
    const previous = await this.db.employeeMessage.findFirst({
      where: {
        topic: { employeeId },
        role: "owner",
        NOT: { requestKey: { startsWith: employeeId + ":telegram:" } },
      },
      select: { timezone: true },
      orderBy: { sequence: "desc" },
    });
    await withAgentAttachments(this.telegram, attachments, (files) =>
      this.employees.message(
        actor,
        projectId,
        {
          requestId: telegramTurnRequestId(actor.id, chatId, input.updateId),
          text,
          replyToId,
          timezone: previous?.timezone ?? "UTC",
          language: language === "ru" || language === "uz" ? language : "en",
        },
        files,
        { channelId, chatId, messageIds: input.messageIds },
      ),
    );
    return true;
  }

  private async list(actor: AuthenticatedUser, chatId: bigint, page: number) {
    requirePermissions(actor, P.PROJECTS_READ, P.EMPLOYEES_MANAGE_OWN);
    const skip =
      Number.isSafeInteger(page) && page >= 0 && page < 100000
        ? page * pageSize
        : 0;
    const entries = await this.db.projectEmployee.findMany({
      where: {
        ownerId: actor.id,
        workspaceId: actor.workspaceId,
        owner: {
          status: "OPEN",
          verifiedAt: { not: null },
          telegramChatId: chatId,
          telegramUserId: chatId,
        },
        project: {
          status: "READY",
          archivedAt: null,
          members: { some: { userId: actor.id } },
        },
      },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      skip,
      take: pageSize + 1,
      select: {
        id: true,
        name: true,
        project: { select: { name: true } },
        telegramChannels: {
          where: { chatId, disabledAt: null },
          select: { id: true },
        },
      },
    });
    const keyboard = new InlineKeyboard();
    for (const e of entries.slice(0, pageSize)) {
      const channel = e.telegramChannels[0];
      keyboard.text(
        Array.from(e.name + " · " + e.project.name)
          .slice(0, 60)
          .join(""),
        "ag:" + e.id,
      );
      if (channel) keyboard.text("Turn off", "ao:" + channel.id);
      keyboard.row();
    }
    if (skip) keyboard.text("Previous", "agent-list:" + (page - 1));
    if (entries.length > pageSize)
      keyboard.text("Next", "agent-list:" + (skip / pageSize + 1));
    if (skip || entries.length > pageSize) keyboard.row();
    keyboard.text("Menu", "home");
    await this.telegram.sendMessage(
      chatId,
      entries.length
        ? "Choose your project agent. Selecting it enables private replies, proactive updates, file uploads and approval requests in this chat. Your messages also appear in the app. Switching chats keeps enabled agents connected."
        : "No project agents available. Create one in a ready project in ProboxAI.",
      keyboard,
    );
  }

  private async select(actor: AuthenticatedUser, chatId: bigint, id: string) {
    const channel = await this.db.$transaction(async (tx) => {
      await lockWorkspace(tx, actor.workspaceId);
      const owner = await tx.user.findFirst({
        where: {
          id: actor.id,
          workspaceId: actor.workspaceId,
          status: "OPEN",
          telegramUserId: chatId,
          telegramChatId: chatId,
        },
        select: { verifiedAt: true },
      });
      if (!owner?.verifiedAt) throw unavailable();
      const e = await tx.projectEmployee.findFirst({
        where: { id, ownerId: actor.id, workspaceId: actor.workspaceId },
        select: {
          id: true,
          projectId: true,
          name: true,
          project: { select: { name: true } },
        },
      });
      if (!e) throw unavailable();
      await employeeAccess(tx, actor, e.projectId, true);
      let current = await activeAgentChannel(tx, id);
      if (!current) {
        await tx.telegramAgentChannel.updateMany({
          where: { employeeId: id, disabledAt: null },
          data: { disabledAt: new Date() },
        });
        current = await tx.telegramAgentChannel.create({
          data: { employeeId: id, chatId, verifiedAt: owner.verifiedAt },
        });
      }
      await tx.telegramConversation.update({
        where: { userId: actor.id },
        data: { agentChannelId: current.id, projectId: null, sessionId: null },
      });
      return { id: current.id, label: e.name + " · " + e.project.name };
    });
    await this.info(chatId, channel.label, channel.id);
  }

  private async info(chatId: bigint, label: string, id: string) {
    await this.telegram.sendMessage(
      chatId,
      label +
        "\n\nYou’re chatting with your project agent. Send text, photos, voice notes, round videos or files with captions. Albums support up to 6 files, 12 MiB each and 24 MiB total. Audio and video understanding depends on the agent’s model.\n\nReply directly to a question or use its buttons. Use /pending to see open requests, /agent to switch, or /agentoff to disconnect this agent. Select a project or session to return to AI Sessions.",
      new InlineKeyboard()
        .text("Pending requests", "agent-pending:" + id)
        .text("Switch agent", "agent-list")
        .row()
        .text("Turn off", "ao:" + id)
        .text("Menu", "home"),
    );
  }

  private async disable(
    actor: AuthenticatedUser,
    chatId: bigint,
    channelId: string,
  ) {
    await this.db.$transaction(async (tx) => {
      await lockWorkspace(tx, actor.workspaceId);
      const changed = await tx.telegramAgentChannel.updateMany({
        where: {
          id: channelId,
          chatId,
          disabledAt: null,
          employee: { ownerId: actor.id, workspaceId: actor.workspaceId },
        },
        data: { disabledAt: new Date() },
      });
      if (!changed.count) throw expired();
      await tx.telegramConversation.updateMany({
        where: { userId: actor.id, agentChannelId: channelId },
        data: { agentChannelId: null },
      });
      await tx.telegramAgentDelivery.updateMany({
        where: { channelId, status: "queued" },
        data: { status: "cancelled" },
      });
    });
    await this.telegram.sendMessage(
      chatId,
      "Agent conversation disconnected. Work continues in ProboxAI. Standard account notifications are unchanged.",
    );
  }

  private async pending(
    actor: AuthenticatedUser,
    chatId: bigint,
    channelId: string,
  ) {
    const { projectId } = await agentScope(this.db, channelId, {
      actor,
      chatId,
    });
    const snapshot = await this.employees.snapshot(
      actor,
      projectId,
      undefined,
      undefined,
      "conversation",
    );
    const reviews = agentReviews(snapshot);
    if (!reviews.length) {
      await this.telegram.sendMessage(
        chatId,
        "No open requests for this project agent.",
      );
      return;
    }
    // Manual recovery is explicit. Keep the original token bound to its own
    // message, and give each fresh copy a separate receipt.
    const data = reviews.map((r) => {
      const run = snapshot.runs?.find((item) =>
        item.work.some((w) =>
          r.kind === "work"
            ? w.id === r.id
            : w.interactions.some((i) => i.id === r.id),
        ),
      );
      if (!run) throw expired();
      return {
        channelId,
        runId: run.id,
        revision: r.revision,
        version: r.version,
        kind: r.kind,
        targetId: r.id,
        key: "pending:" + randomUUID(),
      };
    });
    await this.db.telegramAgentDelivery.createMany({ data });
  }
}
