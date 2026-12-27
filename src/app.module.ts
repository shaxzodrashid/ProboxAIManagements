import { CacheModule } from "./cache/cache.module";
import { Module } from "@nestjs/common";
import { ArticlesModule } from "./articles/articles.module";
import { ConfigModule } from "@nestjs/config";
import { PrismaModule } from "./prisma/prisma.module";
import { SessionsModule } from "./sessions/sessions.module";
import { EmployeesModule } from "./employees/employees.module";
import { HealthController } from "./health.controller";
import { TelegramModule } from "./telegram/telegram.module";
import { AuthModule } from "./auth/auth.module";
import { AccountsModule } from "./accounts/accounts.module";
import { TasksModule } from "./tasks/tasks.module";
import { ProjectsModule } from "./projects/projects.module";
import { StorageModule } from "./storage/storage.module";
import { DepartmentsModule } from "./departments/departments.module";
import { ConfigurationTemplatesModule } from "./configuration-templates/configuration-templates.module";
import { AuthorizationModule } from "./authorization/authorization.module";
import { GroupsModule } from "./groups/groups.module";
import { BrowserSessionModule } from "./browser-sessions/browser-session.module";
import { NotificationDispatcher } from "./notifications/notification-dispatcher";

@Module({
  imports: [
    ArticlesModule,
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    CacheModule,
    StorageModule,
    TelegramModule,
    AuthModule,
    BrowserSessionModule,
    AuthorizationModule,
    AccountsModule,
    TasksModule,
    ProjectsModule,
    DepartmentsModule,
    ConfigurationTemplatesModule,
    SessionsModule,
    EmployeesModule,
    GroupsModule,
  ],
  controllers: [HealthController],
  providers: [NotificationDispatcher],
})
export class AppModule {}
