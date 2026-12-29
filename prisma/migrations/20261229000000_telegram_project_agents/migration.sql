BEGIN;

-- AlterTable
ALTER TABLE "TelegramConversation" ADD COLUMN     "agentChannelId" TEXT;

-- AlterTable
ALTER TABLE "EmployeeRun" ADD COLUMN     "deliveryChannel" TEXT NOT NULL DEFAULT 'app';

-- CreateTable
CREATE TABLE "TelegramAgentChannel" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "chatId" BIGINT NOT NULL,
    "verifiedAt" TIMESTAMP(3) NOT NULL,
    "disabledAt" TIMESTAMPTZ(3),

    CONSTRAINT "TelegramAgentChannel_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TelegramAgentDelivery" (
    "id" TEXT NOT NULL,
    "sequence" BIGSERIAL NOT NULL,
    "channelId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 0,
    "telegramIds" BIGINT[] DEFAULT ARRAY[]::BIGINT[],
    "contentHash" CHAR(64),
    "status" TEXT NOT NULL DEFAULT 'queued',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "dueAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TelegramAgentDelivery_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TelegramAgentChannel_chatId_disabledAt_idx" ON "TelegramAgentChannel"("chatId", "disabledAt");

-- CreateIndex
CREATE INDEX "TelegramAgentChannel_employeeId_idx" ON "TelegramAgentChannel"("employeeId");

-- CreateIndex
CREATE UNIQUE INDEX "TelegramAgentDelivery_sequence_key" ON "TelegramAgentDelivery"("sequence");

-- CreateIndex
CREATE INDEX "TelegramAgentDelivery_status_dueAt_idx" ON "TelegramAgentDelivery"("status", "dueAt");

-- CreateIndex
CREATE INDEX "TelegramAgentDelivery_channelId_status_sequence_idx" ON "TelegramAgentDelivery"("channelId", "status", "sequence");

-- CreateIndex
CREATE INDEX "TelegramAgentDelivery_runId_kind_idx" ON "TelegramAgentDelivery"("runId", "kind");

-- CreateIndex
CREATE INDEX "TelegramAgentDelivery_telegramIds_idx" ON "TelegramAgentDelivery" USING GIN ("telegramIds");

-- CreateIndex
CREATE UNIQUE INDEX "TelegramAgentDelivery_channelId_key_key" ON "TelegramAgentDelivery"("channelId", "key");

-- AddForeignKey
ALTER TABLE "TelegramAgentChannel" ADD CONSTRAINT "TelegramAgentChannel_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "ProjectEmployee"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TelegramAgentDelivery" ADD CONSTRAINT "TelegramAgentDelivery_channelId_fkey" FOREIGN KEY ("channelId") REFERENCES "TelegramAgentChannel"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TelegramAgentDelivery" ADD CONSTRAINT "TelegramAgentDelivery_runId_fkey" FOREIGN KEY ("runId") REFERENCES "EmployeeRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- One active consent per agent. Old receipts must never route through a new consent.
CREATE UNIQUE INDEX "active_telegram_agent" ON "TelegramAgentChannel" ("employeeId") WHERE "disabledAt" IS NULL;
ALTER TABLE "TelegramAgentChannel" ADD CONSTRAINT "private_chat" CHECK ("chatId" > 0);
ALTER TABLE "EmployeeRun" ADD CONSTRAINT "agent_channel" CHECK ("deliveryChannel" IN ('app', 'telegram'));

COMMIT;
