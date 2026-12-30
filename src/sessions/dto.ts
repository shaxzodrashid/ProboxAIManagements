import { ACTIVE_PROVIDERS, PROVIDER_NAMES } from "./model-catalog.service";
import {
  IsArray,
  ArrayMaxSize,
  IsIn,
  IsOptional,
  ValidateIf,
  IsString,
  IsUUID,
  MaxLength,
  IsInt,
  Min,
  Max,
} from "class-validator";
import { Type } from "class-transformer";
import {
  ApiExtraModels,
  ApiProperty,
  ApiPropertyOptional,
  getSchemaPath,
} from "@nestjs/swagger";
import { SAFE_COMMAND_LABELS } from "./command-disclosure";
import { MAX_SESSION_MINUTES } from "./session-run-limits";
import { sessionRecoveryReasons } from "./session-failures";
import { LayerAnnotationFields } from "./layer-annotations";
import {
  PERMISSION_MODES,
  SANDBOX_MODES,
  type SessionPermissionMode,
  type SessionSandbox,
} from "./session-permissions";

export type SessionTurnMode = "default" | "plan" | "goal";

class SessionPermissionInputDto extends LayerAnnotationFields {
  @ApiPropertyOptional({
    enum: [...PERMISSION_MODES],
    description:
      "Codex approval mode. The session sandbox limits the filesystem access of every mode.",
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(PERMISSION_MODES)
  permissionMode?: SessionPermissionMode;
}

export class CreateSessionDto extends SessionPermissionInputDto {
  @ApiPropertyOptional({
    format: "uuid",
    description: "Stable managed job. Mutually exclusive with cwd.",
  })
  @ValidateIf((_o, value) => value !== undefined)
  @IsUUID("4")
  jobId?: string;
  @ApiPropertyOptional({
    type: [String],
    maxItems: 10,
    description: "Exact immutable source revision IDs.",
  })
  @ValidateIf((_o, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(10)
  @IsUUID("4", { each: true })
  inputRevisionIds?: string[];
  @ApiPropertyOptional({ enum: ["default", "plan", "goal"] })
  @IsOptional()
  @IsIn(["default", "plan", "goal"])
  mode?: SessionTurnMode;

  @ApiPropertyOptional({
    format: "uuid",
    description:
      "Authorized selected project; retained and revalidated at launch. Omit cwd to use its canonical directory.",
  })
  @IsOptional()
  @IsUUID("4")
  projectId?: string;
  @ApiProperty({
    format: "uuid",
    description: "ID of a task assigned to the authenticated manager.",
  })
  @IsString()
  taskId!: string;

  @ApiProperty({
    example:
      "Implement the approved task, run focused tests, and report the result.",
    maxLength: 8000,
    description: "Initial prompt for the first Codex turn.",
  })
  @IsString()
  @MaxLength(8000)
  prompt!: string;

  @ApiPropertyOptional({
    example: "/opt/apps/example-project",
    maxLength: 4096,
    description:
      "Absolute working directory. It must be inside the server's allowed workspace root.",
  })
  @IsString()
  @IsOptional()
  @MaxLength(4096)
  cwd?: string;

  @ApiPropertyOptional({
    enum: [...SANDBOX_MODES],
    example: "workspace-write",
    description:
      "Session filesystem boundary. Required when permissionMode is omitted. An unrestricted sandbox requires an independently isolated runner.",
  })
  @ValidateIf(
    (input, value) => value !== undefined || input.permissionMode === undefined,
  )
  @IsIn(SANDBOX_MODES)
  sandbox?: SessionSandbox;

  @ApiPropertyOptional({
    example: "gpt-5.4",
    description:
      "Optional runner model identifier. If no provider/model/effort field is supplied, a new session uses the authenticated manager's shared personal selection. Any explicit selection field retains the existing managed-catalog resolution rules.",
  })
  @IsOptional()
  @IsString()
  model?: string;

  @ApiPropertyOptional({
    enum: ACTIVE_PROVIDERS,
    description:
      "Managed provider ID. Explicit selection uses the runtime catalog and overrides personal defaults; an entirely omitted selection inherits shared personal preferences. Existing sessions and project context are unchanged.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  providerId?: string;

  @ApiPropertyOptional({
    maxLength: 64,
    description:
      "Optional model-specific thinking effort. Omit it to use the selected model's catalog default.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  reasoningEffort?: string;
}

export class DirectoryPreflightDto {
  @ApiProperty({ format: "uuid" }) @IsUUID("4") taskId!: string;
  @ApiPropertyOptional({ format: "uuid" })
  @IsOptional()
  @IsUUID("4")
  projectId?: string;
  @ApiPropertyOptional({ maxLength: 4096 })
  @IsOptional()
  @IsString()
  @MaxLength(4096)
  cwd?: string;
  @ApiPropertyOptional({
    enum: ["read-only", "workspace-write", "danger-full-access"],
    default: "read-only",
  })
  @IsOptional()
  @IsIn(["read-only", "workspace-write", "danger-full-access"])
  sandbox: string = "read-only";
}
export class ProjectExecutionQueryDto {
  @ApiPropertyOptional({ format: "uuid" })
  @IsOptional()
  @IsUUID("4")
  taskId?: string;
  @ApiPropertyOptional({
    enum: ["read-only", "workspace-write", "danger-full-access"],
    default: "read-only",
  })
  @IsOptional()
  @IsIn(["read-only", "workspace-write", "danger-full-access"])
  sandbox: string = "read-only";
}
export class ExecutionProjectDto {
  @ApiProperty({ format: "uuid" }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() status!: string;
}
export class DirectoryPreflightResponseDto {
  @ApiProperty({ nullable: true, type: ExecutionProjectDto })
  project!: ExecutionProjectDto | null;
  @ApiProperty() requestedPath!: string;
  @ApiProperty() valid!: boolean;
  @ApiProperty({ nullable: true, type: String }) normalizedPath!: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    enum: [
      "ABSOLUTE_PATH_REQUIRED",
      "OUTSIDE_PROJECT",
      "OUTSIDE_ALLOWED_ROOT",
      "POLICY_UNAVAILABLE",
      "SYMLINK_NOT_ALLOWED",
      "NOT_DIRECTORY",
      "NOT_FOUND",
      "ACCESS_DENIED",
      "REAL_PATH_OUTSIDE_SCOPE",
      "DIRECTORY_UNAVAILABLE",
      "PROJECT_NOT_READY",
    ],
  })
  reason!: string | null;
  @ApiProperty({
    enum: [
      "SELECTED_PROJECT_DIRECTORY",
      "ABSOLUTE_ALLOWED_WORKSPACE_DIRECTORY",
    ],
  })
  guidance!: string;
  @ApiProperty({ enum: [true] }) revalidateAtLaunch!: boolean;
}
export class ExecutionCapabilitiesDto {
  @ApiProperty() canStartSession!: boolean;
  @ApiProperty() requiresAssignedTask!: boolean;
  @ApiProperty({ enum: [...PERMISSION_MODES], isArray: true })
  availablePermissionModes!: SessionPermissionMode[];
  @ApiProperty({ enum: [...SANDBOX_MODES], isArray: true })
  availableSandboxModes!: SessionSandbox[];
}
export class ProjectExecutionResponseDto extends DirectoryPreflightResponseDto {
  @ApiProperty({ type: ExecutionCapabilitiesDto })
  capabilities!: ExecutionCapabilitiesDto;
}

export class CreateTurnDto extends SessionPermissionInputDto {
  @ApiProperty({
    example: "Now add a regression test for the error case.",
    maxLength: 8000,
    description: "Follow-up prompt for a completed or paused session.",
  })
  @IsString()
  @MaxLength(8000)
  prompt!: string;
}

export class RequestFollowUpDto extends CreateTurnDto {
  @ApiPropertyOptional({
    enum: [...SANDBOX_MODES],
    description:
      "Sandbox for the next turn. Omission reuses the saved sandbox.",
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(SANDBOX_MODES)
  sandbox?: SessionSandbox;

  @ApiPropertyOptional({
    enum: [...SANDBOX_MODES],
    description:
      "Reject if the previously observed sandbox changed before admission.",
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(SANDBOX_MODES)
  expectedSandbox?: SessionSandbox;

  @ApiPropertyOptional({
    description:
      "Provider of the selected model. A unique catalog model can be sent without its provider.",
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MaxLength(100)
  providerId?: string;

  @ApiPropertyOptional({
    description: "Catalog model to use for this follow-up.",
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MaxLength(256)
  model?: string;

  @ApiPropertyOptional({
    description:
      "Thinking effort for the selected model. An explicit model with no effort uses its catalog default.",
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsString()
  @MaxLength(64)
  reasoningEffort?: string;

  @ApiPropertyOptional({ enum: ["default", "plan", "goal"] })
  @IsOptional()
  @IsIn(["default", "plan", "goal"])
  mode?: SessionTurnMode;

  @ApiProperty({
    format: "uuid",
    description:
      "Client-generated UUIDv4. Retry with the same prompt, mode and model selection.",
  })
  @IsUUID("4")
  requestId!: string;
}

export class SessionResponseDto {
  @ApiProperty({
    description:
      "The session is bound to a different member's project plugin profile. Its history remains readable to an authorized viewer.",
  })
  pluginProfileMismatch!: boolean;
  @ApiProperty({ nullable: true, type: String, format: "uuid" }) projectId!:
    string | null;
  @ApiProperty({ format: "uuid" }) id!: string;
  @ApiProperty({ format: "uuid" }) workspaceId!: string;
  @ApiProperty({ format: "uuid" }) taskId!: string;
  @ApiProperty({ format: "uuid" }) creatorId!: string;
  @ApiProperty({
    enum: [
      "QUEUED",
      "RUNNING",
      "PAUSED",
      "COMPLETED",
      "FAILED",
      "INTERRUPTED",
      "ARCHIVED",
    ],
    example: "RUNNING",
  })
  status!: string;
  @ApiProperty({
    nullable: true,
    type: String,
    enum: sessionRecoveryReasons,
    description:
      "Recorded Session issue. While QUEUED a startup reason means an automatic retry is pending.",
  })
  recoveryReason!: string | null;
  @ApiProperty({
    enum: [
      "NOT_OBSERVED",
      "NOT_STARTED",
      "STOP_UNCONFIRMED",
      "LOCAL_EXIT_OBSERVED",
    ],
    description:
      "Local exit is not descendant-stop or filesystem safety proof.",
  })
  stopConfirmation!: string;
  @ApiProperty({ nullable: true, type: String, format: "date-time" })
  interruptRequestedAt!: string | null;
  @ApiProperty({ nullable: true, type: String, format: "date-time" })
  interruptSignalAcceptedAt!: string | null;
  @ApiProperty({ nullable: true, type: String, format: "date-time" })
  runnerExitedAt!: string | null;
  @ApiProperty({ example: "/opt/apps/example-project" }) cwd!: string;
  @ApiProperty({ enum: ["read-only", "workspace-write", "danger-full-access"] })
  sandbox!: string;
  @ApiProperty({ nullable: true, example: "gpt-5.4" }) model!: string | null;
  @ApiProperty({ example: "openai" }) providerId!: string;
  @ApiProperty({ type: String, nullable: true, enum: [...PERMISSION_MODES] })
  permissionMode!: SessionPermissionMode | null;
  @ApiProperty({ enum: [...PERMISSION_MODES], isArray: true })
  availablePermissionModes!: SessionPermissionMode[];
  @ApiProperty({ enum: [...SANDBOX_MODES], isArray: true })
  availableSandboxModes!: SessionSandbox[];
  @ApiProperty({ nullable: true, example: "gpt-5.6-terra" })
  requestedModel!: string | null;
  @ApiProperty({ nullable: true, example: "gpt-5.6-terra" })
  effectiveModel!: string | null;
  @ApiProperty({ nullable: true, example: "medium" })
  requestedReasoningEffort!: string | null;
  @ApiProperty({ nullable: true, example: "medium" })
  effectiveReasoningEffort!: string | null;
  @ApiProperty({
    nullable: true,
    example: "019f92e1-d51b-7780-a795-13f9dabf0106",
  })
  codexThreadId!: string | null;
  @ApiProperty({ nullable: true, example: 12345 }) processId!: number | null;
  @ApiProperty({ nullable: true, type: String, format: "date-time" })
  startedAt!: string | null;
  @ApiProperty({ nullable: true, type: String, format: "date-time" })
  endedAt!: string | null;
  @ApiProperty({
    example: 17,
    description: "Last persisted event sequence number.",
  })
  lastSequence!: number;
  @ApiProperty({ type: String, format: "date-time" }) createdAt!: string;
  @ApiProperty({ type: String, format: "date-time" }) updatedAt!: string;
}

export class ModelCatalogQueryDto {
  @ApiPropertyOptional({
    enum: Object.keys(PROVIDER_NAMES),
    description:
      "Return models for one provider. Omit to return all providers.",
  })
  @IsOptional()
  @IsString()
  providerId?: string;
}

export class TurnResponseDto {
  @ApiProperty({ type: String, format: "uuid", nullable: true }) requestId!:
    string | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true })
  executionStartedAt!: string | null;
  @ApiProperty({ format: "uuid" }) id!: string;
  @ApiProperty({ format: "uuid" }) sessionId!: string;
  @ApiProperty({ nullable: true }) codexTurnId!: string | null;
  @ApiProperty() prompt!: string;
  @ApiPropertyOptional({ type: [String] }) attachmentNames?: string[];
  @ApiProperty({
    enum: ["QUEUED", "RUNNING", "COMPLETED", "FAILED", "INTERRUPTED"],
  })
  status!: string;
  @ApiProperty({ nullable: true }) inputTokens!: number | null;
  @ApiProperty({ nullable: true }) cachedTokens!: number | null;
  @ApiProperty({ nullable: true }) outputTokens!: number | null;
  @ApiProperty({ nullable: true }) reasoningTokens!: number | null;
  @ApiProperty({ type: String, format: "date-time" }) startedAt!: string;
  @ApiProperty({ nullable: true, type: String, format: "date-time" })
  endedAt!: string | null;
}

class HistoricalModelDto {
  @ApiProperty() providerId!: string;
  @ApiProperty() model!: string;
  @ApiProperty() displayName!: string;
}
class SessionModelChangeDto {
  @ApiProperty({ format: "uuid" }) id!: string;
  @ApiProperty({ format: "uuid" }) turnId!: string;
  @ApiProperty() sequence!: number;
  @ApiProperty({ type: String, format: "date-time" }) createdAt!: string;
  @ApiProperty({ type: HistoricalModelDto }) previous!: HistoricalModelDto;
  @ApiProperty({ type: HistoricalModelDto }) effective!: HistoricalModelDto;
}
export class SessionDetailResponseDto extends SessionResponseDto {
  @ApiProperty({
    type: SessionModelChangeDto,
    isArray: true,
    description:
      "Confirmed model transitions ordered by the accepting turn's history sequence. Historical model IDs serve as names when no label was recorded.",
  })
  modelChanges!: SessionModelChangeDto[];
  @ApiProperty({ type: TurnResponseDto, isArray: true })
  turns!: TurnResponseDto[];
}

export class InterruptSessionResponseDto {
  @ApiProperty({ format: "uuid" }) turnId!: string;
  @ApiProperty({
    example: true,
    description:
      "Whether a signal was accepted by the tracked local process. This does not confirm descendant termination; read persisted turn state.",
  })
  interrupted!: boolean;
  @ApiProperty({
    enum: [
      "NOT_OBSERVED",
      "NOT_STARTED",
      "STOP_UNCONFIRMED",
      "LOCAL_EXIT_OBSERVED",
    ],
  })
  stopConfirmation!: string;
  @ApiProperty({ type: String, format: "date-time" }) requestedAt!: string;
  @ApiProperty({ nullable: true, type: String, format: "date-time" })
  signalAcceptedAt!: string | null;
}

export class AssistantTextIdentityDto {
  @ApiProperty({ format: "uuid" }) sessionId!: string;
  @ApiProperty({ nullable: true, type: String, format: "uuid" }) turnId!:
    string | null;
  @ApiProperty({ nullable: true, type: String }) itemId!: string | null;
  @ApiProperty({
    nullable: true,
    type: String,
    format: "uuid",
    description: "Distinct event-only identity when turn/item is unavailable.",
  })
  eventId!: string | null;
}
export class AssistantTextUpdateDto {
  @ApiProperty({ enum: [1] }) version!: number;
  @ApiProperty({
    enum: ["SNAPSHOT", "UNVERIFIED_FRAME"],
    description:
      "Replace the display frame; never concatenate. Historical unverified frames remain provisional.",
  })
  mode!: string;
  @ApiProperty({ type: AssistantTextIdentityDto })
  identity!: AssistantTextIdentityDto;
  @ApiProperty({
    description:
      "Session sequence; ignore duplicate/older revisions for this identity.",
  })
  revision!: number;
  @ApiProperty({ enum: ["ITEM_COMPLETED", "IN_PROGRESS", "PROVISIONAL"] })
  phase!: string;
  @ApiProperty({
    enum: ["ITEM_COMPLETE", "IN_PROGRESS", "TRUNCATED", "UNKNOWN"],
  })
  continuation!: string;
  @ApiProperty({
    enum: ["USE_SERVER_STATE"],
    description:
      "Item completion never proves successful run completion. Gaps require replay.",
  })
  runCompletion!: string;
}
export class CommandDisclosureDto {
  @ApiProperty({ enum: ["STRICT_ALLOWLIST_V1"] }) policy!: string;
  @ApiProperty({ enum: [true] }) provisional!: boolean;
  @ApiProperty({
    type: String,
    nullable: true,
    enum: [...SAFE_COMMAND_LABELS],
    description:
      "Exact allowlisted generic label; shell wrappers and dynamic arguments are omitted.",
  })
  commandLabel!: string | null;
  @ApiProperty({ enum: ["ALLOWLISTED", "OMITTED"] }) commandState!: string;
  @ApiProperty({
    type: "integer",
    format: "int32",
    nullable: true,
    minimum: -2147483648,
    maximum: 2147483647,
    description:
      "Provider exit code only for a completed/failed item.completed frame; not run success.",
  })
  exitCode!: number | null;
  @ApiProperty({ enum: ["OMITTED"] }) outputState!: string;
  @ApiProperty({ enum: ["UNVERIFIED_CONTENT"] }) outputOmissionReason!: string;
  @ApiProperty({ enum: ["USE_SERVER_STATE"] }) runCompletion!: string;
}
@ApiExtraModels(
  AssistantTextUpdateDto,
  AssistantTextIdentityDto,
  CommandDisclosureDto,
)
export class PersistedSessionEventDto {
  @ApiProperty({ format: "uuid" }) id!: string;
  @ApiProperty({ format: "uuid" }) sessionId!: string;
  @ApiProperty({ nullable: true, type: String, format: "uuid" }) turnId!:
    string | null;
  @ApiProperty({ type: Number }) sequence!: number;
  @ApiProperty() type!: string;
  @ApiProperty({ format: "date-time", type: String }) createdAt!: string;
  @ApiProperty({ enum: ["SERVER", "RUNNER"] }) source!: string;
  @ApiProperty() legacyProjection!: boolean;
  @ApiProperty({
    type: "object",
    additionalProperties: true,
    properties: {
      code: {
        type: "string",
        description:
          "Optional public runner.error code. MEDIA_WORKER_PROCESS_LIMIT identifies process creation denied by resource exhaustion. MEDIA_WORKER_START_FAILED identifies other failures creating the container task. INPUT_PERMISSION_DENIED means the media worker could not read pinned inputs before the turn started. SESSION_OUTPUT_MISSING means the assigned export was absent. CHECKPOINT_UNAVAILABLE_RESTART_FROM_PINNED_INPUTS means workspace or output verification failed. SESSION_RUN_TIME_LIMIT and SESSION_RUN_IDLE_TIMEOUT identify the total and inactivity limits on the failed turn.",
      },
      stage: {
        type: "string",
        description:
          "Optional runner.error category for Image Editor startup or workspace and export verification. For example, file_missing, workspace_changed or media_validation. Excludes paths and decoder messages.",
      },
      startupRetryAt: {
        type: "string",
        format: "date-time",
        description:
          "Earliest automatic restart time on a queued session.state event.",
      },
      startupRetries: {
        type: "integer",
        minimum: 1,
        maximum: 2,
        description:
          "Number of automatic startup retries scheduled for this turn, including the pending retry.",
      },
      limitMinutes: {
        type: "integer",
        minimum: 1,
        maximum: MAX_SESSION_MINUTES,
        description: "Configured time limit for a runner timeout, in minutes.",
      },
      failure: {
        type: "object",
        description:
          "Optional runner.error detail for the owning turn. Display as plain text only after server-confirmed failure. At least one of message and httpStatusCode is present.",
        additionalProperties: false,
        required: ["version"],
        properties: {
          version: { type: "integer", enum: [1] },
          message: { type: "string", maxLength: 1024 },
          httpStatusCode: { type: "integer", minimum: 400, maximum: 599 },
        },
      },
      toolDetails: {
        type: "object",
        additionalProperties: true,
        description:
          "Version 1 AUTHORIZED_SESSION_DETAIL_V1 replacement snapshot: label, cwd, input, output, error, exitCode, changes(path/kind/diff), inline raster images(src/label), truncated and previewUnavailable. Text is redacted best effort and bounded; item completion is not run completion. Present for v4 tool projections and verified historical archives.",
        properties: {
          version: { type: "integer", enum: [1] },
          policy: { type: "string", enum: ["AUTHORIZED_SESSION_DETAIL_V1"] },
          updateMode: { type: "string", enum: ["SNAPSHOT"] },
        },
      },
      commandDetails: {
        allOf: [{ $ref: getSchemaPath(CommandDisclosureDto) }],
        description:
          "Provisional safe subset for v3 command events. Raw details remain omitted; absent on historical events.",
      },
      textUpdate: {
        type: "object",
        additionalProperties: true,
        allOf: [{ $ref: getSchemaPath(AssistantTextUpdateDto) }],
      },
    },
    description:
      "Allowlisted payload. Assistant text is bounded to 16,384 JavaScript characters; textUpdate is present only for assistant display frames. Unsupported events are neutral omissions.",
  })
  data!: Record<string, unknown>;
}

export class SessionEventDataDto {
  @ApiProperty({
    type: () => PersistedSessionEventDto,
    description:
      "Persisted allowlisted event envelope, with source and sequence. Viewer identity is not authorship.",
  })
  data!: PersistedSessionEventDto;
}

export class SessionEventDto extends SessionEventDataDto {
  @ApiProperty({ example: "17" }) id!: string;
  @ApiProperty({ example: "turn.completed" }) type!: string;
}

export class CreatedSessionResponseDto extends SessionResponseDto {
  @ApiProperty({ type: TurnResponseDto, nullable: true })
  initialTurn!: TurnResponseDto | null;
}
export class TurnAcceptanceResponseDto {
  @ApiProperty({
    enum: [true],
    description: "Historical durable acceptance, not runner success.",
  })
  accepted!: true;
  @ApiProperty({ format: "uuid" }) requestId!: string;
  @ApiProperty({ format: "uuid" }) sessionId!: string;
  @ApiProperty({ format: "uuid" }) turnId!: string;
  @ApiProperty({
    enum: ["QUEUED", "RUNNING", "COMPLETED", "FAILED", "INTERRUPTED"],
    description:
      "Persisted run state; QUEUED/RUNNING do not prove process liveness after restart.",
  })
  status!: string;
  @ApiProperty({ format: "date-time" }) acceptedAt!: string;
  @ApiProperty({ type: String, format: "date-time", nullable: true })
  executionStartedAt!: string | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) endedAt!:
    string | null;
}

export class SessionHistoryQueryDto {
  @ApiPropertyOptional({
    enum: ["backward"],
    description:
      "Return the newest retained page first, descending by sequence. Omit for the existing ascending history behavior; backward pagination is unsupported on SSE.",
  })
  @IsOptional()
  @IsIn(["backward"])
  direction?: "backward";
  @ApiPropertyOptional({
    minimum: 1,
    maximum: 2147483648,
    description:
      "Exclusive upper sequence cursor for backward history. Defaults to highWaterSequence + 1 on the first page; continue with nextCursor.",
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(2147483648)
  before?: number;
  @ApiPropertyOptional({
    minimum: 0,
    maximum: 2147483647,
    description:
      "Fixed first-page highWaterSequence for bounded history pagination. Omit for a fresh boundary; unsupported on SSE.",
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(2147483647)
  untilSequence?: number;
  @ApiPropertyOptional({
    minimum: 0,
    maximum: 2147483647,
    description: "Exclusive persisted sequence cursor, defaults to zero.",
  })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(2147483647)
  after?: number;
  @ApiPropertyOptional({ default: 100, minimum: 1, maximum: 100 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
export class SessionHistoryResponseDto {
  @ApiProperty({ type: SessionResponseDto }) session!: SessionResponseDto;
  @ApiProperty({ type: PersistedSessionEventDto, isArray: true })
  events!: PersistedSessionEventDto[];
  @ApiPropertyOptional({
    enum: ["backward"],
    description: "Present only when direction=backward was requested.",
  })
  direction?: "backward";
  @ApiPropertyOptional({
    description:
      "Exclusive upper cursor used for this backward page; feed nextCursor into before to read older events.",
  })
  before?: number;
  @ApiProperty() after!: number;
  @ApiProperty() nextCursor!: number;
  @ApiProperty() highWaterSequence!: number;
  @ApiProperty() hasMore!: boolean;
  @ApiProperty({ enum: ["RETAINED_WITH_EXPLICIT_OMISSIONS"] })
  historyAvailability!: string;
}

export class RequestInterruptDto {
  @ApiProperty({
    format: "uuid",
    description:
      "Known target turn; retrying an old target cannot signal a newer run.",
  })
  @IsUUID("4")
  turnId!: string;
}
