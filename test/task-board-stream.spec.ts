import { EventEmitter } from "node:events";
import { MessageEvent } from "@nestjs/common";
import { Client } from "pg";
import { PrismaService } from "../src/prisma/prisma.service";
import { TaskBoardSignal } from "../src/tasks/task-board-signal";
import { taskBoardEvents } from "../src/tasks/task-board-events";

jest.mock("pg", () => ({ Client: jest.fn() }));

describe("committed board invalidations", () => {
  const actor = {
    id: "viewer",
    workspaceId: "workspace",
    roles: [],
    permissions: [],
  };
  const version = (boardRevision: string) => [
    { member: true, authRevokedAt: null, boardRevision },
  ];
  const env = process.env;
  let signal: TaskBoardSignal;
  let socket: EventEmitter & {
    connect: jest.Mock;
    query: jest.Mock;
    end: jest.Mock;
  };
  beforeEach(() => {
    jest.useFakeTimers();
    process.env = { ...env, DATABASE_URL: "postgresql://fixture" };
    socket = Object.assign(new EventEmitter(), {
      connect: jest.fn().mockResolvedValue(undefined),
      query: jest.fn().mockResolvedValue(undefined),
      end: jest.fn().mockResolvedValue(undefined),
    });
    jest.mocked(Client).mockImplementation(() => socket as unknown as Client);
    signal = new TaskBoardSignal();
  });
  afterEach(async () => {
    await signal.onModuleDestroy();
    jest.useRealTimers();
    jest.clearAllMocks();
    process.env = env;
  });

  it("shares a listener, targets only the indicated board and detaches subscribers", async () => {
    const first = jest.fn(),
      other = jest.fn();
    const detach = signal.watch("one", first);
    const stop = signal.watch("two", other);
    await jest.advanceTimersByTimeAsync(0);
    expect(Client).toHaveBeenCalledTimes(1);
    expect(socket.query).toHaveBeenCalledWith("LISTEN probox_task_board");
    // Reconcile the gap while LISTEN connected.
    expect(first).toHaveBeenCalledTimes(1);
    expect(other).toHaveBeenCalledTimes(1);
    socket.emit("notification", { payload: "one" });
    expect(first).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(1);
    detach();
    stop();
    socket.emit("notification", { payload: "one" });
    expect(first).toHaveBeenCalledTimes(2);
  });

  it("coalesces bursts during a probe, recovers missed messages and closes on revocation", async () => {
    let resolve!: (data: ReturnType<typeof version>) => void;
    const pending = new Promise<ReturnType<typeof version>>((onReady) => {
      resolve = onReady;
    });
    const query = jest
      .fn()
      .mockResolvedValueOnce(version("8"))
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(version("10"))
      .mockResolvedValueOnce(version("11"))
      .mockResolvedValueOnce([{ member: false }]);
    const events: MessageEvent[] = [];
    const subscription = taskBoardEvents(
      { $queryRaw: query } as unknown as PrismaService,
      actor,
      "one",
      "8",
      signal,
    ).subscribe((e) => events.push(e));
    await jest.advanceTimersByTimeAsync(0);
    for (let i = 0; i < 8; i++) socket.emit("notification", { payload: "one" });
    expect(query).toHaveBeenCalledTimes(2);
    resolve(version("9"));
    await jest.advanceTimersByTimeAsync(0);
    expect(query).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(2000);
    expect(subscription.closed).toBe(true);
    expect(
      events
        .filter((e) => e.type === "board.invalidated")
        .map((e) => (e.data as { boardRevision: string }).boardRevision),
    ).toEqual(["8", "9", "10", "11"]);
    socket.emit("notification", { payload: "one" });
    await jest.advanceTimersByTimeAsync(3000);
    expect(query).toHaveBeenCalledTimes(5);
  });
});
