import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Optional,
  Param,
  ParseUUIDPipe,
  ParseIntPipe,
  Post,
  Put,
  Query,
  StreamableFile,
  UploadedFiles,
  UseInterceptors,
  UseGuards,
} from "@nestjs/common";
import {
  ApiTags,
  ApiOkResponse,
  ApiCreatedResponse,
  ApiQuery,
  ApiBody,
  ApiConsumes,
  ApiExtraModels,
  getSchemaPath,
} from "@nestjs/swagger";
import { Readable } from "node:stream";
import { RedisCache } from "../cache/redis-cache";
import { mediaThumbnail } from "../library/media-thumbnail";
import { inboxView, inboxViews } from "./employee-inbox-cursor";
import { fingerprint } from "./employee-contract";
import type { IncomingAttachment } from "../sessions/session-attachments";
import {
  EmployeeAttachmentInterceptor,
  attachmentLimits,
} from "./employee-attachments";
import {
  conditionalInboxResponse,
  settingsResponse,
  acceptanceResponse,
  reactionResponse,
  memoryResponse,
  memoriesResponse,
  runIndexResponse,
  forgottenResponse,
  searchResponse,
  decisionResponse,
  controlResponse,
  scheduleReceipt,
  disabledScheduleReceipt,
} from "./employee.openapi";
import { CurrentUser, RequirePermissions } from "../auth/auth.decorator";
import { JwtAuthGuard, PermissionsGuard } from "../auth/auth.guards";
import { AuthenticatedUser } from "../auth/auth.types";
import {
  ApiAccessToken,
  ApiAuthenticationErrors,
  ApiResourceErrors,
  ApiValidationErrors,
} from "../openapi/api-docs";
import { EmployeesService } from "./employees.service";
import { EmployeeInteractionDto } from "./employee.dto";
import {
  EmployeeDecisionDto,
  EmployeeMessageDto,
  EmployeeReactionDto,
  EmployeeMemoryDto,
  EmployeeMemoriesQueryDto,
  EmployeeRunIndexDto,
  EmployeeRunControlDto,
  EmployeeScheduleDto,
  EmployeeSearchDto,
  EmployeeSettingsDto,
} from "./employee.dto";
const uuid = new ParseUUIDPipe({ version: "4" });
const versionQuery = {
  name: "sinceVersion",
  required: false,
  type: String,
  description:
    "Previous authorized snapshot digest for this project and anchor",
};
const refreshQuery = {
  name: "refreshRuns",
  required: false,
  type: String,
  description:
    "With after, recheck time-dependent states for up to 61 comma-separated run IDs in this window.",
};
const cursorQuery = {
  name: "after",
  required: false,
  type: String,
  description:
    "Cursor from the same owner, project and message window. Expired cursors return a full inbox.",
};
// Reauthorize all sources before comparing. Access changes, expired interactions
// and redactions can change without a message or a run update.
async function conditionalInbox(
  result: ReturnType<EmployeesService["snapshot"]>,
  previous?: string,
) {
  const inbox = await result;
  // Keep response time out of the stable legacy version digest. A device's
  // wall clock can be minutes ahead or behind the worker's lease deadline.
  const clock = inbox.runs?.some((run) => run.refreshAt !== null)
    ? { serverTime: Date.now() }
    : {};
  if ("base" in inbox) return { ...inbox, ...clock };
  const version = fingerprint([inbox]);
  return previous === version
    ? { version, unchanged: true }
    : { ...inbox, version, ...clock };
}
@ApiTags("Project agent")
@ApiAccessToken()
@ApiAuthenticationErrors()
@ApiResourceErrors()
@ApiValidationErrors()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions("projects.read", "employees.manage-own")
@Controller("projects/:projectId/employee")
export class EmployeesController {
  constructor(
    private readonly service: EmployeesService,
    @Optional() private readonly cache?: RedisCache,
  ) {}
  @Get()
  @ApiQuery(versionQuery)
  @ApiQuery(cursorQuery)
  @ApiQuery(refreshQuery)
  @ApiQuery({ name: "view", required: false, enum: inboxViews })
  @ApiOkResponse({ schema: conditionalInboxResponse })
  @Header("Cache-Control", "private, no-store")
  snapshot(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Query("sinceVersion") previous?: string,
    @Query("after") after?: string,
    @Query("view") view?: string,
    @Query("refreshRuns") refreshRuns?: string,
  ) {
    return conditionalInbox(
      this.service.snapshot(
        a,
        p.toLowerCase(),
        undefined,
        after,
        inboxView(view),
        refreshRuns,
      ),
      previous,
    );
  }
  @ApiOkResponse({ schema: settingsResponse })
  @Put()
  settings(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Body() b: EmployeeSettingsDto,
  ) {
    return this.service.settings(a, p.toLowerCase(), b);
  }
  @ApiCreatedResponse({ schema: acceptanceResponse })
  @ApiConsumes("application/json", "multipart/form-data")
  @ApiExtraModels(EmployeeMessageDto)
  @ApiBody({
    schema: {
      oneOf: [
        { $ref: getSchemaPath(EmployeeMessageDto) },
        {
          type: "object",
          required: ["input", "files"],
          properties: {
            input: {
              type: "string",
              description:
                "JSON-encoded EmployeeMessageDto. Text can be omitted with files.",
            },
            files: {
              type: "array",
              minItems: 1,
              maxItems: attachmentLimits.count,
              items: { type: "string", format: "binary" },
              description:
                "Repeat files for each attachment. 12 MiB per file, 24 MiB total.",
            },
          },
        },
      ],
    },
  })
  @UseInterceptors(EmployeeAttachmentInterceptor)
  @Post("messages")
  message(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Body() b: EmployeeMessageDto,
    @UploadedFiles() files?: IncomingAttachment[],
  ) {
    return this.service.message(a, p.toLowerCase(), b, files);
  }
  @Put("messages/:id/reaction")
  @ApiOkResponse({
    schema: reactionResponse,
    description:
      "Set, replace or clear the owner's feedback. A retry with the current emoji returns the same receipt. Refresh on a conflicting revision.",
  })
  @Header("Cache-Control", "private, no-store")
  reaction(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
    @Body() b: EmployeeReactionDto,
  ) {
    return this.service.reaction(a, p.toLowerCase(), id.toLowerCase(), b);
  }
  @Get("receipts/:requestId")
  @ApiOkResponse({ schema: acceptanceResponse })
  @Header("Cache-Control", "private, no-store")
  receipt(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("requestId", uuid) requestId: string,
  ) {
    return this.service.receipt(a, p.toLowerCase(), requestId);
  }
  @Get("attachments/:id")
  @Header("Cache-Control", "private, no-store")
  @Header("X-Content-Type-Options", "nosniff")
  @ApiOkResponse({
    content: {
      "application/octet-stream": {
        schema: { type: "string", format: "binary" },
      },
    },
  })
  async download(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
  ) {
    const file = await this.service.download(
      a,
      p.toLowerCase(),
      id.toLowerCase(),
    );
    return new StreamableFile(file.bytes, {
      type: "application/octet-stream",
      length: file.bytes.length,
      disposition:
        "attachment; filename*=UTF-8''" +
        encodeURIComponent(file.name).replace(
          /['()*]/g,
          (c) => "%" + c.charCodeAt(0).toString(16),
        ),
    });
  }
  @Get("attachments/:id/thumbnail")
  @Header("Cache-Control", "private, no-store")
  @Header("X-Content-Type-Options", "nosniff")
  @ApiOkResponse({
    content: { "image/webp": { schema: { type: "string", format: "binary" } } },
  })
  thumbnail(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) projectId: string,
    @Param("id", uuid) attachmentId: string,
  ) {
    const p = projectId.toLowerCase(),
      id = attachmentId.toLowerCase();
    return mediaThumbnail(this.cache, a, "attachment", p, id, async () => ({
      ...(await this.service.attachmentInfo(a, p, id)),
      open: async () =>
        Readable.from((await this.service.download(a, p, id)).bytes),
    }));
  }
  @Delete("attachments/:id")
  @ApiOkResponse({
    schema: {
      type: "object",
      properties: {
        id: { type: "string", format: "uuid" },
        removed: { type: "boolean" },
      },
    },
  })
  removeFile(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
  ) {
    return this.service.removeFile(a, p.toLowerCase(), id.toLowerCase());
  }
  @Get("messages/:id")
  @ApiQuery(versionQuery)
  @ApiQuery(cursorQuery)
  @ApiQuery(refreshQuery)
  @ApiQuery({ name: "view", required: false, enum: inboxViews })
  @ApiOkResponse({ schema: conditionalInboxResponse })
  @Header("Cache-Control", "private, no-store")
  anchor(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
    @Query("sinceVersion") previous?: string,
    @Query("after") after?: string,
    @Query("view") view?: string,
    @Query("refreshRuns") refreshRuns?: string,
  ) {
    return conditionalInbox(
      this.service.snapshot(
        a,
        p.toLowerCase(),
        id.toLowerCase(),
        after,
        inboxView(view),
        refreshRuns,
      ),
      previous,
    );
  }
  @Get("avatar/:digest")
  @Header("Cache-Control", "private, no-store")
  @Header("X-Content-Type-Options", "nosniff")
  @ApiOkResponse({
    description: "The authorized agent's current PNG thumbnail",
    content: { "image/png": { schema: { type: "string", format: "binary" } } },
  })
  async avatar(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("digest") digest: string,
  ) {
    return new StreamableFile(
      await this.service.avatar(a, p.toLowerCase(), digest),
      { type: "image/png" },
    );
  }
  @Get("runs")
  @ApiOkResponse({ schema: runIndexResponse })
  @Header("Cache-Control", "private, no-store")
  runs(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Query() query: EmployeeRunIndexDto,
  ) {
    return this.service.runs(a, p.toLowerCase(), query);
  }
  @Get("memories")
  @ApiOkResponse({ schema: memoriesResponse })
  @Header("Cache-Control", "private, no-store")
  memories(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Query() query: EmployeeMemoriesQueryDto,
  ) {
    return this.service.memories(
      a,
      p.toLowerCase(),
      query.q,
      query.after?.toLowerCase(),
      query.category,
    );
  }
  @Put("memories/:id")
  @ApiOkResponse({ schema: memoryResponse })
  remember(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
    @Body() dto: EmployeeMemoryDto,
  ) {
    return this.service.remember(a, p.toLowerCase(), id.toLowerCase(), dto);
  }
  @Delete("memories/:id")
  @ApiOkResponse({ schema: forgottenResponse })
  forget(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
    @Query("expectedRevision", ParseIntPipe) revision: number,
  ) {
    return this.service.forget(a, p.toLowerCase(), id.toLowerCase(), revision);
  }
  @Get("search")
  @ApiOkResponse({ schema: searchResponse })
  @Header("Cache-Control", "private, no-store")
  search(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Query() b: EmployeeSearchDto,
  ) {
    return this.service.search(a, p.toLowerCase(), b);
  }
  @ApiCreatedResponse({ schema: decisionResponse })
  @Post("work/:id/decisions")
  decision(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
    @Body() b: EmployeeDecisionDto,
  ) {
    return this.service.decide(a, p.toLowerCase(), id.toLowerCase(), b);
  }
  @ApiCreatedResponse({ schema: controlResponse })
  @Post("runs/:id/control")
  control(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
    @Body() b: EmployeeRunControlDto,
  ) {
    return this.service.control(a, p.toLowerCase(), id.toLowerCase(), b);
  }
  @ApiCreatedResponse({ schema: decisionResponse })
  @Post("interactions/:id/answer")
  answerChild(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
    @Body() b: EmployeeInteractionDto,
  ) {
    return this.service.answerChild(a, p.toLowerCase(), id.toLowerCase(), b);
  }
  @ApiCreatedResponse({ schema: scheduleReceipt })
  @Post("schedules")
  schedule(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Body() b: EmployeeScheduleDto,
  ) {
    return this.service.schedule(a, p.toLowerCase(), b);
  }
  @ApiOkResponse({ schema: disabledScheduleReceipt })
  @Delete("schedules/:id")
  unschedule(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
  ) {
    return this.service.unschedule(a, p.toLowerCase(), id.toLowerCase());
  }
}
