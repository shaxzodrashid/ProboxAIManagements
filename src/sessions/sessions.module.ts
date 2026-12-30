import {
  CatalogOperatorGuard,
  ManagedModelController,
} from "./managed-model.controller";
import { ManagedModelService } from "./managed-model.service";
import { Module } from "@nestjs/common";
import { LibraryModule } from "../library/library.module";
import { ProjectPluginsModule } from "../plugins/project-plugins.module";
import { ContextBroker } from "../plugins/context/broker";
import { PersonalModelPreferencesController } from "./personal-model-preferences.controller";
import { PersonalModelPreferencesService } from "./personal-model-preferences.service";
import { AuthModule } from "../auth/auth.module";
import { SessionsController } from "./sessions.controller";
import { SessionsService } from "./sessions.service";
import { SessionEventsService } from "./session-events.service";
import { SessionMentionsController } from "./session-mentions.controller";
import { SessionMentionsService } from "./session-mentions.service";
import { ProboxAiRunner } from "./proboxai-runner.service";
import {
  catalogFilePath,
  MODEL_CATALOG_FILE,
  ModelCatalogService,
} from "./model-catalog.service";

@Module({
  imports: [AuthModule, ProjectPluginsModule, LibraryModule],
  controllers: [
    ManagedModelController,
    SessionsController,
    SessionMentionsController,
    PersonalModelPreferencesController,
  ],
  providers: [
    PersonalModelPreferencesService,
    SessionsService,
    SessionEventsService,
    SessionMentionsService,
    ProboxAiRunner,
    ContextBroker,
    ManagedModelService,
    CatalogOperatorGuard,
    { provide: MODEL_CATALOG_FILE, useFactory: catalogFilePath },
    ModelCatalogService,
  ],
  exports: [
    ProjectPluginsModule,
    ProboxAiRunner,
    SessionsService,
    ModelCatalogService,
    LibraryModule,
  ],
})
export class SessionsModule {}
