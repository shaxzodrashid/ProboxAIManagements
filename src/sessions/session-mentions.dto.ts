import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from "class-validator";

export class SessionMentionsQueryDto {
  @ApiPropertyOptional({
    enum: ["@", "$"],
    default: "$",
    description: "Use @ for people or $ for project resources.",
  })
  @IsIn(["@", "$"])
  trigger: "@" | "$" = "$";

  @ApiPropertyOptional({
    maxLength: 256,
    example: "report",
    description:
      "Text after the trigger. Matching is case-insensitive and literal.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  q: string = "";

  @ApiPropertyOptional({
    maxLength: 1024,
    example: "docs/reports",
    description:
      "Project-relative folder to search recursively. Omit to search from the project root.",
  })
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  path: string = "";

  @ApiPropertyOptional({
    type: "integer",
    minimum: 1,
    maximum: 50,
    default: 15,
  })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : value,
  )
  @IsInt()
  @Min(1)
  @Max(50)
  limit: number = 15;
}

export class SessionPluginMentionDto {
  @ApiProperty({ format: "uuid", description: "Project installation ID." })
  id!: string;
  @ApiProperty({ example: "notion@openai-curated" }) selector!: string;
  @ApiProperty({ example: "notion" }) name!: string;
}

export class SessionFileMentionDto {
  @ApiProperty({ example: "report.md" }) name!: string;
  @ApiProperty({ example: "docs/reports/report.md" }) path!: string;
}

export class SessionPersonMentionDto {
  @ApiProperty({ format: "uuid" }) id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) username!: string | null;
}

export class SessionPeopleMentionsResponseDto {
  @ApiProperty({ type: [SessionPersonMentionDto] })
  people!: SessionPersonMentionDto[];
  @ApiProperty() peopleTruncated!: boolean;
}

export class SessionTaskMentionDto {
  @ApiProperty({ format: "uuid" }) id!: string;
  @ApiProperty() title!: string;
}

export class SessionThreadMentionDto extends SessionTaskMentionDto {
  @ApiProperty({ format: "uuid" }) taskId!: string;
}

export class SessionDocumentMentionDto extends SessionTaskMentionDto {
  @ApiProperty({ enum: ["published", "draft"] })
  source!: "published" | "draft";
}

export class SessionMentionsResponseDto {
  @ApiProperty({ type: [SessionPluginMentionDto] })
  plugins!: SessionPluginMentionDto[];
  @ApiProperty({ type: [SessionFileMentionDto] })
  files!: SessionFileMentionDto[];
  @ApiProperty({ type: [SessionDocumentMentionDto] })
  documents!: SessionDocumentMentionDto[];
  @ApiProperty({ type: [SessionTaskMentionDto] })
  tasks!: SessionTaskMentionDto[];
  @ApiProperty({ type: [SessionThreadMentionDto] })
  threads!: SessionThreadMentionDto[];
  @ApiProperty({ description: "More installed plugins match the query." })
  pluginsTruncated!: boolean;
  @ApiProperty({
    description:
      "The file result limit or scan budget was reached, or part of the project filesystem was unavailable. Refine q or scope the search with path.",
  })
  filesTruncated!: boolean;
  @ApiProperty() documentsTruncated!: boolean;
  @ApiProperty() tasksTruncated!: boolean;
  @ApiProperty() threadsTruncated!: boolean;
}
