import { Injectable, Logger } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, rmdir } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { fingerprint } from "../../employees/employee-contract";
import { encode, searchMode } from "../../employees/employee-encoder";
import { LibrarySessions } from "../../library/library-sessions.service";
import { PrismaService } from "../../prisma/prisma.service";
import type { Install } from "../plugin-types";
import { authorize, type Access, type Tx } from "./access";
import {
  ContextError,
  contextPolicy,
  parseRequest,
  unavailable,
  type Binding,
  type Request,
} from "./contract";
import { overview, read, timeline } from "./read";
import { search, semanticEnabled, strategy, type Vector } from "./search";

const log = new Logger("ProboxAIContext");
@Injectable()
export class ContextBroker {
  constructor(
    private readonly db: PrismaService,
    private readonly library: LibrarySessions,
  ) {}

  private async execute(
    b: Binding,
    request: Request,
    approved: boolean,
    signal: AbortSignal,
  ) {
    const snapshot = <T>(op: (tx: Tx, a: Access) => Promise<T>) =>
      this.db.$transaction(
        async (tx) => {
          signal.throwIfAborted();
          await tx.$executeRaw`SET LOCAL statement_timeout = '5s'`;
          const access = await authorize(
            tx,
            b,
            request,
            approved,
            this.library,
          );
          return op(tx, access);
        },
        { isolationLevel: "RepeatableRead", timeout: 10000, maxWait: 1500 },
      );
    switch (request.name) {
      case "overview":
        return snapshot(overview);
      case "read":
        return snapshot((tx, a) => read(tx, a, request.arguments));
      case "timeline":
        return snapshot((tx, a) => timeline(tx, a, request.arguments));
      case "search": {
        const input = request.arguments,
          plan = strategy(b.projectId, input);
        const run = (vector?: Vector) =>
          snapshot((tx, a) => search(tx, a, input, plan, vector));
        // No database locks during local model I/O. The live access and
        // source hashes are checked again when ranking inside a new snapshot.
        if (plan.semantic && searchMode(b.projectId) === "canary") {
          const id = await snapshot(async (_tx, a) =>
            semanticEnabled(a) ? a.employee!.id : null,
          );
          if (id) {
            try {
              const [q] = await encode(
                "query",
                [plan.q],
                signal,
                fingerprint([b.projectId, id]),
              );
              return await run({ employeeId: id, vector: q!.vector });
            } catch (err) {
              if (err instanceof ContextError || signal.aborted) throw err;
              log.warn("Semantic lookup unavailable. Retrying with live text.");
            }
          }
        }
        return run();
      }
    }
  }

  async open(b: Binding, install: Install) {
    if (contextPolicy(install) === "deny" || install.id !== b.installationId)
      throw unavailable();
    const approvals: { name: string; args: unknown; expires: number }[] = [];
    const sockets = new Set<Socket>();
    const server = createServer((socket) => {
      sockets.add(socket);
      const controller = new AbortController();
      socket.on("error", () => socket.destroy());
      socket.once("close", () => {
        controller.abort();
        sockets.delete(socket);
      });
      socket.setTimeout(3000, () => socket.destroy());
      socket.setEncoding("utf8");
      let line = "";
      const consume = async (data: string) => {
        line += data;
        if (Buffer.byteLength(line) > 8193) return socket.destroy();
        if (!line.includes("\n")) return;
        socket.pause();
        socket.setTimeout(27000, () => socket.destroy());
        try {
          const request = parseRequest(JSON.parse(line));
          const mode = contextPolicy(install, request.name);
          const i = approvals.findIndex(
            (p) =>
              p.expires > Date.now() &&
              p.name === request.name &&
              isDeepStrictEqual(request.arguments, p.args),
          );
          const approved = i !== -1;
          if (approved) approvals.splice(i, 1);
          if (mode === "deny" || (mode === "prompt" && !approved))
            throw unavailable();
          const result = await this.execute(
            b,
            request,
            approved,
            controller.signal,
          );
          const payload = JSON.stringify({ data: result });
          if (Buffer.byteLength(payload) > 120000)
            throw new ContextError("Result too large. Request fewer items.");
          socket.end(payload);
        } catch (err) {
          if (!controller.signal.aborted) {
            if (!(err instanceof ContextError))
              log.warn("Project context lookup failed.");
            socket.end(
              JSON.stringify({
                error:
                  err instanceof ContextError
                    ? err.message
                    : "Context could not be loaded. Retry or narrow the search.",
              }),
            );
          }
        }
      };
      socket.on("data", consume);
    });
    server.maxConnections = 8;
    let directory: string | undefined;
    let path: string;
    if (process.platform === "win32")
      path = "\\\\.\\pipe\\probox-context-" + randomUUID();
    else {
      const root = join(homedir(), ".proboxai");
      await mkdir(root, { recursive: true, mode: 0o700 });
      directory = await mkdtemp(join(root, "context-"));
      path = join(directory, "api.sock");
    }
    const stop = async () => {
      for (const s of sockets) s.destroy();
      approvals.length = 0;
      if (server.listening)
        await new Promise<void>((done) => server.close(() => done()));
      if (directory)
        await rmdir(directory).catch(() =>
          log.warn("Could not remove context socket directory."),
        );
    };
    try {
      if (directory && Buffer.byteLength(path) > 103) throw unavailable();
      await new Promise<void>((ok, fail) => {
        server.once("error", fail);
        server.listen(path, () => {
          server.off("error", fail);
          ok();
        });
      });
      server.on("error", () => void stop());
      // The private 0700 parent is never mounted. Only the socket inode is
      // shared with the namespaced worker UID, which differs from the host.
      if (directory) await chmod(path, 0o666);
      return {
        path,
        stop,
        approve: (name: string, args: unknown) => {
          if (approvals.length >= 32) approvals.shift();
          approvals.push({ name, args, expires: Date.now() + 15000 });
        },
      };
    } catch (err) {
      await stop();
      throw err;
    }
  }
}
