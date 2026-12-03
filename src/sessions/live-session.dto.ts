import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import {
  IsIn,
  IsInt,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  MinLength,
} from "class-validator";
import { LayerAnnotationFields } from "./layer-annotations";

export class SteerTurnDto extends LayerAnnotationFields {
  @ApiProperty({ format: "uuid" })
  @IsUUID("4")
  requestId!: string;

  @ApiProperty({ maxLength: 8000 })
  @IsString()
  @MaxLength(8000)
  prompt!: string;
}

export class LiveReplyDto {
  @ApiPropertyOptional({ enum: ["accept", "decline"] })
  @IsOptional()
  @IsIn(["accept", "decline"])
  decision?: "accept" | "decline";

  @ApiPropertyOptional({
    type: "object",
    additionalProperties: { type: "string" },
    description:
      "Map every question ID to a custom answer or a numbered option such as #1.",
  })
  @IsOptional()
  @IsObject()
  answers?: Record<string, string>;
}

export class LiveGoalDto {
  @ApiPropertyOptional({ maxLength: 4000 })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  objective?: string;

  @ApiPropertyOptional({
    nullable: true,
    minimum: 1,
    description: "Advisory Codex token budget.",
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  tokenBudget?: number | null;

  @ApiPropertyOptional({ enum: ["active", "paused"] })
  @IsOptional()
  @IsIn(["active", "paused"])
  status?: "active" | "paused";
}
