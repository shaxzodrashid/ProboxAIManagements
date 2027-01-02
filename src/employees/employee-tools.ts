import { ForbiddenException } from "@nestjs/common";
import { createHash } from "node:crypto";
import { imageEditorSelector, type Install } from "../plugins/plugin-types";
import { videoSelector } from "../plugins/video-broker";
import { dependencyPolicy, inlineTable } from "../plugins/plugin-settings";
import type { Tx } from "./employee-access";

const selectors = { "image-editor": imageEditorSelector, video: videoSelector };
export type MediaTool = keyof typeof selectors;
export type Delegation = {
  tool: MediaTool;
  install: Install;
  actor: { userId: string; projectId: string };
  disabled: string[];
};

// Resolve from server-owned installations, never from a planner-supplied
// command, environment, selector, URL or interactive profile.
export async function employeeTools(tx: Tx, projectId: string, userId: string) {
  const rows = await tx.projectPlugin.findMany({
    where: { projectId, selector: { in: Object.values(selectors) } },
    select: {
      id: true,
      version: true,
      selector: true,
      inventory: true,
      approvals: true,
    },
  });
  const tools: Delegation[] = [];
  for (const row of rows) {
    const install = row as unknown as Install;
    const tool =
      row.selector === imageEditorSelector ? "image-editor" : "video";
    const deps = install.inventory?.dependencies;
    if (
      !Array.isArray(deps) ||
      deps.length !== 1 ||
      !Array.isArray(install.approvals)
    )
      continue;
    const dep = deps[0];
    if (
      !dep ||
      dep.kind !== "none" ||
      dep.name !== tool ||
      dep.url ||
      dep.direct
    )
      continue;
    const policy = dependencyPolicy([install], install, dep);
    if (policy.default.mode !== "approve") continue;
    const disabled = policy.tools
      .filter((t) => t.mode !== "approve")
      .map((t) => t.tool);
    if (
      tool === "image-editor" &&
      (disabled.includes("workspace_register") ||
        (process.env.PROBOXAI_EMPLOYEE_IMAGE_WORKER &&
          [
            "project_create",
            "project_validate",
            "image_render_preview",
            "export_png",
          ].some((name) => disabled.includes(name))))
    )
      continue;
    tools.push({ tool, install, actor: { projectId, userId }, disabled });
  }
  return tools;
}

export async function delegatedTool(
  tx: Tx,
  projectId: string,
  userId: string,
  name?: MediaTool,
) {
  if (!name) return undefined;
  const tool = (await employeeTools(tx, projectId, userId)).find(
    (t) => t.tool === name,
  );
  if (!tool) throw new ForbiddenException("Project media tool unavailable");
  return tool;
}

export function assignmentDigest(
  target: unknown,
  instruction: string,
  tool?: Delegation,
  taskDigest?: string,
  deletionVersions?: readonly string[],
) {
  const parts = tool
    ? [
        target,
        instruction,
        tool.install.id,
        tool.install.version,
        tool.install.inventory.digest,
        tool.install.approvals,
        taskDigest ?? null,
      ]
    : taskDigest
      ? [target, instruction, taskDigest]
      : [target, instruction];
  return createHash("sha256")
    .update(
      JSON.stringify(
        deletionVersions?.length ? [...parts, { deletionVersions }] : parts,
      ),
    )
    .digest("hex");
}

export function mediaFile(tool: MediaTool, workId: string) {
  return "deliverable-" + workId + (tool === "image-editor" ? ".png" : ".mp4");
}

export function employeeToolConfig(tool: Delegation) {
  const image = tool.tool === "image-editor";
  const server = {
    enabled: true,
    command: image
      ? "/opt/image-editor/.venv/bin/image-editor-mcp"
      : "/opt/video/.venv/bin/video-mcp",
    args: image
      ? ["--managed-workspace", "/workspace"]
      : ["--broker-socket", "/run/video/broker.sock"],
    default_tools_approval_mode: "approve",
    disabled_tools: tool.disabled,
  };
  return [
    "features.apps=false",
    "features.plugins=false",
    "mcp_servers=" + inlineTable({ [tool.tool]: server }),
    "mcp_servers." + tool.tool + ".tool_timeout_sec=" + (image ? 130 : 180),
  ];
}
