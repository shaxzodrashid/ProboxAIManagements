import { Module } from "@nestjs/common";
import { EmployeesModule } from "../employees/employees.module";
import { TelegramAgentBot } from "./telegram-agent-bot.service";
import { TelegramAgentRelay } from "./telegram-agent-relay.service";
import { ProjectsModule } from "../projects/projects.module";
import { SessionsModule } from "../sessions/sessions.module";
import { TelegramBotService } from "./telegram-bot.service";
import { TelegramIdentityService } from "./telegram-identity.service";
import { TelegramSessionRelay } from "./telegram-session-relay.service";

@Module({
  imports: [ProjectsModule, SessionsModule, EmployeesModule],
  providers: [
    TelegramAgentBot,
    TelegramAgentRelay,
    TelegramBotService,
    TelegramIdentityService,
    TelegramSessionRelay,
  ],
  exports: [TelegramBotService],
})
export class TelegramBotModule {}
