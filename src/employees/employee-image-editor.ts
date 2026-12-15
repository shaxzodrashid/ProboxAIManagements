import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { randomUUID, createHash } from "node:crypto";
import { readOutput } from "../library/library-workspace";
import { mediaFile } from "./employee-tools";
import type { RunnerEvent } from "../sessions/proboxai-runner.service";
const sharp: typeof import("sharp").default = require("sharp");

// Only the server-bound revision of the employee's own prior PNG is eligible
// for visual comparison. Recheck the immutable byte digest after staging.
export async function imageReference(
  inputs: string,
  reference: { path: string; sha256: string; workId: string },
) {
  const parts = reference.path.split("/");
  if (
    parts.length !== 3 ||
    parts[0] !== "inputs" ||
    !/^[0-9a-f-]{36}$/.test(parts[1]!) ||
    !/^[0-9a-f-]{36}$/.test(reference.workId) ||
    parts[2] !== mediaFile("image-editor", reference.workId)
  )
    throw new Error("IMAGE_REFERENCE_INVALID");
  const bytes = await readOutput(inputs, parts.slice(1).join("/"));
  if (createHash("sha256").update(bytes).digest("hex") !== reference.sha256)
    throw new Error("IMAGE_REFERENCE_CHANGED");
  const source = sharp(bytes, { failOn: "error" });
  const info = await source.metadata();
  if (info.format !== "png" || !info.width || !info.height)
    throw new Error("IMAGE_REFERENCE_INVALID");
  const preview = await source
    .resize({
      width: 1200,
      height: 1200,
      fit: "inside",
      withoutEnlargement: true,
    })
    .png()
    .toBuffer();
  return {
    width: info.width,
    height: info.height,
    preview: preview.toString("base64"),
  };
}

type Data = Record<string, unknown>;
const object = (value: unknown): Data =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Data)
    : {};
export type ImageCall = { id: string; name: string; input: Data };
export type ImageTool = {
  name: string;
  description: string;
  input_schema: Data;
};
export type ImageEvent = (event: RunnerEvent) => Promise<void>;

// Calls are serialized because mutations depend on the last committed revision.
// Only this managed stdio transport is supported. No callback to a worker URL.
export class ImageEditorRpc {
  private next = 0;
  private pending?: {
    id: number;
    resolve: (data: Data) => void;
    reject: () => void;
  };
  private ended = false;
  constructor(
    private child: ChildProcessWithoutNullStreams,
    private signal: AbortSignal,
  ) {
    const fail = () => {
      this.ended = true;
      this.pending?.reject();
    };
    child.stderr.resume();
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdout.on("error", fail);
    const reader = createInterface({
      input: child.stdout,
      crlfDelay: Infinity,
    });
    reader.on("close", fail);
    reader.on("line", (line) => {
      try {
        const r = JSON.parse(line);
        if (r.method && r.id == null) return;
        if (
          r.jsonrpc !== "2.0" ||
          !this.pending ||
          r.id !== this.pending.id ||
          r.method ||
          r.error ||
          !r.result
        )
          return fail();
        this.pending.resolve(r.result);
      } catch {
        fail();
      }
    });
    signal.addEventListener("abort", fail, { once: true });
  }
  async request(method: string, params: Data) {
    this.signal.throwIfAborted();
    if (this.pending || this.ended) throw new Error("IMAGE_EDITOR_CLOSED");
    const id = ++this.next;
    return new Promise<Data>((ok, fail) => {
      const done = () => {
        clearTimeout(timer);
        this.pending = undefined;
      };
      const timer = setTimeout(() => this.pending?.reject(), 135000);
      this.pending = {
        id,
        resolve: (data) => {
          done();
          ok(data);
        },
        reject: () => {
          done();
          fail(new Error("IMAGE_EDITOR_RPC_FAILED"));
        },
      };
      this.child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    });
  }
  async initialize() {
    await this.request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "proboxai-employee", version: "1" },
    });
    this.child.stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    );
    const names = new Map<string, Data>();
    const visited = new Set<string>();
    let cursor: string | undefined;
    do {
      const listing = await this.request(
        "tools/list",
        cursor ? { cursor } : {},
      );
      if (!Array.isArray(listing.tools))
        throw new Error("IMAGE_EDITOR_TOOLS_UNAVAILABLE");
      for (const t of listing.tools) {
        if (typeof t.name !== "string" || names.has(t.name))
          throw new Error("IMAGE_EDITOR_TOOLS_UNAVAILABLE");
        names.set(t.name, t);
      }
      cursor =
        typeof listing.nextCursor === "string" ? listing.nextCursor : undefined;
      if (cursor && visited.has(cursor))
        throw new Error("Invalid editor catalog");
      if (cursor) visited.add(cursor);
    } while (cursor);
    return names;
  }
  async call(name: string, args: Data) {
    const result = await this.request("tools/call", { name, arguments: args });
    if (result.isError)
      return {
        ok: false,
        error: {
          code: "INVALID_TOOL_ARGUMENTS",
          message: "Check fields against the tool schema.",
        },
      };
    const content = Array.isArray(result.content) ? result.content[0] : null;
    return object(
      result.structuredContent ?? JSON.parse(content?.text ?? "null"),
    );
  }
}

const exposed = new Set([
  "project_create",
  "project_inspect",
  "project_update",
  "project_validate",
  "asset_import",
  "layer_add",
  "layer_edit",
  "layer_remove",
  "layer_duplicate",
  "text_layer_create",
  "vector_layer_create",
  "transform_position",
  "transform_resize",
  "font_search",
  "poster_safe_zone_check",
  "image_render_preview",
  "export_png",
]);
const controlled = new Set([
  "root",
  "workspace_id",
  "project_path",
  "expected_revision",
  "output_path",
  "overwrite",
  "metadata_policy",
]);

export class ImageWorkspace {
  private readonly allowed = new Set<string>();
  private workspaceId = "";
  private revision?: number;
  private previewed?: number;
  private inspected?: number;
  private layers = 0;
  exported = false;
  constructor(
    private rpc: ImageEditorRpc,
    private readonly context: {
      cwd: string;
      root: string;
      workId: string;
      pinnedPaths: string[];
      disabled: string[];
      imageEditorFonts?: boolean;
      authorize: () => Promise<boolean>;
      emit: ImageEvent;
    },
  ) {}
  private async run(name: string, args: Data) {
    if (!this.allowed.has(name) || !(await this.context.authorize()))
      throw new Error("IMAGE_EDITOR_ACCESS_CHANGED");
    const response = await this.rpc.call(name, args);
    const item = {
      id: randomUUID(),
      type: "mcp_tool_call",
      server: "image-editor",
      tool: name,
      status: response.ok === true ? "completed" : "failed",
    };
    await this.context.emit({
      type: "item.completed",
      payload: { item },
      rawLine: "",
    });
    return response;
  }
  async prepare() {
    const tools: ImageTool[] = [];
    for (const [name, t] of await this.rpc.initialize()) {
      if (this.context.disabled.includes(name)) continue;
      if (name === "workspace_register") {
        this.allowed.add(name);
        continue;
      }
      if (
        !exposed.has(name) ||
        (name === "asset_import" && !this.context.pinnedPaths.length)
      )
        continue;
      const schema = object(t.inputSchema);
      const properties = { ...object(schema.properties) };
      for (const key of controlled) delete properties[key];
      if (name === "asset_import")
        properties.source_path = {
          type: "string",
          enum: this.context.pinnedPaths,
        };
      const required = Array.isArray(schema.required)
        ? schema.required.filter((k) => !controlled.has(k))
        : [];
      this.allowed.add(name);
      tools.push({
        name,
        description:
          name === "export_png"
            ? "Save the reviewed preview at the assigned PNG destination. Use this as the final action."
            : String(t.description ?? name),
        input_schema: { ...schema, properties, required },
      });
    }
    for (const name of [
      "workspace_register",
      "project_create",
      "project_validate",
      "image_render_preview",
      "export_png",
    ])
      if (!this.allowed.has(name))
        throw new Error("IMAGE_EDITOR_TOOLS_UNAVAILABLE");
    const registration = await this.run("workspace_register", {
      root: this.context.root,
    });
    const id = object(registration.outputs).workspace_id;
    if (registration.ok !== true || typeof id !== "string" || !id)
      throw new Error("IMAGE_EDITOR_REGISTRATION_FAILED");
    this.workspaceId = id;
    return tools;
  }
  // Only a subsequent model response can have inspected a preview.
  acknowledgePreview() {
    this.inspected = this.previewed;
  }
  invalidatePreview() {
    this.previewed = undefined;
    this.inspected = undefined;
  }
  async perform(call: ImageCall) {
    const reject = (detail: string) => ({
      type: "tool_result",
      tool_use_id: call.id,
      is_error: true,
      content: detail,
    });
    const { name, input } = call;
    if (this.exported || !exposed.has(name) || !this.allowed.has(name))
      return reject("Tool is unavailable.");
    if (
      name === "asset_import" &&
      !this.context.pinnedPaths.includes(String(input.source_path))
    )
      return reject("Choose an assigned input file.");
    if (name === "project_create" && this.revision !== undefined)
      return reject("Edit the existing project.");
    if (
      this.revision === undefined &&
      !["project_create", "font_search"].includes(name)
    )
      return reject("Create the project first.");
    const args: Data = Object.fromEntries(
      Object.entries(input).filter(([k]) => !controlled.has(k)),
    );
    const project = {
      workspace_id: this.workspaceId,
      project_path: "design.image-work",
    };
    if (name === "font_search") {
      if (!this.context.imageEditorFonts) args.options = { source: "local" };
    } else {
      Object.assign(args, project);
      if (
        ![
          "project_create",
          "project_validate",
          "project_inspect",
          "image_render_preview",
          "poster_safe_zone_check",
        ].includes(name)
      )
        args.expected_revision = this.revision;
    }
    if (name === "image_render_preview") args.max_dimension = 1200;
    if (name === "export_png") {
      if (!this.layers || this.inspected !== this.revision)
        return reject(
          "Render and inspect a preview of the current layers before export.",
        );
      const check = await this.run("project_validate", project);
      if (check.ok !== true || check.revision !== this.revision)
        throw new Error("IMAGE_EDITOR_VALIDATION_FAILED");
      args.output_path = mediaFile("image-editor", this.context.workId);
      args.overwrite = false;
    }
    const result = await this.run(name, args);
    if (result.ok !== true)
      return reject(JSON.stringify(object(result.error)).slice(0, 1800));
    if (name !== "font_search") {
      if (
        typeof result.revision !== "number" ||
        !Number.isSafeInteger(result.revision)
      )
        throw new Error("IMAGE_EDITOR_REVISION_MISSING");
      this.revision = result.revision;
    }
    const outputs = object(result.outputs);
    if (
      [
        "layer_add",
        "text_layer_create",
        "vector_layer_create",
        "layer_duplicate",
      ].includes(name)
    )
      this.layers++;
    if (name === "layer_remove") this.layers = Math.max(0, this.layers - 1);
    if (name === "image_render_preview") {
      const path = outputs.path;
      if (typeof path !== "string" || !path.startsWith("design.image-work/"))
        throw new Error("IMAGE_EDITOR_PREVIEW_MISSING");
      const image = await readOutput(this.context.cwd, path);
      if (createHash("sha256").update(image).digest("hex") !== outputs.sha256)
        throw new Error("IMAGE_EDITOR_PREVIEW_CHANGED");
      const bytes = await sharp(image, { failOn: "error" })
        .resize({
          width: 1200,
          height: 1200,
          fit: "inside",
          withoutEnlargement: true,
        })
        .png()
        .toBuffer();
      this.previewed = this.revision;
      return {
        type: "tool_result",
        tool_use_id: call.id,
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: "image/png",
              data: bytes.toString("base64"),
            },
          },
        ],
      };
    }
    if (name === "export_png") this.exported = true;
    const summary = outputs.layer
      ? { layer: outputs.layer }
      : name === "project_create"
        ? { created: true }
        : outputs;
    return {
      type: "tool_result",
      tool_use_id: call.id,
      content: JSON.stringify({
        ok: true,
        revision: this.revision,
        outputs: summary,
        warnings: result.warnings,
      }).slice(0, 12000),
    };
  }
}
