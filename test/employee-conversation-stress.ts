import type { INestApplication } from "@nestjs/common";
import { randomUUID as uuid } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import type { PrismaService } from "../src/prisma/prisma.service";
import { EmployeeModel } from "../src/employees/employee-model";
import { EmployeeWorker } from "../src/employees/employee-worker";
const request = require("supertest");

// Numbering follows the owner journey. The companion PostgreSQL scenarios
// cover 03–04 in "quoted document corrections" and 06, 12–13 with delegated
// Sessions, project checks, scoped changes and reviewed removal. This replay
// supplies the interrupted assignment for 07 and files for 09 as fixtures.
const reportFile = "qa-20261231-session-review.md";
const report = `I need a short internal report on AI Session #S-670: what I asked, what actually happened, and whether anything was delivered. Put it in a new file named ${reportFile} and give it to me here. Leave existing project files alone; no external messages or publication.`;
const progress = "How is it going so far?";
const thanks = "Thanks for the report! Please react with 🙌🏽.";
const titleOnly =
  "By the way, what was the exact title of that December 16 video-capabilities Session? Just the title, please.";
const missingFile = "qa-20261231-missing-9f4b7e.md";
const quiet =
  "Please work quietly and only message me once you have the answer.";
const missing = `I need the main takeaway from a project file named ${missingFile}. ${quiet}`;
const check =
  "In two minutes, check whether the offline demo is actually finished and tell me here what you found. Only in this chat. Just once; don’t set up anything recurring.";
const reminder =
  "Remind me here in 15 minutes to review the draft headline for the disposable demo. One time only.";
const cancel = "Actually, cancel that reminder. I don’t need it.";
const timezone = "Asia/Tashkent";

export async function replayConversationStress(
  db: PrismaService,
  app: INestApplication,
  projectId: string,
  ownerId: string,
  drain: () => Promise<void>,
  respond: (handler: (ctx: any) => unknown) => void,
) {
  const root = "/projects/" + projectId + "/employee";
  const api = request(app.getHttpServer());
  const peer = (r: any) => r.set("x-peer", "1");
  const inbox = async () => (await peer(api.get(root)).expect(200)).body;
  const send = async (text: string, options = {}) =>
    (
      await peer(api.post(root + "/messages"))
        .send({ requestId: uuid(), text, timezone, ...options })
        .expect(201)
    ).body;
  const replies = async (id: string) =>
    (await inbox()).messages.filter(
      (m: any) => m.role === "employee" && m.replyToId === id,
    );
  const run = (id: string) =>
    db.employeeRun.findUniqueOrThrow({
      where: { id },
      include: { work: true },
    });
  const worker = app.get(EmployeeWorker);
  const { workspaceId } = await db.project.findUniqueOrThrow({
    where: { id: projectId },
  });
  const role = await db.role.findFirstOrThrow({
    where: { workspaceId, key: "employee-test" },
  });
  const board = await db.taskBoard.findUniqueOrThrow({
    where: { projectId },
    include: { statuses: true },
  });
  const directory = await mkdtemp(
    join(
      process.env.PROBOXAI_ALLOWED_WORKSPACE_ROOTS!,
      "employee-fixture",
      "qa-20261231-demo-",
    ),
  );
  const folder = basename(directory);
  const checkBrief =
    "Inspect " +
    folder +
    " without changing anything. Report the verified files and any limits.";
  const title = "Video capabilities fixture";
  const question = "Can you create videos here?";
  const transcriptReply = "I can explain the options. No video was generated.";
  const taskId = uuid();
  const sessionId = uuid().slice(0, -3) + "670";
  const added: string[] = [];
  let employeeId: string | undefined;
  const calls: any[] = [];
  const turns = (text: string) => calls.filter((ctx) => ctx.message === text);
  // Only the loopback gateway is scripted. The worker still parses the model
  // contract, reads scoped evidence and commits through the normal fences.
  respond((ctx) => {
    calls.push(ctx);
    const latest = ctx.observations?.at(-1)?.result;
    if (ctx.step === "issue") return { send: false };
    if (ctx.message === report) {
      if (ctx.canAcknowledge)
        return {
          acknowledge:
            "I’ll review the Session and attach a short report here.",
          outcomes: ["document"],
        };
      if (ctx.dependencies.length)
        return {
          answer: "The Markdown report is attached above.",
          verifiedKeys: ["report"],
        };
      if (!latest) return { tool: "session.search", query: "#S-670" };
      if (latest.sessions?.[0])
        return {
          tool: "session.inspect",
          sessionId: latest.sessions[0].sessionId,
          timeline: true,
        };
      const content = latest.timeline
        ?.toReversed()
        .map((frame: any) => frame.details.text)
        .join("\n");
      if (content && latest.session?.title)
        return {
          acceptance: "Attach the verified Session summary.",
          steps: [
            {
              key: "report",
              kind: "document",
              title: "Session summary",
              instruction: `# ${latest.session.title}\n${content}`,
              dependencies: [],
              target: { name: reportFile },
            },
          ],
        };
    }
    if (ctx.message === progress) {
      if (!latest)
        return {
          tool: "goal.inspect",
          runId: ctx.goals[0]?.runId,
          quiet: "lookup",
        };
      const file = latest.filesInChat?.[0];
      return {
        answer: file
          ? file.name + " is already here. The final review is open."
          : "Still preparing the file.",
      };
    }
    if (ctx.message === thanks) return { reaction: "🙌🏽" };
    if (ctx.message === titleOnly) {
      if (!latest) {
        const earlier = ctx.history.find(
          (m: any) => m.role === "owner" && m.text === report,
        );
        const label = earlier?.text.match(/#S-\d{3}/)?.[0];
        if (label)
          return { tool: "session.search", query: label, quiet: "lookup" };
      }
      return { answer: latest.sessions?.[0]?.title ?? "Unknown" };
    }
    if (ctx.message === missing) {
      if (!latest)
        return {
          tool: "file.lookup",
          path: missingFile,
          quiet: { instruction: quiet },
        };
      if (latest.kind === "missing")
        return {
          answer:
            "I couldn’t find " + latest.path + ". Please confirm the filename.",
          blocked: true,
          blockReason: "RESOURCE_NOT_FOUND",
        };
    }
    if (ctx.message === check || ctx.message === reminder) {
      if (ctx.canAcknowledge)
        return {
          acknowledge: "I’ll propose one run for your approval.",
          outcomes: ["schedule"],
        };
      if (ctx.dependencies.length)
        return { answer: "Scheduled once.", verifiedKeys: ["once"] };
      const verify = ctx.message === check;
      const brief = verify
        ? checkBrief
        : "Remind the owner to review the draft headline.";
      return {
        acceptance: "Schedule once with approval.",
        steps: [
          {
            key: "once",
            kind: "schedule",
            title: brief,
            instruction: brief,
            dependencies: [],
            target: {
              brief,
              timezone: ctx.timezone,
              remaining: 1,
              nextAt: new Date(
                Date.parse(ctx.now) + (verify ? 2 : 15) * 60000,
              ).toISOString(),
            },
          },
        ],
      };
    }
    if (ctx.message === checkBrief) {
      if (!latest) return { tool: "file.lookup", path: folder };
      if (latest.entries)
        return {
          answer:
            "Found " +
            latest.entries.map((f: any) => f.name).join(", ") +
            ". Browser behavior remains unverified.",
        };
    }
    if (ctx.message === cancel) {
      const target = ctx.goals.find((g: any) => g.brief === reminder);
      return {
        answer: "I withdrew the reminder.",
        goal: {
          action: "cancel",
          runId: target?.runId,
          revision: target?.revision,
        },
      };
    }
    return { answer: "No matching evidence.", blocked: true };
  });
  try {
    for (const key of ["sessions.read", "projects.files.read"]) {
      await db.permission.upsert({
        where: { key },
        create: {
          key,
          name: key,
          category: "Fixture",
          description: "Synthetic",
        },
        update: {},
      });
      const grant = await db.rolePermission.createMany({
        data: [{ roleId: role.id, permissionKey: key }],
        skipDuplicates: true,
      });
      if (grant.count) added.push(key);
    }
    const saved = await peer(api.put(root))
      .send({
        name: "Robin",
        mandate: "Prepare private reports and check project evidence.",
        capabilities: ["analysis", "search"],
        expectedRevision: 0,
        paused: false,
        decisionProvider: "off",
      })
      .expect(200);
    employeeId = saved.body.id;
    await db.task.create({
      data: {
        id: taskId,
        workspaceId,
        creatorId: ownerId,
        managerId: ownerId,
        title,
        description: "Synthetic Session history",
        humanState: { create: { revision: 1 } },
        boardEntry: {
          create: { boardId: board.id, statusId: board.statuses[0]!.id },
        },
      },
    });
    const common = {
      taskId,
      workspaceId,
      creatorId: ownerId,
      selectedProjectId: projectId,
      cwd: "fixture",
      sandbox: "read-only",
    };
    await db.proboxAiSession.create({
      data: {
        ...common,
        id: sessionId,
        status: "COMPLETED",
        lastSequence: 1,
        createdAt: new Date("2026-12-16T12:00:00Z"),
      },
    });
    const turn = await db.proboxAiTurn.create({
      data: {
        sessionId,
        prompt: question,
        status: "COMPLETED",
        startedAt: new Date("2026-12-16T12:00:00Z"),
      },
    });
    await db.sessionEvent.create({
      data: {
        sessionId,
        turnId: turn.id,
        sequence: 1,
        type: "item.completed",
        projectionVersion: 4,
        payloadHash: "b".repeat(64),
        rawPayload: {
          snapshot: true,
          item: { type: "agent_message", text: transcriptReply },
        },
      },
    });

    // 01–02. Post the document after the status model answers, before commit.
    const original = await send(report);
    await worker.one();
    expect(await replies(original.messageId)).toMatchObject([
      { kind: "acknowledgement" },
    ]);
    expect(
      turns(report)
        .at(-1)
        .observations.map((o: any) => o.tool),
    ).toEqual(["session.search", "session.inspect"]);
    const status = await send(progress);
    const models = app.get(EmployeeModel);
    const generate = models.respondToTurn.bind(models);
    const hook = jest.spyOn(models, "respondToTurn");
    let posted = false;
    hook.mockImplementation(async (...args) => {
      const result = await generate(...args);
      if (
        !posted &&
        (args[1] as any).message === progress &&
        "answer" in result.value
      ) {
        posted = true;
        await worker.one();
      }
      return result;
    });
    try {
      await worker.one();
    } finally {
      hook.mockRestore();
    }
    expect(
      turns(progress).map((c) => c.observations[0]?.result.filesInChat?.length),
    ).toEqual([undefined, 0, 1]);
    const progressReplies = await replies(status.messageId);
    expect(progressReplies).toMatchObject([
      { text: expect.stringContaining(reportFile) },
    ]);
    await drain();
    const messages = await replies(original.messageId);
    expect(messages).toHaveLength(3);
    expect(messages[1].sequence).toBeLessThan(progressReplies[0].sequence);
    const files = messages.flatMap((m: any) => m.attachments);
    expect(files).toHaveLength(1);
    const [file] = files;
    expect(file.name).toBe(reportFile);
    const attachment = await peer(api.get(file.href)).expect(200);
    const body =
      attachment.text ?? Buffer.from(attachment.body).toString("utf8");
    for (const fragment of [title, question, transcriptReply])
      expect(body).toContain(fragment);
    expect((await run(original.runId)).status).toBe("completed");

    // 05. Reactions in both directions replace in-place edits.
    const final = messages.at(-1);
    const before = calls.length;
    await peer(api.put(root + "/messages/" + final.id + "/reaction"))
      .send({ reaction: "👍🏽", expectedRevision: 0 })
      .expect(200);
    await drain();
    expect(calls).toHaveLength(before);
    expect((await replies(original.messageId)).at(-1)).toMatchObject({
      id: final.id,
      text: final.text,
      ownerReaction: "👍🏽",
    });
    const thankYou = await send(thanks, { replyToId: final.id });
    await drain();
    expect(turns(thanks)[0].topic).toContainEqual(
      expect.objectContaining({ id: final.id, ownerReaction: "👍🏽" }),
    );
    expect(await replies(thankYou.messageId)).toEqual([]);
    expect(
      await db.employeeMessage.findUnique({
        where: { id: thankYou.messageId },
      }),
    ).toMatchObject({ reaction: "🙌🏽", ownerReaction: null });

    // 07. A separate running coding Session cannot delay short owner replies.
    const coding = await send("Build the offline demo in " + folder, {
      mode: "work",
    });
    const work = (await run(coding.runId)).work[0]!;
    const leaseUntil = new Date(Date.now() + 3600000);
    const active = await db.proboxAiSession.create({
      data: {
        ...common,
        id: uuid().slice(0, -3) + "123",
        employeeWorkId: work.id,
        status: "RUNNING",
        runLeaseExpiresAt: leaseUntil,
      },
    });
    const current = await db.employeeWork.update({
      where: { id: work.id },
      data: {
        kind: "session",
        state: "leased",
        leaseUntil,
        artifactId: active.id,
      },
    });
    await db.employeeRun.update({
      where: { id: coding.runId },
      data: { status: "running" },
    });
    const interrupted = await send(titleOnly);
    await worker.one();
    expect(await replies(interrupted.messageId)).toMatchObject([
      { text: title },
    ]);
    expect(turns(titleOnly).at(-1).observations).toMatchObject([
      { tool: "session.search", result: { sessions: [{ sessionId, title }] } },
    ]);
    expect(
      await db.employeeWork.findUnique({ where: { id: work.id } }),
    ).toEqual(current);
    await db.proboxAiSession.delete({ where: { id: active.id } });
    await db.employeeTopic.delete({ where: { id: coding.topicId } });

    // 08. Silence is grounded in the owner’s exact instruction.
    const absent = await send(missing);
    await drain();
    expect(turns(missing).at(-1).observations[0].result).toMatchObject({
      path: missingFile,
      kind: "missing",
    });
    expect(await replies(absent.messageId)).toMatchObject([
      { text: expect.stringContaining(missingFile) },
    ]);
    expect((await run(absent.runId)).work).toMatchObject([
      { state: "blocked", target: { blockReason: "RESOURCE_NOT_FOUND" } },
    ]);

    // 09–11. Exercise the real proposal, approval, wake and cancellation path.
    const proposal = async (text: string, minutes: number) => {
      const accepted = await send(text);
      await drain();
      const card = (await inbox()).runs
        .find((r: any) => r.id === accepted.runId)
        .work.find((w: any) => w.kind === "schedule");
      expect(card).toMatchObject({
        state: "review",
        schedule: { rule: { timezone, remaining: 1 } },
      });
      expect(
        Date.parse(card.schedule.first) - Date.parse(turns(text).at(-1).now),
      ).toBe(minutes * 60000);
      expect(
        await db.employeeSchedule.findUnique({ where: { id: card.id } }),
      ).toBeNull();
      return { card, accepted };
    };
    const { card } = await proposal(check, 2);
    await peer(api.post(root + "/work/" + card.id + "/decisions"))
      .send({
        decision: "approve",
        expectedRevision: 1,
        expectedFence: card.fence,
      })
      .expect(201);
    await drain();
    const names = ["index.html", "styles.css", "README.md"];
    for (const name of names)
      await writeFile(join(directory, name), "Fixture " + name);
    const where = { id: card.id };
    await db.employeeSchedule.update({
      where,
      data: { nextAt: new Date(Date.now() - 1000) },
    });
    await worker.tick();
    await drain();
    await worker.tick();
    await drain();
    const schedule = await db.employeeSchedule.findUniqueOrThrow({ where });
    expect(schedule).toMatchObject({
      enabled: false,
      remaining: 0,
      inboxOnly: true,
      deliveryBindingId: null,
    });
    const occurrence = await run(schedule.lastRunId!);
    expect(turns(checkBrief)).toHaveLength(2);
    expect(JSON.stringify(turns(checkBrief))).not.toContain("ownerReaction");
    expect(occurrence).toMatchObject({
      inboxOnly: true,
      deliveryBindingId: null,
      status: "completed",
      work: [{ target: { reads: ["file.lookup"] } }],
    });
    const found = await replies(occurrence.messageId);
    expect(found).toHaveLength(1);
    for (const name of names) expect(found[0].text).toContain(name);
    expect(found[0].text).toContain("unverified");
    expect(
      await db.employeeRun.count({
        where: {
          message: {
            role: "schedule",
            requestKey: {
              startsWith: employeeId + ":schedule:" + card.id + ":",
            },
          },
        },
      }),
    ).toBe(1);
    const pending = await proposal(reminder, 15);
    const withdrawn = await send(cancel, {
      replyToId: pending.accepted.messageId,
    });
    await drain();
    expect(await replies(withdrawn.messageId)).toMatchObject([
      { text: "I withdrew the reminder." },
    ]);
    expect((await run(pending.accepted.runId)).status).toBe("cancelled");
    expect(
      await db.employeeSchedule.findUnique({ where: { id: pending.card.id } }),
    ).toBeNull();
  } finally {
    if (employeeId)
      await db.projectEmployee.deleteMany({
        where: { id: employeeId, ownerId, projectId },
      });
    await db.task.deleteMany({ where: { id: taskId, workspaceId } });
    await db.rolePermission.deleteMany({
      where: { roleId: role.id, permissionKey: { in: added } },
    });
    await rm(directory, { recursive: true, force: true });
  }
}
