import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Optional,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from "@nestjs/common";
import { LibraryUploadInterceptor } from "./library-upload.interceptor";
import {
  ApiBearerAuth,
  ApiConsumes,
  ApiOkResponse,
  ApiTags,
} from "@nestjs/swagger";
import { RedisCache } from "../cache/redis-cache";
import { mediaThumbnail } from "./media-thumbnail";
import type { Response } from "express";
import { CurrentUser, RequirePermissions } from "../auth/auth.decorator";
import { JwtAuthGuard, PermissionsGuard } from "../auth/auth.guards";
import type { AuthenticatedUser } from "../auth/auth.types";
import { createReadStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { inspectUpload } from "./library-stream";
import { LibraryAssets } from "./library-assets.service";
import { LibraryCatalog } from "./library-catalog.service";
import { LibrarySessions } from "./library-sessions.service";
import {
  Approval,
  ChangeEntry,
  LibraryAppearance,
  EntryQuery,
  NewEntry,
  PinInput,
  SelectExport,
  UploadIntent,
} from "./library.dto";
import {
  addNote,
  notesFor,
  linkRef,
  JobReference,
  LayerNote,
} from "./library-metadata";
import { availableRevision } from "./library-policy";
import {
  AttachInspection,
  attachInspection,
  inspectionSummary,
} from "./library-inspection";
import { choices } from "./library-choices";
const P = () => Param("projectId", ParseUUIDPipe),
  I = () => Param("id", ParseUUIDPipe);
@Controller("projects/:projectId/library")
@ApiTags("Project library")
@ApiBearerAuth()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermissions("projects.files.read")
export class LibraryController {
  constructor(
    private catalog: LibraryCatalog,
    private assets: LibraryAssets,
    private sessions: LibrarySessions,
    @Optional() private readonly cache?: RedisCache,
  ) {}
  @Get() root(@CurrentUser() a: AuthenticatedUser, @P() p: string) {
    return this.catalog.root(a.id, p);
  }
  @Post() enable(@CurrentUser() a: AuthenticatedUser, @P() p: string) {
    return this.catalog.enable(a.id, p);
  }
  @Patch() customize(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @Body() d: LibraryAppearance,
  ) {
    return this.catalog.customize(a.id, p, d);
  }
  @Get("recovery") recovery(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @Query("cursor") cursor?: string,
  ) {
    return this.catalog.recovery(a.id, p, cursor);
  }
  @Get("choices") choices(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @Query("kind") k: string,
    @Query("q") q?: string,
    @Query("cursor") c?: string,
  ) {
    return choices(this.catalog, a.id, p, k, q, c);
  }
  @Get("entries") list(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @Query() q: EntryQuery,
  ) {
    return this.catalog.list(a.id, p, q);
  }
  @Post("entries") create(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @Body() d: NewEntry,
  ) {
    return this.catalog.create(a.id, p, d);
  }
  @Get("entries/:id") detail(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
  ) {
    return this.catalog.details(a.id, p, id);
  }
  @Patch("entries/:id") change(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
    @Body() d: ChangeEntry,
  ) {
    return this.catalog.change(a.id, p, id, d);
  }
  @Post("intents") intent(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @Body() d: UploadIntent,
  ) {
    return this.assets.begin(a.id, p, d);
  }
  @Get("operations/:id") operation(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
  ) {
    return this.assets.lookup(a.id, p, id);
  }
  @Post("intents/:id/bytes")
  @ApiConsumes("multipart/form-data")
  @UseInterceptors(LibraryUploadInterceptor)
  async upload(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException("Select a file");
    return this.assets.upload(a.id, p, id, await inspectUpload(file.path));
  }
  @Post("intents/:id/save") save(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
  ) {
    return this.assets.save(a.id, p, id);
  }
  @Post("jobs/:id/approvals") approve(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
    @Body() d: Approval,
  ) {
    return this.assets.approve(a.id, p, id, d);
  }
  @Post("sessions/:id/exports") select(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
    @Body() d: SelectExport,
  ) {
    return this.assets.select(a.id, p, id, d);
  }
  @Post("sessions/:id/inputs") pin(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
    @Body() d: PinInput,
  ) {
    return this.sessions.pin(a.id, p, id, d);
  }
  @Get("revisions/:id/inspection") inspection(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
  ) {
    return this.catalog.scope(a.id, p, async (tx) => ({
      inspection: await inspectionSummary(tx, p, id),
    }));
  }
  @Post("revisions/:id/inspection") attach(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
    @Body() d: AttachInspection,
  ) {
    return attachInspection(this.catalog, this.assets.storage, a.id, p, id, d);
  }
  @Get("revisions/:id/notes") notes(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
  ) {
    return this.catalog.scope(a.id, p, async (tx) => {
      await availableRevision(tx, p, id);
      return notesFor(tx, p, id);
    });
  }
  @Post("revisions/:id/notes") note(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
    @Body() d: LayerNote,
  ) {
    return addNote(this.catalog, a.id, p, id, d);
  }
  @Post("jobs/:id/references") link(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
    @Body() d: JobReference,
  ) {
    return linkRef(this.catalog, a.id, p, id, d);
  }
  @Get("revisions/:id") revision(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
  ) {
    return this.assets.revisions(a.id, p, id);
  }
  @Get("revisions/:id/download")
  @Header("Cache-Control", "private, no-store")
  async download(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
    @Res() res: Response,
  ) {
    await this.assets.streamDownload(a.id, p, id, async (file, name) => {
      res
        .attachment(name)
        .type("application/octet-stream")
        .setHeader("Content-Length", file.size);
      await pipeline(createReadStream(file.path), res);
    });
  }
  @Get("revisions/:id/thumbnail")
  @Header("Cache-Control", "private, no-store")
  @Header("X-Content-Type-Options", "nosniff")
  @ApiOkResponse({
    content: { "image/webp": { schema: { type: "string", format: "binary" } } },
  })
  thumbnail(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
  ) {
    return mediaThumbnail(this.cache, a, "revision", p, id, () =>
      this.assets.thumbnailSource(a.id, p, id),
    );
  }
  @Get("revisions/:id/preview")
  @Header("Cache-Control", "private, no-store")
  async preview(
    @CurrentUser() a: AuthenticatedUser,
    @P() p: string,
    @I() id: string,
    @Res() res: Response,
  ) {
    const f = await this.assets.download(a.id, p, id, true);
    res.type("image/png").send(f.bytes);
  }
}
