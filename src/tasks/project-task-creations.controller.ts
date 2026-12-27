import {
  Body,
  Controller,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from "@nestjs/common";
import {
  ApiCreatedResponse,
  ApiOkResponse,
  ApiOperation,
  ApiTags,
} from "@nestjs/swagger";
import { CurrentUser, RequirePermissions } from "../auth/auth.decorator";
import { JwtAuthGuard, PermissionsGuard } from "../auth/auth.guards";
import { AuthenticatedUser } from "../auth/auth.types";
import { Permissions } from "../authorization/permission.catalog";
import {
  ApiAccessToken,
  ApiAuthenticationErrors,
  ApiResourceErrors,
  ApiValidationErrors,
} from "../openapi/api-docs";
import {
  ProjectTaskCreationDto,
  ProjectTaskCreationReceiptDto,
  ProjectTaskCreationResponseDto,
} from "./project-task-creations.dto";
import { ProjectTaskCreationsService } from "./project-task-creations.service";

@Controller("projects/:projectId/task-creations")
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions(Permissions.TASKS_CREATE)
@ApiTags("Human tasks")
@ApiAccessToken()
@ApiAuthenticationErrors()
@ApiResourceErrors()
@ApiValidationErrors()
export class ProjectTaskCreationsController {
  constructor(private readonly creations: ProjectTaskCreationsService) {}

  @Post()
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "Create a complete project task in one transaction",
    description:
      "Requires project membership and tasks.create. Non-null priority, assignment changes from creator-only, a task deadline and checklist items require their respective manage grants. The ordered checklist may include parent IDs from this draft. Reusing the same requestId and draft returns the original receipt. Changed input conflicts. No execution session starts.",
  })
  @ApiCreatedResponse({ type: ProjectTaskCreationResponseDto })
  create(
    @CurrentUser() actor: AuthenticatedUser,
    @Param("projectId", new ParseUUIDPipe({ version: "4" })) projectId: string,
    @Body() draft: ProjectTaskCreationDto,
  ) {
    return this.creations.create(actor, projectId, draft);
  }

  @Get(":requestId")
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "Recover the caller's committed project task creation",
    description:
      "Returns the original receipt after checking current project membership and tasks.create. A missing receipt does not rule out an in-flight submission.",
  })
  @ApiOkResponse({ type: ProjectTaskCreationReceiptDto })
  read(
    @CurrentUser() actor: AuthenticatedUser,
    @Param("projectId", new ParseUUIDPipe({ version: "4" })) projectId: string,
    @Param("requestId", new ParseUUIDPipe({ version: "4" })) requestId: string,
    @Query() query: Record<string, unknown>,
  ) {
    return this.creations.read(actor, projectId, requestId, query);
  }
}
