import { ApiProperty, ApiPropertyOptional, PickType } from "@nestjs/swagger";
import { TaskPriority } from "@prisma/client";
import { Type, Transform } from "class-transformer";
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsObject,
  IsString,
  IsUUID,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from "class-validator";
import {
  HumanChecklistCreateDto,
  HumanTaskReadResponseDto,
} from "./human-tasks.dto";
import { BoardMutationDto } from "./task-boards.dto";
import { DeadlineInputDto } from "./task-deadlines.dto";
import {
  TASK_DESCRIPTION_MAX_LENGTH,
  TASK_TITLE_MAX_LENGTH,
} from "./task-text-limits";

class ProjectTaskChecklistItemDto extends PickType(HumanChecklistCreateDto, [
  "itemId",
  "title",
  "assigneeId",
  "parentId",
] as const) {
  @ApiPropertyOptional({ type: DeadlineInputDto, nullable: true })
  @ValidateIf((_o, v) => v != null)
  @IsObject()
  @ValidateNested()
  @Type(() => DeadlineInputDto)
  deadline?: DeadlineInputDto | null;
}

export class ProjectTaskCreationDto extends BoardMutationDto {
  @ApiPropertyOptional({
    type: Boolean,
    default: false,
    description:
      "Include the new task and board revision on the first successful write. This flag does not change the request's identity. Retries return only the receipt.",
  })
  @ValidateIf((_o, v) => v !== undefined)
  @IsBoolean()
  includeTask?: boolean;

  @ApiProperty({ maxLength: TASK_TITLE_MAX_LENGTH })
  @Transform(({ value }) => (typeof value === "string" ? value.trim() : value))
  @IsString()
  @MinLength(1)
  @MaxLength(TASK_TITLE_MAX_LENGTH)
  title!: string;

  @ApiProperty({ maxLength: TASK_DESCRIPTION_MAX_LENGTH })
  @IsString()
  @MaxLength(TASK_DESCRIPTION_MAX_LENGTH)
  description!: string;

  @ApiProperty({ format: "uuid" })
  @IsUUID("4")
  statusId!: string;

  @ApiPropertyOptional({ enum: TaskPriority, nullable: true })
  @ValidateIf((_o, v) => v != null)
  @IsEnum(TaskPriority)
  priority?: TaskPriority | null;

  @ApiProperty({ type: String, format: "uuid", isArray: true, maxItems: 100 })
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID("4", { each: true })
  assigneeIds!: string[];

  @ApiPropertyOptional({ type: DeadlineInputDto, nullable: true })
  @ValidateIf((_o, v) => v != null)
  @IsObject()
  @ValidateNested()
  @Type(() => DeadlineInputDto)
  deadline?: DeadlineInputDto | null;

  @ApiProperty({
    type: ProjectTaskChecklistItemDto,
    isArray: true,
    maxItems: 200,
  })
  @IsArray()
  @ArrayMaxSize(200)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => ProjectTaskChecklistItemDto)
  checklist!: ProjectTaskChecklistItemDto[];
}

export class ProjectTaskCreationReceiptDto {
  @ApiProperty({ format: "uuid" }) requestId!: string;
  @ApiProperty({ format: "uuid" }) projectId!: string;
  @ApiProperty({ format: "uuid" }) taskId!: string;
  @ApiProperty({
    example: 1,
    description: "Original human task revision at creation.",
  })
  revision!: number;
}

export class ProjectTaskCreationResponseDto extends ProjectTaskCreationReceiptDto {
  @ApiPropertyOptional({
    type: String,
    pattern: "^[0-9]+$",
    description:
      "Board revision after this creation. Only present with the fresh task.",
  })
  boardRevision?: string;

  @ApiPropertyOptional({
    type: HumanTaskReadResponseDto,
    description:
      "Current member-visible task, only on the first write with includeTask enabled.",
  })
  task?: HumanTaskReadResponseDto;
}
