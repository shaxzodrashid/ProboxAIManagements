import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { LibraryCatalog } from "./library-catalog.service";
import { LibraryAssets } from "./library-assets.service";
import { LibrarySessions } from "./library-sessions.service";
import { LibraryStorage } from "./library-storage";
import { LibraryWorker } from "./library-worker";
import { LibraryController } from "./library.controller";
@Module({
  imports: [AuthModule],
  controllers: [LibraryController],
  providers: [
    LibraryCatalog,
    LibraryAssets,
    LibrarySessions,
    LibraryStorage,
    LibraryWorker,
  ],
  exports: [LibrarySessions, LibraryCatalog, LibraryAssets],
})
export class LibraryModule {}
