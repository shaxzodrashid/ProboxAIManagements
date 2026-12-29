import { Module } from "@nestjs/common";
import { AuthModule } from "../auth/auth.module";
import { SessionsModule } from "../sessions/sessions.module";
import { EmployeeModel } from "./employee-model";
import { EmployeeWorker } from "./employee-worker";
import { EmployeesController } from "./employees.controller";
import { EmployeesService } from "./employees.service";
@Module({
  imports: [AuthModule, SessionsModule],
  controllers: [EmployeesController],
  providers: [EmployeeModel, EmployeesService, EmployeeWorker],
  exports: [EmployeesService],
})
export class EmployeesModule {}
