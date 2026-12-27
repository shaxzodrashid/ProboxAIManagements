import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { historyText } from "../sessions/session-history";
import {
  attachmentLimits,
  digest,
  type PreparedFile,
} from "./employee-attachments";
import { documentTarget } from "./employee-documents";

export function pdfPython() {
  const binary = process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON;
  return binary && isAbsolute(binary) && !binary.includes("\0") ? binary : null;
}

// Render outside the workspace lock. Both the worker and the report process
// treat the model output as text, never a PDF program, markup or a path.
export async function pdfFile(
  name: string,
  body: string,
  signal: AbortSignal,
): Promise<PreparedFile | "INVALID_DOCUMENT" | "PDF_UNAVAILABLE"> {
  const binary = pdfPython();
  if (!binary) return "PDF_UNAVAILABLE";
  if (
    !documentTarget({ name }).name.endsWith(".pdf") ||
    !body.trim() ||
    body.length > 100000 ||
    /[\p{Cc}\p{Cf}]/u.test(body.replace(/[\t\r\n]/g, "")) ||
    body.trimStart().startsWith("%PDF-") ||
    historyText(body) !== body
  )
    return "INVALID_DOCUMENT";
  signal.throwIfAborted();
  const bytes = await new Promise<
    Buffer<ArrayBuffer> | "INVALID_DOCUMENT" | "PDF_UNAVAILABLE"
  >((resolve) => {
    const child = execFile(
      binary,
      ["-I", "-B", join(__dirname, "../../deploy/employee-pdf/renderer.py")],
      {
        env: { SystemRoot: process.env.SystemRoot },
        windowsHide: true,
        signal,
        timeout: 15000,
        killSignal: "SIGKILL",
        encoding: "buffer",
        maxBuffer: attachmentLimits.perFile,
      },
      (error, out) => {
        if (error)
          return resolve(
            error.code === 65 ? "INVALID_DOCUMENT" : "PDF_UNAVAILABLE",
          );
        if (
          out.toString("ascii", 0, 5) !== "%PDF-" ||
          !out.subarray(-16).toString("ascii").trimEnd().endsWith("%%EOF")
        )
          return resolve("PDF_UNAVAILABLE");
        resolve(out);
      },
    );
    child.stdin?.on("error", () => {}).end(JSON.stringify({ name, body }));
  });
  signal.throwIfAborted();
  if (typeof bytes === "string") return bytes;
  return {
    name,
    mime: "application/pdf",
    size: bytes.length,
    sha256: digest(bytes),
    libraryRevisionId: null,
    bytes,
    excerpt: body,
    preview: null,
    truncated: false,
  };
}
