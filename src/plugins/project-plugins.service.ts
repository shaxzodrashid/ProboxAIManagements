import { operationError } from "../openapi/operation-errors";
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { Prisma, ProjectPlugin } from "@prisma/client";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { PrismaService } from "../prisma/prisma.service";
import { PluginConnections } from "./plugin-connections";
import { catalogPresentation, PluginPackages } from "./plugin-packages";
import { PluginWorker } from "./plugin-worker";
import {
  credentialValues,
  imageEditorSelector,
  Install,
  PluginActor,
  pluginProfileMismatch,
  profileId,
  seal,
  ToolPolicy,
} from "./plugin-types";
import {
  settingsFor,
  inlineTable,
  dependencyPolicy,
  dependencySetup,
} from "./plugin-settings";
import { importPluginThread } from "./plugin-history";
import {
  agentConnection,
  type AgentEndpoint,
  type AgentInvocation,
  inspectAgentTools,
  invokeAgentTool,
} from "./agent-plugins";
type Tx = Prisma.TransactionClient;
const installView = (row: ProjectPlugin) => row as unknown as Install;

function isNewerManagedVersion(installed: string, published?: string) {
  const stableVersion = /^(\d+)\.(\d+)\.(\d+)(?:\+[a-z0-9.-]+)?$/i;
  const current = stableVersion.exec(installed)?.slice(1).map(BigInt);
  const next = published && stableVersion.exec(published)?.slice(1).map(BigInt);
  if (!current || !next) return false;
  for (const [index, part] of next.entries()) {
    const previous = current[index];
    if (previous === undefined) return false;
    if (part !== previous) return part > previous;
  }
  return false;
}
@Injectable()
export class ProjectPlugins {
  constructor(
    private db: PrismaService,
    readonly worker: PluginWorker,
    private packages: PluginPackages,
    readonly connections: PluginConnections,
  ) {}
  private async access(tx: Tx, actor: PluginActor, manage: boolean) {
    const user = await tx.user.findFirst({
      where: { id: actor.userId, status: "OPEN" },
      select: {
        workspaceId: true,
        roleAssignments: {
          select: {
            role: {
              select: { permissions: { select: { permissionKey: true } } },
            },
          },
        },
      },
    });
    const permissions =
      user?.roleAssignments.flatMap((r) =>
        r.role.permissions.map((p) => p.permissionKey),
      ) ?? [];
    if (
      !user ||
      !permissions.includes("projects.read") ||
      (manage && !permissions.includes("projects.update"))
    )
      throw new ForbiddenException();
    const p = await tx.project.findFirst({
      where: {
        id: actor.projectId,
        workspaceId: user.workspaceId,
        archivedAt: null,
        ...(permissions.includes("projects.manage-all")
          ? {}
          : {
              OR: [
                { creatorId: actor.userId },
                { members: { some: { userId: actor.userId } } },
              ],
            }),
      },
      select: { id: true, status: true },
    });
    if (!p) throw new NotFoundException("Project unavailable");
    if (p.status === "DELETING")
      throw new ConflictException("Project is being deleted");
  }
  private locked<T>(
    a: PluginActor,
    manage: boolean,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    return this.db.$transaction(
      async (tx) => {
        await this.access(tx, a, manage);
        await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${"project-plugins:" + a.projectId},0))`;
        await this.access(tx, a, manage);
        const result = await fn(tx);
        await this.access(tx, a, manage);
        return result;
      },
      { maxWait: 10000, timeout: 180000 },
    );
  }
  async videoPolicy(
    a: PluginActor,
    policy?: { session_cap: number; monthly_cap: number; threshold: number },
    quote?: string,
  ) {
    return this.locked(a, true, async (tx) => {
      if (
        !(await tx.projectPlugin.findFirst({
          where: { projectId: a.projectId, selector: "video@video-local" },
        }))
      )
        throw new NotFoundException("Install Video in this project first");
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtextextended(${a.projectId},0))`;
      if (policy)
        await tx.$executeRaw`INSERT INTO video_records(project,kind,key,payload) VALUES (${a.projectId},'policy','current',${JSON.stringify({ ...policy, updated_by: a.userId })}) ON CONFLICT(project,kind,key) DO UPDATE SET payload=excluded.payload`;
      if (quote) {
        if (!/^[a-f0-9]{64}$/.test(quote))
          throw new BadRequestException("Invalid quote");
        const changed =
          await tx.$executeRaw`UPDATE video_records SET payload=(payload::jsonb || jsonb_build_object('state','approved','approved_by',${a.userId}::text))::text WHERE project=${a.projectId} AND kind='quote' AND key=${quote} AND payload::jsonb->>'state'='pending' AND (payload::jsonb->>'expires')::numeric > extract(epoch from now())`;
        if (!changed)
          throw new ConflictException(
            "Quote has expired or was already confirmed",
          );
      }
      const rows = await tx.$queryRaw<
        { kind: string; payload: string }[]
      >`SELECT kind,payload FROM video_records WHERE project=${a.projectId} AND (kind='policy' OR (kind='quote' AND payload::jsonb->>'state'='pending' AND (payload::jsonb->>'expires')::numeric>extract(epoch from now())))`;
      return {
        policy: JSON.parse(
          rows.find((row) => row.kind === "policy")?.payload ?? "null",
        ) as unknown,
        quotes: rows
          .filter((row) => row.kind === "quote")
          .map((row) => JSON.parse(row.payload) as unknown),
      };
    });
  }
  async catalog(a: PluginActor) {
    await this.access(this.db, a, false);
    const [rows, items, marketplaces] = await Promise.all([
      this.db.projectPlugin.findMany({
        where: { projectId: a.projectId },
        select: { selector: true, id: true, version: true },
      }),
      this.packages.items(a),
      // Older workers can list installable selectors without interface metadata.
      this.packages.marketplaces(a).catch(() => []),
    ]);
    const installations = new Map(rows.map((row) => [row.selector, row.id]));
    const summaries = new Map(
      marketplaces.flatMap((market) =>
        market.plugins.map((plugin) => [plugin.id, plugin] as const),
      ),
    );
    const editor = rows.find((row) => row.selector === imageEditorSelector);
    const editorItem = items.find(
      (item) => item.pluginId === imageEditorSelector,
    );
    const published =
      editor &&
      editorItem?.source?.source === "local" &&
      editorItem.installPolicy !== "NOT_AVAILABLE" &&
      summaries.get(imageEditorSelector)?.availability !== "DISABLED_BY_ADMIN"
        ? await this.packages.publishedImageEditor(a).catch(() => undefined)
        : undefined;
    return items.map((i) => ({
      selector: i.pluginId,
      name: i.name,
      marketplace: i.marketplaceName,
      version: i.version,
      authPolicy: i.authPolicy,
      installPolicy: i.installPolicy,
      ...catalogPresentation(summaries.get(i.pluginId)),
      installationId: installations.get(i.pluginId) ?? null,
      ...(i.pluginId === imageEditorSelector && editor && published?.version
        ? {
            updateVersion: isNewerManagedVersion(
              editor.version,
              published.version,
            )
              ? published.version
              : null,
          }
        : {}),
    }));
  }
  async list(a: PluginActor) {
    await this.access(this.db, a, false);
    const rows = await this.db.projectPlugin.findMany({
      where: { projectId: a.projectId },
      orderBy: { createdAt: "asc" },
      include: {
        credentials: {
          where: { userId: a.userId },
          select: { dependency: true },
        },
      },
    });
    const installs = rows.map(installView);
    return rows.map(({ credentials, ...p }) => {
      const install = installView(p);
      const grants = new Set(credentials.map((c) => c.dependency));
      return {
        ...p,
        configuredConnections: [...grants],
        dependencyStatus: install.inventory.dependencies.map((dependency) => {
          const policy = dependencyPolicy(installs, install, dependency);
          return {
            name: dependency.name,
            policy,
            ...dependencySetup(
              dependency.kind,
              this.worker.enabled,
              policy.default.mode === "deny",
              grants.has(dependency.name),
            ),
          };
        }),
      };
    });
  }
  async detail(a: PluginActor, selector: string) {
    await this.access(this.db, a, false);
    const { item, plugin } = await this.packages.detail(a, selector);
    return {
      selector: item.pluginId,
      name: item.name,
      marketplace: item.marketplaceName,
      version: item.version,
      ...catalogPresentation(plugin.summary),
      description:
        plugin.description ??
        plugin.summary?.interface?.shortDescription ??
        null,
      authPolicy: item.authPolicy,
      installPolicy: item.installPolicy,
      skills: (plugin.skills ?? []).map((s: Record<string, unknown>) => ({
        name: s.name,
        description: s.description,
      })),
      apps: plugin.apps ?? [],
      mcpServers: plugin.mcpServers ?? [],
      hooks: plugin.hooks ?? [],
      appTemplates: plugin.appTemplates ?? [],
      scheduledTasks: plugin.scheduledTasks ?? [],
    };
  }
  async add(a: PluginActor, selector: string, expectedVersion?: string) {
    return this.locked(a, true, async (tx) => {
      const existing = await tx.projectPlugin.findUnique({
        where: { projectId_selector: { projectId: a.projectId, selector } },
      });
      if (
        existing &&
        expectedVersion &&
        existing.version !== expectedVersion &&
        installView(existing).inventory.manifestVersion !== expectedVersion
      )
        throw operationError(
          409,
          "PLUGIN_PACKAGE_CHANGED",
          "Another version is already installed",
          "installPlugin",
        );
      if (existing) return existing;
      await this.retire(tx, a);
      const pkg = await this.packages.install(a, selector, expectedVersion);
      const rows = await tx.projectPlugin.findMany({
        where: { projectId: a.projectId },
      });
      const seen = new Set(
        rows.flatMap((p) =>
          installView(p)
            .inventory.dependencies.filter((d) => d.kind !== "hosted")
            .map((d) => d.name),
        ),
      );
      for (const d of pkg.inventory.dependencies) {
        if (d.kind === "hosted") continue;
        if (seen.has(d.name))
          throw operationError(
            409,
            "PLUGIN_DUPLICATE_DEPENDENCY",
            "Duplicate plugin dependency name",
            "installPlugin",
          );
        seen.add(d.name);
      }
      const row = await tx.projectPlugin.create({
        data: {
          projectId: a.projectId,
          selector,
          version: pkg.version,
          inventory: pkg.inventory as unknown as Prisma.InputJsonObject,
        },
      });
      await this.mark(tx, a, installView(row), pkg);
      return row;
    });
  }

  async update(a: PluginActor, id: string, expectedVersion: string) {
    return this.locked(a, true, async (tx) => {
      const installed = await this.require(tx, a, id);
      if (installed.selector !== imageEditorSelector)
        throw operationError(
          409,
          "PLUGIN_INSTALL_DISABLED",
          "In-place updates are unavailable for this package",
          "updatePlugin",
        );
      if (installed.version === expectedVersion)
        return { version: expectedVersion };
      if (!isNewerManagedVersion(installed.version, expectedVersion))
        throw operationError(
          409,
          "PLUGIN_UPDATE_STALE",
          "Select a newer published package version",
          "updatePlugin",
        );
      const inventory = await this.packages.imageEditorUpdate(
        a,
        expectedVersion,
      );
      if (
        !isDeepStrictEqual(
          installed.inventory.dependencies,
          JSON.parse(JSON.stringify(inventory.dependencies)),
        )
      )
        throw operationError(
          409,
          "PLUGIN_UPDATE_CONNECTIONS_CHANGED",
          "The update changes the installed connection declarations",
          "updatePlugin",
        );
      await tx.projectPlugin.update({
        where: { id },
        data: {
          version: expectedVersion,
          inventory: inventory as unknown as Prisma.InputJsonObject,
        },
      });
      return { version: expectedVersion };
    });
  }
  private async mark(
    tx: Tx,
    a: PluginActor,
    p: Install,
    pkg: { remote: boolean; packagePath: string },
  ) {
    const data = {
      ...a,
      selector: p.selector,
      installationId: p.id,
      remote: pkg.remote,
      packagePath: pkg.packagePath,
      servers: p.inventory.dependencies
        .filter((d) => ["discover", "oauth", "mixed"].includes(d.kind) && d.url)
        .map((d) => ({
          name: d.name,
          ...(d.direct ? { url: d.url } : {}),
        })) as Prisma.InputJsonArray,
    };
    await tx.projectPluginMaterialization.upsert({
      where: { projectId_userId_selector: { ...a, selector: p.selector } },
      create: data,
      update: data,
    });
  }
  private async retire(tx: Tx, a: PluginActor) {
    const [current, stored] = await Promise.all([
      tx.projectPlugin.findMany({
        where: { projectId: a.projectId },
        select: { id: true },
      }),
      tx.projectPluginMaterialization.findMany({ where: a }),
    ]);
    for (const m of stored) {
      if (current.some((p) => p.id === m.installationId)) continue;
      const cached = (await this.packages.items(a)).some(
        (p) => p.pluginId === m.selector && p.installed,
      );
      for (const server of m.servers as unknown as {
        name: string;
        url?: string;
      }[])
        if (cached || server.url)
          await this.worker.text(a, [
            "mcp",
            "logout",
            server.name,
            ...(server.url
              ? [
                  "-c",
                  "mcp_servers=" +
                    inlineTable({ [server.name]: { url: server.url } }),
                ]
              : []),
          ]);
      // Remote uninstall changes the user's upstream account across projects. Disable
      // the cached package locally in the project profile and leave upstream ownership intact.
      if (m.remote)
        await this.worker.call(a, "config/value/write", {
          keyPath: "plugins",
          value: { [m.selector]: { enabled: false } },
          mergeStrategy: "upsert",
        });
      else if (cached)
        await this.worker.json(a, ["plugin", "remove", m.selector, "--json"]);
      await tx.projectPluginMaterialization.delete({
        where: { projectId_userId_selector: { ...a, selector: m.selector } },
      });
    }
  }
  async remove(a: PluginActor, id: string) {
    const owners = await this.locked(a, true, async (tx) => {
      // Commit revocation first. A failed cleanup must not resurrect the project
      // entitlement or its encrypted grants. The materialization rows survive for retries.
      await tx.projectPlugin.deleteMany({
        where: { id, projectId: a.projectId },
      });
      return tx.projectPluginMaterialization.findMany({
        where: { installationId: id, projectId: a.projectId },
        select: { userId: true },
      });
    });
    this.connections.cancelInstallation(a.projectId, id);
    for (const { userId } of owners)
      await this.locked(a, true, (tx) =>
        this.retire(tx, { projectId: a.projectId, userId }),
      );
  }
  private async prepared(
    tx: Tx,
    a: PluginActor,
    connecting?: { pluginId: string; name: string },
    only?: AgentEndpoint,
  ) {
    await this.retire(tx, a);
    const installs = (
      await tx.projectPlugin.findMany({
        where: { projectId: a.projectId },
        orderBy: { selector: "asc" },
      })
    ).map(installView);
    const materialized = await tx.projectPluginMaterialization.findMany({
      where: a,
    });
    const items = await this.packages.items(a);
    const active = installs.filter(
      (p) =>
        (!only || p.selector === only.selector) &&
        items.some(
          (i) =>
            i.pluginId === p.selector && i.installPolicy !== "NOT_AVAILABLE",
        ),
    );
    if (connecting && !active.some((p) => p.id === connecting.pluginId))
      throw operationError(
        409,
        "PLUGIN_ACCOUNT_UNAVAILABLE",
        "This Codex account cannot access the project package",
        "preparePlugin",
      );
    for (const p of active) {
      const previous = materialized.find((m) => m.installationId === p.id);
      const managedEditor = p.selector === imageEditorSelector;
      if (
        previous &&
        (!managedEditor ||
          posix.basename(previous.packagePath) === p.version) &&
        items.some(
          (i) =>
            i.pluginId === p.selector && i.installed && i.version === p.version,
        )
      ) {
        if (
          (await this.packages.inspect(a, previous.packagePath)).digest !==
          p.inventory.digest
        )
          throw operationError(
            409,
            "PLUGIN_PACKAGE_CHANGED",
            "Installed bundle changed. Review and reinstall the project plugin.",
            "preparePlugin",
          );
        continue;
      }
      if (managedEditor) {
        const published = await this.packages.publishedImageEditor(a);
        if (
          published.version !== p.version ||
          published.digest !== p.inventory.digest
        )
          throw operationError(
            409,
            "PLUGIN_PACKAGE_CHANGED",
            "Marketplace package changed. Review the project plugin in Settings.",
            "preparePlugin",
          );
      }
      const pkg = await this.packages.install(
        a,
        p.selector,
        managedEditor ? p.version : undefined,
      );
      if (
        pkg.version !== p.version ||
        pkg.inventory.digest !== p.inventory.digest
      )
        throw operationError(
          409,
          "PLUGIN_PACKAGE_CHANGED",
          "Marketplace package changed. Review and reinstall the project plugin.",
          "preparePlugin",
        );
      await this.mark(tx, a, p, pkg);
    }
    const grants = await tx.projectPluginCredential.findMany({
      where: {
        plugin: { projectId: a.projectId, selector: only?.selector },
        userId: a.userId,
        dependency: only?.dependency,
      },
    });
    const settings = settingsFor(
      a,
      active,
      grants,
      [
        ...new Set([
          ...items.filter((i) => i.installed).map((i) => i.pluginId),
          ...installs.map((p) => p.selector),
        ]),
      ],
      connecting,
      installs,
      only?.dependency,
    );
    return { settings, installs: active };
  }
  private async agentRuntime(a: PluginActor, endpoint: AgentEndpoint) {
    if (!this.worker.enabled) throw new ConflictException("PLUGIN_UNAVAILABLE");
    return this.locked(a, false, async (tx) => {
      const connection = await agentConnection(tx, a, endpoint);
      const { installs, settings } = await this.prepared(
        tx,
        a,
        undefined,
        endpoint,
      );
      if (!installs.some((p) => p.id === connection.id))
        throw new ConflictException("PLUGIN_UNAVAILABLE");
      return { connection, settings };
    });
  }
  async agentTools(
    a: PluginActor,
    endpoint: AgentEndpoint,
    signal: AbortSignal,
  ) {
    const runtime = await this.agentRuntime(a, endpoint);
    return inspectAgentTools(this.worker, a, runtime, signal);
  }
  async agentCall(
    a: PluginActor,
    call: AgentInvocation,
    authorize: () => Promise<void>,
    signal: AbortSignal,
  ) {
    const runtime = await this.agentRuntime(a, call);
    return invokeAgentTool(this.worker, a, runtime, call, authorize, signal);
  }
  private async require(tx: Tx, a: PluginActor, id: string) {
    const p = await tx.projectPlugin.findFirst({
      where: { id, projectId: a.projectId },
    });
    if (!p) throw new NotFoundException("Project plugin unavailable");
    return installView(p);
  }
  private dependency(p: Install, name: string) {
    const d = p.inventory.dependencies.find((d) => d.name === name);
    if (!d) throw new NotFoundException("Unknown dependency");
    return d;
  }
  async account(a: PluginActor) {
    await this.access(this.db, a, false);
    return this.connections.account(a);
  }
  async attempt(a: PluginActor, id: string) {
    await this.access(this.db, a, false);
    const v = this.connections.get(a, id);
    return { id: v.id, status: v.status, expiresAt: new Date(v.expiresAt) };
  }
  async connect(
    a: PluginActor,
    id: string,
    name: string,
    input: Record<string, unknown> = {},
    browserOrigin?: string,
  ) {
    return this.locked(a, false, async (tx) => {
      const p = await this.require(tx, a, id);
      const d = this.dependency(p, name);
      if (d.kind === "unsupported")
        throw operationError(
          409,
          "PLUGIN_UNSUPPORTED_AUTH",
          "Unsupported plugin authentication declaration",
          "connectPlugin",
        );
      const { settings } = await this.prepared(tx, a, { pluginId: id, name });
      if (d.kind === "none")
        return { kind: "none", status: "no_credentials_required" };
      if (d.kind === "hosted") {
        const snapshot = await this.worker.call<{
          apps: Array<{ id: string; enabled: boolean; callable: boolean }>;
        }>(a, "app/installed", { forceRefresh: true }, settings);
        const app = snapshot.apps.find((v) => v.id === name);
        if (app?.enabled && app.callable)
          return { kind: "hosted", status: "connected" };
        if (
          !d.installUrl ||
          !/^https:\/\/(chatgpt\.com|gov\.chatgpt\.com)\/apps\//.test(
            d.installUrl,
          )
        )
          throw operationError(
            409,
            "PLUGIN_HOSTED_SETUP_UNAVAILABLE",
            "Hosted connector setup is unavailable",
            "connectPlugin",
          );
        return {
          kind: "hosted",
          status: "requires_consent",
          authorizationUrl: d.installUrl,
        };
      }
      if (["oauth", "mixed", "discover"].includes(d.kind)) {
        const current = await this.serverStatus(a, name, settings);
        if (
          current &&
          !current.toolsError &&
          (current.runtimeStatus === "connected" ||
            Object.keys(current.tools ?? {}).length > 0)
        ) {
          if (current.authStatus === "oAuth") {
            // Recover an existing native sign-in when the owner explicitly
            // checks the connection, without rotating a current grant.
            if (
              !(await tx.projectPluginCredential.findFirst({
                where: { pluginId: id, userId: a.userId, dependency: name },
                select: { pluginId: true },
              }))
            )
              await this.storeGrant(tx, a, id, name, "native");
            return { kind: d.kind, status: "connected" };
          }
          if (d.kind === "discover" && current.authStatus === "unsupported")
            return { kind: "none", status: "no_credentials_required" };
        }
        return this.connections.oauth(
          a,
          id,
          name,
          settings,
          d.registration,
          browserOrigin,
        );
      }
      const values = credentialValues(d, input);
      const sealed = seal(a, id, name, values);
      await this.storeGrant(tx, a, id, name, sealed);
      const verified = await this.prepared(tx, a);
      const state = await this.serverStatus(a, name, verified.settings);
      if (
        !state ||
        state.toolsError ||
        (!Object.keys(state.tools ?? {}).length &&
          state.runtimeStatus !== "connected")
      )
        throw operationError(
          409,
          "PLUGIN_CREDENTIALS_REJECTED",
          "The server did not confirm these credentials",
          "connectPlugin",
        );
      return { kind: d.kind, status: "connected" };
    });
  }
  private storeGrant(
    tx: Tx,
    a: PluginActor,
    pluginId: string,
    dependency: string,
    sealed: string,
  ) {
    const key = { pluginId, userId: a.userId, dependency };
    return tx.projectPluginCredential.upsert({
      where: { pluginId_userId_dependency: key },
      create: { ...key, sealed },
      update: { sealed },
    });
  }
  async complete(a: PluginActor, id: string, receipt: string) {
    return this.locked(a, false, async (tx) => {
      const attempt = this.connections.get(a, id);
      const p = await this.require(tx, a, attempt.pluginId);
      this.dependency(p, attempt.dependency);
      await this.connections.finish(a, id, receipt);
      await this.storeGrant(tx, a, p.id, attempt.dependency, "native");
      return { status: "connected" };
    }).then((result) => {
      this.connections.get(a, id).status = "connected";
      return result;
    });
  }
  async disconnect(a: PluginActor, id: string, name: string) {
    return this.locked(a, false, async (tx) => {
      const p = await this.require(tx, a, id);
      const d = this.dependency(p, name);
      if (d.kind === "hosted")
        return {
          kind: "hosted",
          managementUrl: d.installUrl,
          status: "managed_by_provider",
        };
      this.connections.cancel(a, id, name);
      if (["mixed", "oauth", "discover"].includes(d.kind)) {
        const { settings } = await this.prepared(tx, a, { pluginId: id, name });
        await this.worker.text(
          a,
          ["mcp", "logout", name, ...settings.config.flatMap((v) => ["-c", v])],
          { env: settings.env },
        );
      }
      await tx.projectPluginCredential.deleteMany({
        where: { pluginId: id, dependency: name, userId: a.userId },
      });
      return { status: "disconnected" };
    });
  }
  async policies(
    a: PluginActor,
    id: string,
    rules: ToolPolicy[],
    expectedRules?: ToolPolicy[],
  ) {
    return this.locked(a, true, async (tx) => {
      const p = await this.require(tx, a, id);
      if (expectedRules) {
        const keys = (list: ToolPolicy[]) =>
          list
            .map((r) => JSON.stringify([r.server, r.tool ?? null, r.mode]))
            .sort();
        if (
          JSON.stringify(keys(expectedRules)) !==
          JSON.stringify(keys(p.approvals))
        )
          throw operationError(
            409,
            "PLUGIN_POLICY_CHANGED",
            "Project tool rules changed. Review the current rules before saving.",
            "updatePluginPolicy",
          );
      }
      const seen = new Set<string>();
      for (const r of rules) {
        this.dependency(p, r.server);
        const k = JSON.stringify([r.server, r.tool ?? null]);
        if (seen.has(k)) throw new BadRequestException("Duplicate tool policy");
        seen.add(k);
      }
      await tx.projectPlugin.update({
        where: { id },
        data: { approvals: rules as unknown as Prisma.InputJsonArray },
      });
      return { rules, effective: "next_turn" };
    });
  }
  private async serverStatus(
    a: PluginActor,
    name: string,
    settings: ReturnType<typeof settingsFor>,
  ) {
    const { data } = await this.worker.call<{
      data: Array<Record<string, any>>;
    }>(
      a,
      "mcpServerStatus/list",
      { serverName: name, detail: "full" },
      settings,
    );
    return data.find((v) => v.name === name);
  }
  async capabilities(a: PluginActor, id: string) {
    return this.locked(a, false, async (tx) => {
      const p = await this.require(tx, a, id);
      const { settings, installs } = await this.prepared(tx, a);
      if (!installs.some((v) => v.id === id))
        return {
          ...p.inventory,
          servers: [],
          hosted: null,
          approvals: p.approvals,
          availability: "unavailable_to_account",
        };
      const servers = [];
      for (const d of p.inventory.dependencies) {
        if (d.kind === "hosted") continue;
        const s = await this.serverStatus(a, d.name, settings);
        servers.push({
          name: d.name,
          authStatus: s?.authStatus ?? null,
          status: s?.runtimeStatus ?? null,
          tools: s?.toolsError ? {} : (s?.tools ?? {}),
          resources: s?.resources ?? [],
          resourceTemplates: s?.resourceTemplates ?? [],
        });
      }
      const ids = p.inventory.dependencies
        .filter((d) => d.kind === "hosted")
        .map((d) => d.name);
      const hosted = ids.length
        ? { apps: [] as object[], missingAppIds: [] as string[] }
        : null;
      // app/read describes tools even before consent. Join it to the actor's
      // effective runtime snapshot so a declaration cannot imply callability.
      const runtime = hosted
        ? await this.worker.call<{
            apps: Array<{ id: string; enabled: boolean; callable: boolean }>;
          }>(a, "app/installed", { forceRefresh: true }, settings)
        : null;
      const runtimeApps = new Map(runtime?.apps.map((app) => [app.id, app]));
      for (let offset = 0; hosted && offset < ids.length; offset += 100) {
        const page = await this.worker.call<{
          apps: Array<{ id: string }>;
          missingAppIds: string[];
        }>(
          a,
          "app/read",
          { appIds: ids.slice(offset, offset + 100), includeTools: true },
          settings,
        );
        for (const app of page.apps) {
          const state = runtimeApps.get(app.id);
          hosted.apps.push({
            ...app,
            enabled: state?.enabled === true,
            callable: state?.enabled === true && state.callable === true,
          });
        }
        hosted.missingAppIds.push(...page.missingAppIds);
      }
      return {
        ...p.inventory,
        servers,
        hosted,
        approvals: p.approvals,
        availability: "available",
      };
    });
  }
  async session(
    a: PluginActor,
    sessionId: string,
    threadId: string | undefined,
    previous: string | undefined,
  ) {
    if (pluginProfileMismatch(previous, a.projectId, a.userId))
      throw new ForbiddenException("Session belongs to another plugin profile");
    if (
      !previous &&
      !(await this.db.projectPlugin.count({
        where: { projectId: a.projectId },
      }))
    )
      return null;
    if (!this.worker.enabled)
      throw operationError(
        503,
        "PLUGIN_WORKER_UNAVAILABLE",
        "Configured project plugins require an available worker",
        "startSession",
      );
    return this.locked(a, false, async (tx) => {
      const p = await this.prepared(tx, a);
      if (!previous && threadId)
        await importPluginThread(this.worker, a, threadId);
      const binding = profileId(a);
      const saved = await tx.proboxAiSession.updateMany({
        where: {
          id: sessionId,
          selectedProjectId: a.projectId,
          OR: [{ pluginProfile: null }, { pluginProfile: binding }],
        },
        data: { pluginProfile: binding },
      });
      if (saved.count !== 1)
        throw new ConflictException("Session plugin profile changed");
      return p;
    });
  }
}
