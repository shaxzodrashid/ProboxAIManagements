import { Type } from "class-transformer";
import {
  ArrayMaxSize,
  IsArray,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Matches,
  NotContains,
  MinLength,
  ValidateBy,
  ValidateIf,
  ValidateNested,
} from "class-validator";
import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { MAX_ARTICLE_TEXT_LENGTH } from "./article-forest";

export class EditArticleDraftDto {
  @ApiProperty({ maxLength: 200 })
  @IsString()
  @MinLength(1)
  @Matches(/^(?=.*\S)[^\r\n]{1,200}$/)
  @NotContains("\0")
  @MaxLength(200)
  title!: string;
  @ApiProperty({
    maxLength: MAX_ARTICLE_TEXT_LENGTH,
    description: "Plain text. Length is measured in UTF-16 code units.",
  })
  @IsString()
  @ValidateBy({
    name: "articleTextLength",
    validator: {
      validate: (value: unknown) =>
        typeof value === "string" && value.length <= MAX_ARTICLE_TEXT_LENGTH,
      defaultMessage: () =>
        `text must be at most ${MAX_ARTICLE_TEXT_LENGTH} UTF-16 code units`,
    },
  })
  @NotContains("\0")
  text!: string;
  @ApiPropertyOptional({
    type: String,
    format: "uuid",
    nullable: true,
    description:
      "Parent in this draft space. Null selects the root level. Omit to keep the current parent on edit or create at the root.",
  })
  @IsOptional()
  @IsUUID("4")
  parentId?: string | null;
  @ApiPropertyOptional({
    type: String,
    format: "uuid",
    nullable: true,
    description:
      "Published group for this private draft. Only one parent may be non-null. Use null for both parents to explicitly select the root.",
  })
  @IsOptional()
  @IsUUID("4")
  publishedParentId?: string | null;
}
export class CreateArticleDraftDto extends EditArticleDraftDto {
  @ApiProperty({ format: "uuid" })
  @IsUUID("4")
  id!: string;
}
export class ArticlePlacementDto {
  @ApiProperty({ format: "uuid" }) @IsUUID("4") id!: string;
  @ApiProperty({ type: String, nullable: true, format: "uuid" })
  @ValidateIf((_object, value) => value !== null)
  @IsUUID("4")
  parentId!: string | null;
}
export class ArrangeArticleDraftsDto {
  @ApiProperty({ type: [ArticlePlacementDto], maxItems: 100 })
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => ArticlePlacementDto)
  articles!: ArticlePlacementDto[];
  @ApiProperty({ type: [String], maxItems: 100 })
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID("4", { each: true })
  readingOrder!: string[];
}
export class ArticleDraftResponseDto extends CreateArticleDraftDto {
  @ApiProperty({ type: String, format: "uuid", required: true, nullable: true })
  declare parentId: string | null;
}
export class ArticleDraftSpaceResponseDto {
  @ApiProperty({ enum: [1] }) format!: 1;
  @ApiProperty() revision!: number;
  @ApiProperty({ type: [ArticleDraftResponseDto] })
  articles!: ArticleDraftResponseDto[];
  @ApiProperty({ type: [String] }) readingOrder!: string[];
}
export class ArticleDraftDetailResponseDto extends ArticleDraftResponseDto {
  @ApiProperty() revision!: number;
  @ApiProperty({ type: String, nullable: true }) previousId!: string | null;
  @ApiProperty({ type: String, nullable: true }) nextId!: string | null;
}
