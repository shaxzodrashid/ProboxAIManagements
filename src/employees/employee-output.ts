import { ConflictException } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { open } from "node:fs/promises";
const sharp: typeof import("sharp").default = require("sharp");
import { snapshot } from "../library/library-stream";
import { withOutput, workspacePaths } from "../library/library-workspace";
import { mediaFile, type MediaTool } from "./employee-tools";

// The application chooses the filename. A model message or an arbitrary
// file in the workspace cannot count as delivery.
export async function inspectMedia(
  key: string,
  workId: string,
  tool: MediaTool,
) {
  const name = mediaFile(tool, workId);
  return withOutput(workspacePaths(key).work, name, (stream) =>
    snapshot(stream, async ({ path, size, sha256 }) => {
      if (tool === "image-editor") {
        const image = sharp(path, { failOn: "error" });
        const meta = await image.metadata();
        if (meta.format !== "png" || !meta.width || !meta.height)
          throw new Error("Invalid image export");
        await image.stats();
      } else {
        // Walk the ISO base media file boxes without loading a movie into RAM.
        const file = await open(path, "r");
        try {
          const boxes = new Set<string>();
          const header = Buffer.alloc(16);
          for (let offset = 0; offset < size;) {
            const { bytesRead } = await file.read(header, 0, 16, offset);
            if (bytesRead < 8) throw new Error("Incomplete media header");
            const id = header.toString("ascii", 4, 8);
            const length = header.readUInt32BE(0);
            const bytes =
              length === 1
                ? Number(header.readBigUInt64BE(8))
                : length || size - offset;
            const prefix = length === 1 ? 16 : 8;
            if (bytesRead < prefix || bytes < prefix || bytes > size - offset)
              throw new Error("Invalid media box");
            if (bytes > prefix) boxes.add(id);
            offset += bytes;
          }
          if (!["ftyp", "moov", "mdat"].every((id) => boxes.has(id)))
            throw new Error("Incomplete video export");
        } finally {
          await file.close();
        }
      }
      return { name, size, sha256 };
    }),
  );
}

export function checkedMedia(
  checkpoint: Prisma.JsonValue,
  workId: string,
  tool: MediaTool,
) {
  const output =
    checkpoint && typeof checkpoint === "object" && !Array.isArray(checkpoint)
      ? checkpoint.output
      : null;
  if (
    !output ||
    typeof output !== "object" ||
    Array.isArray(output) ||
    output.name !== mediaFile(tool, workId) ||
    typeof output.size !== "number" ||
    output.size <= 0 ||
    typeof output.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(output.sha256)
  )
    throw new ConflictException("SESSION_OUTPUT_MISSING");
  return { name: output.name, size: output.size, sha256: output.sha256 };
}
