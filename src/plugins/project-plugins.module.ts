import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import {
  ProjectPluginsController,
  PluginCallbackController,
} from "./project-plugins.controller";
import { ProjectPlugins } from "./project-plugins.service";
import { PluginWorker } from "./plugin-worker";
import { PluginPackages } from "./plugin-packages";
import { PluginConnections } from "./plugin-connections";
@Module({
  imports: [AuthModule],
  controllers: [ProjectPluginsController, PluginCallbackController],
  providers: [ProjectPlugins, PluginWorker, PluginPackages, PluginConnections],
  exports: [ProjectPlugins],
})
export class ProjectPluginsModule {}
