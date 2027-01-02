import {
  ArrayMaxSize,
  ArrayMinSize,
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
  Validate,
  ValidateIf,
  ValidateNested,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from "class-validator";
import { validStatusEmoji } from "../accounts/custom-status";
import { priorities, type Priority } from "./employee-priorities";
import { capabilities, Capability } from "./employee-contract";
import { taskFilters, type TaskFilter } from "./employee-task-check";
import {
  decisionProviders,
  type DecisionProvider,
  nativeModelPattern,
} from "./employee-model-catalog";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";

export class EmployeeSettingsDto {
  @ValidateIf((_o, v) => v !== undefined)
  @IsString()
  @Length(1, 65560)
  @ApiPropertyOptional({
    maxLength: 65560,
    description:
      "A built-in avatar key or a JPEG/PNG thumbnail data URL. Omit to retain the existing avatar.",
  })
  avatar?: string;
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
    description: "Primary model key from runtime.models",
  })
  plannerModel?: string;
  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @Matches(nativeModelPattern)
  @ApiPropertyOptional({
    type: String,
    nullable: true,
    pattern: nativeModelPattern.source,
    deprecated: true,
    description:
      "Ignored on write. Pre-upgrade execution routes remain pinned for existing jobs.",
  })
  workerModel?: string | null;

  @ValidateIf((_o, v) => v !== undefined)
  @IsArray()
  @ArrayMinSize(2)
  @ArrayMaxSize(2)
  @ArrayUnique()
  @IsIn(priorities, { each: true })
  @ApiPropertyOptional({
    type: "array",
    items: { type: "string", enum: [...priorities] },
    minItems: 2,
    maxItems: 2,
    uniqueItems: true,
    description: "Two work priorities. Defaults to quality and speed.",
  })
  priorities?: Priority[];

  @ValidateIf((_o, v) => v !== undefined && v !== null)
  @IsIn(["off", ...decisionProviders])
  @ApiPropertyOptional({
    enum: ["off", ...decisionProviders],
    nullable: true,
    description:
      "Preferred Decisions API. Null inherits the installation default.",
  })
  decisionProvider?: "off" | DecisionProvider | null;
  @ValidateIf((_o, v) => v !== undefined)
  @IsBoolean()
  @ApiPropertyOptional({
    type: Boolean,
    description:
      "Also allow the other Decisions API to process complete, compatible evidence on failure or unsupported input.",
  })
  decisionFallback?: boolean;
  @ValidateIf((_o, v) => v !== undefined)
  @IsBoolean()
  @ApiPropertyOptional({
    type: Boolean,
    description:
      "Compare eligible automatic task reviews in the background. Never grants permission.",
  })
  decisionReview?: boolean;
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(capabilities.length)
  @IsIn(capabilities, { each: true })
  @ApiProperty({
    enum: [...capabilities],
    isArray: true,
    maxItems: capabilities.length,
  })
  capabilities!: Capability[];
  // Accept old settings forms during rolling deployment. Counters are informational.
  @IsOptional()
  @IsInt()
  @Min(0)
  @ApiPropertyOptional({
    minimum: 0,
    deprecated: true,
    description: "Ignored. Model calls are counted without a per-run cap.",
  })
  maxCalls?: number;
  @IsOptional()
  @IsInt()
  @Min(0)
  @ApiPropertyOptional({
    minimum: 0,
    deprecated: true,
    description: "Ignored. There is no daily call quota.",
  })
  dailyCalls?: number;
  @ValidateIf((_o, v) => v !== undefined)
  @IsBoolean()
  @ApiPropertyOptional({
    type: Boolean,
    description:
      "Allow delegated Tasks, verified Session outputs and explicitly project-approved plugin tools without per-action review. Plugin prompt rules still require owner approval. Ordinary delegated Sessions start automatically.",
  })
  autonomous?: boolean;
  @ValidateIf((_o, v) => v !== undefined)
  @IsBoolean()
  @ApiPropertyOptional({
    type: Boolean,
    description:
      "Review delegated tasks and Session outputs automatically. Mutually exclusive with autonomous.",
  })
  autoReview?: boolean;
  @IsBoolean() @ApiProperty({ type: Boolean }) paused!: boolean;
}
export class EmployeeMessageDto {
  @ValidateIf((_o, v) => v !== undefined)
  @IsArray()
  @ArrayMaxSize(6)
  @ArrayUnique()
  @IsUUID("4", { each: true })
  @ApiPropertyOptional({
    type: [String],
    maxItems: 6,
    description:
      "Existing Project Files revision UUIDs. The file count and byte limits include these selections.",
  })
  inputRevisionIds?: string[];
  @ValidateIf((_o, v) => v !== undefined)
  @IsIn(["work", "chat", "status"])
  @ApiPropertyOptional({
    enum: ["work", "chat", "status"],
    description:
      "Omit for a durable, context-aware turn. Chat and status are read-only. The primary model writes each reply.",
  })
  mode?: "work" | "chat" | "status";
  @ValidateIf((_o, v) => v !== undefined)
  @IsUUID("4")
  @ApiPropertyOptional({ format: "uuid" })
  focusRunId?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsIn(["en", "uz", "ru"])
  @ApiPropertyOptional({ enum: ["en", "uz", "ru"] })
  language?: "en" | "uz" | "ru";
  @ValidateIf((_o, v) => v !== undefined)
  @IsString()
  @Length(1, 80)
  @ApiPropertyOptional({ example: "Asia/Tashkent", maxLength: 80 })
  timezone?: string;
  @IsUUID("4")
  @ApiProperty({ format: "uuid", description: "Stable UUIDv4 for this intent" })
  requestId!: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsString()
  @Length(0, 8000)
  @ApiProperty({
    minLength: 1,
    maxLength: 8000,
    description:
      "Required for JSON. A multipart input with files may omit text.",
  })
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
  @IsUUID("4")
  @ApiPropertyOptional({
    format: "uuid",
    description:
      "Send a text follow-up to the exact agent Session in the selected run revision and single affected step.",
  })
  followUpSessionId?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsIn(["steer", "revise", "restart", "continue"])
  @ApiPropertyOptional({ enum: ["steer", "revise", "restart", "continue"] })
  expectedFollowUpMode?: "steer" | "revise" | "restart" | "continue";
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
@ValidatorConstraint({ name: "ownerReaction", async: false })
class OwnerReactionValidator implements ValidatorConstraintInterface {
  validate(value: unknown) {
    return value === null || validStatusEmoji(value);
  }
  defaultMessage() {
    return "reaction must be one supported Unicode emoji sequence or null";
  }
}
export class EmployeeReactionDto {
  @Validate(OwnerReactionValidator)
  @ApiProperty({
    type: String,
    nullable: true,
    minLength: 1,
    maxLength: 32,
    description:
      "One Unicode emoji on this agent message. Send null to clear your reaction.",
  })
  reaction!: string | null;
  @IsInt()
  @Min(0)
  @Max(2147483646)
  @ApiProperty({
    type: "integer",
    minimum: 0,
    maximum: 2147483646,
    description: "Current reactionRevision from this agent message.",
  })
  expectedRevision!: number;
}
export const memoryCategories = [
  "finding",
  "lesson",
  "preference",
  "decision",
  "pending",
  "rule",
  "fact",
  "procedure",
] as const;
export class EmployeeRunIndexDto {
  @IsOptional()
  @IsUUID("4")
  @ApiPropertyOptional({
    format: "uuid",
    description: "Exclusive run cursor from the preceding page.",
  })
  before?: string;
  @IsOptional()
  @IsIn(["all", "open", "scheduled"])
  @ApiPropertyOptional({ enum: ["all", "open", "scheduled"] })
  scope?: "all" | "open" | "scheduled";
  @IsOptional()
  @IsUUID("4")
  @ApiPropertyOptional({
    format: "uuid",
    description: "Limit scheduled occurrences to this schedule.",
  })
  scheduleId?: string;
}

export class EmployeeMemoriesQueryDto {
  @IsOptional()
  @IsIn(memoryCategories)
  @ApiPropertyOptional({ enum: [...memoryCategories] })
  category?: (typeof memoryCategories)[number];
  @IsOptional()
  @IsString()
  @Length(0, 180)
  @ApiPropertyOptional({ maxLength: 180 })
  q?: string;
  @IsOptional()
  @IsUUID("4")
  @ApiPropertyOptional({ format: "uuid" })
  after?: string;
}
export class EmployeeMemoryDto {
  @IsInt()
  @Min(0)
  @Max(2147483646)
  @ApiProperty({ minimum: 0 })
  expectedRevision!: number;
  @IsIn(memoryCategories)
  @ApiProperty({ enum: [...memoryCategories] })
  category!: (typeof memoryCategories)[number];
  @IsString()
  @Length(1, 120)
  @Matches(/\S/)
  @ApiProperty({ maxLength: 120 })
  title!: string;
  @IsString()
  @Length(1, 2000)
  @Matches(/\S/)
  @ApiProperty({ maxLength: 2000 })
  text!: string;
  @IsBoolean() @ApiProperty() pinned!: boolean;
  @ValidateIf((_o, v) => v !== undefined)
  @IsUUID("4")
  @ApiPropertyOptional({ format: "uuid" })
  sourceMessageId?: string;
}
class EmployeeImageApprovalDto {
  @IsUUID("4") @ApiProperty({ format: "uuid" }) id!: string;
  @IsInt() @Min(0) @ApiProperty({ minimum: 0 }) expectedFence!: number;
}
export class EmployeeDecisionDto {
  @IsInt() @Min(0) @ApiProperty({ minimum: 0 }) expectedFence!: number;
  @IsInt() @Min(1) @ApiProperty({ minimum: 1 }) expectedRevision!: number;
  @IsIn(["approve", "deny", "answer"])
  @ApiProperty({ enum: ["approve", "deny", "answer"] })
  decision!: "approve" | "deny" | "answer";
  @ValidateIf((_o, v) => v !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @ArrayUnique()
  @IsString({ each: true })
  @Length(1, 240, { each: true })
  @ApiPropertyOptional({
    type: [String],
    minItems: 1,
    maxItems: 20,
    description:
      "Exact ordered project-relative paths reviewed by the owner. Required only to approve a protected deletion assignment.",
  })
  approvedDeletePaths?: string[];
  @ValidateIf((_o, v) => v !== undefined)
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(8)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => EmployeeImageApprovalDto)
  @ApiPropertyOptional({
    type: [EmployeeImageApprovalDto],
    minItems: 1,
    maxItems: 8,
    description:
      "Approve only these distinct Image Editor assignments and their verified PNG saves. Include the requested work ID and fence. All items must share one imageReviewId.",
  })
  imageBatch?: EmployeeImageApprovalDto[];
  @ValidateIf((_o, v) => v !== undefined)
  @IsString()
  @Length(1, 3000)
  @ApiPropertyOptional({ minLength: 1, maxLength: 3000 })
  answer?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsInt()
  @Min(1)
  @Max(5)
  @ApiPropertyOptional({
    minimum: 1,
    maximum: 5,
    description:
      "One-based index of the displayed option. Supply instead of answer.",
  })
  option?: number;
}
export class EmployeeRunControlDto {
  @IsInt() @Min(1) @ApiProperty({ minimum: 1 }) expectedRevision!: number;
  @IsIn(["cancel", "retry"])
  @ApiProperty({ enum: ["cancel", "retry"] })
  action!: "cancel" | "retry";
}
export class EmployeeSearchDto {
  // Set only by the executing worker. The HTTP whitelist rejects this field.
  declare excludeMessageId?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsUUID("4")
  @ApiPropertyOptional({ format: "uuid" })
  sessionId?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(20)
  @ApiPropertyOptional({ minimum: 1, maximum: 20 })
  limit?: number;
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
  @IsIn([
    "message",
    "decision",
    "task",
    "article",
    "draft",
    "file",
    "job",
    "memory",
    "session",
    "turn",
    "response",
  ])
  @ApiPropertyOptional({
    enum: [
      "message",
      "decision",
      "task",
      "article",
      "draft",
      "file",
      "job",
      "memory",
      "session",
      "turn",
      "response",
    ],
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
  @ValidateIf((_o, v) => v !== undefined)
  @IsIn(["en", "uz", "ru"])
  @ApiPropertyOptional({ enum: ["en", "uz", "ru"] })
  language?: "en" | "uz" | "ru";
  @ValidateIf((_o, v) => v !== undefined)
  @IsIn(taskFilters)
  @ApiPropertyOptional({
    enum: [...taskFilters],
    description:
      "Read-only task check. Sends an initial report and only changes thereafter. The brief is a label, never executed.",
  })
  watch?: TaskFilter;
  @IsUUID("4")
  @ApiProperty({ format: "uuid", description: "Stable UUIDv4 for this intent" })
  requestId!: string;
  @IsString()
  @Length(1, 8000)
  @Matches(/\S/)
  @ApiProperty({ minLength: 1, maxLength: 8000 })
  brief!: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsDateString()
  @ApiPropertyOptional({
    format: "date-time",
    description:
      "Absolute start for one-time or fixed-interval schedules. Omit for weekday schedules.",
  })
  nextAt?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsArray()
  @ArrayUnique()
  @ArrayMaxSize(7)
  @IsInt({ each: true })
  @Min(1, { each: true })
  @Max(7, { each: true })
  @ApiPropertyOptional({
    type: [Number],
    example: [1, 2, 3, 4, 5],
    description:
      "ISO weekdays from 1 (Monday) to 7 (Sunday). Requires localTime.",
  })
  weekdays?: number[];
  @ValidateIf((_o, v) => v !== undefined)
  @Matches(/^([01]\d|2[0-3]):[0-5]\d$/)
  @ApiPropertyOptional({ example: "09:00" })
  localTime?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsDateString()
  @ApiPropertyOptional({
    format: "date-time",
    description: "Inclusive absolute end of the schedule.",
  })
  until?: string;
  @ValidateIf((_o, v) => v !== undefined)
  @IsInt()
  @Min(1)
  @Max(10000)
  @ApiPropertyOptional({
    minimum: 1,
    maximum: 10000,
    description: "Maximum number of actual runs.",
  })
  remaining?: number;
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
  @ValidateIf((_o, v) => v !== undefined)
  @IsObject()
  @ApiPropertyOptional({
    type: "object",
    additionalProperties: { type: "string" },
    description: "Required for a Session question.",
  })
  answers?: Record<string, string>;
  @ValidateIf((_o, v) => v !== undefined)
  @IsIn(["accept", "decline"])
  @ApiPropertyOptional({
    enum: ["accept", "decline"],
    description: "Required for a Session permission request.",
  })
  decision?: "accept" | "decline";
}
