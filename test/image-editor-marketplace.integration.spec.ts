import { JwtService } from "@nestjs/jwt";
import { Test } from "@nestjs/testing";
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { JwtAuthGuard, PermissionsGuard } from "../src/auth/auth.guards";
import { PluginConnections } from "../src/plugins/plugin-connections";
import { PluginPackages } from "../src/plugins/plugin-packages";
import { profileId } from "../src/plugins/plugin-types";
import { PluginWorker } from "../src/plugins/plugin-worker";
import { ProjectPluginsController } from "../src/plugins/project-plugins.controller";
import { ProjectPlugins } from "../src/plugins/project-plugins.service";
import { PrismaService } from "../src/prisma/prisma.service";
const request = require("supertest");

const image = process.env.PROBOXAI_PLUGIN_TEST_IMAGE;
const database = process.env.PROBOXAI_PLUGIN_TEST_DATABASE;
const selector = "image-editor@image-editor-local";
(image && database ? it : it.skip)(
  "discovers Image Editor in fresh project catalogs and independently installs, uses, and removes it over HTTP",
  async () => {
    const url = new URL(database!);
    if (url.hostname !== "127.0.0.1" || url.username !== "plugin_fixture")
      throw new Error("Use the disposable plugin_fixture database");
    const db = new PrismaService({ datasourceUrl: database });
    const jwt = new JwtService({ secret: randomBytes(32) });
    const module = await Test.createTestingModule({
      controllers: [ProjectPluginsController],
      providers: [
        ProjectPlugins,
        PluginWorker,
        PluginPackages,
        PluginConnections,
        JwtAuthGuard,
        PermissionsGuard,
        { provide: JwtService, useValue: jwt },
        { provide: PrismaService, useValue: db },
      ],
    }).compile();
    const app = module.createNestApplication();
    app.setGlobalPrefix("api/v1");
    const workspaceId = randomUUID();
    const userId = randomUUID();
    const projectIds = [randomUUID(), randomUUID()] as const;
    const previousImage = process.env.PROBOXAI_PLUGIN_IMAGE;
    process.env.PROBOXAI_PLUGIN_IMAGE = image;
    try {
      await app.init();
      await db.workspace.create({
        data: { id: workspaceId, slug: workspaceId },
      });
      const role = await db.role.create({
        data: {
          workspaceId,
          key: "manager",
          name: "Manager",
          permissions: {
            create: ["projects.read", "projects.update"].map((key) => ({
              permission: {
                connectOrCreate: {
                  where: { key },
                  create: {
                    key,
                    name: key,
                    description: key,
                    category: "projects",
                  },
                },
              },
            })),
          },
        },
      });
      await db.user.create({
        data: {
          id: userId,
          workspaceId,
          phoneNumber: userId,
          fullName: "Editor tester",
          status: "OPEN",
          roleAssignments: { create: { roleId: role.id } },
        },
      });
      const team = await db.department.create({
        data: {
          workspaceId,
          name: "Editors",
          slug: "editors",
          homePath: "/workspace",
        },
      });
      await db.project.createMany({
        data: projectIds.map((id) => ({
          id,
          workspaceId,
          departmentId: team.id,
          directoryName: id,
          name: id,
          creatorId: userId,
        })),
      });
      const api = request(app.getHttpServer());
      const auth =
        "Bearer " + jwt.sign({ id: userId, workspaceId, type: "access" });
      const projectUrl = (id: string) => "/api/v1/projects/" + id + "/plugins";
      const first = projectUrl(projectIds[0]);
      const second = projectUrl(projectIds[1]);
      const catalogEntry = async (project: string) => {
        const { body } = await api
          .get(project + "/catalog")
          .set("authorization", auth)
          .expect(200);
        return body.find(
          (item: { selector: string }) => item.selector === selector,
        );
      };
      const install = async (project: string) =>
        (
          await api
            .put(project)
            .set("authorization", auth)
            .send({ selector, expectedVersion: "0.9.1+probox.1" })
            .expect(200)
        ).body;
      for (const project of [first, second])
        expect(await catalogEntry(project)).toMatchObject({
          displayName: "Image Editor",
          installationId: null,
        });
      const a = await install(first);
      expect(a.inventory.skills.length).toBeGreaterThan(0);
      expect((await install(first)).id).toBe(a.id);
      expect((await catalogEntry(second)).installationId).toBeNull();
      const b = await install(second);
      expect(b.id).not.toBe(a.id);
      const { body: caps } = await api
        .get(second + "/" + b.id + "/capabilities")
        .set("authorization", auth)
        .expect(200);
      expect(caps.servers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            name: "image-editor",
            tools: expect.objectContaining({
              workspace_register: expect.any(Object),
              export_png: expect.any(Object),
              export_psd: expect.any(Object),
            }),
          }),
        ]),
      );
      await api
        .delete(first + "/" + a.id)
        .set("authorization", auth)
        .expect(204);
      expect((await catalogEntry(first)).installationId).toBeNull();
      expect((await catalogEntry(second)).installationId).toBe(b.id);
    } finally {
      if (previousImage === undefined) delete process.env.PROBOXAI_PLUGIN_IMAGE;
      else process.env.PROBOXAI_PLUGIN_IMAGE = previousImage;
      await db.project.deleteMany({ where: { workspaceId } });
      await db.user.deleteMany({ where: { workspaceId } });
      await db.workspace.deleteMany({ where: { id: workspaceId } });
      await app.close();
      for (const projectId of projectIds)
        execFileSync(
          "docker",
          [
            "volume",
            "rm",
            "--force",
            "probox-plugin-" + profileId({ projectId, userId }),
          ],
          { stdio: "ignore" },
        );
    }
  },
  300000,
);
