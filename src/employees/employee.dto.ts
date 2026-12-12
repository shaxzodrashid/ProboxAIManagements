import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsDateString,
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Max,
  Min,
  Matches,
  ValidateIf,
} from "class-validator";
import { capabilities, Capability } from "./employee-contract";
import { nativeModelPattern } from "./employee-model-catalog";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";

export class EmployeeSettingsDto {
  @IsInt()
  @Min(0)
  @Max(2147483646)
  @ApiProperty({
    minimum: 0,
    description: "Zero creates a mandate; updates require its current revision",
  })
  expectedRevision!: number;
  @IsString()
  @Length(1, 80)
  @Matches(/\S/)
  @ApiProperty({ minLength: 1, maxLength: 80 })
  name!: string;
  @IsString()
  @Length(1, 2000)
  @Matches(/\S/)
  @ApiProperty({ minLength: 1, maxLength: 2000 })
  mandate!: string;
  @ValidateIf((_o, v) => v !== undefined)
  @Matches(nativeModelPattern)
  @ApiPropertyOptional({
    pattern: nativeModelPattern.source,
    description: "Qualified catalog key from runtime.models",
  })
  plannerModel?: string;
  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @Matches(nativeModelPattern)
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    pattern: nativeModelPattern.source,
    description: "Null uses the planning model",
  })
  workerModel?: string | null;
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(6)
  @IsIn(capabilities, { each: true })
  @ApiProperty({ enum: [...capabilities], isArray: true, maxItems: 6 })
  capabilities!: Capability[];
  // Accept old settings forms during rolling deployment. Counters are informational.
  @IsOptional()
  @IsInt()
  @Min(0)
  @ApiPropertyOptional({
    minimum: 0,
    deprecated: true,
    description: "Ignored. Always-on agents have no call quota.",
  })
  maxCalls?: number;
  @IsOptional()
  @IsInt()
  @Min(0)
  @ApiPropertyOptional({
    minimum: 0,
    deprecated: true,
    description: "Ignored. Always-on agents have no daily quota.",
  })
  dailyCalls?: number;
  @ValidateIf((_o, v) => v !== undefined)
  @IsBoolean()
  @ApiPropertyOptional({
    type: Boolean,
    description:
      "Allow delegated Tasks and managed Sessions to run and save checked outputs without per-action review",
  })
  autonomous?: boolean;
  @IsBoolean() @ApiProperty({ type: Boolean }) paused!: boolean;
}
export class EmployeeMessageDto {
  @ValidateIf((_o, v) => v !== undefined)
  @IsString()
  @Length(1, 80)
  @ApiPropertyOptional({ example: "Asia/Tashkent", maxLength: 80 })
  timezone?: string;
  @IsUUID("4")
  @ApiProperty({ format: "uuid", description: "Stable UUIDv4 for this intent" })
  requestId!: string;
  @IsString()
  @Length(1, 8000)
  @Matches(/\S/)
  @ApiProperty({ minLength: 1, maxLength: 8000 })
  text!: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsUUID("4")
  @ApiPropertyOptional({ format: "uuid" })
  replyToId?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsUUID("4")
  @ApiPropertyOptional({ format: "uuid" })
  reviseRunId?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsInt()
  @Min(1)
  @ApiPropertyOptional({ minimum: 1 })
  expectedRevision?: number;
  @ValidateIf((_o, v) => v !== undefined)
  @IsArray()
  @ArrayUnique()
  @Matches(/^[a-z][a-z0-9_-]{0,39}$/, { each: true })
  @ApiPropertyOptional({ type: [String] })
  impactKeys?: string[];
}
export class EmployeeDecisionDto {
  @IsInt() @Min(0) @ApiProperty({ minimum: 0 }) expectedFence!: number;
  @IsInt() @Min(1) @ApiProperty({ minimum: 1 }) expectedRevision!: number;
  @IsIn(["approve", "deny", "answer"])
  @ApiProperty({ enum: ["approve", "deny", "answer"] })
  decision!: "approve" | "deny" | "answer";
  @ValidateIf((_o, v) => v !== undefined)
  @IsString()
  @Length(1, 3000)
  @ApiPropertyOptional({ minLength: 1, maxLength: 3000 })
  answer?: string;
}
export class EmployeeRunControlDto {
  @IsInt() @Min(1) @ApiProperty({ minimum: 1 }) expectedRevision!: number;
  @IsIn(["cancel", "retry"])
  @ApiProperty({ enum: ["cancel", "retry"] })
  action!: "cancel" | "retry";
}
export class EmployeeSearchDto {
  @IsOptional()
  @IsString()
  @Length(1, 80)
  @ApiPropertyOptional({ example: "Asia/Tashkent", maxLength: 80 })
  timezone?: string;
  @IsString()
  @Length(1, 180)
  @ApiProperty({ minLength: 1, maxLength: 180 })
  q!: string;
  @IsOptional()
  @IsIn(["message", "decision", "task", "article", "draft", "file"])
  @ApiPropertyOptional({
    enum: ["message", "decision", "task", "article", "draft", "file"],
  })
  type?: string;
  @IsOptional()
  @IsDateString()
  @ApiPropertyOptional({ format: "date-time" })
  since?: string;
  @IsOptional()
  @IsDateString()
  @ApiPropertyOptional({ format: "date-time" })
  until?: string;
}
export class EmployeeScheduleDto {
  @IsUUID("4")
  @ApiProperty({ format: "uuid", description: "Stable UUIDv4 for this intent" })
  requestId!: string;
  @IsString()
  @Length(1, 8000)
  @Matches(/\S/)
  @ApiProperty({ minLength: 1, maxLength: 8000 })
  brief!: string;
  @IsDateString() @ApiProperty({ format: "date-time" }) nextAt!: string;
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2147483647)
  @ApiPropertyOptional({ minimum: 1, maximum: 2147483647 })
  intervalMinutes?: number;
  @IsString()
  @Length(1, 80)
  @ApiProperty({ example: "Asia/Tashkent", maxLength: 80 })
  timezone!: string;
}

export class EmployeeInteractionDto {
  @IsInt() @Min(1) @ApiProperty({ minimum: 1 }) expectedVersion!: number;
  @IsInt() @Min(1) @ApiProperty({ minimum: 1 }) expectedRevision!: number;
  @IsObject()
  @ApiProperty({ type: "object", additionalProperties: { type: "string" } })
  answers!: Record<string, string>;
}
