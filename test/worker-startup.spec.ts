import { spawn } from "node:child_process";
import { PluginWorker } from "../src/plugins/plugin-worker";
import {
  observeWorkerStartup,
  spawnFailure,
  WorkerStartupError,
} from "../src/plugins/worker-startup";
import { prepareEditorWorkspace } from "../src/plugins/worker-workspace";

const daemon =
  "docker: Error response from daemon: failed to create task for container: failed to create shim task: OCI runtime create failed: runc create failed: unable to start container process: ";
const limit = "fork/exec /private/path: resource temporarily unavailable";
const attached = (stderr: string, stdout = "", exit = 125) =>
  spawn(
    process.execPath,
    [
      "-e",
      "process.stdout.write(process.argv[1]); process.stderr.write(process.argv[2]); process.exitCode = Number(process.argv[3])",
      stdout,
      stderr,
      String(exit),
    ],
    { stdio: "pipe" },
  );

it("keeps only a fixed startup diagnostic from the launcher", async () => {
  const failure = await observeWorkerStartup(attached(daemon + limit))();
  expect(failure).toBeInstanceOf(WorkerStartupError);
  expect(failure?.code).toBe("MEDIA_WORKER_PROCESS_LIMIT");
  expect(failure?.getResponse()).toMatchObject({
    statusCode: 503,
    code: "PLUGIN_WORKER_UNAVAILABLE",
  });
  expect(JSON.stringify(failure)).not.toContain("private");
  expect(
    (await observeWorkerStartup(attached(daemon + "other runtime error"))())
      ?.code,
  ).toBe("MEDIA_WORKER_START_FAILED");
  expect(spawnFailure({ code: "EAGAIN", syscall: "spawn docker" })?.code).toBe(
    "MEDIA_WORKER_PROCESS_LIMIT",
  );
  expect(spawnFailure({ code: "EAGAIN", syscall: "read" })).toBeUndefined();
});

it.each([
  [limit, "", 125],
  [daemon + limit, "", 1],
  [daemon + limit, "", 0],
  [daemon + limit, '{"id":1}', 125],
  ["x".repeat(8192) + daemon + limit, "", 125],
] as const)(
  "requires a real launcher failure and no worker protocol output %#",
  async (stderr, stdout, exit) => {
    expect(
      await observeWorkerStartup(attached(stderr, stdout, exit))(),
    ).toBeUndefined();
  },
);

it("preserves the first stdout chunk from a successful worker", async () => {
  const worker = new PluginWorker();
  jest
    .spyOn(worker, "launch")
    .mockImplementation(() => attached("diagnostic", '{"ready":true}', 0));
  await expect(
    worker.json({ projectId: "p", userId: "u" }, ["list"]),
  ).resolves.toEqual({ ready: true });
});

it("keeps process exhaustion distinct from workspace permissions during probes", async () => {
  const worker = new PluginWorker();
  jest
    .spyOn(worker, "launch")
    .mockImplementation(() => attached(daemon + limit));
  await expect(
    prepareEditorWorkspace(
      worker,
      { projectId: "p", userId: "u" },
      "/workspace",
      true,
      "/workspace",
    ),
  ).rejects.toMatchObject({ code: "MEDIA_WORKER_PROCESS_LIMIT" });
});
