import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
} from "@nestjs/common";
import type { Request, Response } from "express";
import {
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from "@nestjs/swagger";
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  Min,
  Max,
  IsObject,
  IsOptional,
  IsString,
  Length,
  Matches,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";
import { CurrentUser, RequirePermissions } from "../auth/auth.decorator";
import { JwtAuthGuard, PermissionsGuard } from "../auth/auth.guards";
import type { AuthenticatedUser } from "../auth/auth.types";
import { ApiAccessToken } from "../openapi/api-docs";
import { Permissions } from "../authorization/permission.catalog";
import { ProjectPlugins } from "./project-plugins.service";
import { PluginConnections } from "./plugin-connections";
import { selectorPattern, ToolPolicy } from "./plugin-types";

class VideoPolicyDto {
  @ApiProperty() @IsInt() @Min(0) @Max(1000000000000) session_cap!: number;
  @ApiProperty() @IsInt() @Min(0) @Max(1000000000000) monthly_cap!: number;
  @ApiProperty() @IsInt() @Min(0) @Max(1000000000000) threshold!: number;
}
class InstallPluginDto {
  @ApiProperty({ example: "notion@openai-curated-remote" })
  @IsString()
  @Matches(selectorPattern)
  selector!: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(1, 256)
  expectedVersion?: string;
}
class UpdatePluginDto {
  @ApiProperty({ example: "0.9.3+probox.1" })
  @IsString()
  @Length(1, 256)
  expectedVersion!: string;
}
class ConnectPluginDto {
  @ApiPropertyOptional({
    description:
      "Exact configured browser origin for returning from native OAuth.",
  })
  @IsOptional()
  @IsString()
  @Length(1, 2048)
  browserOrigin?: string;
  @ApiPropertyOptional({
    type: "object",
    additionalProperties: { type: "string" },
    writeOnly: true,
  })
  @IsOptional()
  @IsObject()
  credentials?: Record<string, unknown>;
}
class CompletePluginDto {
  @ApiProperty({ writeOnly: true })
  @IsString()
  @Matches(/^[A-Za-z0-9_-]{43}$/)
  receipt!: string;
}
class ApprovalRuleDto implements ToolPolicy {
  @ApiProperty() @IsString() @Length(1, 256) server!: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @Length(1, 256)
  @Matches(/^[\p{L}\p{N}._:/@-]+$/u)
  tool?: string;
  @ApiProperty({ enum: ["prompt", "approve", "deny"] })
  @IsIn(["prompt", "approve", "deny"])
  mode!: "prompt" | "approve" | "deny";
}
class ApprovalsDto {
  @ApiProperty({ type: [ApprovalRuleDto] })
  @IsArray()
  @ArrayMaxSize(1024)
  @ValidateNested({ each: true })
  @Type(() => ApprovalRuleDto)
  rules!: ApprovalRuleDto[];
  @ApiPropertyOptional({
    type: [ApprovalRuleDto],
    description: "Rules originally read by the editor.",
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(1024)
  @ValidateNested({ each: true })
  @Type(() => ApprovalRuleDto)
  expectedRules?: ApprovalRuleDto[];
}
const actor = (projectId: string, user: AuthenticatedUser) => ({
  projectId,
  userId: user.id,
});
@Controller("projects/:projectId/plugins")
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions(Permissions.PROJECTS_READ)
@ApiTags("Project plugins")
@ApiAccessToken()
export class ProjectPluginsController {
  constructor(private readonly plugins: ProjectPlugins) {}
  @Get("video/policy")
  @RequirePermissions(Permissions.PROJECTS_UPDATE)
  videoPolicy(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.plugins.videoPolicy(actor(p, u));
  }
  @Put("video/policy")
  @RequirePermissions(Permissions.PROJECTS_UPDATE)
  setVideoPolicy(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Body() policy: VideoPolicyDto,
  ) {
    return this.plugins.videoPolicy(actor(p, u), policy);
  }
  @Post("video/quotes/:quote/confirm")
  @RequirePermissions(Permissions.PROJECTS_UPDATE)
  confirmVideoQuote(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Param("quote") quote: string,
  ) {
    return this.plugins.videoPolicy(actor(p, u), undefined, quote);
  }
  @Get("catalog")
  @Header("Cache-Control", "no-store")
  catalog(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.plugins.catalog(actor(p, u));
  }
  @Get()
  @Header("Cache-Control", "no-store")
  list(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.plugins.list(actor(p, u));
  }
  @Get("catalog/:selector")
  @Header("Cache-Control", "no-store")
  detail(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Param("selector") selector: string,
  ) {
    return this.plugins.detail(actor(p, u), selector);
  }
  @Put()
  @RequirePermissions(Permissions.PROJECTS_UPDATE)
  @ApiOperation({ summary: "Install the complete Codex package in a project" })
  install(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Body() body: InstallPluginDto,
  ) {
    return this.plugins.add(actor(p, u), body.selector, body.expectedVersion);
  }
  @Put(":installationId/version")
  @RequirePermissions(Permissions.PROJECTS_UPDATE)
  @ApiOperation({ summary: "Update a managed project plugin in place" })
  update(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Param("installationId", ParseUUIDPipe) id: string,
    @Body() body: UpdatePluginDto,
  ) {
    return this.plugins.update(actor(p, u), id, body.expectedVersion);
  }
  @Delete(":installationId")
  @HttpCode(204)
  @RequirePermissions(Permissions.PROJECTS_UPDATE)
  remove(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Param("installationId", ParseUUIDPipe) id: string,
  ) {
    return this.plugins.remove(actor(p, u), id);
  }
  @Get(":installationId/capabilities")
  @Header("Cache-Control", "no-store")
  capabilities(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Param("installationId", ParseUUIDPipe) id: string,
  ) {
    return this.plugins.capabilities(actor(p, u), id);
  }
  @Put(":installationId/approvals")
  @RequirePermissions(Permissions.PROJECTS_UPDATE)
  policies(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Param("installationId", ParseUUIDPipe) id: string,
    @Body() body: ApprovalsDto,
  ) {
    return this.plugins.policies(
      actor(p, u),
      id,
      body.rules,
      body.expectedRules,
    );
  }
  @Post("account/login")
  @Header("Cache-Control", "no-store")
  account(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
  ) {
    return this.plugins.account(actor(p, u));
  }
  @Post(":installationId/connections/:dependency")
  @Header("Cache-Control", "no-store")
  connect(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Param("installationId", ParseUUIDPipe) id: string,
    @Param("dependency") d: string,
    @Body() body: ConnectPluginDto,
  ) {
    return this.plugins.connect(
      actor(p, u),
      id,
      d,
      body.credentials,
      body.browserOrigin,
    );
  }
  @Delete(":installationId/connections/:dependency")
  @Header("Cache-Control", "no-store")
  disconnect(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Param("installationId", ParseUUIDPipe) id: string,
    @Param("dependency") d: string,
  ) {
    return this.plugins.disconnect(actor(p, u), id, d);
  }
  @Get("attempts/:id")
  @Header("Cache-Control", "no-store")
  attempt(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Param("id", ParseUUIDPipe) id: string,
  ) {
    return this.plugins.attempt(actor(p, u), id);
  }
  @Post("attempts/:id/complete")
  @Header("Cache-Control", "no-store")
  complete(
    @Param("projectId", ParseUUIDPipe) p: string,
    @CurrentUser() u: AuthenticatedUser,
    @Param("id", ParseUUIDPipe) id: string,
    @Body() body: CompletePluginDto,
  ) {
    return this.plugins.complete(actor(p, u), id, body.receipt);
  }
}
@Controller("plugins/oauth")
@ApiTags("Project plugins")
export class PluginCallbackController {
  constructor(private readonly flows: PluginConnections) {}
  private receive(
    suffix: string | undefined,
    query: Record<string, unknown>,
    req: Request,
    res: Response,
  ) {
    const { returnTo, ...result } = this.flows.receive(
      suffix,
      query,
      req.accepts(["json", "html"]) === "html",
    );
    if (returnTo) {
      res.status(303).setHeader("Location", returnTo);
      return;
    }
    return result;
  }
  @Get("callback/:callbackId")
  @Header("Cache-Control", "no-store")
  @Header("Referrer-Policy", "no-referrer")
  @ApiOperation({
    summary:
      "Receive provider redirect and return a one-time receipt for authenticated completion",
  })
  serverCallback(
    @Param("callbackId") suffix: string,
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.receive(suffix, query, req, res);
  }
  @Get("callback")
  @Header("Cache-Control", "no-store")
  @Header("Referrer-Policy", "no-referrer")
  callback(
    @Query() query: Record<string, unknown>,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.receive(undefined, query, req, res);
  }
}
