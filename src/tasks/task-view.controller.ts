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
  ApiAccessToken,
  ApiAuthenticationErrors,
  ApiResourceErrors,
  ApiValidationErrors,
} from "../openapi/api-docs";
import { ApiOkResponse, ApiOperation, ApiTags } from "@nestjs/swagger";
import { CurrentUser } from "../auth/auth.decorator";
import { JwtAuthGuard } from "../auth/auth.guards";
import { AuthenticatedUser } from "../auth/auth.types";
import { PrismaService } from "../prisma/prisma.service";
import { RedisCache } from "../cache/redis-cache";
import { TaskViewQueryDto, TaskViewResponseDto } from "./task-view.dto";
import { readTaskView } from "./task-view";

@Controller("projects/:projectId/task-view")
@UseGuards(JwtAuthGuard)
@ApiTags("Human tasks")
@ApiAccessToken()
@ApiAuthenticationErrors()
@ApiResourceErrors()
@ApiValidationErrors()
export class TaskViewController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: RedisCache,
  ) {}

  @Get()
  @Header("Cache-Control", "no-store")
  @ApiOperation({
    summary: "Read compact task cards and filtered counts",
    description:
      "OPEN project members only. Omit groupBy for a single table cursor. Grouped reads return up to limit per column, capped at 100 cards total. Repeat the same filters with a column cursor for that column alone. Restart on HTTP 409. Read task detail for descriptions and checklist trees.",
  })
  @ApiOkResponse({ type: TaskViewResponseDto })
  view(
    @CurrentUser() actor: AuthenticatedUser,
    @Param("projectId", new ParseUUIDPipe({ version: "4" })) projectId: string,
    @Query() query: TaskViewQueryDto,
  ) {
    return readTaskView(
      this.prisma,
      this.cache,
      actor,
      projectId.toLowerCase(),
      query,
    );
  }
}
