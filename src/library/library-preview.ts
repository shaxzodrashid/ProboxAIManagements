import { spawn } from "node:child_process";
import { resolve } from "node:path";
export function thumbnail(
  bytes: Buffer,
  format: "png" | "webp" = "png",
): Promise<Buffer | null> {
  return new Promise((ok, fail) => {
    const child = spawn(
      process.execPath,
      [
        "--max-old-space-size=128",
        resolve(__dirname, "../../scripts/library-preview.cjs"),
        format,
      ],
      {
        windowsHide: true,
        shell: false,
        env: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH },
        stdio: ["pipe", "pipe", "ignore"],
      },
    );
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => child.kill("SIGKILL"), 20000);
    timer.unref();
    child.once("error", (e) => {
      clearTimeout(timer);
      fail(e);
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (code === 2 || signal) ok(null);
      else if (code === 0 && size > 0 && size <= 3 * 1024 * 1024)
        ok(Buffer.concat(chunks));
      else fail(new Error("Thumbnail process unavailable"));
    });
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size <= 3 * 1024 * 1024) chunks.push(chunk);
      else child.kill();
    });
    child.stdin.on("error", () => {});
    child.stdin.end(bytes);
  });
}
