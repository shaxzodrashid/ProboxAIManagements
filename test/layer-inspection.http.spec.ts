import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { ExecutionContext, INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { JwtAuthGuard } from "../src/auth/auth.guards";
import { PrismaService } from "../src/prisma/prisma.service";
import { LayerInspectionController } from "../src/projects/layer-inspection.controller";
import { WorkspacePathPolicy } from "../src/storage/workspace-path-policy.service";
import {
  layerAnnotationPrompt,
  resolveSessionLayerAnnotations,
  type LayerAnnotationInput,
} from "../src/sessions/layer-annotations";
import {
  protectSessionPrompt,
  sessionExecutionInput,
} from "../src/sessions/session-history";
const request = require("supertest");

const projectId = "11111111-1111-4111-8111-111111111110";
const otherProject = "11111111-1111-4111-8111-111111111111";
const layerId = "lyr_11111111-1111-4111-8111-111111111110";
const actor = "actor";
const permission = "projects.files.read";
const base = `/projects/${projectId}/files/layer-inspection`;
const file = "pilot.psd";

function digest(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("PSD inspection and revision-pinned session notes", () => {
  let app: INestApplication;
  let root: string;
  let revisionId: string;
  let member: boolean;
  let psd: string;
  let expectedPickMap: Buffer;
  let sourceLayerId = layerId;
  const paths = new WorkspacePathPolicy();
  const database = {
    project: {
      findFirst: jest.fn(({ where }) =>
        where.id === projectId && where.workspaceId === "workspace"
          ? Promise.resolve({
              directoryName: "project",
              department: { homePath: root },
              status: "READY",
              members: member ? [{ userId: actor }] : [],
              readAccessEnabled: false,
            })
          : Promise.resolve(null),
      ),
    },
    user: {
      findUnique: jest.fn().mockResolvedValue({
        status: "OPEN",
        workspaceId: "workspace",
        roleAssignments: [
          { role: { permissions: [{ permissionKey: permission }] } },
        ],
      }),
    },
  };

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "psd-inspection-http-"));
    psd = join(root, "project", file);
    await mkdir(join(root, "project"));
    const fixture = process.env.PROBOX_PSD_INSPECTION_FIXTURE;
    if (fixture) {
      await cp(join(fixture, file), psd);
      await cp(join(fixture, file + ".layers"), psd + ".layers", {
        recursive: true,
      });
      const current = JSON.parse(
        await readFile(join(psd + ".layers", "current.json"), "utf8"),
      );
      revisionId = current.revision_id as string;
      const manifest = JSON.parse(
        await readFile(
          join(psd + ".layers", revisionId, "manifest.json"),
          "utf8",
        ),
      );
      sourceLayerId = manifest.layers[0].id as string;
      const { gunzipSync } = await import("node:zlib");
      expectedPickMap = gunzipSync(
        await readFile(join(psd + ".layers", revisionId, "pick-map.u16.gz")),
      );
    } else {
      const image = Buffer.alloc(26);
      image.write("8BPS");
      image.writeUInt16BE(1, 4);
      expectedPickMap = Buffer.from([1, 0, 0, 0]);
      const map = gzipSync(expectedPickMap);
      const manifest = Buffer.from(
        JSON.stringify({
          schema_version: 1,
          document_id: "prj_11111111-1111-4111-8111-111111111110",
          export_id: "exp_11111111-1111-4111-8111-111111111110",
          source_revision: 3,
          psd_sha256: digest(image),
          width: 2,
          height: 1,
          alpha_threshold: 16,
          preview: { sha256: digest(Buffer.alloc(0)) },
          pick_map: {
            encoding: "gzip-u16le-row-major",
            sha256: digest(map),
            decoded_sha256: digest(expectedPickMap),
          },
          layers: [
            { id: layerId, ordinal: 1, name: "Title", bounds: [0, 0, 1, 1] },
          ],
        }),
      );
      revisionId = digest(manifest);
      await mkdir(join(psd + ".layers", revisionId), { recursive: true });
      await writeFile(psd, image);
      await writeFile(
        join(psd + ".layers", "current.json"),
        JSON.stringify({ revision_id: revisionId }),
      );
      await writeFile(
        join(psd + ".layers", revisionId, "manifest.json"),
        manifest,
      );
      await writeFile(
        join(psd + ".layers", revisionId, "pick-map.u16.gz"),
        map,
      );
    }
    jest.spyOn(paths, "allowedRoots").mockReturnValue([root]);
    const module = await Test.createTestingModule({
      controllers: [LayerInspectionController],
      providers: [
        { provide: PrismaService, useValue: database },
        { provide: WorkspacePathPolicy, useValue: paths },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          context.switchToHttp().getRequest().user = {
            id: actor,
            workspaceId: "workspace",
            permissions: [permission],
          };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  beforeEach(() => {
    member = true;
  });

  it("serves the pinned map as gzip over REST and verifies the current PSD", async () => {
    const http = request(app.getHttpServer());
    const ready = await http.get(base).query({ path: file }).expect(200);
    expect(ready.body).toMatchObject({
      status: "ready",
      revisionId,
      fileName: file,
    });
    const map = await http
      .get(base + "/pick-map")
      .query({ path: file, revisionId })
      .expect(200);
    expect(map.headers["content-encoding"]).toBe("gzip");
    expect(map.body).toEqual(expectedPickMap);
    if (process.env.PROBOX_PSD_INSPECTION_FIXTURE) {
      const preview = await http
        .get(base + "/preview")
        .query({ path: file, revisionId })
        .expect(200);
      expect(preview.headers["content-type"]).toMatch(/^image\/png/);
      expect(digest(preview.body)).toBe(ready.body.manifest.preview.sha256);
    }
    const original = await readFile(psd);
    try {
      await writeFile(psd, Buffer.concat([original, Buffer.from([1])]));
      const current = await http.get(base).query({ path: file }).expect(200);
      expect(current.body).toEqual({ status: "unavailable" });
      const retained = await http
        .get(base)
        .query({ path: file, revisionId })
        .expect(200);
      expect(retained.body).toMatchObject({ status: "ready", revisionId });
    } finally {
      await writeFile(psd, original);
    }
  });

  it("rechecks project membership for metadata, assets and submitted annotations", async () => {
    const input: LayerAnnotationInput = {
      type: "psd_layer_ref",
      projectId,
      filePath: file,
      revisionId,
      layerId: sourceLayerId,
      note: "Add space between letters.",
    };
    const resolve = (annotations: LayerAnnotationInput[]) =>
      resolveSessionLayerAnnotations(
        database as never,
        paths,
        actor,
        projectId,
        annotations,
      );
    const context = await resolve([input]);
    expect(context).toEqual([
      expect.objectContaining({
        layer_id: sourceLayerId,
        revision_id: revisionId,
      }),
    ]);
    expect(layerAnnotationPrompt("Review the design", context)).toContain(
      input.note,
    );
    await expect(
      resolve([{ ...input, projectId: otherProject }]),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      resolve([
        { ...input, layerId: "lyr_00000000-0000-0000-0000-000000000000" },
      ]),
    ).rejects.toMatchObject({ status: 409 });

    member = false;
    const http = request(app.getHttpServer());
    await http.get(base).query({ path: file, revisionId }).expect(403);
    await http
      .get(base + "/pick-map")
      .query({ path: file, revisionId })
      .expect(403);
    await expect(resolve([input])).rejects.toMatchObject({ status: 409 });
  });

  it("keeps annotation bodies out of the prompt projection while persisting exact input", () => {
    const key = Buffer.alloc(32, 37).toString("base64url");
    const env = {
      ...process.env,
      SESSION_INPUT_KEYS: JSON.stringify({ fixture: key }),
      SESSION_INPUT_KEY_ID: "fixture",
    };
    const revert = jest.replaceProperty(process, "env", env);
    try {
      const annotations: LayerAnnotationInput[] = [
        {
          type: "psd_layer_ref",
          projectId,
          filePath: file,
          revisionId,
          layerId,
          note: "Only inside encrypted input",
        },
      ];
      const saved = protectSessionPrompt(
        "Review",
        "session",
        "turn",
        false,
        annotations,
      );
      expect(saved.prompt).toBe("Review");
      expect(saved.encryptedPrompt).toMatch(/^v2\./);
      expect(
        sessionExecutionInput({ id: "turn", sessionId: "session", ...saved }),
      ).toEqual({
        prompt: "Review",
        layerAnnotations: annotations,
      });
    } finally {
      revert.restore();
    }
  });
});
