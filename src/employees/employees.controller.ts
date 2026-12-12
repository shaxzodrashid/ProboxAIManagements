import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  UseGuards,
} from "@nestjs/common";
import {
  ApiTags,
  ApiOkResponse,
  ApiCreatedResponse,
  ApiQuery,
} from "@nestjs/swagger";
import { fingerprint } from "./employee-contract";
import {
  conditionalInboxResponse,
  settingsResponse,
  acceptanceResponse,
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
// Reauthorize all sources before comparing. Access changes, expired interactions
// and redactions can change without a message or a run update.
async function conditionalInbox(
  result: ReturnType<EmployeesService["snapshot"]>,
  previous?: string,
) {
  const inbox = await result;
  const version = fingerprint([inbox]);
  return previous === version
    ? { version, unchanged: true }
    : { ...inbox, version };
}
@ApiTags("Project employee")
@ApiAccessToken()
@ApiAuthenticationErrors()
@ApiResourceErrors()
@ApiValidationErrors()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions("projects.read", "employees.manage-own")
@Controller("projects/:projectId/employee")
export class EmployeesController {
  constructor(private readonly service: EmployeesService) {}
  @Get()
  @ApiQuery(versionQuery)
  @ApiOkResponse({ schema: conditionalInboxResponse })
  @Header("Cache-Control", "private, no-store")
  snapshot(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Query("sinceVersion") previous?: string,
  ) {
    return conditionalInbox(
      this.service.snapshot(a, p.toLowerCase()),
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
  @Post("messages")
  message(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Body() b: EmployeeMessageDto,
  ) {
    return this.service.message(a, p.toLowerCase(), b);
  }
  @Get("messages/:id")
  @ApiQuery(versionQuery)
  @ApiOkResponse({ schema: conditionalInboxResponse })
  @Header("Cache-Control", "private, no-store")
  anchor(
    @CurrentUser() a: AuthenticatedUser,
    @Param("projectId", uuid) p: string,
    @Param("id", uuid) id: string,
    @Query("sinceVersion") previous?: string,
  ) {
    return conditionalInbox(
      this.service.snapshot(a, p.toLowerCase(), id.toLowerCase()),
      previous,
    );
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
