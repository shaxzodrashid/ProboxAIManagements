import { existsSync, realpathSync } from "node:fs";
import { resolve } from "node:path";

// app2 selects a verified package alongside each immutable API release. The
// release symlink switch (including rollback) also selects the CLI for new runs.
export function sessionCodexBundle(): string | undefined {
  const link = resolve(__dirname, "../../.codex-runtime");
  return existsSync(link) ? realpathSync(link) : undefined;
}

export class AstraRuntimeError extends Error {
  constructor() {
    super("Astra requires the multi-provider Codex CLI 0.179.0 or later");
  }
}
