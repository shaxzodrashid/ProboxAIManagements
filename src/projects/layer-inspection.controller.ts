import {
  BadRequestException,
  Controller,
  Get,
  Header,
  NotFoundException,
  Param,
  ParseUUIDPipe,
  Query,
  Res,
  UseGuards,
} from "@nestjs/common";
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiQuery,
  ApiTags,
} from "@nestjs/swagger";
import type { Response } from "express";
import type { AuthenticatedUser } from "../auth/auth.types";
import { CurrentUser, RequirePermissions } from "../auth/auth.decorator";
import { JwtAuthGuard, PermissionsGuard } from "../auth/auth.guards";
import { Permissions } from "../authorization/permission.catalog";
import { PrismaService } from "../prisma/prisma.service";
import { WorkspacePathPolicy } from "../storage/workspace-path-policy.service";
import {
  inspectionFile,
  readInspection,
  readInspectionAsset,
} from "../storage/layer-inspection";

@Controller("projects/:id/files/layer-inspection")
@ApiTags("Projects")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions(Permissions.PROJECT_FILES_READ)
export class LayerInspectionController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paths: WorkspacePathPolicy,
  ) {}

  @Get()
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({
    summary: "Read the portable PSD layer inspection manifest",
    description:
      "The current lookup verifies the companion against the PSD. Supply revisionId to read a retained original export. Ready responses carry fileName, revisionId, and the Image Editor layer inspection v1 manifest.",
  })
  @ApiQuery({
    name: "path",
    type: String,
    description: "Project-relative PSD path.",
  })
  @ApiQuery({
    name: "revisionId",
    required: false,
    type: String,
    description: "SHA-256 of the original manifest.",
  })
  @ApiOkResponse({
    description:
      "ready, unsupported, or unavailable. Unknown bundle versions are unsupported.",
  })
  async manifest(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", ParseUUIDPipe) id: string,
    @Query("path") path: string,
    @Query("revisionId") revisionId?: string,
  ) {
    if (typeof path !== "string")
      throw new BadRequestException("PSD path is required");
    const file = await inspectionFile(this.prisma, this.paths, user, id, path);
    return readInspection(this.paths, file, revisionId);
  }

  @Get(":asset")
  @Header("Cache-Control", "private, no-store")
  @ApiOperation({
    summary: "Read the verified preview or pixel map of an exact PSD export",
    description:
      "preview returns PNG. pick-map returns little-endian uint16 pixels with HTTP gzip content encoding.",
  })
  @ApiQuery({ name: "path", type: String })
  @ApiQuery({ name: "revisionId", type: String })
  @ApiOkResponse({
    content: {
      "image/png": { schema: { type: "string", format: "binary" } },
      "application/octet-stream": {
        schema: { type: "string", format: "binary" },
      },
    },
  })
  async asset(
    @CurrentUser() user: AuthenticatedUser,
    @Param("id", ParseUUIDPipe) id: string,
    @Param("asset") asset: string,
    @Query("path") path: string,
    @Query("revisionId") revisionId: string,
    @Res() response: Response,
  ) {
    if (asset !== "preview" && asset !== "pick-map")
      throw new NotFoundException();
    if (typeof path !== "string" || !revisionId)
      throw new BadRequestException("PSD path and revision are required");
    const file = await inspectionFile(this.prisma, this.paths, user, id, path);
    const manifest = await readInspection(this.paths, file, revisionId);
    if (manifest.status !== "ready")
      throw new NotFoundException("Layer inspection asset unavailable");
    const bytes = await readInspectionAsset(this.paths, file, manifest, asset);
    response.type(
      asset === "preview" ? "image/png" : "application/octet-stream",
    );
    if (asset === "pick-map") response.setHeader("Content-Encoding", "gzip");
    response.end(bytes);
  }
}
