import { EmployeeQueue } from "../src/employees/employee-queue";
import type { PrismaService } from "../src/prisma/prisma.service";

it("dispatches successive owner messages while a work claim is still waiting for the database", async () => {
  let release!: () => void;
  const waiting = new Promise<never[]>((resolve) => {
    release = () => resolve([]);
  });
  const route = (id: string) => ({ id, fence: 1, workspaceId: "workspace" });
  const query = jest
    .fn()
    .mockResolvedValueOnce([]) // schedules
    .mockResolvedValueOnce([route("first")])
    .mockResolvedValueOnce([]) // chat
    .mockReturnValueOnce(waiting)
    .mockResolvedValueOnce([]) // schedules
    .mockResolvedValueOnce([route("second")])
    .mockResolvedValue([]);
  const execute = jest.fn().mockResolvedValue(true);
  const queue = new EmployeeQueue(
    {
      $queryRaw: query,
      employeeRun: { findMany: jest.fn().mockResolvedValue([]) },
    } as unknown as PrismaService,
    execute,
  );
  const first = queue.tick();
  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(execute).toHaveBeenCalledWith(route("first"));
    await queue.tick();
    expect(execute).toHaveBeenCalledWith(route("second"));
    expect(execute).toHaveBeenCalledTimes(2);
  } finally {
    release();
    await first;
    await queue.close();
  }
});

it("serves chat during a stalled schedule sweep and after maintenance failure", async () => {
  let release!: () => void;
  const stalled = new Promise<never[]>((resolve) => {
    release = () => resolve([]);
  });
  const query = jest.fn().mockReturnValueOnce(stalled).mockResolvedValue([]);
  const db = {
    $queryRaw: query,
    employeeRun: {
      findMany: jest.fn().mockRejectedValue(new Error("offline")),
    },
  } as unknown as PrismaService;
  const queue = new EmployeeQueue(db, async () => true);
  const tick = queue.tick();
  try {
    expect(query).toHaveBeenCalledTimes(4);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await queue.tick();
    expect(query).toHaveBeenCalledTimes(7);
  } finally {
    release();
    await tick;
  }
  query.mockRejectedValueOnce(new Error("schedule unavailable"));
  await queue.tick();
  expect(query).toHaveBeenCalledTimes(11);
  await queue.close();
});
