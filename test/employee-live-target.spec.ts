import { settleLiveRun, syntheticTransport } from "./employee-live-target";
import type { PrismaService } from "../src/prisma/prisma.service";
import type { EmployeeWorker } from "../src/employees/employee-worker";

describe("Synthetic worker scheduling", () => {
  function fixture(next: () => object) {
    const db = {
      employeeRun: { findUniqueOrThrow: jest.fn(async () => next()) },
    };
    const one = jest.fn(async () => false);
    const settle = (proposalOnly = false) =>
      settleLiveRun(
        db as unknown as PrismaService,
        { one } as unknown as EmployeeWorker,
        "fixture",
        proposalOnly,
      );
    return { settle, one };
  }
  it("observes the scheduled retry after an idle tick", async () => {
    let read = 0;
    const { settle, one } = fixture(() =>
      read++ === 0
        ? {
            status: "queued",
            work: [
              {
                state: "queued",
                kind: "route",
                dueAt: new Date(Date.now() + 50),
              },
            ],
          }
        : { status: "completed", work: [] },
    );
    await expect(settle()).resolves.toMatchObject({ status: "completed" });
    expect(one).toHaveBeenCalledTimes(1);
  });
  it("never dispatches the proposed Session or restarts a blocked run", async () => {
    for (const state of [
      { status: "queued", work: [{ kind: "session", state: "queued" }] },
      { status: "blocked", work: [] },
      { status: "needs_verification", work: [] },
    ]) {
      const { settle, one } = fixture(() => state);
      await expect(settle(true)).resolves.toEqual(state);
      expect(one).not.toHaveBeenCalled();
    }
  });
  it("fails rather than moving a later retry forward", async () => {
    const dueAt = new Date(Date.now() + 120_000);
    const { settle, one } = fixture(() => ({
      status: "queued",
      work: [{ state: "queued", kind: "route", dueAt }],
    }));
    await expect(settle()).rejects.toThrow("did not settle");
    expect(one).toHaveBeenCalledTimes(1);
    expect(+dueAt).toBeGreaterThan(Date.now());
  });
});

describe("Synthetic provider boundary", () => {
  const endpoint = "https://api.openai.com/v1/responses";
  const body = { model: "example", store: false, max_output_tokens: 2048 };
  const request = (value: object) => ({
    method: "POST",
    redirect: "error" as const,
    body: JSON.stringify(value),
  });

  it("requires the selected endpoint, route, storage policy and call allowance", async () => {
    const send = jest.fn(async () => new Response("{}"));
    const check = syntheticTransport("openai:example", send, 1);
    for (const value of [
      { ...body, model: "different" },
      { ...body, store: true },
      { ...body, max_output_tokens: 8193 },
      { ...body, max_output_tokens: 0 },
    ])
      await expect(check(endpoint, request(value))).rejects.toThrow();
    await expect(check(endpoint + "/other", request(body))).rejects.toThrow();
    await expect(
      check(endpoint, { ...request(body), redirect: "follow" }),
    ).rejects.toThrow();
    expect(send).not.toHaveBeenCalled();
    await check(endpoint, request(body));
    await expect(check(endpoint, request(body))).rejects.toThrow();
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "anthropic:model",
      "https://api.anthropic.com/v1/messages",
      { model: "model", max_tokens: 2048 },
    ],
    [
      "deepmind:model",
      "https://generativelanguage.googleapis.com/v1beta/models/model:generateContent",
      { generationConfig: { maxOutputTokens: 2048 } },
    ],
  ] as const)(
    "only allows the selected %s provider and the loopback seed",
    async (route, target, value) => {
      const send = jest.fn(async () => new Response("{}"));
      const local = "http://127.0.0.1:23456/v1/chat/completions";
      const check = syntheticTransport(route, send, 1, local);
      await expect(check(endpoint, request(body))).rejects.toThrow();
      await check(local, request(value));
      await check(target, request(value));
      await expect(check(target, request(value))).rejects.toThrow();
      expect(send).toHaveBeenCalledTimes(2);
      expect(() =>
        syntheticTransport(route, send, 1, "https://invalid.example"),
      ).toThrow();
    },
  );
});
