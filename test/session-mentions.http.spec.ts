import { INestApplication, ValidationPipe } from "@nestjs/common";
import { JwtService } from "@nestjs/jwt";
import { DocumentBuilder, SwaggerModule } from "@nestjs/swagger";
import { Test } from "@nestjs/testing";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Permissions } from "../src/authorization/permission.catalog";
import { browserProxyAllowed } from "../src/browser-sessions/browser-session.controller";
import { PrismaService } from "../src/prisma/prisma.service";
import { SessionMentionsController } from "../src/sessions/session-mentions.controller";
import { SessionMentionsService } from "../src/sessions/session-mentions.service";
import { WorkspacePathPolicy } from "../src/storage/workspace-path-policy.service";

const request = require("supertest");

describe("AI session mention suggestions", () => {
  const projectId = "267891db-5ccb-4964-a305-da33460b1b0d";
  const url = `/api/v1/sessions/projects/${projectId}/mentions`;
  const plugin = {
    id: "317891db-5ccb-4964-a305-da33460b1b0d",
    selector: "notion@openai-curated",
  };
  const actor = { id: "caller", workspaceId: "workspace" };
  const jwt = new JwtService({ secret: "test-session-mentions" });
  const token = jwt.sign({ id: actor.id, type: "access" });
  const paths = new WorkspacePathPolicy();
  const prisma = {
    $queryRaw: jest.fn(),
    project: { findFirst: jest.fn() },
    projectPlugin: { findMany: jest.fn() },
    user: { findFirst: jest.fn() },
  };
  let app: INestApplication;
  let home: string;
  const priorRoots = process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS;

  function authorize(...permissions: string[]) {
    prisma.user.findFirst.mockResolvedValue({
      ...actor,
      roleAssignments: [
        {
          role: {
            permissions: permissions.map((permissionKey) => ({
              permissionKey,
            })),
          },
        },
      ],
    });
  }

  const project = () => ({
    id: projectId,
    creatorId: "owner",
    status: "READY",
    archivedAt: null,
    directoryName: "project",
    readAccessEnabled: false,
    department: { homePath: home, status: "ACTIVE" },
    members: [{ userId: actor.id }],
  });

  beforeAll(async () => {
    home = await mkdtemp(join(tmpdir(), "probox-session-mentions-"));
    process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS = home;
    for (const file of [
      "project/README.md",
      "project/.gitignore",
      "project/docs/Reports/Usage%Report.md",
      "project/docs/Reports/report.csv",
      "project/.git/hidden-git.txt",
      "project/.proboxai-trash/hidden-trash.txt",
      "project/.proboxai-attachments-private/hidden-upload.txt",
      "project/node_modules/hidden-dependency.txt",
      "other-project/hidden-other-project.txt",
    ]) {
      const target = join(home, file);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, "test file contents");
    }
    await symlink(
      join(home, "other-project"),
      join(home, "project", "linked-project"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const module = await Test.createTestingModule({
      controllers: [SessionMentionsController],
      providers: [
        SessionMentionsService,
        { provide: PrismaService, useValue: prisma },
        { provide: WorkspacePathPolicy, useValue: paths },
        { provide: JwtService, useValue: jwt },
      ],
    }).compile();
    app = module.createNestApplication();
    app.setGlobalPrefix("api/v1");
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    await app.init();
  });

  beforeEach(() => {
    jest.clearAllMocks();
    authorize(
      Permissions.SESSIONS_CREATE,
      Permissions.SESSIONS_READ,
      Permissions.PROJECTS_READ,
      Permissions.PROJECT_FILES_READ,
    );
    prisma.project.findFirst.mockResolvedValue(project());
    prisma.projectPlugin.findMany.mockResolvedValue([plugin]);
    prisma.$queryRaw.mockReset().mockResolvedValue([]);
  });

  afterAll(async () => {
    await app?.close();
    if (priorRoots === undefined)
      delete process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS;
    else process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS = priorRoots;
    if (home) await rm(home, { recursive: true, force: true });
  });

  const get = () =>
    request(app.getHttpServer())
      .get(url)
      .set("Authorization", `Bearer ${token}`);

  it("serves resource suggestions through the browser allowlist and publishes both contracts", async () => {
    const response = await get()
      .expect(200)
      .expect("Cache-Control", "no-store");
    expect(response.body).toEqual({
      plugins: [{ ...plugin, name: "notion" }],
      files: expect.arrayContaining([
        { name: ".gitignore", path: ".gitignore" },
        { name: "README.md", path: "README.md" },
        { name: "Usage%Report.md", path: "docs/Reports/Usage%Report.md" },
        { name: "report.csv", path: "docs/Reports/report.csv" },
      ]),
      pluginsTruncated: false,
      filesTruncated: false,
      documents: [],
      tasks: [],
      threads: [],
      documentsTruncated: false,
      tasksTruncated: false,
      threadsTruncated: false,
    });
    expect(response.body.files).toHaveLength(4);
    const doc = SwaggerModule.createDocument(
      app,
      new DocumentBuilder().build(),
    );
    expect(
      doc.paths["/api/v1/sessions/projects/{projectId}/mentions"]?.get,
    ).toMatchObject({
      security: [{ "access-token": [] }],
      parameters: expect.arrayContaining([
        expect.objectContaining({
          name: "trigger",
          schema: expect.objectContaining({ enum: ["@", "$"], default: "$" }),
        }),
        expect.objectContaining({
          name: "q",
          schema: expect.objectContaining({ type: "string", maxLength: 256 }),
        }),
        expect.objectContaining({
          name: "limit",
          schema: expect.objectContaining({ type: "integer", default: 15 }),
        }),
      ]),
    });
    const proxyPath = `sessions/projects/${projectId}/mentions`;
    expect(browserProxyAllowed("GET", proxyPath)).toBe(true);
    expect(browserProxyAllowed("POST", proxyPath)).toBe(false);
  });

  it("routes @ exclusively to the scoped people search", async () => {
    const person = { id: actor.id, name: "Alex Morgan", username: "alex" };
    prisma.$queryRaw.mockResolvedValue([
      person,
      { id: "second", name: "Second", username: null },
    ]);
    expect(
      (
        await get()
          .query({ trigger: "@", q: "Alex Morgan", limit: 1 })
          .expect(200)
      ).body,
    ).toEqual({ people: [person], peopleTruncated: true });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.$queryRaw.mock.calls[0]![0].join(" ")).toContain(
      '"ProjectMember"',
    );
    expect(prisma.projectPlugin.findMany).not.toHaveBeenCalled();
    authorize(Permissions.SESSIONS_CREATE, Permissions.PROJECT_FILES_READ);
    await get().query({ trigger: "@" }).expect(403);
  });

  it("returns bounded Space documents, tasks and threads with separate visibility", async () => {
    prisma.project.findFirst.mockResolvedValue({
      ...project(),
      taskBoard: { id: "board" },
    });
    const doc = { id: "doc", title: "Rollout note", source: "draft" };
    const task = { id: "task", title: "Rollout task" };
    const thread = { id: "thread", title: "Rollout task", taskId: "task" };
    prisma.$queryRaw
      .mockResolvedValueOnce([doc])
      .mockResolvedValueOnce([task])
      .mockResolvedValueOnce([thread]);
    expect(
      (await get().query({ trigger: "$", q: "rollout" }).expect(200)).body,
    ).toMatchObject({
      documents: [doc],
      tasks: [task],
      threads: [thread],
    });
    authorize(Permissions.SESSIONS_MANAGE, Permissions.PROJECTS_READ);
    prisma.$queryRaw.mockClear();
    expect(
      (await get().query({ trigger: "$" }).expect(200)).body.threads,
    ).toEqual([]);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(2);
  });

  it("filters nested file paths literally and requests only scoped plugin metadata", async () => {
    prisma.projectPlugin.findMany.mockResolvedValue([]);
    const response = await get()
      .query({ q: " %REPORT ", path: "docs\\Reports" })
      .expect(200);
    expect(response.body.files).toEqual([
      { name: "Usage%Report.md", path: "docs/Reports/Usage%Report.md" },
    ]);
    expect(prisma.projectPlugin.findMany).toHaveBeenCalledWith({
      where: {
        projectId,
        selector: { contains: "\\%REPORT", mode: "insensitive" },
      },
      select: { id: true, selector: true },
      orderBy: { selector: "asc" },
      take: 16,
    });
    const linked = await get().query({ path: "linked-project" }).expect(200);
    expect(linked.body.files).toEqual([]);
  });

  it("limits each category independently", async () => {
    prisma.projectPlugin.findMany.mockResolvedValue([
      plugin,
      { ...plugin, selector: "other@openai-curated" },
    ]);
    const { body } = await get().query({ limit: 1 }).expect(200);
    expect(body.plugins).toHaveLength(1);
    expect(body.files).toHaveLength(1);
    expect(body).toMatchObject({
      pluginsTruncated: true,
      filesTruncated: true,
      documents: [],
      tasks: [],
      threads: [],
      documentsTruncated: false,
      tasksTruncated: false,
      threadsTruncated: false,
    });
  });

  it("applies current workspace, membership and category permissions", async () => {
    await request(app.getHttpServer()).get(url).expect(401);
    authorize(Permissions.PROJECTS_READ, Permissions.PROJECT_FILES_READ);
    await get().expect(403);
    expect(prisma.project.findFirst).not.toHaveBeenCalled();

    authorize(Permissions.SESSIONS_MANAGE, Permissions.PROJECTS_READ);
    expect((await get().expect(200)).body).toMatchObject({
      plugins: [{ ...plugin, name: "notion" }],
      files: [],
    });
    expect(prisma.project.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: projectId,
          workspaceId: actor.workspaceId,
          department: { workspaceId: actor.workspaceId },
        },
      }),
    );

    authorize(Permissions.SESSIONS_MANAGE, Permissions.PROJECT_FILES_READ);
    prisma.projectPlugin.findMany.mockClear();
    const { body } = await get().expect(200);
    expect(body.plugins).toEqual([]);
    expect(body.files).not.toHaveLength(0);
    prisma.project.findFirst.mockResolvedValue({ ...project(), members: [] });
    await get().expect(404);
    prisma.project.findFirst.mockResolvedValue(null);
    await get().expect(404);
    expect(prisma.projectPlugin.findMany).not.toHaveBeenCalled();
  });

  it("reports unavailable file storage and rejects inactive projects or invalid input", async () => {
    prisma.project.findFirst.mockResolvedValue({
      ...project(),
      directoryName: "missing",
    });
    expect((await get().expect(200)).body).toEqual({
      plugins: [{ ...plugin, name: "notion" }],
      files: [],
      pluginsTruncated: false,
      filesTruncated: true,
      documents: [],
      tasks: [],
      threads: [],
      documentsTruncated: false,
      tasksTruncated: false,
      threadsTruncated: false,
    });
    prisma.project.findFirst.mockResolvedValue({
      ...project(),
      archivedAt: new Date(),
    });
    await get().expect(409);
    prisma.project.findFirst.mockResolvedValue(project());
    await get()
      .query({ q: ["one", "two"] })
      .expect(400);
    await get().query({ limit: 51 }).expect(400);
    await get().query({ trigger: "#" }).expect(400);
    await get().query({ path: "../other-project" }).expect(400);
    await get().query({ q: "\0" }).expect(400);
  });
});
