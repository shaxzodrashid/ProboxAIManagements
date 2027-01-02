import {
  Controller,
  ForbiddenException,
  Header,
  HttpCode,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Query,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  ApiQuery,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from "@nestjs/swagger";
import type { Request } from "express";
import { inboxView, inboxViews } from "../employees/employee-inbox-cursor";
import { employeeAccess } from "../employees/employee-access";
import { PrismaService } from "../prisma/prisma.service";
import { browserDigest, browserSecret } from "./browser-session.config";
import { BrowserSessionService } from "./browser-session.service";

@ApiTags("Browser sessions")
@Controller("browser")
export class EmployeeSocketController {
  constructor(
    private readonly sessions: BrowserSessionService,
    private readonly db: PrismaService,
  ) {}

  @Post("projects/:projectId/employee/draft-key")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({
    summary:
      "Unlock local drafts for this browser session and private project agent without extending activity",
  })
  @ApiOkResponse({
    schema: {
      type: "object",
      required: ["employeeId", "key"],
      properties: {
        employeeId: { type: "string", format: "uuid" },
        key: {
          type: "string",
          description:
            "Memory only. Base64url AES-256-GCM key. Never log, persist or forward.",
        },
      },
    },
  })
  draftKey(
    @Req() req: Request,
    @Param("projectId", new ParseUUIDPipe({ version: "4" })) id: string,
  ) {
    return this.sessions.employeeDraftKey(req, id.toLowerCase());
  }

  @Post("projects/:projectId/employee/socket-ticket")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({
    summary:
      "Issue a 30-second, single-use inbox subscription ticket without extending browser activity",
  })
  @ApiQuery({ name: "view", required: false, enum: inboxViews })
  @ApiOkResponse({
    schema: {
      type: "object",
      required: ["ticket", "origin"],
      properties: {
        ticket: { type: "string" },
        origin: { type: "string", nullable: true },
      },
    },
  })
  async ticket(
    @Req() req: Request,
    @Param("projectId", new ParseUUIDPipe({ version: "4" })) id: string,
    @Query("view") view?: string,
  ) {
    return this.issue(req, id.toLowerCase(), inboxView(view));
  }

  @Post("notifications/socket-ticket")
  @HttpCode(200)
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({
    summary: "Subscribe to the signed-in account's notification changes",
  })
  notifications(@Req() req: Request) {
    return this.issue(req, null, "notifications");
  }

  private async issue(req: Request, projectId: string | null, view: string) {
    const { browserId, actor, deadline } = await this.sessions.authorize(
      req,
      false,
    );
    const origin = process.env.BROWSER_EMPLOYEE_SOCKET_ORIGIN?.trim() || null;
    if (
      origin &&
      (!URL.canParse(origin) ||
        new URL(origin).protocol !== "wss:" ||
        new URL(origin).origin !== origin)
    )
      throw new ServiceUnavailableException("Invalid employee socket origin");
    const ticket = browserSecret();
    await this.db.$transaction(async (tx) => {
      try {
        if (projectId) await employeeAccess(tx, actor, projectId);
      } catch (err) {
        // Distinguish a denied subscription from an older deployment where
        // the entire ticket route is missing and HTTP fallback is appropriate.
        if (err instanceof NotFoundException) throw new ForbiddenException();
        throw err;
      }
      await tx.employeeSocketTicket.deleteMany({
        where: { expiresAt: { lte: new Date() } },
      });
      await tx.employeeSocketTicket.create({
        data: {
          digest: browserDigest(ticket),
          browserId,
          projectId,
          view,
          origin: req.headers.origin!,
          expiresAt: new Date(Math.min(deadline, Date.now() + 30_000)),
        },
      });
    });
    return { ticket, origin };
  }
}
