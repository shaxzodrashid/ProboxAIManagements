import { UnsupportedMediaTypeException } from "@nestjs/common";
import { constants, promises as fs } from "node:fs";
import { extname } from "node:path";

const maxTextBytes = 256 * 1024;
const textExtensions = new Set(
  ".txt .md .mdx .json .jsonc .yaml .yml .toml .ini .csv .tsv .log .js .jsx .mjs .cjs .ts .tsx .css .scss .py .rb .go .rs .java .sh .ps1 .sql .xml .html .htm .vue .svelte .c .h .cpp .cs .kt .swift .php".split(
    " ",
  ),
);
const rasterTypes: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};
const mediaTypes: Record<string, string> = {
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

function matchesFileHeader(type: string, bytes: Buffer) {
  const ascii = (start: number, end: number) =>
    bytes.toString("ascii", start, end);
  switch (type) {
    case "image/png":
      return bytes
        .subarray(0, 8)
        .equals(Buffer.from("89504e470d0a1a0a", "hex"));
    case "image/jpeg":
      return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/gif":
      return ["GIF87a", "GIF89a"].includes(ascii(0, 6));
    case "image/webp":
      return ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
    case "application/pdf":
      return ascii(0, 5) === "%PDF-";
    case "video/mp4":
      return ascii(4, 8) === "ftyp";
    case "video/webm":
      return bytes.subarray(0, 4).equals(Buffer.from("1a45dfa3", "hex"));
    default:
      return false;
  }
}

export async function readProjectFilePreview(file: {
  path: string;
  name: string;
}) {
  const unavailable = () =>
    new UnsupportedMediaTypeException("Preview is unavailable for this file");
  const extension = extname(file.name).toLowerCase();
  const type = rasterTypes[extension] ?? mediaTypes[extension];
  const text =
    textExtensions.has(extension) ||
    ["dockerfile", "makefile", ".gitignore"].includes(file.name.toLowerCase());
  if (!type && !text) throw unavailable();

  const handle = await fs.open(
    file.path,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (text && stat.size > maxTextBytes))
      throw unavailable();
    const buffer = Buffer.alloc(text ? stat.size + 1 : 16);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const bytes = buffer.subarray(0, bytesRead);
    if (type) {
      if (!matchesFileHeader(type, bytes)) throw unavailable();
      return { type };
    }
    if (bytesRead !== stat.size || bytes.includes(0)) throw unavailable();
    try {
      return {
        type: "text/plain; charset=utf-8",
        text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      };
    } catch {
      throw unavailable();
    }
  } finally {
    await handle.close();
  }
}

export function projectFileDisposition(
  mode: "inline" | "attachment",
  name: string,
) {
  const filename = encodeURIComponent(name).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${mode}; filename*=UTF-8''${filename}`;
}
