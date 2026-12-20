import { dirname, join } from "node:path";
import { accessSync, constants } from "node:fs";

export const OFFICIAL_CODEX_VERSION = "0.178.0";

export class AstraRuntimeError extends Error {
  constructor() {
    super("Astra requires the pinned Codex release " + OFFICIAL_CODEX_VERSION);
  }
}

// Depend on the official native packages directly. Installing the npm shim
// would shadow the existing multi-provider "codex" on pnpm's PATH.
export function officialCodex(platform = process.platform) {
  const cpu = process.arch;
  const targets: Partial<Record<NodeJS.Platform, string>> = {
    linux: "unknown-linux-musl",
    darwin: "apple-darwin",
    win32: "pc-windows-msvc",
  };
  const target = targets[platform];
  if (!target || (cpu !== "x64" && cpu !== "arm64"))
    throw new AstraRuntimeError();
  try {
    const manifest = require.resolve(
      `@openai/codex-${platform}-${cpu}/package.json`,
    );
    const root = join(
      dirname(manifest),
      "vendor",
      `${cpu === "x64" ? "x86_64" : "aarch64"}-${target}`,
    );
    const bin = join(root, "bin", platform === "win32" ? "codex.exe" : "codex");
    accessSync(bin, constants.X_OK);
    return { root, bin };
  } catch {
    throw new AstraRuntimeError();
  }
}
