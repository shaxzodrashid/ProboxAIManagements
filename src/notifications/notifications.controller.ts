import {
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  Post,
  Query,
  Req,
  ValidationPipe,
} from "@nestjs/common";
import { ApiProperty, ApiQuery, ApiTags } from "@nestjs/swagger";
import {
  ArrayMaxSize,
  ArrayNotEmpty,
  ArrayUnique,
  IsArray,
  IsUUID,
} from "class-validator";
import type { Request } from "express";
import { BrowserSessionService } from "../browser-sessions/browser-session.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  confirmNotifications,
  notificationInbox,
  notificationLimit,
} from "./notification-inbox";

class NotificationReceipt {
  @ApiProperty({ type: [String], maxItems: notificationLimit })
  @IsArray()
  @ArrayNotEmpty()
  @ArrayUnique()
  @ArrayMaxSize(notificationLimit)
  @IsUUID("4", { each: true })
  ids!: string[];
}

const receipt = new ValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
});

@ApiTags("Notifications")
@Controller("browser/notifications")
export class NotificationsController {
  constructor(
    private readonly sessions: BrowserSessionService,
    private readonly db: PrismaService,
  ) {}

  @Get()
  @Header("Cache-Control", "private, no-store")
  @ApiQuery({ name: "locale", required: false, enum: ["en", "uz", "ru"] })
  async inbox(@Req() req: Request, @Query("locale") locale = "en") {
    const { actor } = await this.sessions.authorize(req, false);
    return notificationInbox(this.db, actor, locale);
  }

  @Post("displayed")
  @HttpCode(204)
  async displayed(
    @Req() req: Request,
    @Body(receipt) body: NotificationReceipt,
  ) {
    const { actor } = await this.sessions.authorize(req, false);
    await confirmNotifications(this.db, actor, body.ids, false);
  }

  @Post("read")
  @HttpCode(204)
  async read(@Req() req: Request, @Body(receipt) body: NotificationReceipt) {
    const { actor } = await this.sessions.authorize(req, false);
    await confirmNotifications(this.db, actor, body.ids, true);
  }
}
