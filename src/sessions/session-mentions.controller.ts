import {
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Query,
  UseGuards,
} from "@nestjs/common";
import {
  ApiExtraModels,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  getSchemaPath,
} from "@nestjs/swagger";
import { CurrentUser } from "../auth/auth.decorator";
import { JwtAuthGuard } from "../auth/auth.guards";
import { AuthenticatedUser } from "../auth/auth.types";
import {
  ApiAccessToken,
  ApiAuthenticationErrors,
  ApiReadAvailability,
  ApiResourceErrors,
  ApiValidationErrors,
} from "../openapi/api-docs";
import {
  SessionMentionsQueryDto,
  SessionMentionsResponseDto,
  SessionPeopleMentionsResponseDto,
} from "./session-mentions.dto";
import { SessionMentionsService } from "./session-mentions.service";

@Controller("sessions/projects/:projectId/mentions")
@UseGuards(JwtAuthGuard)
@ApiTags("Sessions")
@ApiAccessToken()
@ApiExtraModels(SessionMentionsResponseDto, SessionPeopleMentionsResponseDto)
export class SessionMentionsController {
  constructor(private readonly mentions: SessionMentionsService) {}

  @Get()
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "Suggest people for @ and project resources for $",
    description:
      "Requires sessions.create or sessions.manage and access to the active project. @ lists OPEN project members and the owner with projects.read. $ lists accessible project files, published Space documents and the caller's own drafts, installed plugins, board tasks including explicit shares, and the caller's readable AI threads. Each category has its own result limit. File search skips links, Git metadata, node_modules, project trash and temporary session attachments.",
  })
  @ApiOkResponse({
    schema: {
      oneOf: [
        { $ref: getSchemaPath(SessionPeopleMentionsResponseDto) },
        { $ref: getSchemaPath(SessionMentionsResponseDto) },
      ],
    },
  })
  @ApiParam({ name: "projectId", format: "uuid" })
  @ApiAuthenticationErrors()
  @ApiReadAvailability()
  @ApiResourceErrors()
  @ApiValidationErrors()
  list(
    @CurrentUser() actor: AuthenticatedUser,
    @Param("projectId", new ParseUUIDPipe({ version: "4" })) projectId: string,
    @Query() query: SessionMentionsQueryDto,
  ) {
    return this.mentions.list(actor, projectId, query);
  }
}
