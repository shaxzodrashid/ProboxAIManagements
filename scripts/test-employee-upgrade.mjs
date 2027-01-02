import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";

const require = createRequire(import.meta.url);
const baseline = "41f635d74437326857ff683ca9d5664354f0e84f";

// Called only from the disposable cluster harness. Copy schema files from
// the pinned release without checking it out or executing historical code.
export async function rehearseEmployeeUpgrade(env, dir, run) {
  assert.match(
    env.DATABASE_URL,
    /^postgresql:\/\/employee_fixture:[a-f0-9]{48}@127\.0\.0\.1:\d+\/employee_test$/,
  );
  const list = execFileSync(
    "git",
    [
      "ls-tree",
      "-r",
      "--name-only",
      baseline,
      "--",
      "prisma/schema.prisma",
      "prisma/migrations",
    ],
    { encoding: "utf8" },
  )
    .trim()
    .split("\n");
  const original = join(dir, "released");
  let applied = 0;
  for (const file of list) {
    if (
      !/^prisma\/(?:schema\.prisma|migrations\/(?:migration_lock\.toml|[a-zA-Z0-9_-]+\/migration\.sql))$/.test(
        file,
      )
    )
      continue;
    const bytes = execFileSync("git", ["show", baseline + ":" + file], {
      maxBuffer: 8 * 1024 * 1024,
    });
    if (file.endsWith(".sql")) {
      assert.deepEqual(
        bytes,
        readFileSync(file),
        "Released migration was modified: " + file,
      );
      applied++;
    }
    mkdirSync(dirname(join(original, file)), { recursive: true });
    writeFileSync(join(original, file), bytes);
  }
  assert.equal(applied, 93);
  const migrate = (schema) =>
    run(
      process.execPath,
      [
        require.resolve("prisma/build/index.js"),
        "migrate",
        "deploy",
        "--schema",
        schema,
      ],
      ["ignore", "ignore", "inherit"],
    );
  const inspect = (mode) =>
    run(process.execPath, ["scripts/inspect-employee-rollout.mjs", mode]);
  migrate(join(original, "prisma", "schema.prisma"));
  const client = () => new PrismaClient({ datasourceUrl: env.DATABASE_URL });
  const db = client();
  const select = { id: true };
  const ownerId = randomUUID(),
    workspaceId = randomUUID(),
    projectId = randomUUID();
  const seeds = [];
  const scheduleId = randomUUID();
  const nextAt = new Date(Date.now() + 60_000);
  const retryAt = new Date(+nextAt + 30_000);
  try {
    await db.workspace.create({
      data: { id: workspaceId, slug: "rehearsal" },
      select,
    });
    await db.user.create({
      data: {
        id: ownerId,
        workspaceId,
        phoneNumber: "+998000000003",
        fullName: "Upgrade fixture",
        status: "OPEN",
      },
      select,
    });
    const department = await db.department.create({
      data: {
        workspaceId,
        slug: "upgrade",
        name: "Upgrade",
        homePath: "/upgrade",
      },
      select,
    });
    await db.project.create({
      data: {
        workspaceId,
        id: projectId,
        creatorId: ownerId,
        departmentId: department.id,
        name: "Upgrade",
        directoryName: "upgrade",
      },
      select,
    });
    const employee = await db.projectEmployee.create({
      data: {
        workspaceId,
        projectId,
        ownerId,
        name: "Fixture",
        mandate: "Synthetic only.",
      },
      select,
    });
    await db.$executeRaw`INSERT INTO "EmployeeSchedule"
      (id,"employeeId",brief,"inputHash",timezone,"nextAt","failureCount","retryAt")
      VALUES (${scheduleId},${employee.id},'Scheduled report','seed','UTC',${nextAt},2,${retryAt})`;
    const channels = [];
    for (const disabled of [true, false])
      channels.push(
        (
          await db.telegramAgentChannel.create({
            data: {
              employeeId: employee.id,
              chatId: 2112n,
              verifiedAt: new Date(),
              disabledAt: disabled ? new Date() : null,
            },
            select,
          })
        ).id,
      );
    for (const count of [0, 1, 2]) {
      const topicId = (
        await db.employeeTopic.create({
          data: { employeeId: employee.id, title: "Private" },
          select,
        })
      ).id;
      // Use only columns present at the baseline. Current Prisma clients
      // otherwise add new default values even to a create selecting just id.
      const message = { id: randomUUID() },
        run = { id: randomUUID() },
        reply = { id: randomUUID() },
        work = { id: randomUUID() };
      await db.$executeRaw`INSERT INTO "EmployeeMessage" (id,"topicId",role,"authorName",text,"requestKey",reaction)
        VALUES (${message.id},${topicId},'owner','Owner','Keep my reaction',${randomUUID()},'👍')`;
      await db.$executeRaw`INSERT INTO "EmployeeRun" (id,"topicId","messageId","initiativeId",revision,"policyRevision",status,"deliveryChannel","updatedAt")
        VALUES (${run.id},${topicId},${message.id},${randomUUID()},1,1,'completed','telegram',now())`;
      await db.$executeRaw`INSERT INTO "EmployeeMessage" (id,"topicId",role,"authorName",text,"replyToId","requestKey","editRevision")
        VALUES (${reply.id},${topicId},'employee','Fixture','Prior wording',${message.id},${run.id + ":ack"},2)`;
      await db.$executeRaw`INSERT INTO "EmployeeWork" (id,"runId",key,title,instruction,kind,state,decision,"updatedAt")
        VALUES (${work.id},${run.id},'prior','Example','Example','session','done','approve',now())`;
      const used = count ? channels.slice(-count) : [];
      for (const channelId of used)
        await db.telegramAgentDelivery.create({
          data: {
            channelId,
            runId: run.id,
            key: randomUUID(),
            kind: "message",
            targetId: reply.id,
            revision: 1,
            status: "sent",
            telegramIds: [123n],
          },
          select,
        });
      seeds.push({ message, run, reply, work, used });
    }
  } finally {
    await db.$disconnect();
  }
  inspect("idle");
  migrate("prisma/schema.prisma");
  inspect("ready");
  migrate("prisma/schema.prisma");
  inspect("ready");
  const updated = client();
  try {
    const schedule = await updated.employeeSchedule.findUniqueOrThrow({
      where: { id: scheduleId },
    });
    assert.equal(schedule.deliveryBindingId, null);
    assert.equal(schedule.failureCount, 2);
    assert.equal(+schedule.nextAt, +nextAt);
    assert.equal(+schedule.retryAt, +retryAt);
    for (const { message, run, reply, work, used } of seeds) {
      const bound = used.length === 1;
      const assignment = await updated.employeeRun.findUniqueOrThrow({
        where: run,
      });
      assert.equal(assignment.deliveryBindingId, bound ? used[0] : null);
      assert.equal(assignment.inboxOnly, !bound);
      assert.equal(assignment.deliveryChannel, bound ? "telegram" : "app");
      await assert.rejects(
        () =>
          updated.employeeRun.update({
            where: run,
            data: { inboxOnly: true, deliveryChannel: "telegram" },
          }),
        (error) =>
          error instanceof Error &&
          error.message.includes("EmployeeRun_inboxOnly_check"),
      );
      const previous = await updated.employeeMessage.findUniqueOrThrow({
        where: reply,
      });
      assert.equal(previous.editRevision, 2);
      assert.equal(previous.text, "Prior wording");
      assert.equal(previous.ownerReaction, null);
      assert.equal(previous.reactionRevision, 0);
      assert.equal(previous.telegramStatus, bound ? "sent" : null);
      assert.equal(
        (await updated.employeeMessage.findUniqueOrThrow({ where: message }))
          .reaction,
        "👍",
      );
      assert.deepEqual(
        (await updated.employeeWork.findUniqueOrThrow({ where: work }))
          .deletionVersions,
        [],
      );
      assert.equal(
        await updated.employeeMessage.count({
          where: { requestKey: run.id + ":ack" },
        }),
        1,
      );
      await updated.telegramAgentDelivery.updateMany({
        where: { runId: run.id },
        data: { status: "unknown" },
      });
      assert.equal(
        (await updated.employeeMessage.findUniqueOrThrow({ where: reply }))
          .telegramStatus,
        bound ? "unknown" : null,
      );
    }
    console.log(
      "Upgrade passed from",
      baseline,
      "with preserved edits, reactions, acknowledgements, schedule retries and absent, unique and ambiguous destinations.",
    );
  } finally {
    await updated.$disconnect();
  }
}
