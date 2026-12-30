import { ConflictException } from "@nestjs/common";
import {
  Install,
  Dependency,
  PluginActor,
  ToolPolicy,
  unseal,
  RuntimeSettings,
  imageEditorSelector,
  imageEditorServer,
  contextSelector,
  contextServer,
} from "./plugin-types";
import { secretVariable } from "./plugin-packages";
type Table = { [key: string]: string | boolean | string[] | Table };
const table = (): Table => Object.create(null);
export type Grant = { pluginId: string; dependency: string; sealed: string };
// The Codex -c parser splits the left side on literal dots. Dynamic names must
// be TOML string keys inside an inline table on the right, including names with dots.
export function inlineTable(value: Table): string {
  return (
    "{" +
    Object.entries(value)
      .map(
        ([key, v]) =>
          JSON.stringify(key) +
          "=" +
          (typeof v === "object" && !Array.isArray(v)
            ? inlineTable(v)
            : JSON.stringify(v)),
      )
      .join(",") +
    "}"
  );
}
function toolSettings(
  policy: ReturnType<typeof dependencyPolicy>,
  hosted: boolean,
): Table {
  const mode = policy.default.mode;
  if (mode === "deny") return { enabled: false };
  const settings: Table = { default_tools_approval_mode: mode };
  const tools = table(),
    denied: string[] = [];
  for (const p of policy.tools) {
    if (p.mode === "deny" && !hosted) denied.push(p.tool);
    else
      tools[p.tool] =
        p.mode === "deny" ? { enabled: false } : { approval_mode: p.mode };
  }
  if (Object.keys(tools).length) settings.tools = tools;
  if (denied.length) settings.disabled_tools = denied;
  return settings;
}
// Several packages can depend on the same upstream connector. Apply the most
// restrictive project rule covering each tool of that shared connector.
export function dependencyPolicy(
  installs: Install[],
  owner: Install,
  dependency: Dependency,
) {
  const contributors =
    dependency.kind === "hosted"
      ? installs.filter((p) =>
          p.inventory.dependencies.some(
            (d) => d.kind === "hosted" && d.name === dependency.name,
          ),
        )
      : [owner];
  const toolNames = new Set<string>();
  const policies = contributors.map((p) => {
    const defaultMode: ToolPolicy["mode"] =
      ((p.selector === imageEditorSelector &&
        dependency.name === imageEditorServer) ||
        (p.selector === "video@video-local" && dependency.name === "video") ||
        (p.selector === contextSelector &&
          dependency.name === contextServer)) &&
      dependency.kind === "none" &&
      !dependency.url
        ? "approve"
        : "prompt";
    let base: ToolPolicy | undefined;
    const overrides = new Map<string, ToolPolicy>();
    for (const rule of p.approvals) {
      if (rule.server !== dependency.name) continue;
      if (rule.tool) {
        toolNames.add(rule.tool);
        overrides.set(rule.tool, rule);
      } else base = rule;
    }
    return { selector: p.selector, base, overrides, defaultMode };
  });
  const resolve = (tool?: string) => {
    const sources = policies.map(
      ({ selector, base, overrides, defaultMode }) => {
        const rule =
          base?.mode === "deny" || !tool ? base : (overrides.get(tool) ?? base);
        return {
          selector,
          scope: rule?.tool ? "tool" : rule ? "server" : "default",
          mode: rule?.mode ?? defaultMode,
        };
      },
    );
    const mode: ToolPolicy["mode"] = sources.some((s) => s.mode === "deny")
      ? "deny"
      : sources.some((s) => s.mode === "prompt")
        ? "prompt"
        : "approve";
    return { mode, sources: sources.filter((s) => s.mode === mode) };
  };
  return {
    default: resolve(),
    tools: Array.from(toolNames, (tool) => ({ tool, ...resolve(tool) })),
  };
}

// The font service receives no project data. Only make its socket available
// to a trusted, active Image Editor installation with font lookup allowed.
export function managedGoogleFonts(install?: Install) {
  if (
    process.env.PROBOXAI_IMAGE_EDITOR_GOOGLE_FONTS !== "true" ||
    install?.selector !== imageEditorSelector
  )
    return false;
  const dep = install.inventory.dependencies.find(
    (d) =>
      d.name === imageEditorServer && d.kind === "none" && !d.url && !d.direct,
  );
  if (!dep) return false;
  const policy = dependencyPolicy([install], install, dep);
  return (
    policy.default.mode !== "deny" &&
    !policy.tools.some((t) => t.tool === "font_search" && t.mode === "deny")
  );
}

export function dependencySetup(
  kind: Dependency["kind"],
  workerConfigured: boolean,
  denied: boolean,
  hasGrant: boolean,
) {
  if (!workerConfigured)
    return { reason: "worker_unconfigured", nextAction: "configure_worker" };
  if (denied)
    return { reason: "server_denied", nextAction: "review_project_policy" };
  if (kind === "unsupported")
    return { reason: "unsupported_auth", nextAction: "review_package" };
  if (kind === "hosted")
    return {
      reason: "hosted_consent_unverified",
      nextAction: "check_connection",
    };
  if (hasGrant)
    return { reason: "grant_saved", nextAction: "check_capabilities" };
  if (kind === "none")
    return {
      reason: "no_credentials_required",
      nextAction: "check_capabilities",
    };
  if (kind === "discover" || kind === "mixed")
    return {
      reason: "authentication_unverified",
      nextAction: "check_connection",
    };
  return { reason: "connection_required", nextAction: "connect" };
}
export function settingsFor(
  actor: PluginActor,
  installs: Install[],
  grants: Grant[],
  catalogInstalled: string[],
  connecting?: { pluginId: string; name: string },
  projectInstalls: Install[] = installs,
  onlyDependency?: string,
): RuntimeSettings {
  const plugins = table(),
    apps = table(),
    direct = table(),
    env: Record<string, string> = Object.create(null);
  plugins._default = { enabled: false };
  apps._default = { enabled: false };
  for (const key of catalogInstalled) plugins[key] = { enabled: false };
  const names = new Set<string>();
  for (const p of installs) {
    const servers = table();
    plugins[p.selector] = { enabled: true, mcp_servers: servers };
    for (const d of p.inventory.dependencies) {
      // A direct agent call has no reason to start sibling servers or
      // decrypt their credentials. Keep the full project policy below.
      if (onlyDependency !== undefined && d.name !== onlyDependency) {
        (d.kind === "hosted" ? apps : servers)[d.name] = { enabled: false };
        continue;
      }
      const policy = toolSettings(
        dependencyPolicy(projectInstalls, p, d),
        d.kind === "hosted",
      );
      if (d.kind === "hosted") {
        apps[d.name] = { enabled: true, ...policy };
        continue;
      }
      if (names.has(d.name))
        throw new ConflictException(
          "Project plugins declare overlapping dependency names",
        );
      names.add(d.name);
      const grant = grants.find(
        (g) => g.pluginId === p.id && g.dependency === d.name,
      );
      const open =
        ["discover", "none", "mixed"].includes(d.kind) ||
        !!grant ||
        (connecting?.pluginId === p.id && connecting.name === d.name);
      servers[d.name] = { enabled: open, ...policy };
      // Portable auth declarations can precede native support for their manifest
      // extension. Codex still owns this transport, token refresh and tool execution.
      const transport: Table = { url: d.url ?? "", enabled: open, ...policy };
      if (d.direct && d.url) {
        direct[d.name] = transport;
        if (d.clientId) transport.oauth = { client_id: d.clientId };
        if (d.scopes?.length) transport.scopes = d.scopes;
        if (d.resource) transport.oauth_resource = d.resource;
      }
      if (!grant || grant.sealed === "native") continue;
      const secret = unseal(actor, p.id, d.name, grant.sealed);
      if (d.kind === "environment") {
        for (const [k, v] of Object.entries(secret)) {
          if (
            k in env ||
            /^(?:PATH|HOME|USERPROFILE|SHELL|ENV|IFS|BASH.*|LD_.*|DYLD_.*|NODE_.*|PYTHON.*|RUBY.*|PERL.*|GIT_.*|DOCKER_.*|CODEX_.*|PROBOX.*|OPENAI_.*|ANTHROPIC_.*|GEMINI_.*|AWS_.*|SSL_.*|HTTPS?_PROXY|ALL_PROXY)$/i.test(
              k,
            )
          )
            throw new ConflictException(
              "Plugin environment conflicts with the runner",
            );
          env[k] = v;
        }
      } else {
        if (!d.url || new URL(d.url).protocol !== "https:")
          throw new ConflictException(
            "Fixed HTTP credentials require an HTTPS endpoint",
          );
        const ref = secretVariable(p.id, d.name);
        env[ref] =
          d.kind === "basic"
            ? "Basic " +
              Buffer.from(secret.username + ":" + secret.password).toString(
                "base64",
              )
            : d.kind === "bearer"
              ? "Bearer " + secret.value
              : secret.value!;
        transport.env_http_headers = { [d.header ?? "Authorization"]: ref };
        direct[d.name] = transport;
      }
    }
  }
  const config = [
    "plugins=" + inlineTable(plugins),
    "apps=" + inlineTable(apps),
    'cli_auth_credentials_store="file"',
    'mcp_oauth_credentials_store="file"',
  ];
  if (
    Object.keys(apps).length === 1 ||
    (onlyDependency !== undefined && !Object.hasOwn(apps, onlyDependency))
  )
    config.push("features.apps=false");
  if (Object.keys(env).length)
    config.push(
      "shell_environment_policy.exclude=" +
        JSON.stringify([
          "*TOKEN*",
          "*SECRET*",
          "*PASSWORD*",
          "*API_KEY*",
          "*ACCESS_KEY*",
          "AWS_*",
          ...Object.keys(env),
        ]),
    );
  if (Object.keys(direct).length)
    config.push("mcp_servers=" + inlineTable(direct));
  return { config, env };
}
