import { randomInt, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import * as path from "node:path";
import { TelegramService } from "../src/telegram/telegram.service";
import { browserProxyAllowed } from "../src/browser-sessions/browser-session.controller";
import {
  createFrontendSessionHarness,
  fixtureDatabaseUrl,
} from "./support/frontend-session-harness";

describe("project browser allowlist", () => {
  it("limits agent message feedback to PUT on one project message", () => {
    const base = `projects/${randomUUID()}/employee/messages`;
    const message = `${base}/${randomUUID()}`;
    for (const verb of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      expect(browserProxyAllowed(verb, message + "/reaction")).toBe(
        verb === "PUT",
      );
      expect(browserProxyAllowed(verb, message + "/reaction/extra")).toBe(
        false,
      );
      expect(browserProxyAllowed(verb, base + "/latest/reaction")).toBe(false);
      expect(browserProxyAllowed(verb, message + "/edit")).toBe(false);
      expect(browserProxyAllowed(verb, message)).toBe(verb === "GET");
    }
  });
  it("exposes only the App Server controls by method and UUID scope", () => {
    const session = `sessions/${randomUUID()}`;
    const turn = `${session}/turns/${randomUUID()}`;
    const routes = [
      [`${session}/next-turn-model`, ["PUT"]],
      [`${session}/goal`, ["GET"]],
      [`${turn}/steer`, ["POST"]],
      [`${turn}/interactions`, ["GET"]],
      [`${turn}/interactions/${randomUUID()}`, ["POST"]],
      [`${turn}/goal`, ["GET", "PUT", "DELETE"]],
      [`${turn}/agents`, ["GET"]],
    ] as const;
    for (const [path, enabled] of routes)
      for (const method of ["GET", "POST", "PUT", "DELETE", "PATCH"]) {
        expect(browserProxyAllowed(method, path)).toBe(
          enabled.some((allowed) => method === allowed),
        );
        expect(browserProxyAllowed(method, `${path}/extra`)).toBe(false);
      }
    expect(browserProxyAllowed("POST", `${session}/turns/latest/steer`)).toBe(
      false,
    );
    expect(browserProxyAllowed("POST", `${turn}/interactions/latest`)).toBe(
      false,
    );
  });

  it("exposes only the catalog collection and single-record commands", () => {
    const collection = "admin/model-catalog/providers/openai/models";
    const model = collection + "/sol-6.2:preview";
    expect(browserProxyAllowed("GET", collection)).toBe(true);
    expect(browserProxyAllowed("POST", collection)).toBe(true);
    expect(browserProxyAllowed("PATCH", model)).toBe(true);
    expect(browserProxyAllowed("DELETE", model)).toBe(false);
    expect(browserProxyAllowed("POST", model)).toBe(false);
    expect(
      browserProxyAllowed(
        "PUT",
        "sessions/" + randomUUID() + "/model-selection",
      ),
    ).toBe(true);
  });
  it("allows authenticated avatar reads without opening profile mutations or other profile data", () => {
    const accountId = randomUUID(),
      assetId = randomUUID();
    const path = `profiles/${accountId}/avatar/${assetId}`;
    expect(browserProxyAllowed("GET", path)).toBe(true);
    for (const method of ["POST", "PUT", "DELETE", "PATCH"])
      expect(browserProxyAllowed(method, path)).toBe(false);
    for (const path of [
      `profiles/${accountId}`,
      `profiles/${accountId}/avatar/not-an-id`,
      `profiles/${accountId}/avatar/${assetId}/extra`,
      "users/me/avatar-uploads",
    ])
      expect(browserProxyAllowed("GET", path)).toBe(false);
  });
  it("allows only creation, readback and read-only selectors", () => {
    const id = randomUUID();
    for (const [method, endpoint] of [
      ["POST", "projects/creation-submissions"],
      ["GET", `projects/creation-submissions/${id}`],
      ["GET", "departments"],
      ["GET", "configuration-templates"],
      ["GET", `configuration-templates/${id}`],
    ])
      expect(browserProxyAllowed(method!, endpoint!)).toBe(true);
    for (const [method, endpoint] of [
      ["POST", "projects"],
      ["DELETE", `projects/${id}`],
      ["POST", "departments"],
      ["PUT", `configuration-templates/${id}`],
      ["GET", "projects/creation-submissions/not-an-id"],
      ["POST", "auth/login"],
    ])
      expect(browserProxyAllowed(method!, endpoint!)).toBe(false);
  });
  it("limits Spaces review operations to exact project routes and methods", () => {
    const root = "projects/" + randomUUID() + "/article-";
    const id = randomUUID();
    const candidates = root + "proposal-candidates",
      reviews = root + "resolution-reviews";
    for (const [method, paths] of [
      ["GET", [candidates, reviews, candidates + "/" + id, reviews + "/" + id]],
      [
        "POST",
        [
          root + "submissions",
          ...["submit", "reviewer-resolution"].map(
            (s) => candidates + "/" + id + "/" + s,
          ),
          ...["approval", "ballot", "publication"].map(
            (s) => reviews + "/" + id + "/" + s,
          ),
        ],
      ],
    ] as const) {
      for (const path of paths) {
        for (const verb of ["GET", "POST", "PUT", "DELETE", "PATCH"])
          expect(browserProxyAllowed(verb, path)).toBe(verb === method);
        expect(browserProxyAllowed(method, path + "/extra")).toBe(false);
        expect(
          browserProxyAllowed(
            method,
            path
              .replace(id, "latest")
              .replace(/^projects\/[^/]+\//, "projects/invalid/"),
          ),
        ).toBe(false);
      }
    }
    expect(browserProxyAllowed("POST", candidates + "/latest/submit")).toBe(
      false,
    );
    expect(browserProxyAllowed("POST", reviews + "/latest/approval")).toBe(
      false,
    );
    expect(browserProxyAllowed("POST", root + "reviews")).toBe(false);
  });
  it("allowlists the directory, published articles and revisioned self-profile flows", () => {
    const id = randomUUID();
    expect(browserProxyAllowed("GET", `projects/${id}/files`)).toBe(true);
    expect(browserProxyAllowed("GET", `projects/${id}/article-tree`)).toBe(
      true,
    );
    const publication = `projects/${id}/article-documents/${id}/publication`;
    const drafts = `projects/${id}/article-drafts`;
    for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
      expect(browserProxyAllowed(method, publication)).toBe(
        ["GET", "DELETE"].includes(method),
      );
      expect(browserProxyAllowed(method, publication + "/extra")).toBe(false);
      expect(browserProxyAllowed(method, `projects/${id}/article-tree`)).toBe(
        method === "GET",
      );
      expect(browserProxyAllowed(method, drafts)).toBe(
        ["GET", "POST"].includes(method),
      );
      expect(browserProxyAllowed(method, `${drafts}/${id}`)).toBe(
        ["GET", "PUT", "DELETE"].includes(method),
      );
      expect(browserProxyAllowed(method, `${drafts}/latest`)).toBe(false);
    }
    expect(
      browserProxyAllowed("POST", `projects/${id}/article-documents`),
    ).toBe(false);
    expect(browserProxyAllowed("GET", "users/me/profile/edit")).toBe(true);
    expect(
      browserProxyAllowed("GET", `users/me/avatar-uploads/${id}/content`),
    ).toBe(true);
    expect(browserProxyAllowed("POST", "users/me/avatar-uploads")).toBe(true);
    expect(browserProxyAllowed("GET", "users/me/audience-picker")).toBe(true);
    expect(browserProxyAllowed("PUT", "users/me/audience-picker")).toBe(false);
    expect(browserProxyAllowed("DELETE", `users/me/avatar-uploads/${id}`)).toBe(
      true,
    );
    expect(
      browserProxyAllowed("GET", `users/me/avatar-uploads/operations/${id}`),
    ).toBe(true);
    expect(browserProxyAllowed("PUT", `users/me/contacts/${id}/alias`)).toBe(
      true,
    );
    expect(browserProxyAllowed("POST", `users/me/contacts/${id}`)).toBe(false);
    expect(browserProxyAllowed("PUT", "users/me/profile/changes")).toBe(true);
    expect(
      browserProxyAllowed("GET", `users/me/profile/operations/${id}`),
    ).toBe(true);
    expect(
      browserProxyAllowed("GET", "users/me/profile/operations/latest"),
    ).toBe(false);
    expect(browserProxyAllowed("PUT", "users/me/profile/edit")).toBe(false);
    expect(browserProxyAllowed("GET", "users/me/profile/changes")).toBe(false);
    expect(browserProxyAllowed("POST", `projects/${id}/files`)).toBe(false);
  });
});
const integration =
  process.env.PROFILE_TEST_DATABASE_URL === fixtureDatabaseUrl
    ? describe
    : describe.skip;
integration("real browser authentication and project creation", () => {
  let f: Awaited<ReturnType<typeof createFrontendSessionHarness>>;
  let origin: string;
  let code = "";
  beforeAll(async () => {
    f = await createFrontendSessionHarness(fixtureDatabaseUrl);
    origin = new URL(f.manifest.baseUrl).origin;
    const grants = [
      "projects.create",
      "articles.create",
      "articles.edit",
      "departments.read",
      "configuration-templates.read",
    ];
    await f.prisma.permission.createMany({
      data: grants.map((key) => ({
        key,
        name: key,
        category: "test",
        description: "Browser creation fixture",
      })),
      skipDuplicates: true,
    });
    const assignment = await f.prisma.userRoleAssignment.findFirstOrThrow({
      where: { userId: f.manifest.userId },
    });
    await f.prisma.rolePermission.createMany({
      data: grants.map((permissionKey) => ({
        roleId: assignment.roleId,
        permissionKey,
      })),
      skipDuplicates: true,
    });
    await f.prisma.department.updateMany({
      where: { workspaceId: f.manifest.workspaceId },
      data: { isDefault: true },
    });
    f.app.get(TelegramService).sendOtp = async (_chat, value) => {
      code = value;
    };
  });
  afterAll(async () => {
    await f?.close();
  });
  function client() {
    let cookie = "",
      csrf = "";
    return {
      async call(
        endpoint: string,
        method = "GET",
        body?: unknown,
        headers: Record<string, string> = {},
      ) {
        const response = await fetch(f.manifest.baseUrl + endpoint, {
          method,
          headers: {
            Origin: origin,
            Cookie: cookie,
            ...(method === "GET"
              ? {}
              : { "Content-Type": "application/json", "X-CSRF-Token": csrf }),
            ...headers,
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        });
        if (response.headers.get("set-cookie"))
          cookie = response.headers.get("set-cookie")!.split(";")[0]!;
        const raw = await response.text();
        const value = raw ? JSON.parse(raw) : null;
        if (value?.csrfToken) csrf = value.csrfToken;
        return { status: response.status, value, response };
      },
      async login(
        username = f.manifest.username,
        password = f.manifest.password,
      ) {
        await this.call("/browser/session");
        return this.call("/browser/login", "POST", { username, password });
      },
    };
  }
  it("creates, revises and removes a large private Spaces draft through the browser gateway", async () => {
    const c = client();
    expect((await c.login()).status).toBe(200);
    const project = `/browser/api/projects/${f.manifest.projectId}`;
    const collection = project + "/article-drafts";
    const id = randomUUID();
    const draft = {
      id,
      title: "First article",
      text: "Initial draft\n".repeat(10_000),
    };
    const update = { title: "Revised title", text: "Edited draft" };
    const read = await c.call(collection);
    expect(read.status).toBe(200);
    const revision = read.value.revision;
    const before = { "If-Match": `"${revision}"` };
    expect((await c.call(collection, "POST", draft, before)).status).toBe(201);
    expect((await c.call(collection + "/" + id)).value.text).toBe(draft.text);
    expect(
      (await c.call(collection + "/" + id, "PUT", update, before)).status,
    ).toBe(409);
    const after = { "If-Match": `"${revision + 1}"` };
    expect(
      (await c.call(collection + "/" + id, "PUT", update, after)).status,
    ).toBe(200);
    expect((await c.call(collection + "/" + id)).value).toMatchObject({
      id,
      ...update,
      revision: revision + 2,
    });
    const published = await c.call(project + "/article-tree");
    expect(published.status).toBe(200);
    expect(published.value.forest.readingOrder).not.toContain(id);
    const path = collection + "/" + id;
    expect((await c.call(path, "DELETE", {}, after)).status).toBe(409);
    const removed = await c.call(
      path,
      "DELETE",
      {},
      {
        "If-Match": `"${revision + 2}"`,
      },
    );
    expect(removed.status).toBe(200);
    expect(removed.value.readingOrder).not.toContain(id);
    expect((await c.call(path)).status).toBe(404);
  });
  it("atomically submits a saved draft, freezes reviewers and publishes only the reviewed snapshot", async () => {
    const c = client();
    expect((await c.login()).status).toBe(200);
    const project = "/browser/api/projects/" + f.manifest.projectId;
    const drafts = project + "/article-drafts",
      tree = project + "/article-tree",
      submissions = project + "/article-submissions";
    const id = randomUUID(),
      reviewId = randomUUID();
    const before = (await c.call(drafts)).value.revision;
    const match = (n: number) => ({ "If-Match": '"' + n + '"' });
    const draft = { id, title: "A reviewed article", text: "Frozen text" };
    for (const title of ["   ", "one\ntwo", "📝".repeat(101)])
      expect(
        (await c.call(drafts, "POST", { ...draft, title }, match(before)))
          .status,
      ).toBe(400);
    expect((await c.call(drafts, "POST", draft, match(before))).status).toBe(
      201,
    );
    const input = {
      id: randomUUID(),
      documentId: id,
      sourceArticleId: id,
      baseVersionId: null,
      baseForestRevision: 0,
      positions: [{ id, parentId: null }],
      readingOrder: [id],
    };
    const revision = match(before + 1);
    expect(
      (
        await c.call(submissions, "POST", input, {
          ...revision,
          "X-CSRF-Token": "invalid",
        })
      ).status,
    ).toBe(403);
    expect((await c.call(submissions, "POST", input)).status).toBe(428);
    expect(
      (
        await c.call(
          submissions,
          "POST",
          { ...input, positions: [input.positions] },
          revision,
        )
      ).status,
    ).toBe(400);
    expect(
      (await c.call(submissions, "POST", input, match(before))).status,
    ).toBe(409);
    expect(
      (
        await c.call(
          submissions,
          "POST",
          { ...input, sourceArticleId: randomUUID() },
          revision,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await c.call(
          submissions,
          "POST",
          { ...input, readingOrder: [] },
          revision,
        )
      ).status,
    ).toBe(400);
    expect(
      await f.prisma.articleDocument.findUnique({ where: { id } }),
    ).toBeNull();
    const result = await c.call(submissions, "POST", input, revision);
    expect(result.status).toBe(201);
    expect(result.value).toMatchObject({
      id: input.id,
      documentId: id,
      state: "QUEUED_FOR_REVIEW",
      revision: 1,
      comparison: { after: { article: draft } },
    });
    expect((await c.call(submissions, "POST", input, revision)).status).toBe(
      409,
    );
    expect(
      (await c.call(project + "/article-proposal-candidates")).value.items,
    ).toEqual([expect.objectContaining({ id: input.id, title: draft.title })]);
    const candidate = project + "/article-proposal-candidates/" + input.id;
    expect((await c.call(candidate)).value.state).toBe("QUEUED_FOR_REVIEW");
    expect(
      (
        await c.call(
          drafts + "/" + id,
          "PUT",
          { title: draft.title, text: "Newer private edit" },
          revision,
        )
      ).status,
    ).toBe(200);
    expect((await c.call(tree)).value.documents).toEqual([]);
    const dispatch = candidate + "/reviewer-resolution",
      selection = { id: reviewId, voterIds: [f.manifest.userId] };
    expect((await c.call(dispatch, "POST", selection, match(0))).status).toBe(
      409,
    );
    expect((await c.call(dispatch, "POST", selection, match(1))).status).toBe(
      201,
    );
    const reviews = project + "/article-resolution-reviews",
      review = reviews + "/" + reviewId;
    expect((await c.call(reviews)).value.items).toEqual([
      expect.objectContaining({
        id: reviewId,
        title: draft.title,
        phase: "RESOLVING",
      }),
    ]);
    expect(
      (await c.call(review)).value.materialization.comparison.after.article,
    ).toEqual(draft);
    expect((await c.call(tree)).value.documents).toEqual([]);
    const approval = await c.call(
      review + "/approval",
      "POST",
      { approved: true },
      match(0),
    );
    expect(approval.status).toBe(201);
    expect(approval.value.publication).toMatchObject({
      state: "PUBLISHED",
      number: 1,
    });
    expect(
      (
        await c.call(
          review + "/approval",
          "POST",
          { approved: false },
          match(0),
        )
      ).status,
    ).toBe(409);
    const head = project + "/article-documents/" + id + "/publication";
    expect((await c.call(head)).value.article).toEqual(draft);
    const edit = {
      ...input,
      id: randomUUID(),
      baseVersionId: approval.value.publication.versionId,
      baseForestRevision: 1,
    };
    expect(
      (
        await c.call(
          submissions,
          "POST",
          { ...edit, baseForestRevision: 0 },
          match(before + 2),
        )
      ).status,
    ).toBe(409);
    expect(
      (await c.call(submissions, "POST", edit, match(before + 2))).value
        .comparison.before.article,
    ).toEqual(draft);
    expect((await c.call(head)).value.article).toEqual(draft);
    expect((await c.call(head, "DELETE", {})).status).toBe(428);
    expect((await c.call(head, "DELETE", {}, match(0))).status).toBe(409);
    expect((await c.call(head, "DELETE", {}, match(1))).value.code).toBe(
      "ARTICLE_QUEUE_BLOCKED",
    );
    const editReviewId = randomUUID();
    const editDispatch =
      project +
      "/article-proposal-candidates/" +
      edit.id +
      "/reviewer-resolution";
    expect(
      (
        await c.call(
          editDispatch,
          "POST",
          { ...selection, id: editReviewId },
          match(1),
        )
      ).status,
    ).toBe(201);
    expect((await c.call(head, "DELETE", {}, match(1))).value.code).toBe(
      "ARTICLE_QUEUE_BLOCKED",
    );
    const reject = await c.call(
      reviews + "/" + editReviewId + "/approval",
      "POST",
      { approved: false },
      match(0),
    );
    expect(reject.status).toBe(201);
    const removed = await c.call(head, "DELETE", {}, match(1));
    expect(removed.status).toBe(200);
    expect(removed.value).toEqual({
      revision: 2,
      forest: { format: 1, articles: [], readingOrder: [] },
      documents: [],
    });
    expect((await c.call(tree)).value).toEqual(removed.value);
    expect((await c.call(head)).status).toBe(404);
    expect((await c.call(drafts + "/" + id)).value.text).toBe(
      "Newer private edit",
    );
    expect(
      (await c.call(review + "/publication", "POST", {})).value.publication
        .versionId,
    ).toBe(approval.value.publication.versionId);
    expect((await c.call(head)).status).toBe(404);
  });
  it("signs in, creates once, reads committed metadata and directories, and preserves guards", async () => {
    const c = client();
    expect((await c.login()).status).toBe(200);
    const departments = await c.call("/browser/api/departments");
    expect(departments.status).toBe(200);
    const departmentId = departments.value[0].id;
    expect(
      (
        await c.call(
          `/browser/api/configuration-templates?departmentId=${departmentId}`,
        )
      ).value,
    ).toEqual([]);
    const input = {
      requestId: randomUUID(),
      name: "Browser created " + randomUUID().slice(0, 8),
      description: "  Verified via browser cookie  ",
      readAccessEnabled: false,
      departmentId,
    };
    expect(
      (
        await c.call(
          "/browser/api/projects/creation-submissions",
          "POST",
          input,
          { "X-CSRF-Token": "wrong" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await c.call(
          "/browser/api/projects/creation-submissions",
          "POST",
          input,
          { Origin: "https://foreign.test" },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await c.call("/browser/api/projects/creation-submissions", "POST", {
          ...input,
          workspaceId: f.manifest.workspaceId,
        })
      ).status,
    ).toBe(400);
    const created = await c.call(
      "/browser/api/projects/creation-submissions",
      "POST",
      input,
    );
    expect(created.status).toBe(202);
    expect(created.value).toMatchObject({
      state: "COMPLETED",
      requestId: input.requestId,
      willReplay: false,
    });
    const again = await c.call(
      "/browser/api/projects/creation-submissions",
      "POST",
      input,
    );
    expect(again.value.projectId).toBe(created.value.projectId);
    expect(
      (
        await c.call(
          `/browser/api/projects/creation-submissions/${input.requestId}`,
        )
      ).value.projectId,
    ).toBe(created.value.projectId);
    expect(
      (await c.call("/browser/api/projects")).value.some(
        (p: { id: string }) => p.id === created.value.projectId,
      ),
    ).toBe(true);
    expect(
      (await c.call(`/browser/api/projects/${created.value.projectId}`)).value,
    ).toMatchObject({
      name: input.name,
      description: "Verified via browser cookie",
      readAccessEnabled: false,
      isMember: true,
      status: "READY",
    });
    expect(
      await f.prisma.project.count({
        where: { workspaceId: f.manifest.workspaceId, name: input.name },
      }),
    ).toBe(1);
    expect(
      (
        await fs.stat(path.join(path.dirname(f.manifest.directory), input.name))
      ).isDirectory(),
    ).toBe(true);
    expect(created.response.headers.get("cache-control")).toBe("no-store");
    expect(
      (
        await c.call("/browser/api/projects/creation-submissions", "POST", {
          ...input,
          name: "different",
        })
      ).status,
    ).toBe(409);
    const assignment = await f.prisma.userRoleAssignment.findFirstOrThrow({
      where: { userId: f.manifest.userId },
    });
    await f.prisma.rolePermission.delete({
      where: {
        roleId_permissionKey: {
          roleId: assignment.roleId,
          permissionKey: "projects.read",
        },
      },
    });
    try {
      expect((await c.call("/browser/api/projects")).status).toBe(403);
      expect(
        (
          await c.call(
            `/browser/api/projects/creation-submissions/${input.requestId}`,
          )
        ).status,
      ).toBe(200);
    } finally {
      await f.prisma.rolePermission.create({
        data: { roleId: assignment.roleId, permissionKey: "projects.read" },
      });
    }
  });
  it("completes activation and recovery with real OTP validation and session-bound handles", async () => {
    const phoneNumber = "+99890" + randomInt(1000000, 9999999);
    const user = await f.prisma.user.create({
      data: {
        workspaceId: f.manifest.workspaceId,
        phoneNumber,
        fullName: "Browser activation fixture",
        firstName: "Browser",
        lastName: "fixture",
        status: "PENDING",
        verifiedAt: new Date(),
        telegramChatId: BigInt(randomInt(100000000, 999999999)),
      },
    });
    const c = client();
    await c.call("/browser/session");
    const send = { phoneNumber, locale: "EN" };
    expect(
      (
        await c.call("/browser/auth/registration/otp/send", "POST", send, {
          Origin: "https://foreign.test",
        })
      ).status,
    ).toBe(403);
    expect(
      (await c.call("/browser/auth/registration/otp/send", "POST", send))
        .status,
    ).toBe(200);
    expect(
      (
        await c.call("/browser/auth/registration/otp/verify", "POST", {
          phoneNumber,
          code: "000000",
        })
      ).status,
    ).toBe(401);
    const verified = await c.call(
      "/browser/auth/registration/otp/verify",
      "POST",
      { phoneNumber, code },
    );
    expect(verified.status).toBe(200);
    expect(verified.value.temporaryToken).toMatch(/^[A-Za-z0-9_-]{64}$/);
    const grant = verified.value.temporaryToken;
    const username = "activated-" + randomUUID().slice(0, 8),
      password = "Fixture-Password-42!";
    const credentials = { username, password, passwordConfirmation: password };
    expect(
      (
        await c.call(
          `/browser/auth/usernames/availability?username=${username}`,
        )
      ).value.available,
    ).toBe(true);
    const other = client();
    await other.call("/browser/session");
    expect(
      (
        await other.call("/browser/auth/registration", "POST", credentials, {
          "X-Browser-Grant": grant,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await c.call("/auth/registration", "POST", credentials, {
          Authorization: "Bearer " + grant,
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await c.call(
          "/browser/auth/password-reset",
          "POST",
          { password, passwordConfirmation: password },
          { "X-Browser-Grant": grant },
        )
      ).status,
    ).toBe(401);
    expect(
      (
        await c.call("/browser/auth/registration", "POST", credentials, {
          "X-Browser-Grant": grant,
        })
      ).status,
    ).toBe(200);
    expect(
      (await f.prisma.user.findUniqueOrThrow({ where: { id: user.id } }))
        .status,
    ).toBe("OPEN");
    expect(
      (
        await c.call("/browser/auth/registration", "POST", credentials, {
          "X-Browser-Grant": grant,
        })
      ).status,
    ).toBe(401);
    const signed = await c.login(username, password);
    expect(signed.status).toBe(200);
    expect(JSON.stringify(signed.value)).not.toMatch(
      /accessToken|refreshToken|passwordHash/,
    );
    const recovery = client();
    await recovery.call("/browser/session");
    expect(
      (
        await recovery.call(
          "/browser/auth/password-reset/otp/send",
          "POST",
          send,
        )
      ).status,
    ).toBe(200);
    const resetGrant = await recovery.call(
      "/browser/auth/password-reset/otp/verify",
      "POST",
      { phoneNumber, code },
    );
    const next = "Changed-Password-43!";
    expect(
      (
        await recovery.call(
          "/browser/auth/password-reset",
          "POST",
          { password: next, passwordConfirmation: next },
          { "X-Browser-Grant": resetGrant.value.temporaryToken },
        )
      ).status,
    ).toBe(200);
    expect((await c.call("/browser/api/projects")).status).toBe(401);
    expect((await recovery.login(username, password)).status).toBe(401);
    expect((await recovery.login(username, next)).status).toBe(200);
  });
});
