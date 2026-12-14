import {
  Injectable,
  type NestInterceptor,
  type ExecutionContext,
  type CallHandler,
} from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { finalize } from "rxjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Request } from "express";
import { LibraryAssets } from "./library-assets.service";

@Injectable()
export class LibraryUploadInterceptor implements NestInterceptor {
  constructor(private readonly assets: LibraryAssets) {}
  async intercept(context: ExecutionContext, next: CallHandler) {
    const req = context
      .switchToHttp()
      .getRequest<Request & { user: { id: string } }>();
    const size = await this.assets.uploadSize(
      req.user.id,
      String(req.params.projectId),
      String(req.params.id),
    );
    const dir = await mkdtemp(join(tmpdir(), "probox-upload-"));
    const cleanup = () =>
      rm(dir, { recursive: true, force: true, maxRetries: 3 });
    const Upload = FileInterceptor("file", {
      dest: dir,
      limits: { fileSize: size + 1, files: 1, fields: 0, parts: 2 },
    });
    try {
      const result = await new Upload().intercept(context, next);
      return result.pipe(
        finalize(() => {
          void cleanup().catch(() => undefined);
        }),
      );
    } catch (error) {
      await cleanup();
      throw error;
    }
  }
}
