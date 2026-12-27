import type { INestApplication } from "@nestjs/common";
import { randomUUID as uuid } from "node:crypto";
import type { PrismaService } from "../src/prisma/prisma.service";
import { EmployeeModel } from "../src/employees/employee-model";
import {
  digest,
  prepareAttachment,
} from "../src/employees/employee-attachments";
import type { ProResponse } from "../src/employees/employee-pro-contract";
import { LibraryStorage } from "../src/library/library-storage";
import { pdf } from "./employee-pdf";
const request = require("supertest");

export async function replayDeliveries(
  db: PrismaService,
  app: INestApplication,
  projectId: string,
  ownerId: string,
  drain: () => Promise<void>,
) {
  const api = request(app.getHttpServer());
  const root = "/projects/" + projectId + "/employee";
  const peer = (r: any) => r.set("x-peer", "1");
  const inbox = async () => (await peer(api.get(root)).expect(200)).body;
  const send = async (text: string, extra = {}, received?: Date) => {
    const accepted = (
      await peer(api.post(root + "/messages"))
        .send({ requestId: uuid(), text, timezone: "Asia/Tashkent", ...extra })
        .expect(201)
    ).body;
    if (received)
      await db.employeeMessage.update({
        where: { id: accepted.messageId },
        data: { createdAt: received },
      });
    await drain();
    return accepted;
  };
  const reply = async (messageId: string) =>
    (await inbox()).messages.find(
      (m: any) =>
        m.replyToId === messageId &&
        m.role === "employee" &&
        m.attachments.length,
    );
  const model = app.get(EmployeeModel);
  const pro = jest.spyOn(model, "pro");
  const writer = jest.spyOn(model, "generate");
  const router = jest.spyOn(model, "decide");
  const bytes = pdf();
  const storage = jest
    .spyOn(app.get(LibraryStorage), "verified")
    .mockResolvedValue(bytes);
  const output = (value: ProResponse) => ({
    value,
    inputTokens: 20,
    outputTokens: 5,
  });
  const script = (...values: ProResponse[]) => {
    for (const value of values) pro.mockResolvedValueOnce(output(value));
  };
  const find = { tool: "delivery.search", q: ".pdf", day: "2026-12-21" };
  const deliver = { answer: "Here is Monday's report.", resend: ["D1"] };
  const settings = {
    name: "Robin",
    mandate: "Prepare reports.",
    paused: false,
    capabilities: ["analysis", "search"],
    expectedRevision: 0,
    decisionProvider: "off",
  };
  const { workspaceId } = await db.project.findUniqueOrThrow({
    where: { id: projectId },
  });
  const role = await db.role.findFirstOrThrow({
    where: { workspaceId, key: "employee-test" },
  });
  const key = "projects.files.read";
  const grant = { roleId: role.id, permissionKey: key };
  await db.permission.upsert({
    where: { key },
    create: { key, name: key, category: "Fixture", description: "Synthetic" },
    update: {},
  });
  const added = await db.rolePermission.createMany({
    data: [grant],
    skipDuplicates: true,
  });
  const old = process.env.PROBOXAI_EMPLOYEE_PRO_PROJECTS;
  const oldRenderer = process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON;
  const renderer = process.env.EMPLOYEE_TEST_PDF_PYTHON;
  process.env.PROBOXAI_EMPLOYEE_PRO_PROJECTS = projectId;
  const entryId = uuid();
  const rootEntry = await db.libraryEntry.createMany({
    data: [
      {
        id: projectId,
        projectId,
        ownerId,
        kind: "root",
        name: "Library",
        nameKey: "library",
      },
    ],
    skipDuplicates: true,
  });
  let employeeId: string | undefined;
  let otherTopic: string | undefined;
  try {
    const saved = (await peer(api.put(root)).send(settings).expect(200)).body;
    employeeId = saved.id;
    const name = "Weekly report.pdf";
    await db.libraryEntry.create({
      data: {
        id: entryId,
        parentId: projectId,
        ancestors: [projectId],
        projectId,
        ownerId,
        name,
        nameKey: name.toLowerCase(),
        kind: "file",
      },
    });
    const revision = (content: Buffer, createdAt: Date) =>
      db.libraryRevision.create({
        data: {
          id: uuid(),
          projectId,
          entryId,
          requestedName: name,
          objectKey: "fixture/" + uuid(),
          authorId: ownerId,
          createdAt,
          size: content.length,
          sha256: digest(content),
        },
      });
    const first = await revision(bytes, new Date("2026-12-20T19:30:00Z"));
    script(
      { tool: "file.inspect", revisionId: first.id },
      { answer: "Report attached.", revisionIds: [first.id] },
    );
    const monday = await send("Send the weekly report PDF.");
    const original = await reply(monday.messageId);
    expect(original?.attachments).toMatchObject([
      { libraryRevisionId: first.id, sha256: first.sha256 },
    ]);
    const file = original.attachments[0];
    // Sunday UTC, Monday in the owner's timezone. Move it outside both recent
    // history windows and add newer bytes under the very same filename.
    await db.employeeMessage.update({
      where: { id: original.id },
      data: { createdAt: new Date("2026-12-20T20:30:00Z") },
    });
    const revisedBytes = pdf("Updated PDF");
    const revised = await revision(
      revisedBytes,
      new Date("2026-12-23T09:00:00Z"),
    );
    storage.mockResolvedValueOnce(revisedBytes);
    script(
      { tool: "file.inspect", revisionId: revised.id },
      { answer: "Revised report attached.", revisionIds: [revised.id] },
    );
    const wednesday = await send(
      "Send the revised version of the weekly report.",
    );
    const newer = await reply(wednesday.messageId);
    expect(newer.attachments[0].sha256).not.toBe(first.sha256);
    await db.employeeMessage.update({
      where: { id: newer.id },
      data: { createdAt: new Date("2026-12-23T10:00:00Z") },
    });
    await db.employeeMessage.createMany({
      data: Array.from({ length: 66 }, (_, i) => ({
        topicId: original.topicId,
        text: "Unrelated " + i,
        role: "owner",
        authorName: "Owner",
        requestKey: uuid(),
      })),
    });
    expect(await reply(monday.messageId)).toBeUndefined();
    script(
      { tool: "delivery.search", q: name },
      { answer: "Monday's or Wednesday's version?" },
    );
    const unclear = await send("Can you send me the report again?");
    expect(await reply(unclear.messageId)).toBeUndefined();
    expect(
      (pro.mock.calls.at(-1)![1] as any).observations[0].result.deliveries,
    ).toMatchObject([
      { name, localDate: "2026-12-23", revisionId: revised.id },
      { name, localDate: "2026-12-21", revisionId: first.id },
    ]);
    const requestId = uuid();
    script(
      { tool: "delivery.search", day: "monday" },
      { tool: "delivery.read", label: "D1" },
      deliver,
    );
    const text = "Please resend Monday's report.";
    const friday = await send(
      text,
      { requestId },
      new Date("2026-12-25T05:30:00Z"),
    );
    const resent = await reply(friday.messageId);
    expect(friday.runId).not.toBe(monday.runId);
    expect(resent?.attachments).toMatchObject([
      {
        id: file.id,
        name,
        href: file.href,
        sha256: first.sha256,
        libraryRevisionId: first.id,
      },
    ]);
    expect(resent?.id).not.toBe(original.id);
    const ctx = pro.mock.calls.at(-1)![1] as any;
    expect(ctx.observations[0].result.day).toBe("2026-12-21");
    expect(ctx.observations[0].result.deliveries).toMatchObject([
      { label: "D1", name, localDate: "2026-12-21", revisionId: first.id },
    ]);
    expect(ctx.observations[1].result.text).toContain("Fixture PDF");
    expect(JSON.stringify(ctx.observations)).not.toContain("fixture/");
    expect(storage).toHaveBeenCalledTimes(2);
    expect(writer).not.toHaveBeenCalled();
    expect(await send(text, { requestId })).toEqual(friday);
    expect(
      await db.employeeAttachment.count({
        where: { libraryRevisionId: first.id },
      }),
    ).toBe(1);
    expect(
      await db.employeeMessage.count({
        where: { replyToId: friday.messageId },
      }),
    ).toBe(1);

    // A different employee cannot retrieve the file with a known message ID.
    script(
      { tool: "delivery.search", messageId: original.id },
      { answer: "No previous report." },
    );
    otherTopic = (
      await api
        .post(root + "/messages")
        .send({ requestId: uuid(), text })
        .expect(201)
    ).body.topicId;
    await drain();
    expect(
      (pro.mock.calls.at(-1)![1] as any).observations[0].result.deliveries,
    ).toEqual([]);

    // Losing the library grant hides both the metadata and the later message.
    await db.rolePermission.deleteMany({ where: grant });
    expect(await reply(friday.messageId)).toBeUndefined();
    script(find, { answer: "This file isn't available." });
    const hidden = await send(text);
    expect(
      (pro.mock.calls.at(-1)![1] as any).observations[0].result.deliveries,
    ).toEqual([]);
    expect(await reply(hidden.messageId)).toBeUndefined();
    await db.rolePermission.create({ data: grant });
    expect((await reply(friday.messageId)).attachments[0].href).toBe(file.href);

    // Private, generated documents use the same lookup and their existing
    // authenticated download route across the two conversation engines.
    if (renderer) process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON = renderer;
    const orders = renderer ? "Orders.pdf" : "Orders.txt";
    const body = renderer
      ? "# Orders\n## Отчёт\nOriginal report, 34 orders\n- Oʻzbekiston"
      : "Original report, 34 orders";
    writer.mockResolvedValueOnce({
      value: body,
      inputTokens: 1,
      outputTokens: 2,
    });
    script(
      {
        acceptance: "Attach private summary",
        steps: [
          {
            kind: "document",
            key: "totals",
            instruction: "Write the original totals",
            title: "Totals",
            target: { name: orders },
            dependencies: [],
          },
        ],
      },
      { answer: "Totals are attached.", verifiedKeys: ["totals"] },
    );
    const privateRun = await send("Make a private download called " + orders, {
      mode: "work",
    });
    const receipt = await reply(privateRun.messageId);
    const generated = receipt.attachments[0];
    const firstDownload: Buffer<ArrayBuffer> = (
      await peer(api.get(generated.href)).expect(200)
    ).body;
    expect(generated.sha256).toBe(digest(firstDownload));
    if (renderer) {
      expect(pro.mock.calls.at(-2)![1]).toMatchObject({ pdfReports: true });
      const parsed = await prepareAttachment(orders, firstDownload);
      expect(parsed.mime).toBe("application/pdf");
      expect(parsed.excerpt).toContain("34 orders");
      expect(parsed.excerpt).toContain("Отчёт");
      expect(parsed.excerpt).toContain("Oʻzbekiston");
    } else expect(firstDownload.toString()).toBe(body);
    await db.employeeMessage.update({
      where: { id: receipt.id },
      data: { createdAt: new Date("2026-12-21T10:00:00Z") },
    });
    // The renderer and the original engine can both be offline on Friday.
    delete process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON;
    delete process.env.PROBOXAI_EMPLOYEE_PRO_PROJECTS;
    router.mockResolvedValueOnce({
      value: {
        action: "resend",
        language: "en",
        confidence: 0.99,
        target: "none",
        deliverables: [],
      },
      inputTokens: 3,
      outputTokens: 4,
    });
    script(
      { tool: "delivery.search", q: orders.toLowerCase(), day: "2026-12-21" },
      { answer: "Here it is.", resend: ["D1"] },
    );
    const legacy = await send("Please resend Monday's original orders file");
    const again = (await reply(legacy.messageId))?.attachments[0];
    expect(again).toMatchObject({
      id: generated.id,
      href: generated.href,
      sha256: generated.sha256,
    });
    const secondDownload: Buffer = (await peer(api.get(again.href)).expect(200))
      .body;
    expect(secondDownload.equals(firstDownload)).toBe(true);
    await api.get(generated.href).expect(404);
    expect(writer).toHaveBeenCalledTimes(1);
    expect((pro.mock.calls.at(-1)![1] as any).readTools).toHaveLength(1);

    process.env.PROBOXAI_EMPLOYEE_PRO_PROJECTS = projectId;
    // Neither a guessed label nor a source deleted during planning is usable.
    script(deliver);
    const forged = await send(text);
    expect(await reply(forged.messageId)).toBeUndefined();
    script({ tool: "delivery.search", q: orders });
    pro.mockImplementationOnce(async () => {
      await peer(api.delete(root + "/attachments/" + generated.id)).expect(200);
      return output({ answer: "Orders attached.", resend: ["D1"] });
    });
    const deleted = await send("Send me the orders file again");
    expect(await reply(deleted.messageId)).toBeUndefined();
    expect(await reply(legacy.messageId)).toBeUndefined();
    await peer(api.get(generated.href)).expect(404);
    expect(writer).toHaveBeenCalledTimes(1);
  } finally {
    router.mockRestore();
    pro.mockRestore();
    writer.mockRestore();
    storage.mockRestore();
    if (old === undefined) delete process.env.PROBOXAI_EMPLOYEE_PRO_PROJECTS;
    else process.env.PROBOXAI_EMPLOYEE_PRO_PROJECTS = old;
    if (oldRenderer === undefined)
      delete process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON;
    else process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON = oldRenderer;
    if (otherTopic)
      await db.employeeTopic.deleteMany({ where: { id: otherTopic } });
    if (employeeId)
      await db.projectEmployee.deleteMany({
        where: { id: employeeId, ownerId, projectId },
      });
    await db.libraryEntry.deleteMany({ where: { id: entryId, projectId } });
    if (rootEntry.count)
      await db.libraryEntry.delete({ where: { id: projectId } });
    if (added.count) await db.rolePermission.deleteMany({ where: grant });
    else
      await db.rolePermission.createMany({
        data: [grant],
        skipDuplicates: true,
      });
  }
}
