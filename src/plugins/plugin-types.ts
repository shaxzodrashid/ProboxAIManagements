import {
  BadRequestException,
  ServiceUnavailableException,
} from "@nestjs/common";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";

export type PluginActor = { projectId: string; userId: string };
export const imageEditorServer = "image-editor";
export const imageEditorSelector = "image-editor@image-editor-local";
export const contextServer = "proboxai";
export const contextSelector = "proboxai@proboxai-local";
export type ConnectionKind =
  | "oauth"
  | "mixed"
  | "none"
  | "bearer"
  | "basic"
  | "custom_header"
  | "environment"
  | "hosted"
  | "discover"
  | "unsupported";
export interface Dependency {
  name: string;
  kind: ConnectionKind;
  url?: string;
  header?: string;
  variables?: string[];
  installUrl?: string;
  direct?: boolean;
  clientId?: string;
  registration?: "dcr" | "cimd";
  scopes?: string[];
  resource?: string;
}
export interface Inventory {
  digest: string;
  manifestVersion?: string;
  description: string | null;
  skills: object[];
  hooks: object[];
  apps: object[];
  appTemplates: object[];
  scheduledTasks: object[];
  onboardingSkill: object | null;
  dependencies: Dependency[];
}
export interface ToolPolicy {
  server: string;
  tool?: string;
  mode: "prompt" | "approve" | "deny";
}
export interface Install {
  id: string;
  selector: string;
  version: string;
  inventory: Inventory;
  approvals: ToolPolicy[];
}
export type RuntimeSettings = { config: string[]; env: Record<string, string> };
export const selectorPattern =
  /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}@[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
export const variablePattern = /^[A-Z][A-Z0-9_]{0,100}$/;
export function profileId(actor: PluginActor) {
  return createHash("sha256")
    .update(JSON.stringify([actor.projectId, actor.userId]))
    .digest("hex");
}
export function pluginProfileMismatch(
  binding: string | null | undefined,
  projectId: string | null,
  userId: string,
) {
  return (
    !!binding && (!projectId || binding !== profileId({ projectId, userId }))
  );
}
function encryptionKey() {
  const value = process.env.PROBOXAI_PLUGIN_CREDENTIAL_KEY ?? "";
  if (!/^[A-Za-z0-9_-]{43}$/.test(value))
    throw new ServiceUnavailableException(
      "Plugin credential storage is not configured",
    );
  const key = Buffer.from(value, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== value)
    throw new ServiceUnavailableException("Invalid plugin credential key");
  return key;
}
export function seal(
  actor: PluginActor,
  installId: string,
  dependency: string,
  values: Record<string, string>,
) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(
    Buffer.from(
      JSON.stringify([actor.projectId, actor.userId, installId, dependency]),
    ),
  );
  const body = Buffer.concat([
    cipher.update(JSON.stringify(values), "utf8"),
    cipher.final(),
  ]);
  return [iv, cipher.getAuthTag(), body]
    .map((v) => v.toString("base64url"))
    .join(".");
}
export function unseal(
  actor: PluginActor,
  installId: string,
  dep: string,
  sealed: string,
): Record<string, string> {
  const [iv, tag, body] = sealed
    .split(".")
    .map((s) => Buffer.from(s, "base64url"));
  if (!iv || !tag || !body) throw new Error("Invalid plugin grant");
  const cipher = createDecipheriv("aes-256-gcm", encryptionKey(), iv);
  cipher.setAAD(
    Buffer.from(
      JSON.stringify([actor.projectId, actor.userId, installId, dep]),
    ),
  );
  cipher.setAuthTag(tag);
  return JSON.parse(
    Buffer.concat([cipher.update(body), cipher.final()]).toString("utf8"),
  );
}
export function credentialValues(
  dep: Dependency,
  input: Record<string, unknown>,
): Record<string, string> {
  const fields =
    dep.kind === "basic"
      ? ["username", "password"]
      : dep.kind === "environment"
        ? dep.variables
        : ["bearer", "custom_header"].includes(dep.kind)
          ? ["value"]
          : undefined;
  if (
    !fields?.length ||
    !input ||
    Array.isArray(input) ||
    Object.keys(input).length !== fields.length
  )
    throw new BadRequestException(
      "Supply the fields declared by this connection",
    );
  const result: Record<string, string> = Object.create(null);
  for (const field of fields) {
    const val = input[field];
    if (
      typeof val !== "string" ||
      !val.length ||
      val.length > 8192 ||
      Array.from(val).some(
        (c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127,
      ) ||
      (field === "username" && val.includes(":"))
    )
      throw new BadRequestException("Invalid credential field");
    result[field] = val;
  }
  return result;
}
