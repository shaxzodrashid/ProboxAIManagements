import { operationError } from "../openapi/operation-errors";
import {
  ConflictException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { createHash } from "node:crypto";
import { PluginWorker } from "./plugin-worker";
import {
  Dependency,
  imageEditorSelector,
  Inventory,
  PluginActor,
  selectorPattern,
  variablePattern,
} from "./plugin-types";

// Executed by Node inside the private management container. Only declarations are
// returned. File contents, command arguments and literal header values stay inside.
const managedImageEditorRoot = "/opt/probox/marketplaces/image-editor";

function inspectPackage(rootInput: string, publishedRoot?: string) {
  const fs: typeof import("node:fs") = require("node:fs");
  const path: typeof import("node:path") = require("node:path");
  const crypto: typeof import("node:crypto") = require("node:crypto");
  const root = fs.realpathSync(rootInput);
  if (
    publishedRoot
      ? root !== publishedRoot
      : !root.startsWith(
          fs.realpathSync(
            path.join(process.env.CODEX_HOME!, "plugins", "cache"),
          ) + path.sep,
        )
  )
    throw new Error("Unexpected package path");
  const digest = crypto.createHash("sha256");
  function walk(dir: string) {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      const file = path.join(dir, entry.name);
      const rel = path.relative(root, file).split(path.sep).join("/");
      if (entry.isDirectory()) {
        walk(file);
        continue;
      }
      if (publishedRoot && !entry.isFile())
        throw new Error("Published package contains an unsupported file");
      const resolved = fs.realpathSync(file);
      if (!resolved.startsWith(root + path.sep))
        throw new Error("External package link");
      const info = fs.statSync(resolved);
      if (!info.isFile()) throw new Error("Unexpected package entry");
      const hash = crypto.createHash("sha256");
      const fd = fs.openSync(resolved, "r");
      try {
        let count;
        while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0)
          hash.update(buffer.subarray(0, count));
      } finally {
        fs.closeSync(fd);
      }
      digest.update(JSON.stringify([rel, hash.digest("hex")]));
    }
  }
  const buffer = Buffer.allocUnsafe(65536);
  walk(root);
  function read(file: string) {
    const full = path.resolve(root, file);
    if (!full.startsWith(root + path.sep) || !fs.existsSync(full)) return {};
    if (
      !fs.realpathSync(full).startsWith(root + path.sep) ||
      fs.statSync(full).size > 2 * 1024 * 1024
    )
      throw new Error("Invalid manifest path");
    return JSON.parse(fs.readFileSync(full, "utf8"));
  }
  const manifest = read(".codex-plugin/plugin.json");
  const modern = read("plugin.json");
  const portable =
    typeof modern.$schema === "string" &&
    modern.$schema.startsWith("https://agent-plugins.org/schemas/");
  const declaration = manifest.mcpServers;
  const embedded =
    typeof declaration === "object"
      ? declaration
      : typeof declaration === "string"
        ? read(declaration)
        : {};
  const legacy = declaration
    ? (embedded.mcpServers ?? embedded)
    : (read(".mcp.json").mcpServers ?? {});
  const raw: Record<string, unknown> = portable
    ? (read("mcp.json").mcpServers ?? {})
    : legacy;
  const deps = Object.entries(raw).map(([name, entry]) => {
    const s = entry as Record<string, any>,
      declared = s.extensions?.["com.openai"]?.auth,
      auth = declared ?? s.oauth;
    let kind = "discover",
      header: string | undefined;
    let variables: string[] = [];
    if (s.command) {
      kind = "none";
      variables = [
        ...new Set<string>([
          ...(s.env_vars ?? s.envVars ?? legacy[name]?.env_vars ?? []).flatMap(
            (v: unknown) =>
              typeof v === "string"
                ? [v]
                : v &&
                    typeof v === "object" &&
                    "name" in v &&
                    typeof v.name === "string"
                  ? [v.name]
                  : [],
          ),
          ...Object.values(s.env ?? {}).flatMap((v) =>
            typeof v === "string" && /^\$\{[A-Z][A-Z0-9_]*\}$/.test(v)
              ? [v.slice(2, -1)]
              : [],
          ),
        ]),
      ];
      variables = variables.filter(
        (v) =>
          ![
            "PLUGIN_ROOT",
            "PLUGIN_DATA",
            "CODEX_PLUGIN_ROOT",
            "HOME",
            "PATH",
            "TMPDIR",
          ].includes(v),
      );
      if (variables.length) kind = "environment";
    } else if (auth?.type === "api_key") {
      kind = auth.headerScheme;
      header = kind === "custom_header" ? auth.headerName : "Authorization";
      if (!["basic", "custom_header", "bearer"].includes(kind))
        kind = "unsupported";
    } else if (s.bearer_token_env_var) {
      kind = "environment";
      variables = [s.bearer_token_env_var];
    } else if (s.env_http_headers) {
      kind = "environment";
      variables = Object.values(s.env_http_headers);
    } else if (
      auth?.type === "none" ||
      auth?.type === "mixed" ||
      auth?.type === "oauth"
    )
      kind = auth.type;
    else if (auth?.type) kind = "unsupported";
    else if (auth) kind = "oauth";
    return {
      name,
      kind,
      header,
      variables,
      url: typeof s.url === "string" ? s.url : undefined,
      direct: !!declared && s.type === "streamable-http",
      clientId: declared?.client?.clientId,
      registration: ["dcr", "cimd"].includes(declared?.client?.mode)
        ? declared.client.mode
        : undefined,
      scopes: declared?.defaultScopes ?? declared?.baseScopes,
      resource: declared?.resource,
    };
  });
  const version = (portable ? modern : manifest).version;
  return {
    digest: digest.digest("hex"),
    deps,
    manifestVersion: typeof version === "string" ? version : undefined,
  };
}
export interface CatalogItem {
  pluginId: string;
  name: string;
  marketplaceName: string;
  version: string | null;
  installed: boolean;
  enabled: boolean;
  installPolicy: string;
  authPolicy: string;
  source: { source: string; id?: string };
}
type Market = {
  name: string;
  path?: string;
  plugins: Array<{
    id: string;
    name: string;
    remotePluginId?: string;
    availability?: string;
    disabledReason?: string | null;
    interface?: {
      displayName?: string | null;
      shortDescription?: string | null;
      category?: string | null;
    } | null;
  }>;
};
export function catalogPresentation(summary?: Market["plugins"][number]) {
  return {
    displayName: summary?.interface?.displayName ?? null,
    description: summary?.interface?.shortDescription ?? null,
    category: summary?.interface?.category ?? null,
    availability: summary?.availability ?? null,
    disabledReason: summary?.disabledReason ?? null,
  };
}
@Injectable()
export class PluginPackages {
  constructor(private worker: PluginWorker) {}
  async items(actor: PluginActor) {
    const list = await this.worker.json<{
      available: CatalogItem[];
      installed: CatalogItem[];
    }>(actor, ["plugin", "list", "--available", "--json"]);
    return [...list.installed, ...list.available].filter((p) =>
      selectorPattern.test(p.pluginId),
    );
  }
  async marketplaces(actor: PluginActor) {
    const { marketplaces } = await this.worker.call<{ marketplaces: Market[] }>(
      actor,
      "plugin/list",
      {},
    );
    return marketplaces;
  }
  async detail(actor: PluginActor, selector: string) {
    if (!selectorPattern.test(selector))
      throw new NotFoundException("Unknown plugin");
    const item = (await this.items(actor)).find((p) => p.pluginId === selector);
    if (!item)
      throw operationError(
        404,
        "PLUGIN_ACCOUNT_UNAVAILABLE",
        "Plugin unavailable to this account",
        "readPlugin",
      );
    const marketplaces = await this.marketplaces(actor);
    const market = marketplaces.find((m) => m.name === item.marketplaceName);
    const summary = market?.plugins.find((p) => p.id === selector);
    if (!market || !summary)
      throw new NotFoundException("Marketplace entry unavailable");
    const params = market.path
      ? { marketplacePath: market.path, pluginName: item.name }
      : {
          remoteMarketplaceName: market.name,
          pluginName: summary.remotePluginId ?? item.source.id,
        };
    const { plugin } = await this.worker.call<{ plugin: Record<string, any> }>(
      actor,
      "plugin/read",
      params,
    );
    return { item, plugin };
  }
  async install(
    actor: PluginActor,
    selector: string,
    expectedVersion?: string,
  ) {
    const { item, plugin } = await this.detail(actor, selector);
    // These native catalogs advertise a manifest version before installation,
    // then identify the cached package by the catalog's Git revision.
    const curated =
      item.source.source === "local" &&
      ["openai-curated", "openai-api-curated"].includes(item.marketplaceName);
    if (
      expectedVersion &&
      item.version &&
      expectedVersion !== item.version &&
      !(item.installed && (curated || selector === imageEditorSelector))
    )
      throw operationError(
        409,
        "PLUGIN_PACKAGE_CHANGED",
        "The reviewed package version changed",
        "installPlugin",
      );
    if (item.installPolicy === "NOT_AVAILABLE")
      throw operationError(
        409,
        "PLUGIN_INSTALL_DISABLED",
        "Installation disabled by marketplace",
        "installPlugin",
      );
    if (plugin.summary?.availability === "DISABLED_BY_ADMIN")
      throw operationError(
        409,
        "PLUGIN_ADMIN_DISABLED",
        "Plugin disabled by administrator",
        "installPlugin",
      );
    const added = await this.worker.json<{
      pluginId: string;
      installedPath: string;
      version: string;
    }>(actor, ["plugin", "add", selector, "--json"]);
    if (added.pluginId !== selector)
      throw new ConflictException("Unexpected installed package");
    const checked = await this.inspect(actor, added.installedPath);
    const manifestVersion = curated ? checked.manifestVersion : undefined;
    if (
      expectedVersion &&
      expectedVersion !== added.version &&
      expectedVersion !== manifestVersion
    )
      throw operationError(
        409,
        "PLUGIN_PACKAGE_CHANGED",
        "The reviewed package version changed",
        "installPlugin",
      );
    return {
      selector,
      version: added.version,
      inventory: this.inventory(plugin, checked, manifestVersion),
      remote: item.source.source === "remote",
      packagePath: added.installedPath,
    };
  }

  async publishedImageEditor(a: PluginActor) {
    const checked = await this.inspect(a, managedImageEditorRoot, true);
    return { ...checked, version: checked.manifestVersion };
  }

  async imageEditorUpdate(a: PluginActor, expectedVersion: string) {
    const { item, plugin } = await this.detail(a, imageEditorSelector);
    const checked = await this.publishedImageEditor(a);
    if (
      item.source.source !== "local" ||
      item.installPolicy === "NOT_AVAILABLE" ||
      plugin.summary?.availability === "DISABLED_BY_ADMIN" ||
      checked.version !== expectedVersion
    )
      throw operationError(
        409,
        "PLUGIN_UPDATE_STALE",
        "The reviewed update is no longer available",
        "updatePlugin",
      );
    return this.inventory(plugin, checked);
  }

  private inventory(
    plugin: Record<string, any>,
    checked: { digest: string; deps: Dependency[] },
    manifestVersion?: string,
  ): Inventory {
    const dependencies = [...checked.deps];
    for (const name of plugin.mcpServers ?? [])
      if (!dependencies.some((d) => d.name === name))
        dependencies.push({ name, kind: "discover" });
    for (const d of dependencies) {
      if (
        !/^[a-zA-Z0-9_.-]{1,128}$/.test(d.name) ||
        d.name === "codex_apps" ||
        d.variables?.some((v) => !variablePattern.test(v))
      )
        throw new ConflictException("Invalid plugin dependency declaration");
      if (
        d.kind === "custom_header" &&
        (!d.header ||
          !/^[-A-Za-z0-9]{1,100}$/.test(d.header) ||
          /^(host|cookie|content-length|transfer-encoding|connection|proxy-.*)$/i.test(
            d.header,
          ))
      )
        throw new ConflictException("Invalid plugin credential header");
      if (d.url) {
        const url = new URL(d.url);
        if (
          url.username ||
          url.password ||
          [...url.searchParams.keys()].some((k) =>
            /token|secret|signature|credential|api.?key|password/i.test(k),
          ) ||
          url.hash
        )
          throw new ConflictException(
            "Credential-bearing or dynamic MCP URL cannot be shared",
          );
      }
    }
    for (const app of plugin.apps ?? []) {
      if (typeof app.id === "string")
        dependencies.push({
          name: app.id,
          kind: "hosted",
          installUrl: app.installUrl ?? undefined,
        });
    }
    for (const template of plugin.appTemplates ?? [])
      for (const id of template.materializedAppIds ?? [])
        if (typeof id === "string" && !dependencies.some((d) => d.name === id))
          dependencies.push({ name: id, kind: "hosted" });
    const skills = (plugin.skills ?? []).map((s: Record<string, unknown>) => ({
      name: s.name,
      description: s.description,
      enabled: s.enabled,
    }));
    if (new Set(dependencies.map((d) => d.name)).size !== dependencies.length)
      throw operationError(
        409,
        "PLUGIN_DUPLICATE_DEPENDENCY",
        "Package declares ambiguous connection identifiers",
        "installPlugin",
      );
    return {
      digest: checked.digest,
      ...(manifestVersion && { manifestVersion }),
      description: plugin.description ?? null,
      skills,
      hooks: plugin.hooks ?? [],
      apps: plugin.apps ?? [],
      appTemplates: plugin.appTemplates ?? [],
      scheduledTasks: plugin.scheduledTasks ?? [],
      onboardingSkill: plugin.onboardingSkill
        ? { name: plugin.onboardingSkill.name }
        : null,
      dependencies,
    };
  }
  inspect(actor: PluginActor, installedPath: string, published = false) {
    return this.worker.json<{
      digest: string;
      deps: Dependency[];
      manifestVersion?: string;
    }>(
      actor,
      [
        "-e",
        "console.log(JSON.stringify((" +
          inspectPackage.toString() +
          ")(process.argv[1], process.argv[2])))",
        installedPath,
        ...(published ? [managedImageEditorRoot] : []),
      ],
      { entrypoint: "node" },
    );
  }
}
export function secretVariable(id: string, dependency: string) {
  return (
    "PROBOX_PLUGIN_SECRET_" +
    createHash("sha256")
      .update(id + "\0" + dependency)
      .digest("hex")
      .slice(0, 24)
      .toUpperCase()
  );
}
