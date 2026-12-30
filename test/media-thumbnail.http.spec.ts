import { ExecutionContext, INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { JwtAuthGuard } from "../src/auth/auth.guards";
import { browserProxyAllowed } from "../src/browser-sessions/browser-session.controller";
import { RedisCache, type CacheRead } from "../src/cache/redis-cache";
import { EmployeesController } from "../src/employees/employees.controller";
import { EmployeesService } from "../src/employees/employees.service";
import { LibraryController } from "../src/library/library.controller";
import { LibraryAssets } from "../src/library/library-assets.service";
import { LibraryCatalog } from "../src/library/library-catalog.service";
import { LibrarySessions } from "../src/library/library-sessions.service";
import { hash } from "../src/library/library-policy";
const request = require("supertest");
const sharp: typeof import("sharp").default = require("sharp");

describe("inbox thumbnails", () => {
  const p = randomUUID(),
    id = randomUUID();
  const actor = {
    workspaceId: randomUUID(),
    id: randomUUID(),
    permissions: [
      "projects.read",
      "employees.manage-own",
      "projects.files.read",
    ],
  };
  const attachment = `/projects/${p}/employee/attachments/${id}`;
  const revision = `/projects/${p}/library/revisions/${id}`;
  let app: INestApplication;
  let input: Buffer, name: string, allowed: boolean, digest: string;
  const openStream = jest.fn(async () => Readable.from(input));
  const preview = jest.fn();
  const getObject = jest.fn(),
    headObject = jest.fn();
  const getAttachment = jest.fn(({ select }) =>
    allowed
      ? {
          name,
          size: input.length,
          sha256: digest,
          message: { resultWork: null },
          ...(select.bytes && { bytes: input }),
        }
      : null,
  );
  const tx = {
    $queryRaw: async () => [actor],
    projectEmployee: { findUnique: async () => ({ id }) },
    employeeAttachment: { findFirst: getAttachment },
    libraryRevision: {
      findFirst: async () =>
        allowed
          ? {
              id,
              requestedName: name,
              size: input.length,
              sha256: digest,
              objectKey: "private",
            }
          : null,
    },
  };
  const entries = new Map<string, unknown>();
  const remember = jest.fn(
    async (spec: CacheRead<unknown>, load: () => Promise<unknown>) => {
      const key = JSON.stringify(spec.key);
      const current = entries.get(key);
      if (spec.accept(current)) return current;
      const value = await load();
      expect(spec.accept(value)).toBe(true);
      entries.set(key, value);
      return value;
    },
  );
  beforeAll(async () => {
    const catalog = {
      scope: (_a: string, _p: string, fn: any) => fn(tx),
      db: { libraryPreview: { findUnique: preview } },
    };
    const employees = new EmployeesService(
      { $transaction: (fn: any) => fn(tx) } as any,
      {} as any,
    );
    const module = await Test.createTestingModule({
      controllers: [EmployeesController, LibraryController],
      providers: [
        { provide: EmployeesService, useValue: employees },
        { provide: LibraryCatalog, useValue: catalog },
        {
          provide: LibraryAssets,
          useValue: new LibraryAssets(
            catalog as any,
            { openStream, headObject, getObject } as any,
          ),
        },
        { provide: LibrarySessions, useValue: {} },
        { provide: RedisCache, useValue: { remember } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate(context: ExecutionContext) {
          context.switchToHttp().getRequest().user = actor;
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    await app.listen(0, "127.0.0.1");
  });
  afterAll(async () => app?.close());
  beforeEach(async () => {
    allowed = true;
    name = "source.png";
    input = await sharp({
      create: { width: 1080, height: 1350, channels: 3, background: "#b01fac" },
    })
      .png()
      .toBuffer();
    digest = hash(input);
    entries.clear();
    jest.clearAllMocks();
  });

  it.each([
    [attachment, attachment],
    [revision, revision + "/download"],
  ])(
    "serves WebP at %s and keeps downloads byte-identical",
    async (root, download) => {
      const url = root + "/thumbnail";
      expect(browserProxyAllowed("GET", url.slice(1))).toBe(true);
      for (const method of ["POST", "DELETE", "PUT", "PATCH"])
        expect(browserProxyAllowed(method, url.slice(1))).toBe(false);
      const http = request(app.getHttpServer());
      const thumb = await http
        .get(url)
        .expect(200)
        .expect("Content-Type", "image/webp")
        .expect("Cache-Control", "private, no-store");
      expect(await sharp(thumb.body).metadata()).toMatchObject({
        format: "webp",
        width: 410,
        height: 512,
      });
      expect(thumb.body.length).toBeLessThan(input.length);
      const again = await http.get(url).expect(200);
      expect(again.body).toEqual(thumb.body);
      if (root === attachment) {
        expect(
          getAttachment.mock.calls.filter(([arg]) => arg.select.bytes),
        ).toHaveLength(1);
      } else expect(openStream).toHaveBeenCalledTimes(1);
      const file = await http
        .get(download)
        .expect(200)
        .expect("Content-Type", "application/octet-stream")
        .expect("Content-Disposition", /attachment.*source.png/);
      expect(file.body).toEqual(input);
      allowed = false;
      await http.get(url).expect(404);
      expect(remember).toHaveBeenCalledTimes(2);
    },
  );

  it("denies access revoked while rendering and rejects mismatched content", async () => {
    const http = request(app.getHttpServer());
    openStream.mockImplementationOnce(async () => {
      allowed = false;
      return Readable.from(input);
    });
    await http.get(revision + "/thumbnail").expect(404);
    allowed = true;
    digest = "0".repeat(64);
    await http.get(revision + "/thumbnail").expect(404);
    name = "notes.pdf";
    await http.get(revision + "/thumbnail").expect(404);
    expect(openStream).toHaveBeenCalledTimes(2);
  });

  it("uses the verified library raster when present, even on a cold cache", async () => {
    const png = await sharp(input)
      .resize(640, 640, { fit: "inside" })
      .png()
      .toBuffer();
    preview.mockResolvedValueOnce({
      state: "ready",
      objectKey: `previews/${id}/${hash(png)}`,
    });
    headObject.mockResolvedValueOnce({ ContentLength: png.length });
    getObject.mockResolvedValueOnce(png);
    await request(app.getHttpServer())
      .get(revision + "/thumbnail")
      .expect(200)
      .expect("Content-Type", "image/webp");
    expect(getObject).toHaveBeenCalledTimes(1);
    expect(openStream).not.toHaveBeenCalled();
  });

  it("does not reuse a cached value from another source", async () => {
    const http = request(app.getHttpServer());
    await http.get(attachment + "/thumbnail").expect(200);
    const item = [...entries.values()][0];
    await http.get(revision + "/thumbnail").expect(200);
    const key = [...entries.keys()][1]!;
    entries.set(key, item);
    await http.get(revision + "/thumbnail").expect(200);
    expect(openStream).toHaveBeenCalledTimes(2);
  });

  it.each(["broken.mp4", "invalid.png", "notes.pdf"])(
    "leaves %s downloadable when no thumbnail can be rendered",
    async (filename) => {
      const http = request(app.getHttpServer());
      name = filename;
      input = Buffer.from("Unsupported media fixture");
      digest = hash(input);
      await http.get(revision + "/thumbnail").expect(404);
      expect(entries.size).toBe(0);
      const file = await http.get(revision + "/download").expect(200);
      expect(file.body).toEqual(input);
    },
  );

  // Run against the same FFmpeg executable that will serve production posters.
  const ffmpeg = process.env.PROBOXAI_THUMBNAIL_FFMPEG;
  (ffmpeg ? it : it.skip).each(["mp4", "mov", "webm"])(
    "extracts a WebP poster and retains the original %s",
    async (ext) => {
      name = "clip." + ext;
      input = execFileSync(ffmpeg!, [
        "-loglevel",
        "error",
        "-f",
        "lavfi",
        "-i",
        "color=c=green:s=640x360:d=0.1",
        ...(ext === "webm"
          ? ["-c:v", "libvpx", "-f", "webm"]
          : [
              "-c:v",
              "mpeg4",
              "-f",
              ext,
              "-movflags",
              "frag_keyframe+empty_moov",
            ]),
        "pipe:1",
      ]);
      digest = hash(input);
      const http = request(app.getHttpServer());
      const frame = await http.get(revision + "/thumbnail").expect(200);
      expect(await sharp(frame.body).metadata()).toMatchObject({
        format: "webp",
        width: 512,
        height: 288,
      });
      const file = await http.get(revision + "/download").expect(200);
      expect(file.body).toEqual(input);
    },
  );
});
