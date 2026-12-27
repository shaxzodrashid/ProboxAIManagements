import {
  ForbiddenException,
  MessageEvent,
  NotFoundException,
  UnauthorizedException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import { Observable } from "rxjs";
import { PrismaService } from "../prisma/prisma.service";
import { AuthenticatedUser } from "../auth/auth.types";
import { TaskBoardSignal } from "./task-board-signal";

type BoardAccess = {
  boardId: string | null;
  boardRevision: string;
  workflowRevision: number;
  now: Date;
  member: boolean;
  authRevokedAt: Date | null;
};

/** Always query live authority, even when the entire view is cached. */
export async function taskBoardAccess(
  tx: Pick<Prisma.TransactionClient, "$queryRaw">,
  actor: AuthenticatedUser,
  projectId: string,
) {
  if (actor.type !== undefined && actor.type !== "access")
    throw new ForbiddenException();
  if (
    actor.accessExpiresAt !== undefined &&
    actor.accessExpiresAt <= Date.now()
  )
    throw new UnauthorizedException();
  const session = actor.sessionId
    ? Prisma.sql`AND EXISTS (
    SELECT 1 FROM "SessionToken" st WHERE st.id=${actor.sessionId} AND st."userId"=u.id
    AND st.purpose='REFRESH' AND st."revokedAt" IS NULL AND st."consumedAt" IS NULL
    AND st."expiresAt" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
  )`
    : Prisma.empty;
  const [access] = await tx.$queryRaw<BoardAccess[]>`
    SELECT CURRENT_TIMESTAMP AS now, u."authRevokedAt", p.id IS NOT NULL AS member,
      b.id AS "boardId", COALESCE(b.revision,0) AS "workflowRevision",
      COALESCE(r.revision,0)::text AS "boardRevision"
    FROM "User" u
    LEFT JOIN "ProjectMember" m ON m."userId"=u.id AND m."projectId"=${projectId.toLowerCase()}
    LEFT JOIN "Project" p ON p.id=m."projectId" AND p."workspaceId"=u."workspaceId"
    LEFT JOIN "TaskBoard" b ON b."projectId"=p.id
    LEFT JOIN "TaskBoardRevision" r ON r."boardId"=b.id
    WHERE u.id=${actor.id} AND u."workspaceId"=${actor.workspaceId} AND u.status='OPEN' ${session}`;
  if (
    !access ||
    (access.authRevokedAt &&
      (actor.accessIssuedAt === undefined ||
        actor.accessIssuedAt <= access.authRevokedAt.getTime()))
  )
    throw new UnauthorizedException();
  if (!access.member)
    throw new NotFoundException("Project task scope not found");
  return access;
}

export async function boardEventGeneration(
  prisma: PrismaService,
  actor: AuthenticatedUser,
  projectId: string,
) {
  return (await taskBoardAccess(prisma, actor, projectId)).boardRevision;
}

export function taskBoardEvents(
  prisma: PrismaService,
  actor: AuthenticatedUser,
  projectId: string,
  initial: string,
  signal?: TaskBoardSignal,
): Observable<MessageEvent> {
  return new Observable((subscriber) => {
    let previous = initial;
    let checking = false;
    let dirty = false;
    let timer: ReturnType<typeof setTimeout>;
    const send = (boardRevision: string) => {
      const generation = createHash("sha256")
        .update(
          JSON.stringify([
            actor.workspaceId,
            actor.id,
            projectId,
            boardRevision,
          ]),
        )
        .digest("hex");
      subscriber.next({
        type: "board.invalidated",
        data: { generation, boardRevision },
      });
    };
    const check = async () => {
      if (subscriber.closed) return;
      if (checking) {
        dirty = true;
        return;
      }
      checking = true;
      clearTimeout(timer);
      try {
        do {
          dirty = false;
          const revision = await boardEventGeneration(prisma, actor, projectId);
          if (subscriber.closed) return;
          if (revision !== previous) {
            previous = revision;
            send(revision);
          } else subscriber.next({ type: "board.heartbeat", data: {} });
        } while (dirty && !subscriber.closed);
        if (!subscriber.closed) timer = setTimeout(wake, 1000);
      } catch {
        subscriber.complete();
      } finally {
        checking = false;
      }
    };
    const wake = () => void check();
    const stop = signal?.watch(projectId.toLowerCase(), wake);
    send(initial);
    timer = setTimeout(wake, 1000);
    return () => {
      stop?.();
      clearTimeout(timer);
    };
  });
}
