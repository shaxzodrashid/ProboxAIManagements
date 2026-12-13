import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from "class-validator";
export const MAX_BYTES = 1024 ** 3;
export const RETENTION_DAYS = 7;
export const expiry = () => new Date(Date.now() + RETENTION_DAYS * 86400000);
export const libraryIcons = [
  "library",
  "folder",
  "megaphone",
  "palette",
  "camera",
  "briefcase",
  "layers",
  "book",
  "globe",
  "code",
  "chart",
  "star",
] as const;
export class LibraryAppearance {
  @ApiProperty({ maxLength: 80 })
  @IsString()
  @MaxLength(80)
  @Matches(/\S/)
  name!: string;
  @ApiProperty({ enum: [...libraryIcons] })
  @IsIn(libraryIcons)
  icon!: (typeof libraryIcons)[number];
  @ApiProperty({ format: "date-time" })
  @IsString()
  @MaxLength(40)
  expectedUpdatedAt!: string;
}
export class EntryQuery {
  @ApiPropertyOptional() @IsOptional() @IsUUID() parentId?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsIn([
    "children",
    "jobs",
    "search",
    "trash",
    "approved",
    "review",
    "archive",
  ])
  view?: string;
  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(160) q?: string;
  @ApiPropertyOptional() @IsOptional() @IsIn(["true"]) approved?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  language?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  channel?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  assetType?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(["active", "review", "done"])
  status?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/)
  since?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  cursor?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
export class NewEntry {
  @ApiPropertyOptional() @IsOptional() @IsUUID() sourceRevisionId?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  originalPath?: string;
  @ApiProperty() @IsUUID() parentId!: string;
  @ApiProperty() @IsIn(["campaign", "job", "folder"]) kind!: string;
  @ApiProperty() @IsString() @MaxLength(160) name!: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  language?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  channel?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(80)
  assetType?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(8000)
  brief?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  tags?: string[];
}
export class ChangeEntry {
  @ApiProperty()
  @IsIn(["edit", "move", "trash", "restore", "archive", "unarchive"])
  action!: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(160)
  name?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() parentId?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsIn(["active", "review", "done"])
  status?: string;
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(8000)
  brief?: string;
}
export class UploadIntent {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(1024)
  originalPath?: string;
  @ApiProperty() @IsUUID("4") requestId!: string;
  @ApiProperty() @IsUUID() folderId!: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID() fileId?: string;
  @ApiProperty() @IsString() @MaxLength(160) name!: string;
  @ApiProperty() @Matches(/^[a-f0-9]{64}$/) sha256!: string;
  @ApiProperty() @IsInt() @Min(0) @Max(MAX_BYTES) size!: number;
}
export class SelectExport {
  @ApiProperty() @IsUUID("4") requestId!: string;
  @ApiProperty() @IsString() @MaxLength(512) relativePath!: string;
  @ApiProperty() @IsInt() @Min(1) generation!: number;
}
export class Approval {
  @ApiProperty() @IsUUID("4") requestId!: string;
  @ApiProperty() @IsUUID() revisionId!: string;
  @ApiProperty() @IsString() @MaxLength(120) slot!: string;
  @ApiProperty() @IsInt() @Min(0) expectedVersion!: number;
}
export class PinInput {
  @ApiProperty() @IsUUID() oldRevisionId!: string;
  @ApiProperty() @IsUUID() revisionId!: string;
}
