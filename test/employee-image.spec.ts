import { PluginWorker } from "../src/plugins/plugin-worker";
import {
  ImageWorkspace,
  type ImageEditorRpc,
} from "../src/employees/employee-image-editor";
import {
  composeImage,
  runImageSession,
} from "../src/employees/employee-image-session";
import {
  imageExecutor,
  imageWorkerPin,
  assignmentExecutor,
} from "../src/employees/employee-session-policy";
import type { Tx } from "../src/employees/employee-access";
import type { ProjectEmployee } from "@prisma/client";
import type { RunnerOptions } from "../src/sessions/proboxai-runner.service";

const original = process.env;
const pin = "sha256:" + "a".repeat(64);
const rootless = "unix:///run/user/1111/docker.sock";
const entrypoint = "/opt/image-editor/.venv/bin/image-editor-mcp";
const actor = { projectId: "project", userId: "user" };
const model = {
  key: "anthropic:claude-sonnet-5-5",
  providerId: "anthropic" as const,
  model: "claude-sonnet-5-5",
  displayName: "Sonnet",
  maxTokens: 16000,
};
beforeEach(() => {
  process.env = {
    PATH: original.PATH,
    HOME: original.HOME,
    PROBOXAI_EMPLOYEE_IMAGE_WORKER: pin,
    PROBOXAI_PLUGIN_IMAGE: pin,
    PROBOXAI_PLUGIN_DOCKER_HOST: rootless,
    ANTHROPIC_API_KEY: "fixture-secret",
    DATABASE_URL: "fixture-db",
  };
});
afterEach(() => {
  process.env = original;
  jest.restoreAllMocks();
});

it("uses a local pinned worker only for the authorized Claude image path", async () => {
  expect(imageExecutor(model)).toMatchObject({
    providerId: "anthropic",
    image: pin,
    network: "none",
  });
  expect(imageExecutor({ ...model, providerId: "deepmind" })).toBeNull();
  expect(
    await assignmentExecutor({} as Tx, {} as ProjectEmployee, "video"),
  ).toBeNull();
  expect(await assignmentExecutor({} as Tx, {} as ProjectEmployee)).toBeNull();
  process.env.PROBOXAI_PLUGIN_DOCKER_HOST = "tcp://other.invalid";
  expect(imageWorkerPin()).toBeNull();
  process.env.PROBOXAI_PLUGIN_DOCKER_HOST = rootless;
  process.env.PROBOXAI_EMPLOYEE_IMAGE_WORKER = "latest";
  expect(imageWorkerPin()).toBeNull();
  process.env.PROBOXAI_EMPLOYEE_IMAGE_WORKER = "sha256:" + "b".repeat(64);
  expect(imageWorkerPin()).toBeNull();
});
it("does not forward any service credentials or connector volumes on rootless cgroup v1", () => {
  const worker = new PluginWorker();
  const args = ["--managed-workspace", "/workspace"];
  const options = {
    employee: { image: pin, network: "none" },
    entrypoint,
    cwd: process.cwd(),
    writable: true,
    imageEditorWorkspace: true,
  };
  const command = worker.command(actor, args, options);
  expect(command.env.DOCKER_HOST).toBe(rootless);
  expect(JSON.stringify(command)).not.toMatch(
    /fixture-secret|fixture-db|ANTHROPIC_API_KEY|type=volume|--memory|--cpus|--pids-limit/,
  );
  expect(command.args[command.args.indexOf("--network") + 1]).toBe("none");
  expect(command.args).toEqual(
    expect.arrayContaining([
      pin,
      entrypoint,
      "--pull=never",
      "--read-only",
      "--cap-drop=ALL",
      "--tmpfs",
    ]),
  );
  expect(() =>
    worker.command(actor, args, {
      ...options,
      env: { ANTHROPIC_API_KEY: "x" },
    }),
  ).toThrow();
  expect(() =>
    worker.command(actor, args, { ...options, entrypoint: "codex" }),
  ).toThrow();
});
function fixture(disabled: string[] = []) {
  const available = [
    "workspace_register",
    "project_create",
    "project_validate",
    "image_render_preview",
    "export_png",
    "text_layer_create",
    "asset_import",
    "image_search",
    "ai_generate_image",
    "font_search",
  ];
  const catalog = new Map(
    available.map((n) => [
      n,
      {
        inputSchema: {
          type: "object",
          properties: {
            workspace_id: { type: "string" },
            project_path: { type: "string" },
            output_path: { type: "string" },
          },
          required: ["workspace_id", "project_path"],
        },
      },
    ]),
  );
  const rpc = {
    initialize: async () => catalog,
    call: jest.fn(async (_name: string, _input: object) => ({
      ok: true,
      revision: 0,
      outputs: { workspace_id: "private" },
    })),
  };
  const authorize = jest.fn(async () => true);
  const editor = new ImageWorkspace(rpc as unknown as ImageEditorRpc, {
    cwd: process.cwd(),
    root: "/workspace",
    workId: "test",
    pinnedPaths: ["inputs/one/test.png"],
    disabled,
    authorize,
    emit: async () => {},
  });
  return { editor, rpc, authorize };
}
it("requires a preview, pins inputs and rejects disabled or untrusted tools and parameters", async () => {
  const { editor, rpc, authorize } = fixture(["font_search"]);
  const tools = await editor.prepare();
  expect(tools.map((t) => t.name)).not.toEqual(
    expect.arrayContaining(["font_search"]),
  );
  expect(
    tools.find((t) => t.name === "asset_import")?.input_schema.properties,
  ).toEqual({ source_path: { type: "string", enum: ["inputs/one/test.png"] } });
  const call = (name: string, input: Record<string, unknown> = {}) =>
    editor.perform({ name, id: "x", input });
  await call("project_create", {
    workspace_id: "spoofed",
    project_path: "../escape",
    expected_revision: 111,
  });
  expect(rpc.call.mock.calls[1]).toEqual([
    "project_create",
    { workspace_id: "private", project_path: "design.image-work" },
  ]);
  for (const name of [
    "image_search",
    "ai_generate_image",
    "workspace_register",
    "font_search",
    "export_png",
    "asset_import",
    "shell",
  ])
    await expect(
      call(name, { source_path: "../not-assigned" }),
    ).resolves.toMatchObject({ is_error: true });
  expect(rpc.call).toHaveBeenCalledTimes(2);
  authorize.mockResolvedValue(false);
  await expect(call("text_layer_create")).rejects.toThrow("ACCESS_CHANGED");
  expect(rpc.call).toHaveBeenCalledTimes(2);
});
it("keeps tool denial and provider refusals terminal without leaking provider details", async () => {
  const network = jest.spyOn(global, "fetch").mockResolvedValue(
    Response.json({
      stop_reason: "refusal",
      content: [{ text: "not-for-logs" }],
    }),
  );
  const submit = (editor: ImageWorkspace) =>
    composeImage(
      editor,
      model.model,
      "fixture",
      { workId: "job", pinnedPaths: [], beforeRequest: async () => true },
      new AbortController().signal,
      async () => {},
    );
  await expect(submit(fixture(["export_png"]).editor)).rejects.toThrow(
    "TOOLS_UNAVAILABLE",
  );
  expect(network).not.toHaveBeenCalled();
  await expect(submit(fixture().editor)).rejects.toThrow(
    "IMAGE_MODEL_DID_NOT_CALL_TOOL",
  );
  expect(network).toHaveBeenCalledTimes(1);
  expect(network.mock.calls[0]![0]).toBe(
    "https://api.anthropic.com/v1/messages",
  );
  expect(network.mock.calls[0]![1]?.body).not.toContain("fixture-secret");
});
it("never launches an image job with a personal plugin profile, a different tool or an unrestricted sandbox", async () => {
  const opts = {
    providerId: "anthropic",
    model: model.model,
    employeeExecution: true,
    employeeImage: {},
    employeeTool: { tool: "image-editor" },
    beforeSpawn: async () => true,
    sessionId: "test",
    turnId: "test",
    sandbox: "workspace-write",
    permissionMode: "ask-for-approval",
  };
  for (const invalid of [
    { pluginActor: actor },
    { employeeTool: { tool: "video" } },
    { sandbox: "danger-full-access" },
    { providerId: "openai" },
    { threadId: "other" },
  ]) {
    await expect(
      runImageSession(
        new PluginWorker(),
        { ...opts, ...invalid } as unknown as RunnerOptions,
        "inputs",
        new AbortController().signal,
        async () => {},
        () => {},
      ),
    ).rejects.toThrow("Invalid isolated");
  }
});
