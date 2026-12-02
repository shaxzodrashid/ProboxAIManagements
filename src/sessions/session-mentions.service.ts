import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from "@nestjs/common";
import { opendir, realpath } from "node:fs/promises";
import * as path from "node:path";
import { AuthenticatedUser } from "../auth/auth.types";
import {
  hasPermission,
  Permissions,
} from "../authorization/permission.catalog";
import { PrismaService } from "../prisma/prisma.service";
import { readDependency } from "../prisma/read-dependency";
import {
  normalizeProjectRelativePath,
  WorkspacePathPolicy,
} from "../storage/workspace-path-policy.service";
import {
  SessionFileMentionDto,
  SessionMentionsQueryDto,
  SessionMentionsResponseDto,
  SessionPeopleMentionsResponseDto,
} from "./session-mentions.dto";
import {
  escapeMentionQuery,
  findMentionDocuments,
  findMentionPeople,
  findMentionTasks,
  findMentionThreads,
} from "./session-mention-queries";

const FILE_SCAN_ENTRY_LIMIT = 5_000;
const FILE_SCAN_TIME_MS = 150;
const READ_ACTION = "listSessionMentions";

@Injectable()
export class SessionMentionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly paths: WorkspacePathPolicy,
  ) {}

  async list(
    actor: AuthenticatedUser,
    projectId: string,
    query: SessionMentionsQueryDto,
  ): Promise<SessionMentionsResponseDto | SessionPeopleMentionsResponseDto> {
    const canReadProject = hasPermission(actor, Permissions.PROJECTS_READ);
    const canCompose =
      hasPermission(actor, Permissions.SESSIONS_CREATE) ||
      hasPermission(actor, Permissions.SESSIONS_MANAGE);
    if (!canCompose)
      throw new ForbiddenException("Session mentions are unavailable");

    const project = await readDependency(READ_ACTION, () =>
      this.prisma.project.findFirst({
        where: {
          id: projectId.toLowerCase(),
          workspaceId: actor.workspaceId,
          department: { workspaceId: actor.workspaceId },
        },
        select: {
          id: true,
          creatorId: true,
          archivedAt: true,
          status: true,
          directoryName: true,
          readAccessEnabled: true,
          department: { select: { homePath: true, status: true } },
          taskBoard: query.trigger !== "@" && { select: { id: true } },
          members: {
            where: { userId: actor.id },
            select: { userId: true },
          },
        },
      }),
    );
    const isMember = !!project?.members.length;
    if (
      !project ||
      (!isMember &&
        project.creatorId !== actor.id &&
        !hasPermission(actor, Permissions.PROJECTS_MANAGE_ALL))
    )
      throw new NotFoundException("Project not found");

    if (
      project.archivedAt ||
      project.status !== "READY" ||
      project.department.status !== "ACTIVE"
    )
      throw new ConflictException(
        "Project is unavailable for session mentions",
      );

    const search = (query.q ?? "").trim();
    if (search.includes("\0"))
      throw new BadRequestException("Search contains an invalid character");
    const take = query.limit + 1;
    const ownsProject = project.creatorId === actor.id;
    const canReadRoster =
      canReadProject &&
      (isMember ||
        ownsProject ||
        hasPermission(actor, Permissions.PROJECTS_READ_ALL));
    if (query.trigger === "@") {
      if (!canReadRoster)
        throw new ForbiddenException("Project people are unavailable");
      const people = await readDependency(READ_ACTION, () =>
        findMentionPeople(
          this.prisma,
          project.id,
          project.creatorId,
          actor.workspaceId,
          search,
          take,
        ),
      );
      return {
        people: people.slice(0, query.limit),
        peopleTruncated: people.length > query.limit,
      };
    }

    const includeFiles =
      hasPermission(actor, Permissions.PROJECT_FILES_READ) &&
      (isMember ||
        project.readAccessEnabled ||
        hasPermission(actor, Permissions.PROJECTS_READ_ALL));
    if (!canReadProject && !includeFiles && !isMember)
      throw new ForbiddenException("Session mentions are unavailable");

    const directory = normalizeProjectRelativePath(query.path, true);
    const boardId = isMember ? project.taskBoard?.id : undefined;
    const [plugins, files, documents, tasks, threads] = await readDependency(
      READ_ACTION,
      () =>
        Promise.all([
          canReadProject ? this.listPlugins(project.id, search, take) : [],
          includeFiles
            ? this.listFiles(
                project.department.homePath,
                project.directoryName,
                directory,
                search,
                query.limit,
              )
            : { items: [], truncated: false },
          canReadProject && (isMember || ownsProject)
            ? findMentionDocuments(
                this.prisma,
                project.id,
                actor.id,
                search,
                take,
              )
            : [],
          boardId
            ? findMentionTasks(
                this.prisma,
                boardId,
                actor.workspaceId,
                search,
                take,
              )
            : [],
          boardId && hasPermission(actor, Permissions.SESSIONS_READ)
            ? findMentionThreads(this.prisma, boardId, actor, search, take)
            : [],
        ]),
    );
    return {
      plugins: plugins.slice(0, query.limit).map((plugin) => ({
        id: plugin.id,
        selector: plugin.selector,
        name: plugin.selector.split("@", 1)[0]!,
      })),
      files: files.items,
      documents: documents.slice(0, query.limit),
      tasks: tasks.slice(0, query.limit),
      threads: threads.slice(0, query.limit),
      pluginsTruncated: plugins.length > query.limit,
      filesTruncated: files.truncated,
      documentsTruncated: documents.length > query.limit,
      tasksTruncated: tasks.length > query.limit,
      threadsTruncated: threads.length > query.limit,
    };
  }

  private listPlugins(projectId: string, search: string, take: number) {
    return this.prisma.projectPlugin.findMany({
      where: {
        projectId,
        ...(search && {
          selector: {
            contains: escapeMentionQuery(search),
            mode: "insensitive",
          },
        }),
      },
      select: { id: true, selector: true },
      orderBy: { selector: "asc" },
      take,
    });
  }

  private async listFiles(
    home: string,
    directoryName: string,
    directory: string,
    search: string,
    limit: number,
  ) {
    if (directory.split("/").some(excludedEntry))
      return { items: [], truncated: false };
    if (
      !path.isAbsolute(home) ||
      !directoryName ||
      [".", ".."].includes(directoryName) ||
      /[\\/\0:]/.test(directoryName)
    )
      return { items: [], truncated: true };

    const root = await this.paths.executionDirectory(
      path.join(home, directoryName),
      false,
      home,
    );
    if (!root.valid || !root.normalizedPath)
      return { items: [], truncated: true };

    return scanFiles(
      root.normalizedPath,
      directory,
      search.replaceAll("\\", "/").toLowerCase(),
      limit,
    );
  }
}

function excludedEntry(name: string) {
  const lower = name.toLowerCase();
  return (
    lower === ".git" ||
    lower === ".proboxai-trash" ||
    lower === "node_modules" ||
    lower.startsWith(".proboxai-attachments-")
  );
}

async function scanFiles(
  root: string,
  start: string,
  search: string,
  limit: number,
) {
  const items: SessionFileMentionDto[] = [];
  const folders = [start];
  const deadline = performance.now() + FILE_SCAN_TIME_MS;
  let visited = 0;
  let truncated = false;

  for (let index = 0; index < folders.length; index++) {
    if (visited >= FILE_SCAN_ENTRY_LIMIT || performance.now() >= deadline)
      return { items, truncated: true };

    const relative = folders[index]!;
    const absolute = path.join(root, relative);
    try {
      if (path.relative(absolute, await realpath(absolute)) !== "") continue;
      const entries = await opendir(absolute, { bufferSize: 128 });
      for await (const entry of entries) {
        if (++visited > FILE_SCAN_ENTRY_LIMIT || performance.now() >= deadline)
          return { items, truncated: true };
        if (excludedEntry(entry.name) || entry.name.includes("\\")) continue;

        const projectPath = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) folders.push(projectPath);
        else if (entry.isFile() && projectPath.toLowerCase().includes(search)) {
          if (items.length === limit) return { items, truncated: true };
          items.push({ name: entry.name, path: projectPath });
        }
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code) throw error;
      if (code !== "ENOENT" && code !== "ENOTDIR") truncated = true;
    }
  }
  return { items, truncated };
}
