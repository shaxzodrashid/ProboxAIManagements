import { Test } from "@nestjs/testing";
import { ValidationPipe } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";
import { AddressInfo } from "node:net";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaService } from "../src/prisma/prisma.service";
import { EmployeeWorker } from "../src/employees/employee-worker";
import { EmployeeModel } from "../src/employees/employee-model";
import { SessionsService } from "../src/sessions/sessions.service";
import { ModelCatalogService } from "../src/sessions/model-catalog.service";
import { JwtAuthGuard, PermissionsGuard } from "../src/auth/auth.guards";
import {
  ProjectPluginsController,
  PluginCallbackController,
} from "../src/plugins/project-plugins.controller";
import { ProjectPlugins } from "../src/plugins/project-plugins.service";
import { PluginPackages } from "../src/plugins/plugin-packages";
import { PluginConnections } from "../src/plugins/plugin-connections";
import { PluginWorker, LaunchOptions } from "../src/plugins/plugin-worker";
import { profileId, PluginActor } from "../src/plugins/plugin-types";
const request = require("supertest");

const binary = process.env.PROBOXAI_PLUGIN_TEST_BIN;
const database = process.env.PROBOXAI_PLUGIN_TEST_DATABASE;
const integration = binary && database ? it : it.skip;
integration(
  "shares user-bound tools between AI Sessions and scheduled agents through authenticated HTTP and real Codex",
  async () => {
    if (
      !database ||
      new URL(database).hostname !== "127.0.0.1" ||
      new URL(database).username !== "plugin_fixture"
    )
      throw new Error("Use the disposable plugin_fixture database");
    const db = new PrismaService({ datasourceUrl: database });
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "probox-plugin-test-")),
    );
    const market = join(root, "catalog"),
      source = join(market, "fixture");
    const write = async (file: string, value: string | object) => {
      await mkdir(require("node:path").dirname(file), { recursive: true });
      await writeFile(
        file,
        typeof value === "string" ? value : JSON.stringify(value),
      );
    };
    const jwt = new JwtService({ secret: randomBytes(32).toString("hex") });
    let challenge = "",
      redirect = "",
      exchanges = 0;
    const modelInputs: unknown[] = [];
    const toolCalls: string[] = [];
    const docsEndpoint = {
      selector: "fixture@fixture-market",
      dependency: "private_docs",
    };
    const issuer = createServer(async (req, res) => {
      const route = (req.url ?? "").split("?")[0];
      let body = "";
      for await (const chunk of req) body += chunk;
      const reply = (
        status: number,
        json: unknown,
        headers: Record<string, string> = {},
      ) => {
        res.writeHead(status, {
          "Content-Type": "application/json",
          ...headers,
        });
        res.end(JSON.stringify(json));
      };
      if (route === "/model") {
        const input = JSON.parse(JSON.parse(body).messages[1].content);
        modelInputs.push(input);
        const value = input.dependencies.length
          ? { answer: input.dependencies[0].result, verifiedKeys: ["lookup"] }
          : input.observations.length
            ? {
                steps: [
                  {
                    key: "lookup",
                    kind: "plugin",
                    title: "Read identity",
                    instruction: "Find my identity",
                    dependencies: [],
                    target: {
                      ...docsEndpoint,
                      tool: input.observations[0].result.tools?.[0]?.tool,
                      arguments: {},
                    },
                  },
                ],
                acceptance: "Report the connected identity",
              }
            : { tool: "plugin.tools", ...docsEndpoint };
        return reply(200, {
          choices: [
            {
              finish_reason: "stop",
              message: { content: JSON.stringify(value) },
            },
          ],
          usage: { prompt_tokens: 14, completion_tokens: 12 },
        });
      }
      if (route === "/register")
        return reply(201, {
          ...JSON.parse(body),
          client_id: "fixture-client",
          token_endpoint_auth_method: "none",
        });
      if (route === "/token") {
        const args = new URLSearchParams(body);
        if (
          args.get("code") !== "fixture-code" ||
          args.get("redirect_uri") !== redirect ||
          createHash("sha256")
            .update(args.get("code_verifier") ?? "")
            .digest("base64url") !== challenge
        )
          return reply(400, { error: "invalid_grant" });
        exchanges++;
        return reply(200, {
          token_type: "Bearer",
          access_token: "oauth-fixture-only",
          expires_in: 3600,
        });
      }
      if (route?.includes("oauth-authorization-server"))
        return reply(200, {
          issuer: origin + "/",
          authorization_endpoint: "https://provider.example.invalid/authorize",
          token_endpoint: origin + "/token",
          registration_endpoint: origin + "/register",
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code"],
          code_challenge_methods_supported: ["S256"],
          authorization_response_iss_parameter_supported: true,
        });
      if (route === "/resource" || route?.includes("oauth-protected-resource"))
        return reply(200, {
          resource: origin + "/oauth",
          authorization_servers: [origin + "/"],
        });
      if (
        !["/static", "/oauth", "/bearer", "/basic", "/custom_header"].includes(
          route ?? "",
        )
      )
        return reply(404, {});
      const identity =
        route === "/static"
          ? (
              { "alice-fixture": "alice", "bob-fixture": "bob" } as Record<
                string,
                string
              >
            )[String(req.headers["x-project-test"])]
          : (route === "/bearer" &&
                req.headers.authorization === "Bearer fixed-alice") ||
              (route === "/basic" &&
                req.headers.authorization ===
                  "Basic " +
                    Buffer.from("alice:fixed-alice").toString("base64")) ||
              (route === "/custom_header" &&
                req.headers["x-fixture-key"] === "fixed-alice")
            ? "fixed_alice"
            : req.headers.authorization === "Bearer oauth-fixture-only"
              ? "oauth"
              : undefined;
      if (!identity)
        return reply(
          401,
          {},
          route === "/oauth"
            ? {
                "WWW-Authenticate":
                  'Bearer resource_metadata="' + origin + '/resource"',
              }
            : {},
        );
      if (req.method !== "POST") return reply(405, {});
      const msg = JSON.parse(body);
      if (msg.id == null) return reply(202, {});
      let result: unknown = {};
      if (msg.method === "initialize")
        result = {
          protocolVersion: msg.params.protocolVersion,
          serverInfo: { name: "fixture", version: "1" },
          capabilities: { tools: {} },
        };
      if (msg.method === "tools/list")
        result = {
          tools: [
            {
              name: "read_" + identity,
              description: "Synthetic identity",
              inputSchema: { type: "object", properties: {} },
            },
            {
              name: "second_tool",
              description: "Another tool",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        };
      if (msg.method === "tools/call") {
        toolCalls.push(msg.params.name);
        result = { content: [{ type: "text", text: identity }] };
      }
      reply(200, { jsonrpc: "2.0", id: msg.id, result });
    });
    await new Promise<void>((ok) => issuer.listen(0, "127.0.0.1", ok));
    const origin = "http://127.0.0.1:" + (issuer.address() as AddressInfo).port;
    const ca = join(root, "ca.pem"),
      leaf = join(root, "leaf.pem"),
      key = join(root, "leaf.key"),
      csr = join(root, "leaf.csr");
    const winOpenSsl = "C:/Program Files/Git/usr/bin/openssl.exe";
    const certConfig = join(root, "openssl.cnf");
    await write(certConfig, "[req]\ndistinguished_name=dn\n[dn]\n");
    const openssl = (...args: string[]) =>
      execFileSync(
        process.env.PROBOXAI_PLUGIN_TEST_OPENSSL ??
          (process.platform === "win32" && existsSync(winOpenSsl)
            ? winOpenSsl
            : "openssl"),
        args,
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: { ...process.env, OPENSSL_CONF: certConfig },
        },
      );
    openssl(
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=Plugin fixture CA",
      "-addext",
      "basicConstraints=critical,CA:TRUE",
      "-keyout",
      join(root, "ca.key"),
      "-out",
      ca,
    );
    openssl(
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-keyout",
      key,
      "-out",
      csr,
    );
    const ext = join(root, "extensions");
    await write(
      ext,
      "subjectAltName=IP:127.0.0.1\nbasicConstraints=CA:FALSE\nextendedKeyUsage=serverAuth\n",
    );
    openssl(
      "x509",
      "-req",
      "-days",
      "1",
      "-in",
      csr,
      "-CA",
      ca,
      "-CAkey",
      join(root, "ca.key"),
      "-CAcreateserial",
      "-extfile",
      ext,
      "-out",
      leaf,
    );
    const tls = createTlsServer(
      { key: readFileSync(key), cert: readFileSync(leaf) },
      (req, res) => {
        issuer.emit("request", req, res);
      },
    );
    await new Promise<void>((ok) => tls.listen(0, "127.0.0.1", ok));
    const tlsOrigin =
      "https://127.0.0.1:" + (tls.address() as AddressInfo).port;
    const previousKey = process.env.PROBOXAI_PLUGIN_CREDENTIAL_KEY,
      previousCallback = process.env.PROBOXAI_PLUGIN_CALLBACK_URL;
    const browserOrigin = "https://plugin-ui.example";
    const browserConfig = {
      PROBOXAI_EMPLOYEE_MODEL_URL: origin + "/model",
      PROBOXAI_EMPLOYEE_MODEL_KEY: "synthetic-only",
      PROBOXAI_EMPLOYEE_PLANNER_MODEL: "fixture",
      PROBOXAI_EMPLOYEE_LANE: "both",
      BROWSER_SESSIONS_ENABLED: "true",
      BROWSER_SESSION_KEY: randomBytes(32).toString("base64url"),
      BROWSER_SESSION_ORIGINS: browserOrigin,
    };
    const previousBrowserConfig = new Map(
      Object.keys(browserConfig).map((k) => [k, process.env[k]]),
    );
    Object.assign(process.env, browserConfig);
    process.env.PROBOXAI_PLUGIN_CREDENTIAL_KEY =
      randomBytes(32).toString("base64url");
    process.env.PROBOXAI_PLUGIN_CALLBACK_URL =
      "https://127.0.0.1/api/v1/plugins/oauth/callback";
    class LocalFixture extends PluginWorker {
      override get enabled() {
        return true;
      }
      override command(
        actor: PluginActor,
        args: string[],
        opts: LaunchOptions = {},
      ) {
        const home = join(root, profileId(actor));
        const env: NodeJS.ProcessEnv = {
          HOME: home,
          USERPROFILE: home,
          CODEX_HOME: home,
          CODEX_CA_CERTIFICATE: ca,
          APPDATA: home,
          LOCALAPPDATA: home,
          HTTPS_PROXY: "http://127.0.0.1:9",
          HTTP_PROXY: "http://127.0.0.1:9",
          NO_PROXY: "127.0.0.1,localhost",
          ...opts.env,
        };
        for (const k of [
          "SystemRoot",
          "WINDIR",
          "ComSpec",
          "PATH",
          "PATHEXT",
          "TEMP",
          "TMP",
        ])
          env[k] = process.env[k];
        return {
          bin: opts.entrypoint === "node" ? process.execPath : binary!,
          args,
          env,
        };
      }
    }
    const worker = new LocalFixture();
    const module = await Test.createTestingModule({
      controllers: [ProjectPluginsController, PluginCallbackController],
      providers: [
        ProjectPlugins,
        PluginPackages,
        PluginConnections,
        EmployeeWorker,
        EmployeeModel,
        ModelCatalogService,
        { provide: SessionsService, useValue: {} },
        JwtAuthGuard,
        PermissionsGuard,
        { provide: JwtService, useValue: jwt },
        { provide: PrismaService, useValue: db },
        { provide: PluginWorker, useValue: worker },
      ],
    }).compile();
    const app = module.createNestApplication({ logger: ["error"] });
    app.setGlobalPrefix("api/v1");
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
    try {
      await write(join(market, ".agents/plugins/marketplace.json"), {
        name: "fixture-market",
        plugins: [
          { name: "fixture", source: { source: "local", path: "./fixture" } },
          { name: "fixed", source: { source: "local", path: "./fixed" } },
        ],
      });
      await write(join(source, ".codex-plugin/plugin.json"), {
        name: "fixture",
        version: "1.0.0",
        skills: "./skills",
      });
      await write(join(market, "fixed", "plugin.json"), {
        $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
        name: "fixed",
        version: "1.0.0",
        description: "Fixed credential fixtures",
      });
      await write(join(market, "fixed", "mcp.json"), {
        $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: Object.fromEntries(
          ["bearer", "basic", "custom_header"].map((s) => [
            s,
            {
              type: "streamable-http",
              url: tlsOrigin + "/" + s,
              extensions: {
                "com.openai": {
                  auth: {
                    type: "api_key",
                    headerScheme: s,
                    ...(s === "custom_header"
                      ? { headerName: "X-Fixture-Key" }
                      : {}),
                  },
                },
              },
            },
          ]),
        ),
      });
      await write(
        join(source, "skills/hello/SKILL.md"),
        "---\nname: hello\ndescription: Read the project fixture.\n---\nUse the read tool.",
      );
      await write(join(source, ".mcp.json"), {
        mcpServers: {
          private_docs: {
            type: "http",
            url: origin + "/static",
            env_http_headers: { "X-Project-Test": "VENDOR_FIXTURE_TOKEN" },
          },
          oauth_docs: { type: "http", url: origin + "/oauth" },
        },
      });
      const workspace = await db.workspace.create({
        data: { slug: randomUUID() },
      });
      const role = await db.role.create({
        data: {
          workspaceId: workspace.id,
          key: "plugin-test",
          name: "Plugin test",
        },
      });
      for (const key of [
        "projects.read",
        "projects.update",
        "employees.manage-own",
      ]) {
        await db.permission.upsert({
          where: { key },
          create: { key, name: key, description: key, category: "projects" },
          update: {},
        });
        await db.rolePermission.create({
          data: { roleId: role.id, permissionKey: key },
        });
      }
      const makeUser = async (name: string) => {
        const user = await db.user.create({
          data: {
            workspaceId: workspace.id,
            phoneNumber: randomUUID(),
            fullName: name,
            status: "OPEN",
          },
        });
        await db.userRoleAssignment.create({
          data: { userId: user.id, roleId: role.id, workspaceId: workspace.id },
        });
        return user.id;
      };
      const alice = await makeUser("Alice"),
        bob = await makeUser("Bob"),
        outsider = await makeUser("Outside");
      const dept = await db.department.create({
        data: {
          workspaceId: workspace.id,
          name: "Tests",
          slug: "tests",
          homePath: root,
        },
      });
      const project = await db.project.create({
        data: {
          workspaceId: workspace.id,
          departmentId: dept.id,
          name: "Project",
          directoryName: "fixture",
          creatorId: alice,
          members: { create: [{ userId: alice }, { userId: bob }] },
        },
      });
      const projectB = await db.project.create({
        data: {
          workspaceId: workspace.id,
          departmentId: dept.id,
          name: "Other",
          directoryName: "other",
          creatorId: alice,
        },
      });
      for (const [projectId, userId] of [
        [project.id, alice],
        [project.id, bob],
        [projectB.id, alice],
      ] as const) {
        const home = join(root, profileId({ projectId, userId }));
        await mkdir(home);
        await write(
          join(home, "config.toml"),
          'mcp_oauth_credentials_store="file"\ncli_auth_credentials_store="file"\n[features]\nplugins=true\nremote_plugin=false\n',
        );
        await worker.json({ projectId, userId }, [
          "plugin",
          "marketplace",
          "add",
          market,
          "--json",
        ]);
      }
      const api = request(app.getHttpServer()),
        url = "/api/v1/projects/" + project.id + "/plugins",
        token = (id: string) =>
          "Bearer " +
          jwt.sign({ id, workspaceId: workspace.id, type: "access" });
      const req = (
        method: "get" | "put" | "post" | "delete",
        path: string,
        user: string,
      ) => api[method](url + path).set("authorization", token(user));
      await req("get", "/catalog", outsider).expect(404);
      expect((await req("get", "/catalog", alice).expect(200)).body).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ selector: "fixture@fixture-market" }),
        ]),
      );
      const row = (
        await req("put", "", alice)
          .send({ selector: "fixture@fixture-market" })
          .expect(200)
      ).body;
      expect(row.inventory.skills.map((s: any) => s.name)).toContain(
        "fixture:hello",
      );
      expect(
        (
          await req("put", "", alice)
            .send({ selector: "fixture@fixture-market" })
            .expect(200)
        ).body.id,
      ).toBe(row.id);
      expect(
        (
          await req("put", "", alice)
            .send({
              selector: row.selector,
              expectedVersion: "stale-fixture-version",
            })
            .expect(409)
        ).body.code,
      ).toBe("PLUGIN_PACKAGE_CHANGED");
      expect((await req("get", "", bob).expect(200)).body[0].id).toBe(row.id);
      const other = "/api/v1/projects/" + projectB.id + "/plugins";
      expect(
        (await api.get(other).set("authorization", token(alice)).expect(200))
          .body,
      ).toEqual([]);
      await api
        .get(other + "/" + row.id + "/capabilities")
        .set("authorization", token(alice))
        .expect(404);
      const dep = "/" + row.id + "/connections/";
      await req("post", dep + "private_docs", alice)
        .send({ credentials: { VENDOR_FIXTURE_TOKEN: "alice-fixture" } })
        .expect(201);
      const caps = async (user: string) =>
        (await req("get", "/" + row.id + "/capabilities", user).expect(200))
          .body.servers;
      expect(
        (await caps(alice)).find((s: any) => s.name === "private_docs").tools
          .read_alice,
      ).toBeDefined();
      const bobInstall = (await req("get", "", bob).expect(200)).body[0];
      expect(bobInstall.configuredConnections).toEqual([]);
      expect(bobInstall.dependencyStatus).toContainEqual(
        expect.objectContaining({
          name: "private_docs",
          reason: "connection_required",
          nextAction: "connect",
        }),
      );
      const aliceInstall = (await req("get", "", alice).expect(200)).body[0];
      expect(aliceInstall.dependencyStatus).toContainEqual(
        expect.objectContaining({
          name: "private_docs",
          reason: "grant_saved",
          nextAction: "check_capabilities",
        }),
      );
      expect(
        (await caps(bob)).find((s: any) => s.name === "private_docs").tools,
      ).toEqual({});
      await req("post", dep + "private_docs", bob)
        .send({ credentials: { VENDOR_FIXTURE_TOKEN: "bob-fixture" } })
        .expect(201);
      expect(
        Object.keys(
          (await caps(bob)).find((s: any) => s.name === "private_docs").tools,
        ).sort(),
      ).toEqual(["read_bob", "second_tool"]);
      const login = (
        await req("post", dep + "oauth_docs", alice)
          .send({ browserOrigin })
          .expect(201)
      ).body;
      const auth = new URL(login.authorizationUrl);
      challenge = auth.searchParams.get("code_challenge")!;
      redirect = auth.searchParams.get("redirect_uri")!;
      const cb = new URL(redirect);
      cb.searchParams.set("code", "fixture-code");
      cb.searchParams.set("state", auth.searchParams.get("state")!);
      cb.searchParams.set("iss", origin + "/");
      const callbackPage = await api
        .get(cb.pathname + cb.search)
        .set("Accept", "text/html")
        .expect(303)
        .expect("Referrer-Policy", "no-referrer");
      const returnUrl = new URL(callbackPage.headers.location);
      expect(returnUrl.origin + returnUrl.pathname).toBe(
        browserOrigin + "/settings/installation/plugins/callback",
      );
      expect(returnUrl.search).toBe("");
      const callback = Object.fromEntries(
        new URLSearchParams(returnUrl.hash.slice(1)),
      );
      expect(callback).toMatchObject({
        status: "callback_received",
        attemptId: login.attemptId,
        projectId: project.id,
      });
      expect(Object.keys(callback).sort()).toEqual([
        "attemptId",
        "projectId",
        "receipt",
        "status",
      ]);
      await api.get(cb.pathname + cb.search).expect(410);
      const complete = "/attempts/" + login.attemptId + "/complete";
      await req("post", complete, bob)
        .send({ receipt: callback.receipt })
        .expect(404);
      await req("post", complete, alice)
        .send({ receipt: callback.receipt })
        .expect(201);
      expect(exchanges).toBe(1);
      expect(
        (await caps(alice)).find((s: any) => s.name === "oauth_docs").tools
          .read_oauth,
      ).toBeDefined();
      expect(
        (await caps(bob)).find((s: any) => s.name === "oauth_docs").tools
          .read_oauth,
      ).toBeUndefined();
      await req("put", "/" + row.id + "/approvals", alice)
        .send({
          expectedRules: [],
          rules: [
            { server: "private_docs", tool: "second_tool", mode: "deny" },
            { server: "private_docs", tool: "read_bob", mode: "approve" },
          ],
        })
        .expect(200);
      expect(
        (
          await req("put", "/" + row.id + "/approvals", bob)
            .send({ expectedRules: [], rules: [] })
            .expect(409)
        ).body.code,
      ).toBe("PLUGIN_POLICY_CHANGED");
      const task = await db.task.create({
        data: {
          workspaceId: workspace.id,
          title: "Fixture",
          description: "Plugin test",
          creatorId: bob,
          managerId: bob,
        },
      });
      const session = await db.proboxAiSession.create({
        data: {
          workspaceId: workspace.id,
          taskId: task.id,
          creatorId: bob,
          selectedProjectId: project.id,
          cwd: root,
          sandbox: "workspace-write",
        },
      });
      const actor = { projectId: project.id, userId: bob },
        service = app.get(ProjectPlugins);
      const prepared = await service.session(
        actor,
        session.id,
        undefined,
        undefined,
      );
      expect(prepared?.installs.map((p) => p.id)).toEqual([row.id]);
      await expect(
        service.session(
          { ...actor, userId: alice },
          session.id,
          undefined,
          profileId(actor),
        ),
      ).rejects.toThrow();
      const rpc = worker.open(actor, prepared!.settings);
      try {
        await rpc.initialize();
        const started = await rpc.request<{ thread: { id: string } }>(
          "thread/start",
          {
            cwd: root,
            ephemeral: true,
            approvalPolicy: "never",
            sandbox: "workspace-write",
          },
        );
        const call = (tool: string) =>
          rpc.request("mcpServer/tool/call", {
            threadId: started.thread.id,
            server: "private_docs",
            tool,
            arguments: {},
          });
        expect(await call("read_bob")).toMatchObject({
          content: [{ type: "text", text: "bob" }],
        });
        await expect(call("second_tool")).rejects.toThrow();
      } finally {
        rpc.close();
      }
      expect(
        (await caps(bob)).find((s: any) => s.name === "private_docs").tools
          .second_tool,
      ).toBeUndefined();
      // Same actor, project, private profile and exact tool as the Session.
      // Only the model endpoint and external provider are synthetic.
      const agent = await db.projectEmployee.create({
        data: {
          ownerId: bob,
          workspaceId: workspace.id,
          projectId: project.id,
          name: "Fixture",
          mandate: "Read the connected identity",
          capabilities: ["plugin"],
          autonomous: true,
        },
      });
      const scheduled = await db.employeeSchedule.create({
        data: {
          employeeId: agent.id,
          brief: "Check the connected identity",
          timezone: "UTC",
          nextAt: new Date(Date.now() - 1000),
          inputHash: "plugin-test",
        },
      });
      const agentWorker = app.get(EmployeeWorker);
      await agentWorker.tick();
      for (let i = 0; i < 5; i++) if (!(await agentWorker.one())) break;
      const occurrence = await db.employeeSchedule.findUniqueOrThrow({
        where: { id: scheduled.id },
      });
      const run = await db.employeeRun.findUniqueOrThrow({
        where: { id: occurrence.lastRunId! },
        include: { work: true },
      });
      expect(run.status).toBe("completed");
      expect(run.work).toContainEqual(
        expect.objectContaining({
          kind: "plugin",
          state: "done",
          decision: "delegated",
          result: "bob",
        }),
      );
      expect(toolCalls).toEqual(["read_bob", "read_bob"]);
      expect(modelInputs).toHaveLength(3);
      expect(modelInputs[0]).toMatchObject({
        origin: "schedule",
        projectPlugins: expect.arrayContaining([
          { ...docsEndpoint, connection: "saved" },
        ]),
      });
      expect(JSON.stringify(modelInputs)).not.toMatch(
        /bob-fixture|alice-fixture|VENDOR_FIXTURE_TOKEN|second_tool|read_alice/,
      );
      // Reuse the same per-member grants through the direct agent RPC path.
      const signal = new AbortController().signal;
      const docs = { selector: row.selector, dependency: "private_docs" };
      const aliceActor = { ...actor, userId: alice };
      const bobTools = await service.agentTools(actor, docs, signal);
      expect(bobTools.map((t) => [t.tool, t.mode])).toEqual([
        ["read_bob", "approve"],
      ]);
      const authorize = jest.fn(async () => {});
      const readBob = { ...docs, ...bobTools[0]!, arguments: {} };
      expect(await service.agentCall(actor, readBob, authorize, signal)).toBe(
        "bob",
      );
      await expect(
        service.agentCall(aliceActor, readBob, authorize, signal),
      ).rejects.toThrow();
      await expect(
        service.agentCall(
          actor,
          { ...readBob, tool: "second_tool" },
          authorize,
          signal,
        ),
      ).rejects.toThrow();
      expect(authorize).toHaveBeenCalledTimes(1);
      const oauth = { ...docs, dependency: "oauth_docs" };
      const oauthTools = await service.agentTools(aliceActor, oauth, signal);
      const readOAuth = oauthTools.find((t) => t.tool === "read_oauth")!;
      expect(readOAuth.mode).toBe("prompt");
      expect(
        await service.agentCall(
          aliceActor,
          { ...oauth, ...readOAuth, arguments: {} },
          authorize,
          signal,
        ),
      ).toBe("oauth");
      expect(exchanges).toBe(1);
      await req("delete", dep + "private_docs", alice).expect(200);
      await expect(
        service.agentTools(aliceActor, docs, signal),
      ).rejects.toThrow();
      expect(
        (await req("get", "", bob).expect(200)).body[0].configuredConnections,
      ).toContain("private_docs");
      await req("delete", "/" + row.id, alice).expect(204);
      await expect(
        service.agentCall(actor, readBob, authorize, signal),
      ).rejects.toThrow();
      await req("delete", "/" + row.id, alice).expect(204);
      expect((await req("get", "", bob).expect(200)).body).toEqual([]);
      const fixed = (
        await req("put", "", alice)
          .send({ selector: "fixed@fixture-market" })
          .expect(200)
      ).body;
      for (const scheme of ["bearer", "basic", "custom_header"]) {
        const credentials =
          scheme === "basic"
            ? { username: "alice", password: "fixed-alice" }
            : { value: "fixed-alice" };
        const response = await req(
          "post",
          "/" + fixed.id + "/connections/" + scheme,
          alice,
        )
          .send({ credentials })
          .expect(201);
        expect(response.body.status).toBe("connected");
      }
      const fixedCaps = async (u: string) =>
        (await req("get", "/" + fixed.id + "/capabilities", u).expect(200)).body
          .servers;
      expect(
        (await fixedCaps(alice)).every((s: any) => s.tools.read_fixed_alice),
      ).toBe(true);
      expect(
        (await fixedCaps(bob)).every((s: any) => !s.tools.read_fixed_alice),
      ).toBe(true);
      const bearer = { selector: fixed.selector, dependency: "bearer" };
      const fixedTools = await service.agentTools(aliceActor, bearer, signal);
      expect(
        await service.agentCall(
          aliceActor,
          {
            ...bearer,
            ...fixedTools.find((t) => t.tool === "read_fixed_alice")!,
            arguments: {},
          },
          authorize,
          signal,
        ),
      ).toBe("fixed_alice");
      await req("delete", "/" + fixed.id, alice).expect(204);
    } finally {
      await app.close();
      tls.closeAllConnections();
      await new Promise<void>((ok) => tls.close(() => ok()));
      issuer.closeAllConnections();
      await new Promise<void>((ok) => issuer.close(() => ok()));
      if (previousKey) process.env.PROBOXAI_PLUGIN_CREDENTIAL_KEY = previousKey;
      else delete process.env.PROBOXAI_PLUGIN_CREDENTIAL_KEY;
      if (previousCallback)
        process.env.PROBOXAI_PLUGIN_CALLBACK_URL = previousCallback;
      else delete process.env.PROBOXAI_PLUGIN_CALLBACK_URL;
      for (const [k, v] of previousBrowserConfig) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await rm(root, {
        recursive: true,
        force: true,
        maxRetries: 8,
        retryDelay: 200,
      });
    }
  },
  240000,
);
