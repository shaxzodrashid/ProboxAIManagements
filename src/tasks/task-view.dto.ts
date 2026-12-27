import { ApiProperty, ApiPropertyOptional, OmitType } from "@nestjs/swagger";
import { IsIn, IsOptional } from "class-validator";
import {
  HumanTaskQueryDto,
  HumanTaskQueryResponseDto,
} from "./human-task-query.dto";
import { HumanTaskReadResponseDto } from "./human-tasks.dto";

export class TaskViewQueryDto extends HumanTaskQueryDto {
  @ApiPropertyOptional({ enum: ["ACTIVE", "ARCHIVED"], default: "ACTIVE" })
  @IsOptional()
  @IsIn(["ACTIVE", "ARCHIVED"])
  lifecycle?: "ACTIVE" | "ARCHIVED";

  @ApiPropertyOptional({ enum: ["status", "priority"] })
  @IsOptional()
  @IsIn(["status", "priority"])
  groupBy?: "status" | "priority";
}

class TaskViewColumn {
  @ApiProperty({ description: "Status UUID, priority, or UNSET." })
  key!: string;
  @ApiProperty({ type: String, nullable: true }) nextCursor!: string | null;
}
class TaskViewProgress {
  @ApiProperty({ minimum: 0 }) total!: number;
  @ApiProperty({ minimum: 0 }) completed!: number;
}
class TaskViewLifecycle {
  @ApiProperty({ enum: ["ACTIVE", "ARCHIVED"] }) state!: string;
}
class TaskViewAuthor {
  @ApiProperty({ enum: ["project_employee"] }) kind!: "project_employee";
  @ApiProperty({ format: "uuid" }) id!: string;
  @ApiProperty({ type: String, nullable: true }) name!: string | null;
}
class TaskViewCard extends OmitType(HumanTaskReadResponseDto, [
  "description",
  "checklist",
  "checklistSections",
  "lifecycle",
  "projectArchivedAt",
  "createdAt",
  "updatedAt",
] as const) {
  @ApiPropertyOptional({ type: TaskViewAuthor }) author?: TaskViewAuthor;
  @ApiProperty({ type: TaskViewProgress }) checklistProgress!: TaskViewProgress;
  @ApiProperty({ type: TaskViewLifecycle }) lifecycle!: TaskViewLifecycle;
}
export class TaskViewResponseDto extends OmitType(HumanTaskQueryResponseDto, [
  "items",
] as const) {
  @ApiProperty({ type: TaskViewCard, isArray: true, maxItems: 100 })
  items!: TaskViewCard[];
  @ApiProperty({
    description: "Decimal revision shared with the board event stream.",
  })
  boardRevision!: string;
  @ApiProperty({ minimum: 0 }) workflowRevision!: number;
  @ApiPropertyOptional({ type: TaskViewColumn, isArray: true })
  columns?: TaskViewColumn[];
}
