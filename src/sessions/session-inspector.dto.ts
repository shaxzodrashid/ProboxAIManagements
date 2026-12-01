import { ApiProperty } from "@nestjs/swagger";

class FileStatDto {
  @ApiProperty({ type: String, nullable: true }) path!: string | null;
  @ApiProperty({ minimum: 0 }) added!: number;
  @ApiProperty({ minimum: 0 }) deleted!: number;
}
class GitCaptureDto {
  @ApiProperty({ type: String, format: "date-time" }) capturedAt!: Date;
  @ApiProperty({ minimum: 1 }) fileCount!: number;
  @ApiProperty({ minimum: 0 }) added!: number;
  @ApiProperty({ minimum: 0 }) deleted!: number;
  @ApiProperty({ type: [FileStatDto], maxItems: 100 }) files!: FileStatDto[];
}
class ChecklistStepDto {
  @ApiProperty() step!: string;
  @ApiProperty() status!: string;
}
export class SessionInspectorDto {
  @ApiProperty({ format: "uuid" }) sessionId!: string;
  @ApiProperty({ type: String, format: "uuid", nullable: true }) turnId!:
    string | null;
  @ApiProperty() planMode!: boolean;
  @ApiProperty({ type: GitCaptureDto, nullable: true })
  git!: GitCaptureDto | null;
  @ApiProperty({ type: [ChecklistStepDto], maxItems: 50 })
  checklist!: ChecklistStepDto[];
  @ApiProperty({ type: String, nullable: true }) goalObjective!: string | null;
}
class BackgroundTerminalDto {
  @ApiProperty() id!: string;
  @ApiProperty() command!: string;
}
export class BackgroundTerminalListDto {
  @ApiProperty({ type: [BackgroundTerminalDto], maxItems: 50 })
  terminals!: BackgroundTerminalDto[];
  @ApiProperty() hasMore!: boolean;
}
