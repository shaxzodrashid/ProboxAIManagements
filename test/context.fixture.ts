import { randomUUID } from "node:crypto";
import { createConnection } from "node:net";
import { PrismaService } from "../src/prisma/prisma.service";
import {
  contextSelector,
  profileId,
  type Install,
} from "../src/plugins/plugin-types";
import { version } from "../src/plugins/context/contract";
import { ContextBroker } from "../src/plugins/context/broker";
import { LibrarySessions } from "../src/library/library-sessions.service";

const id = () => randomUUID();
export async function contextFixture(db: PrismaService) {
  const workspaceId = id(),
    userId = id(),
    peer = id(),
    projectId = id(),
    other = id(),
    roleId = id(),
    departmentId = id();
  const actor = { projectId, userId };
  await db.workspace.create({ data: { id: workspaceId, slug: workspaceId } });
  await db.role.create({
    data: { id: roleId, workspaceId, key: "context", name: "Context" },
  });
  for (const key of [
    "projects.read",
    "projects.update",
    "sessions.read",
    "sessions.create",
    "projects.files.read",
    "employees.manage-own",
  ]) {
    await db.permission.upsert({
      where: { key },
      create: { key, name: key, description: key, category: "test" },
      update: {},
    });
    await db.rolePermission.create({ data: { roleId, permissionKey: key } });
  }
  for (const uid of [userId, peer]) {
    await db.user.create({
      data: {
        id: uid,
        workspaceId,
        status: "OPEN",
        phoneNumber: id(),
        fullName: uid === userId ? "Said Manager" : "Alice Reviewer",
      },
    });
    await db.userRoleAssignment.create({
      data: { workspaceId, userId: uid, roleId },
    });
  }
  await db.department.create({
    data: {
      id: departmentId,
      name: "Group",
      slug: "fixture",
      workspaceId,
      homePath: "/tmp",
    },
  });
  for (const p of [projectId, other]) {
    await db.project.create({
      data: {
        id: p,
        workspaceId,
        departmentId,
        name: p === projectId ? "Delivery" : "Restricted",
        directoryName: p,
        creatorId: peer,
        members: { create: [{ userId }, { userId: peer }] },
      },
    });
  }
  const column = async (p: string) => {
    const board = await db.taskBoard.findUniqueOrThrow({
      where: { projectId: p },
    });
    return db.taskBoardStatus.create({
      data: {
        boardId: board.id,
        name: p === projectId ? "Planned" : "Other column",
        color: "TEAL",
        position: 10,
      },
    });
  };
  const { boardId, id: statusId } = await column(projectId);
  const { boardId: otherBoard, id: otherStatus } = await column(other);
  const taskId = id(),
    shared = id(),
    denied = id(),
    deleted = id();
  for (const [tid, title, board, status] of [
    [taskId, "Delivery roadmap", boardId, statusId],
    [shared, "Shared campaign", otherBoard, otherStatus],
    [denied, "ForensicRestricted", otherBoard, otherStatus],
    [deleted, "ForensicDeleted", boardId, statusId],
  ] as const) {
    await db.task.create({
      data: {
        id: tid,
        workspaceId,
        creatorId: userId,
        managerId: userId,
        title,
        description: "Set delivery milestones",
        criteria: "Hidden execution criteria",
        boardEntry: { create: { boardId: board, statusId: status } },
        humanState: {
          create: {
            revision: 1,
            completed: false,
            priority: "HIGH",
            deletedAt: tid === deleted ? new Date() : null,
          },
        },
        assignees: { create: { userId } },
      },
    });
  }
  await db.taskSharedBoardEntry.create({
    data: { boardId, statusId, taskId: shared, createdById: userId },
  });
  await db.taskChecklistItem.create({
    data: { taskId, title: "Check invoice", assigneeId: userId, position: 0 },
  });
  await db.taskComment.create({
    data: { taskId, body: "Remark on logistics", authorId: peer, revision: 1 },
  });
  const article = id(),
    reviewId = id(),
    head = id();
  const forest = {
    format: 1,
    articles: [{ id: article, parentId: null }],
    readingOrder: [article],
  };
  const published = {
    id: article,
    title: "Shipping handbook",
    text:
      "Delivery O‘ZBEK pricing.\n" + "abc ".repeat(2050) + "📦 Ship confirmed!",
  };
  await db.articleReview.create({
    data: {
      id: reviewId,
      projectId,
      authorId: userId,
      articleId: article,
      state: "APPROVED",
      sourceRevision: 1,
      snapshot: { format: 1, ...published },
    },
  });
  await db.articleDocument.create({
    data: { id: article, projectId, creatorId: userId },
  });
  await db.articlePublishedVersion.create({
    data: {
      id: head,
      documentId: article,
      number: 1,
      reviewId,
      provenance: { format: 1, reviewId, contributionIds: [id()] },
      comparison: {
        format: 1,
        before: {
          format: 1,
          article: null,
          forest: { format: 1, articles: [], readingOrder: [] },
        },
        after: { format: 1, article: published, forest },
      },
    },
  });
  await db.articleDocument.update({
    where: { id: article },
    data: { headVersionId: head },
  });
  await db.articlePublicationSpace.create({ data: { projectId, forest } });
  const draft = id(),
    foreignDraft = id();
  for (const [uid, did] of [
    [userId, draft],
    [peer, foreignDraft],
  ] as const) {
    const data = {
      format: 1,
      articles: [
        {
          id: did,
          parentId: null,
          title: uid === userId ? "Private proposal" : "ForensicPeer",
          text: "API_KEY=never-export-this. Draft 20%_off.",
        },
      ],
      readingOrder: [did],
    };
    await db.articleDraftSpace.create({
      data: {
        projectId,
        ownerId: uid,
        revision: 1,
        forest: data,
        versions: { create: { revision: 1, forest: data } },
      },
    });
  }
  const sessionId = id(),
    turnId = id(),
    runOwner = id(),
    response = id(),
    group = id(),
    groupTopic = id();
  const session = {
    workspaceId,
    creatorId: userId,
    taskId,
    cwd: "/private",
    selectedProjectId: projectId,
    sandbox: "read-only",
  };
  await db.proboxAiSession.create({
    data: {
      ...session,
      id: sessionId,
      status: "RUNNING",
      runOwner,
      runLeaseExpiresAt: new Date(Date.now() + 900000),
      pluginProfile: profileId(actor),
    },
  });
  await db.proboxAiTurn.create({
    data: {
      id: turnId,
      sessionId,
      requestedById: userId,
      prompt: "Delivery plan",
      executionPermission: "sessions.create",
      executionStartedAt: new Date(),
    },
  });
  for (const [tid, p] of [
    [shared, other],
    [taskId, other],
  ] as const)
    await db.proboxAiSession.create({
      data: {
        ...session,
        taskId: tid,
        selectedProjectId: p,
        turns: { create: { prompt: "ForensicForeignSession" } },
      },
    });
  await db.sessionEvent.create({
    data: {
      id: response,
      sessionId,
      turnId,
      type: "item.completed",
      projectionVersion: 4,
      sequence: 1,
      payloadHash: id(),
      rawPayload: {
        snapshot: true,
        truncated: true,
        item: { type: "agent_message", text: "Assistant delivery report" },
      },
    },
  });
  await db.sessionEvent.create({
    data: {
      sessionId,
      turnId,
      type: "item.completed",
      projectionVersion: 4,
      sequence: 2,
      payloadHash: id(),
      rawPayload: {
        snapshot: true,
        item: { type: "mcp_tool_call", text: "ForensicTool" },
      },
    },
  });
  const employee = id(),
    topic = id();
  for (const owner of [userId, peer]) {
    await db.projectEmployee.create({
      data: {
        id: owner === userId ? employee : id(),
        projectId,
        workspaceId,
        ownerId: owner,
        name: "Planner",
        mandate: "Plans",
        capabilities: ["search"],
        topics: {
          create: {
            id: owner === userId ? topic : id(),
            title: "Rollout",
            messages: {
              create: ["owner", "employee", "decision"].map((role, i) => ({
                role,
                authorName: role,
                text: owner === userId ? "Rollout stage " + i : "ForensicChat",
                requestKey: id(),
              })),
            },
          },
        },
        memories: {
          create: {
            id: id(),
            category: "fact",
            title: "Terminology",
            text: owner === userId ? "Logistics" : "ForensicMemory",
          },
        },
      },
    });
  }
  await db.libraryEntry.create({
    data: {
      id: projectId,
      projectId,
      kind: "root",
      ownerId: userId,
      name: "Library",
      nameKey: "library",
    },
  });
  for (const [name, kind, archived] of [
    ["cover.png", "file", false],
    ["Summer", "job", false],
    ["ForensicHidden", "file", true],
  ] as const)
    await db.libraryEntry.create({
      data: {
        projectId,
        kind,
        parentId: projectId,
        ancestors: [projectId],
        name,
        nameKey: name.toLowerCase(),
        ownerId: userId,
        archived,
        brief: "Summer event",
      },
    });
  await db.chatGroup.create({
    data: {
      id: group,
      creatorId: peer,
      ownerId: peer,
      name: "Unlinked",
      lastMessageSequence: 4,
      memberships: {
        create: {
          accountId: userId,
          historyEpoch: id(),
          historyAccess: "LAST_100",
          historyCutoffSequence: 2,
          historyBoundaries: { create: { topicKey: "MAIN", firstSequence: 2 } },
        },
      },
      messages: {
        create: [
          "ForensicBefore",
          "Visible before admission",
          "Visible after admission",
          "ForensicOtherTopic",
        ].map((text, i) => ({
          sequence: i + 1,
          authorId: peer,
          requestId: id(),
          text,
          topicId: i === 3 ? groupTopic : null,
        })),
      },
    },
  });
  const plugin = await db.projectPlugin.create({
    data: {
      projectId,
      selector: contextSelector,
      version,
      inventory: { dependencies: [{ name: "proboxai", kind: "none" }] },
    },
  });
  const binding = {
    ...actor,
    sessionId,
    turnId,
    runOwner,
    installationId: plugin.id,
  };
  const broker = new ContextBroker(db, {} as LibrarySessions);
  const socket = await broker.open(binding, plugin as unknown as Install);
  const call = (name: string, args: object = {}) =>
    new Promise<any>((ok, fail) => {
      const stream = createConnection(socket.path);
      stream.once("connect", () =>
        stream.write(JSON.stringify({ name, version, arguments: args }) + "\n"),
      );
      stream.on("error", fail);
      stream.setTimeout(13000, () => stream.destroy(new Error("Timeout")));
      let body = "";
      stream.setEncoding("utf8");
      stream.on("data", (c) => {
        body += c;
      });
      stream.once("end", () => {
        const r = JSON.parse(body);
        if (r.error) fail(new Error(r.error));
        else ok(r.data);
      });
    });
  return {
    actor,
    workspaceId,
    roleId,
    peer,
    taskId,
    shared,
    article,
    published,
    draft,
    foreignDraft,
    sessionId,
    turnId,
    response,
    group,
    groupTopic,
    employee,
    topic,
    plugin,
    binding,
    broker,
    socket,
    call,
  };
}
