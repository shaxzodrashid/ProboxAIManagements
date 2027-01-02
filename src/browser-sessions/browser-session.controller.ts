import {
  All,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
  NotFoundException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  ApiExcludeEndpoint,
  ApiOperation,
  ApiOkResponse,
  ApiProperty,
  ApiTags,
  ApiNoContentResponse,
} from "@nestjs/swagger";
import type { Request, Response } from "express";
import { Readable } from "node:stream";
import { LoginDto } from "../auth/auth.dto";
import { interfaceLocales } from "../accounts/accounts.dto";
import {
  ReauthenticateDto,
  EmptyBrowserBodyDto,
  SendStepUpOtpDto,
  VerifyStepUpOtpDto,
} from "./browser-session.dto";
import { BrowserSessionService } from "./browser-session.service";
import { sessionAttachmentRoute } from "./browser-session-uploads";
import { SESSION_ATTACHMENT_TIMEOUT_MS } from "../sessions/session-attachments";
import {
  ApiAuthenticationErrors,
  ApiValidationErrors,
  ApiResourceErrors,
} from "../openapi/api-docs";

export class BrowserUserDto {
  @ApiProperty() id!: string;
  @ApiProperty() workspaceId!: string;
  @ApiProperty() displayName!: string;
  @ApiProperty({
    type: String,
    enum: interfaceLocales,
    nullable: true,
    description: "Null until the account has selected an interface language.",
  })
  locale!: (typeof interfaceLocales)[number] | null;
}
export class BrowserSessionResponseDto {
  @ApiProperty({
    description: "Discriminator; false has no user or permissions.",
  })
  authenticated!: boolean;
  @ApiProperty({
    required: false,
    description:
      "Present for authenticated sessions. Requires the catalog operator allowlist and settings.manage.",
  })
  canManageModelCatalog?: boolean;
  @ApiProperty({
    description: "Generation-bound synchronizer token; keep in memory only.",
  })
  csrfToken!: string;
  @ApiProperty({ required: false, format: "date-time" }) csrfExpiresAt?: string;
  @ApiProperty({
    required: false,
    type: BrowserUserDto,
  })
  user?: BrowserUserDto;
  @ApiProperty({ required: false, type: [String] }) permissions?: string[];
  @ApiProperty({ required: false, format: "date-time" }) idleExpiresAt?: string;
  @ApiProperty({ required: false, format: "date-time" })
  absoluteExpiresAt?: string;
  @ApiProperty({
    required: false,
    enum: ["password", "telegram-otp", "unavailable"],
  })
  reauthenticationMethod?: string;
  @ApiProperty({ required: false, enum: ["rolling", "absolute"] })
  expiryPolicy?: string;
  @ApiProperty({ required: false, nullable: true, format: "date-time" })
  hardExpiresAt?: string | null;
  @ApiProperty({ required: false, format: "date-time" })
  authenticatedAt?: string;
}

const id =
  "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const turn = `sessions/${id}/turns/${id}`;
const project = `projects/${id}`;
const task = `${project}/tasks/${id}`;
const board = `${project}/task-board`;
const deadline = `tasks/${id}/deadline`;
const employee = `${project}/employee`;
const library = `${project}/library`;
const plugins = `${project}/plugins`;
const dependency = "[A-Za-z0-9_.~-]{1,256}";
const catalog =
  "admin/model-catalog/providers/(?:openai|anthropic|deepmind|amazon-bedrock(?:-runtime)?)/models";
const drafts = `${project}/article-drafts`;
const publication = `${project}/article-documents/${id}/publication`;
const contacts = `users/me/contacts/${id}(?:/alias)?`;
const protectedType = `${project}/protected-file-types/${id}`;

// Compile the exact method and path allowlist once. Browser article submissions
// are atomic, so raw document reservation and proposal staging remain private.
const routes = {
  GET: [
    `sessions(?:/model-catalog|/creations/${id}|/projects/${id}/(?:execution-context|mentions))?`,
    `sessions/${id}(?:/events(?:/stream)?|/turns(?:/by-request/${id})?|/archive|/goal|/inspector)?`,
    `${turn}/(?:interactions|goal|agents|background-terminals)`,
    `${drafts}(?:/${id})?`,
    publication,
    `${project}/article-tree`,
    `${project}/article-(?:proposal-candidates|resolution-reviews)(?:/${id})?`,
    `users/me(?:/model-preferences|/audience-picker|/profile/(?:edit|operations/${id})|/avatar-uploads/(?:operations/${id}|${id}/content))?`,
    `profiles/${id}/avatar/${id}`,
    "authorization/me",
    catalog,
    `projects(?:/${id}|/creation-submissions/${id})?`,
    `departments|configuration-templates(?:/${id})?`,
    `tasks(?:/${id}|/creations/${id})?`,
    `${project}/tasks(?:/query|/events/stream|/${id})?`,
    `${project}/shared-tasks`,
    `${project}/task-view`,
    `${project}/task-creations/${id}`,
    `${task}/(?:comments|audit|operations/${id}|shared-state|sharing|sharing-operations/${id}|shared-(?:content|comments|history))`,
    `${board}(?:/edit|/audit|/operations/${id})?`,
    `${deadline}(?:/edit|/audit|/operations/${id})?`,
    `${employee}(?:/runs|/search|/messages/${id}|/receipts/${id}|/attachments/${id}(?:/thumbnail)?|/memories|/avatar/[a-f0-9]{64})?`,
    `${project}/files(?:/download|/preview|/upload-configuration|/layer-inspection(?:/preview|/pick-map)?)?`,
    `${project}/(?:trash(?:/${id})?|file-operations/${id}|protected-file-types)`,
    `${library}(?:/recovery|/choices|/entries(?:/${id})?|/operations/${id}|/revisions/${id}(?:/download|/preview|/thumbnail|/notes|/inspection)?)?`,
    `${plugins}(?:/video/policy|/catalog(?:/[a-zA-Z0-9_.-]+(?:@|%40)[a-zA-Z0-9_.-]+)?|/${id}/capabilities|/attempts/${id})?`,
  ],
  HEAD: [`${project}/files/(?:download|preview)`],
  POST: [
    `sessions(?:/creations|/directory-preflight|/${id}/(?:turns|interrupt))?`,
    `${turn}/(?:steer|interactions/${id})`,
    drafts,
    `${project}/article-(?:submissions|proposal-candidates/${id}/(?:submit|reviewer-resolution)|resolution-reviews/${id}/(?:approval|ballot|publication))`,
    "projects/creation-submissions",
    "users/me/avatar-uploads",
    catalog,
    "tasks",
    `${project}/task-creations`,
    `${task}/(?:link|archive|checklist|comments|completion/confirm)`,
    `${board}/statuses`,
    `${employee}/(?:messages|schedules|work/${id}/decisions|runs/${id}/control|interactions/${id}/answer)`,
    `${project}/(?:folders|files/(?:upload|move|delete|delete-confirmations/${id}/confirm)|trash/${id}/restore|protected-file-types)`,
    `${library}(?:/entries|/intents(?:/${id}/(?:bytes|save))?|/jobs/${id}/(?:approvals|references)|/revisions/${id}/(?:notes|inspection)|/sessions/${id}/(?:exports|inputs))?`,
    `${plugins}/(?:video/quotes/[a-f0-9]{64}/confirm|account/login|attempts/${id}/complete|${id}/connections/${dependency})`,
  ],
  PATCH: [
    `${task}/(?:details|checklist/${id})`,
    `${board}/statuses/${id}`,
    `${catalog}/[A-Za-z0-9][A-Za-z0-9._:-]{0,199}`,
    `${library}(?:/entries/${id})?`,
  ],
  PUT: [
    `sessions/${id}/(?:model-selection|next-turn-model)`,
    `${turn}/goal`,
    `${drafts}/${id}`,
    "users/me/model-preferences",
    "users/me/locale",
    "users/me/profile/changes",
    contacts,
    `${task}/(?:assignees|workflow-status|shared-workflow-status|checklist/order|checklist/${id}/completion|shares/${id})`,
    `${board}/statuses/order`,
    deadline,
    protectedType,
    `${employee}(?:/memories/${id}|/messages/${id}/reaction)?`,
    `${plugins}(?:/video/policy|/${id}/(?:approvals|version))?`,
  ],
  DELETE: [
    `${turn}/goal`,
    `${drafts}/${id}`,
    publication,
    `users/me/avatar-uploads/${id}`,
    contacts,
    protectedType,
    `${task}/(?:content|checklist/${id}|shares/${id})`,
    `${board}/statuses/${id}`,
    `${employee}/(?:schedules|memories|attachments)/${id}`,
    `${plugins}/${id}(?:/connections/${dependency})?`,
  ],
};
const allowed = new Map(
  Object.entries(routes).map(([method, paths]) => [
    method,
    new RegExp(`^(?:${paths.join("|")})$`),
  ]),
);
export function browserProxyAllowed(method: string, path: string) {
  return allowed.get(method)?.test(path) ?? false;
}

@Controller("browser")
@ApiTags("Browser sessions")
@ApiAuthenticationErrors()
@ApiResourceErrors()
export class BrowserSessionController {
  constructor(private readonly sessions: BrowserSessionService) {}

  @Get("session")
  @ApiOperation({
    summary: "Bootstrap an opaque browser session",
    description:
      "Same-origin only, no-store. Anonymous session lasts ten minutes. Never returns access/refresh tokens. Requires the explicitly enabled browser-session service.",
  })
  @ApiOkResponse({ type: BrowserSessionResponseDto })
  bootstrap(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    res.setHeader("Cache-Control", "no-store");
    return this.sessions.bootstrap(req, res);
  }

  @Post("login")
  @HttpCode(200)
  @ApiOperation({
    summary: "Sign into the current browser",
    description:
      "Exact configured Origin, JSON and X-CSRF-Token from anonymous bootstrap required. Rotates cookie and CSRF. No write replay. Existing bearer login remains separate.",
  })
  @ApiOkResponse({ type: BrowserSessionResponseDto })
  @ApiValidationErrors()
  login(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: LoginDto,
  ) {
    res.setHeader("Cache-Control", "no-store");
    return this.sessions.login(req, res, dto);
  }

  @Post("logout")
  @HttpCode(204)
  @ApiNoContentResponse({
    description:
      "Browser logout committed and cookie cleared; no response body.",
  })
  @ApiOperation({
    summary: "Sign out only this browser",
    description:
      "Exact Origin, JSON and current CSRF required. Revokes only this browser record and its bound refresh row, then clears its cookie. Does not interrupt accepted coding runs or revoke other bearer clients.",
  })
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() body: Record<string, unknown>,
  ) {
    if (Object.keys(body ?? {}).length) throw new NotFoundException();
    res.setHeader("Cache-Control", "no-store");
    await this.sessions.logout(req, res);
  }

  // Original routes own their DTOs, OpenAPI schemas and resource authorization.
  @Post("activity")
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Report foreground user activity; never send from background timers or SSE",
  })
  @ApiOkResponse({ type: BrowserSessionResponseDto })
  activity(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() _body: EmptyBrowserBodyDto,
  ) {
    res.setHeader("Cache-Control", "no-store");
    return this.sessions.activity(req, res);
  }

  @Post("reauthenticate")
  @HttpCode(200)
  @ApiOperation({
    summary: "Confirm the current account password for sensitive operations",
  })
  @ApiOkResponse({ type: BrowserSessionResponseDto })
  reauthenticate(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: ReauthenticateDto,
  ) {
    res.setHeader("Cache-Control", "no-store");
    return this.sessions.reauthenticate(req, res, dto.password);
  }

  @Post("reauthenticate/otp/send")
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Send a session-bound code only for an already authenticated passwordless account",
  })
  sendStepUpOtp(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: SendStepUpOtpDto,
  ) {
    res.setHeader("Cache-Control", "no-store");
    return this.sessions.sendStepUpOtp(req, dto.locale);
  }

  @Post("reauthenticate/otp/verify")
  @HttpCode(200)
  @ApiOperation({
    summary:
      "Confirm a passwordless account's session-bound code; never replaces a required password",
  })
  @ApiOkResponse({ type: BrowserSessionResponseDto })
  verifyStepUpOtp(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() dto: VerifyStepUpOtpDto,
  ) {
    res.setHeader("Cache-Control", "no-store");
    return this.sessions.verifyStepUpOtp(req, res, dto.code);
  }

  @Get("devices")
  @ApiOperation({
    summary: "List at most 100 of your active device sessions; no credentials",
  })
  devices(@Req() req: Request, @Res({ passthrough: true }) res: Response) {
    res.setHeader("Cache-Control", "no-store");
    return this.sessions.devices(req);
  }

  @Post("devices/:id/revoke")
  @HttpCode(204)
  @ApiOperation({
    summary:
      "Revoke one of your device sessions; recent password authentication required",
  })
  revokeDevice(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Param("id", new ParseUUIDPipe()) id: string,
    @Body() _body: EmptyBrowserBodyDto,
  ) {
    res.setHeader("Cache-Control", "no-store");
    return this.sessions.revokeSessions(req, res, id);
  }

  @Post("devices/revoke-all")
  @HttpCode(204)
  @ApiOperation({
    summary:
      "Revoke all of your sessions, including this one; recent authentication required",
  })
  revokeAll(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @Body() _body: EmptyBrowserBodyDto,
  ) {
    res.setHeader("Cache-Control", "no-store");
    return this.sessions.revokeSessions(req, res);
  }

  @All("api/{*path}")
  @ApiExcludeEndpoint()
  async proxy(@Req() req: Request, @Res() res: Response) {
    res.setHeader("Cache-Control", "no-store");
    const prefix = "/api/v1/browser/api/";
    const original = req.originalUrl.split("?")[0] ?? "";
    const path = original.startsWith(prefix)
      ? original.slice(prefix.length)
      : "";
    if (!browserProxyAllowed(req.method, path)) throw new NotFoundException();
    const streaming = path.endsWith("/stream");
    const readOnly = req.method === "GET" || req.method === "HEAD";
    const fileContent = new RegExp(
      `^projects/${id}/files/(?:download|preview)$`,
    ).test(path);
    const libraryDownload = new RegExp(
      `^projects/${id}/library/revisions/${id}/download$`,
    ).test(path);
    const libraryUpload =
      req.method === "POST" &&
      new RegExp(`^projects/${id}/library/intents/${id}/bytes$`).test(path);
    const identity = await this.sessions.authorize(req, !readOnly, res);
    const sessionUpload =
      sessionAttachmentRoute(req.method, path) && req.is("multipart/form-data");
    const multipart = path === "users/me/avatar-uploads" || sessionUpload;
    const stop = new AbortController();
    res.on("close", () => stop.abort());
    const deadline = setTimeout(
      () => stop.abort(),
      streaming || fileContent || libraryDownload || libraryUpload
        ? Math.max(1, identity.deadline - Date.now())
        : sessionUpload
          ? Math.max(
              1,
              Math.min(
                SESSION_ATTACHMENT_TIMEOUT_MS,
                identity.deadline - Date.now(),
              ),
            )
          : new RegExp(`^projects/${id}/plugins(?:/|$)`).test(path)
            ? Math.max(1, Math.min(180_000, identity.deadline - Date.now()))
            : 30_000,
    );
    let checking = false;
    const fence =
      streaming || libraryDownload || libraryUpload
        ? setInterval(() => {
            if (checking) return;
            checking = true;
            // No activity extension; original SSE route also rechecks current grants.
            void this.sessions
              .authorize(req, false)
              .catch(() => stop.abort())
              .finally(() => {
                checking = false;
              });
          }, 5000)
        : undefined;
    let lastUpstreamData = Date.now();
    const heartbeat = streaming
      ? setInterval(() => {
          if (Date.now() - lastUpstreamData > 75_000) {
            stop.abort();
            return;
          }
          if (res.headersSent && !res.destroyed)
            res.write(": browser keepalive\n\n");
        }, 15_000)
      : undefined;
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${identity.accessToken}`,
        Accept: streaming
          ? "text/event-stream"
          : path.endsWith("/thumbnail")
            ? "image/webp"
            : path.startsWith("profiles/") ||
                path.includes("/employee/avatar/") ||
                (path.startsWith("users/me/avatar-uploads/") &&
                  path.endsWith("/content"))
              ? "image/png"
              : "application/json",
      };
      for (const key of ["if-match", "last-event-id"]) {
        const value = req.headers[key];
        if (typeof value === "string" && value.length < 1024)
          headers[key] = value;
      }
      if (fileContent) {
        headers["Accept-Encoding"] = "identity";
        const range = req.headers.range;
        if (
          typeof range === "string" &&
          /^bytes=(?:\d{1,16}-\d{0,16}|-\d{1,16})$/.test(range)
        )
          headers.Range = range;
      }
      if (!readOnly)
        headers["Content-Type"] = multipart
          ? req.headers["content-type"]!
          : "application/json";
      const query = req.originalUrl.includes("?")
        ? req.originalUrl.slice(req.originalUrl.indexOf("?"))
        : "";
      // Socket local port is server-owned. Browser input cannot choose an upstream.
      const upstream = await fetch(
        `http://127.0.0.1:${req.socket.localPort}/api/v1/${path}${query}`,
        {
          method: req.method,
          headers,
          redirect: "error",
          signal: stop.signal,
          ...(multipart
            ? {
                body: Readable.toWeb(req) as ReadableStream<Uint8Array>,
                duplex: "half",
              }
            : !readOnly
              ? { body: JSON.stringify(req.body ?? {}) }
              : {}),
        },
      );
      res.status(upstream.status);
      for (const key of [
        "content-type",
        "x-content-type-options",
        "content-disposition",
        "retry-after",
        "etag",
        ...(fileContent || libraryDownload
          ? [
              "accept-ranges",
              "content-range",
              "content-length",
              "last-modified",
            ]
          : []),
      ]) {
        const value = upstream.headers.get(key);
        if (value) res.setHeader(key, value);
      }
      if (streaming && upstream.ok) {
        res.setHeader("X-Accel-Buffering", "no");
        res.flushHeaders();
      }
      if (upstream.body) {
        const reader = upstream.body.getReader();
        try {
          while (!stop.signal.aborted) {
            const { done, value } = await reader.read();
            if (done) break;
            lastUpstreamData = Date.now();
            if (!res.write(value))
              await new Promise<void>((resolve) => {
                const finish = () => {
                  res.off("drain", finish);
                  res.off("close", finish);
                  resolve();
                };
                res.once("drain", finish);
                res.once("close", finish);
              });
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      res.end();
    } catch {
      if (res.headersSent) res.destroy();
      else
        throw new ServiceUnavailableException(
          "Browser upstream is unavailable",
        );
    } finally {
      clearTimeout(deadline);
      if (fence) clearInterval(fence);
      if (heartbeat) clearInterval(heartbeat);
    }
  }
}
