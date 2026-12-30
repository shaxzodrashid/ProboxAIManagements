import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { ServiceUnavailableException } from "@nestjs/common";
import { operationError } from "../openapi/operation-errors";

export const workerUnavailable = () =>
  operationError(
    503,
    "PLUGIN_WORKER_UNAVAILABLE",
    "Codex plugin worker unavailable",
    "runPluginWorker",
  );

// Construct only at the process boundary. A transcript, model message or
// generic runner failure is never proof that a container did not start.
export class WorkerStartupError extends ServiceUnavailableException {
  constructor(
    readonly code: "MEDIA_WORKER_PROCESS_LIMIT" | "MEDIA_WORKER_START_FAILED",
  ) {
    // Plugin management keeps its existing HTTP contract. Only the managed
    // runner consumes the more specific process diagnosis.
    super(workerUnavailable().getResponse());
  }
}

export function spawnFailure(error: unknown) {
  const cause = error as NodeJS.ErrnoException | undefined;
  if (cause?.code === "EAGAIN" && cause.syscall?.startsWith("spawn"))
    return new WorkerStartupError("MEDIA_WORKER_PROCESS_LIMIT");
}

// A nonzero exit alone is ambiguous. Require Docker's launcher exit, the
// daemon's create-task diagnostic and silence on the worker protocol.
export function dockerStartupFailure(
  code: unknown,
  stderr: unknown,
  stdout: unknown,
) {
  if (code !== 125 || typeof stderr !== "string" || stdout !== "") return;
  const prefix = stderr.slice(0, 8192).trimStart();
  if (
    !/^docker: Error response from daemon: failed to create (?:shim )?task\b/i.test(
      prefix,
    )
  )
    return;
  const exhausted =
    /\b(?:fork\/exec|fork|clone)\b[^\r\n]*resource temporarily unavailable|\bpids (?:limit reached|controller rejected fork)\b/i.test(
      prefix,
    );
  return new WorkerStartupError(
    exhausted ? "MEDIA_WORKER_PROCESS_LIMIT" : "MEDIA_WORKER_START_FAILED",
  );
}

// Never persist stderr, even for an unrecognized error.
export function observeWorkerStartup(child: ChildProcessWithoutNullStreams) {
  let prefix = "";
  let responded = false;
  const collect = (chunk: Buffer) => {
    if (prefix.length < 8192)
      prefix += chunk.subarray(0, 8192 - prefix.length).toString("utf8");
  };
  child.stderr.on("data", collect);
  child.stdout.once("data", () => {
    responded = true;
    prefix = "";
    child.stderr.off("data", collect);
  });
  const closed = new Promise<WorkerStartupError | undefined>((resolve) => {
    child.once("error", (error) => {
      if (!child.pid) resolve(spawnFailure(error));
    });
    child.once("close", (code) => {
      resolve(responded ? undefined : dockerStartupFailure(code, prefix, ""));
    });
  });
  // A broken stdin or stdout EOF can reject before stderr and the close
  // event arrive. A timeout never grants permission to replay the turn.
  return async () => {
    if (responded) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        closed,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 1000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
}
