import { Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { ConfigModule } from "@nestjs/config";
import { PrismaModule } from "../prisma/prisma.module";
import { StorageModule } from "../storage/storage.module";
import { SessionsModule } from "../sessions/sessions.module";
import { EmployeeWorker } from "./employee-worker";
import { EmployeeModel } from "./employee-model";
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    PrismaModule,
    StorageModule,
    SessionsModule,
  ],
  providers: [EmployeeModel, EmployeeWorker],
})
class BackgroundEmployeeModule {}
async function main() {
  process.env.PROBOXAI_EMPLOYEE_WORKER = "on";
  process.env.PROBOXAI_EMPLOYEE_PROCESS_ONLY = "true";
  const app = await NestFactory.createApplicationContext(
    BackgroundEmployeeModule,
  );
  app.get(EmployeeWorker).keepAlive();
  app.enableShutdownHooks();
}
void main().catch(() => {
  process.exitCode = 1;
});
