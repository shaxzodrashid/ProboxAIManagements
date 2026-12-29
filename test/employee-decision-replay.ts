import type { INestApplication } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { PrismaService } from "../src/prisma/prisma.service";
import { EmployeeModel } from "../src/employees/employee-model";
import { EmployeeWorker } from "../src/employees/employee-worker";
import type { TurnResponse } from "../src/employees/employee-turn-contract";
import { askOwner } from "../src/employees/employee-review";
const request = require("supertest");

// Real intake, leases, review receipts, quota and resumption. Only provider
// calls are simulated. The fixture owner has a separate, empty employee.
export async function replayDecisions(
  db: PrismaService,
  app: INestApplication,
  projectId: string,
  ownerId: string,
  drain: () => Promise<void>,
) {
  const api = request(app.getHttpServer());
  const root = "/projects/" + projectId + "/employee";
  const peer = (r: any) => r.set("x-peer", "1");
  const update = (v: object) => peer(api.put(root)).send(v);
  const post = (v: object) => peer(api.post(root + "/messages")).send(v);
  const send = async (text: string, rest: object = {}) =>
    (await post({ requestId: randomUUID(), text, ...rest }).expect(201))
      .body as { runId: string; messageId: string };
  const current = async () => (await peer(api.get(root)).expect(200)).body;
  const run = (id: string) =>
    db.employeeRun.findUniqueOrThrow({
      where: { id },
      include: { work: { include: { observations: true, reviews: true } } },
    });
  const settings = {
    expectedRevision: 0,
    name: "Robin",
    mandate: "Answer project questions and prepare launch tasks.",
    plannerModel: "openai:gpt-5.2",
    paused: false,
    autoReview: true,
    capabilities: ["analysis", "task", "search"],
    decisionProvider: "deepmind",
    decisionReview: true,
  };
  const old = process.env;
  process.env = {
    ...old,
    OPENAI_API_KEY: "decision-test-openai",
    GEMINI_API_KEY: "decision-test-google",
    PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS: projectId,
  };
  delete process.env.PROBOXAI_EMPLOYEE_MODEL_URL;
  delete process.env.PROBOXAI_EMPLOYEE_PLANNER_MODEL;
  const model = app.get(EmployeeModel);
  const provider = jest
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(new Error("Unscripted request"));
  const turn = jest.spyOn(model, "respondToTurn");
  const specialist = jest.spyOn(model, "generate");
  const reviewer = jest.spyOn(model, "review");
  const output = (value: TurnResponse) => ({
    value,
    inputTokens: 12,
    outputTokens: 5,
  });
  const step = (
    key: string,
    instruction: string,
    kind: "question" | "task" | "subagent" = "question",
  ) => ({ key, kind, instruction, title: key, dependencies: [] });
  const start = async (key: string, text: string) => {
    turn.mockResolvedValueOnce(
      output({
        acceptance: "Resolve the missing detail",
        steps: [step(key, text)],
      }),
    );
    const item = await send("Please prepare " + key, { mode: "work" });
    await drain();
    const state = await run(item.runId);
    expect(state.status).toBe("waiting");
    return state.work.find((w) => w.key === key)!;
  };
  let employeeId: string | undefined;
  try {
    await update({
      ...settings,
      decisionProvider: "https://not-a-provider.invalid",
    }).expect(400);
    await update({ ...settings, decisionFallback: "true" }).expect(400);
    const saved = (await update(settings).expect(200)).body;
    employeeId = saved.id;
    expect(saved).toMatchObject({
      decisionProvider: "deepmind",
      decisionFallback: true,
      decisionReview: true,
    });
    expect((await current()).runtime.decisionProviders).toEqual([
      "openai",
      "deepmind",
    ]);
    expect(
      (await api.get(root).expect(200)).body.employee.decisionProvider,
    ).toBeNull();
    const city = await start(
      "poster",
      "Which city should appear on the poster?",
    );
    const month = await start("report", "Which month should the report cover?");
    expect(provider).not.toHaveBeenCalled();
    const reviewQuestions = () =>
      db.employeeWork.count({
        where: { id: { in: [city.id, month.id] }, state: "review" },
      });
    const propose = (w: typeof city) =>
      output({
        answer: "I will use that.",
        goal: { action: "answer", runId: w.runId, revision: 1, stepKey: w.key },
      });
    const accepted = () =>
      Response.json({
        answers: {
          intent: { type: "choice", choice: "answer", confidence: 0.98 },
          target: { type: "choice", choice: "multiple", confidence: 0.99 },
        },
      });
    const quote = await db.employeeMessage.findFirstOrThrow({
      where: { resultWorkId: city.id },
    });
    turn.mockResolvedValueOnce(output({ answer: "Still waiting." }));
    await send("Status?", { replyToId: quote.id });
    await drain();
    expect(provider).not.toHaveBeenCalled();
    expect(await reviewQuestions()).toBe(2);

    // The classifier must never see a conveniently truncated choice set.
    const extraIds: string[] = [];
    for (const key of ["paper", "size", "color"]) {
      const question = await start(key, "Which " + key + "?");
      extraIds.push(question.runId);
    }
    turn.mockResolvedValueOnce(output({ answer: "Which request?" }));
    await send("Tell me about it");
    await drain();
    expect(turn.mock.calls.at(-1)![1]).not.toHaveProperty("openQuestions");
    expect(provider).not.toHaveBeenCalled();
    await db.employeeTopic.deleteMany({
      where: { employeeId, runs: { some: { id: { in: extraIds } } } },
    });
    expect(await reviewQuestions()).toBe(2);

    // The planner cannot write the first plausible answer on a conflict.
    provider.mockResolvedValueOnce(accepted());
    turn
      .mockResolvedValueOnce(propose(city))
      .mockResolvedValueOnce(output({ answer: "Poster or report?" }));
    const ambiguous = await send("That one");
    await drain();
    expect(await run(ambiguous.runId)).toMatchObject({
      calls: 3,
      status: "completed",
      work: [
        {
          result: "Poster or report?",
          observations: [{ outcome: "clarified", attempts: 1 }],
        },
      ],
    });
    expect(await reviewQuestions()).toBe(2);

    // A measured route must neither change the input nor consume a planner call.
    process.env.PROBOXAI_EMPLOYEE_MODEL_LED_DECISIONS_MODE = "shadow";
    let finish!: (r: Response) => void;
    provider.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    turn.mockResolvedValueOnce(output({ answer: "Please tell me which one." }));
    const measured = await send("Which one?");
    await drain();
    const baseline = await run(measured.runId);
    expect(baseline).toMatchObject({
      calls: 1,
      status: "completed",
      work: [
        {
          observations: [
            { variant: "shadow", outcome: "other", metrics: null },
          ],
        },
      ],
    });
    expect(turn.mock.calls.at(-1)![1]).not.toHaveProperty("openQuestions");
    finish(accepted());
    for (let i = 0; i < 100; i++) {
      if ((await run(measured.runId)).work[0]?.observations[0]?.metrics) break;
      await delay(10);
    }
    expect((await run(measured.runId)).work[0]?.observations[0]).toMatchObject({
      metrics: { label: "multiple" },
      outcome: "other",
    });
    process.env.PROBOXAI_EMPLOYEE_DECISIONS_SHADOW_LIMIT = "1";
    turn.mockResolvedValueOnce(output({ answer: "Waiting." }));
    provider.mockResolvedValueOnce(accepted());
    const exhausted = await send("Still waiting?");
    await drain();
    expect((await run(exhausted.runId)).work[0]?.observations).toMatchObject([
      { variant: "shadow" },
    ]);
    expect(provider).toHaveBeenCalledTimes(3);
    delete process.env.PROBOXAI_EMPLOYEE_DECISIONS_SHADOW_LIMIT;
    delete process.env.PROBOXAI_EMPLOYEE_MODEL_LED_DECISIONS_MODE;

    process.env.PROBOXAI_EMPLOYEE_MODEL_LED_CALLS = "1";
    turn.mockResolvedValueOnce(output({ answer: "Waiting." }));
    provider.mockResolvedValueOnce(accepted());
    const last = await send("What is open?");
    await drain();
    expect((await run(last.runId)).calls).toBe(2);
    expect(provider).toHaveBeenCalledTimes(4);
    delete process.env.PROBOXAI_EMPLOYEE_MODEL_LED_CALLS;

    // A current audio attachment reaches Gemini in full. A failure cannot
    // turn it into an OpenAI text-only classification.
    provider.mockResolvedValueOnce(new Response(null, { status: 503 }));
    turn.mockResolvedValueOnce(
      output({ answer: "Could you provide a transcript?" }),
    );
    const wav = Buffer.from("RIFFabcdWAVEabcdef");
    const audio = (
      await peer(api.post(root + "/messages"))
        .field(
          "input",
          JSON.stringify({
            requestId: randomUUID(),
            text: "My recorded answer",
          }),
        )
        .attach("files", wav, "recording.wav")
        .expect(201)
    ).body;
    await drain();
    expect((await run(audio.runId)).calls).toBe(2);
    expect(provider).toHaveBeenCalledTimes(5);
    expect(
      JSON.parse(String(provider.mock.calls.at(-1)![1]?.body)).input[1],
    ).toEqual({
      type: "audio",
      mime_type: "audio/wav",
      data: wav.toString("base64"),
    });

    provider
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockImplementationOnce(async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        const data = body.input[1].content[0].data;
        const target = data.questions.find(
          (q: { text: string }) => q.text === city.instruction,
        ).label;
        return Response.json({
          answers: [
            {
              type: "choice",
              name: "target",
              choice: target,
              confidence: 0.98,
            },
            {
              type: "choice",
              name: "intent",
              choice: "answer",
              confidence: 0.99,
            },
          ],
          usage: { input_tokens: 47, output_tokens: 0 },
        });
      });
    turn
      .mockResolvedValueOnce(propose(city))
      .mockResolvedValueOnce(
        output({ answer: "Poster updated", verifiedKeys: ["poster"] }),
      );
    const requestId = randomUUID();
    process.env.PROBOXAI_EMPLOYEE_MODEL_LED_CALLS = "3";
    const reply = await send("Tashkent", { requestId });
    expect(await send("Tashkent", { requestId })).toEqual(reply);
    await drain();
    expect(provider.mock.calls.slice(-2).map(([url]) => url)).toEqual([
      "https://generativelanguage.googleapis.com/v1beta/decisions",
      "https://api.openai.com/v1/decisions",
    ]);
    const replyRun = await run(reply.runId);
    expect(replyRun).toMatchObject({
      status: "completed",
      calls: 3,
      work: [
        {
          model: settings.plannerModel,
          inputTokens: 59,
          observations: [
            {
              attempts: 2,
              variant: "live",
              metrics: {
                attempts: [{ status: "MODEL_UNAVAILABLE" }, { status: "ok" }],
              },
            },
          ],
        },
      ],
    });
    const observation = replyRun.work[0]!.observations[0]!;
    const ctx = turn.mock.calls.find(
      ([, c]) => (c as any).message === "Tashkent",
    )![1];
    expect(ctx).toMatchObject({
      suggestedAnswerTarget: observation.outcome,
    });
    expect(ctx).not.toHaveProperty("remainingCalls");
    expect(observation.outcome).toMatch(/^Q[12]$/);
    expect(JSON.stringify(observation)).not.toMatch(
      /Tashkent|poster|report|decision-test/,
    );
    expect(await run(city.runId)).toMatchObject({ status: "completed" });
    expect((await run(month.runId)).status).toBe("waiting");
    expect(
      await db.employeeWork.findUnique({ where: { id: city.id } }),
    ).toMatchObject({
      result: "Tashkent",
      decision: "answer",
      reviewerId: ownerId,
    });
    expect(await send("Tashkent", { requestId })).toEqual(reply);
    await drain();
    expect(provider).toHaveBeenCalledTimes(7);
    delete process.env.PROBOXAI_EMPLOYEE_MODEL_LED_CALLS;

    // Discard a late decision when an owner has already changed the question.
    const extra = await start("language", "Which language?");
    provider.mockImplementationOnce(async () => {
      await db.employeeWork.update({
        where: { id: extra.id },
        data: { fence: { increment: 1 } },
      });
      return accepted();
    });
    const stale = await send("English");
    await drain();
    expect((await run(stale.runId)).work[0]?.result).toBe("GOAL_CHANGED");
    expect((await run(extra.runId)).status).toBe("waiting");

    // Both providers can be unavailable without losing the original planner.
    provider
      .mockRejectedValueOnce(new Error("Google unavailable"))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    turn.mockResolvedValueOnce(
      output({ answer: "Which detail are you providing?" }),
    );
    const outages = await send("That one please");
    await drain();
    expect(await run(outages.runId)).toMatchObject({
      status: "completed",
      calls: 3,
      work: [
        { observations: [{ attempts: 2, metrics: { label: "unavailable" } }] },
      ],
    });
    expect(turn.mock.calls.at(-1)![1]).toHaveProperty("openQuestions");
    expect(turn.mock.calls.at(-1)![1]).not.toHaveProperty(
      "suggestedAnswerTarget",
    );

    // A change of sharing preference between requests revokes the old lease.
    const beforeChange = provider.mock.calls.length;
    provider.mockImplementationOnce(async () => {
      await update({
        ...settings,
        expectedRevision: saved.revision,
        decisionFallback: false,
      }).expect(200);
      return new Response(null, { status: 503 });
    });
    turn.mockResolvedValueOnce(output({ answer: "Do you mean the report?" }));
    const revoked = await send("Could it be February?");
    await drain();
    expect(provider).toHaveBeenCalledTimes(beforeChange + 1);
    expect((await run(revoked.runId)).status).toBe("completed");
    const changed = (await current()).employee;
    expect(changed.decisionFallback).toBe(false);
    await update({
      ...settings,
      expectedRevision: changed.revision,
      decisionFallback: true,
    }).expect(200);
    await db.employeeTopic.deleteMany({ where: { employeeId } });

    // A shadow "candidate" must never authorize a shared task.
    provider.mockResolvedValueOnce(
      Response.json({
        answers: Object.fromEntries(
          Object.entries({
            authorization: "explicit",
            risk: "low",
            audience: "yes",
            conflict: "no",
          }).map(([key, value]) => [
            key,
            { type: "choice", choice: value, confidence: 0.99 },
          ]),
        ),
      }),
    );
    reviewer.mockResolvedValueOnce(askOwner);
    specialist.mockResolvedValueOnce({
      value: "Proofread the copy",
      inputTokens: 2,
      outputTokens: 3,
    });
    turn.mockResolvedValueOnce(
      output({
        acceptance: "Proofread before launch",
        steps: [step("proofread", "Proofread the launch page", "task")],
      }),
    );
    const proposed = await send("Create a shared proofreading task", {
      mode: "work",
    });
    await drain();
    const task = (await run(proposed.runId)).work.find(
      (w) => w.kind === "task",
    )!;
    expect(task).toMatchObject({
      state: "review",
      artifactId: null,
      decision: null,
      reviews: [{ outcome: "ask" }],
      observations: [
        {
          variant: "shadow",
          attempts: 1,
          outcome: "ask",
          metrics: { label: "candidate" },
        },
      ],
    });
    expect(
      await db.task.count({ where: { employeeAuthorId: employeeId } }),
    ).toBe(0);
    expect((await run(proposed.runId)).calls).toBe(3);
    const prior = provider.mock.calls.length;
    await start("name", "Which product?");
    await start("month", "Which month?");
    turn.mockResolvedValueOnce(
      output({ answer: "The task still needs your review." }),
    );
    await send("yes");
    await drain();
    expect(provider).toHaveBeenCalledTimes(prior);
    expect(
      (await run(proposed.runId)).work.find((w) => w.id === task.id)?.state,
    ).toBe("review");
    await db.employeeTopic.deleteMany({ where: { employeeId } });

    turn.mockResolvedValueOnce(
      output({
        acceptance: "Confirm capacity and permits.",
        steps: [
          step("seats", "Check capacity", "subagent"),
          step("permit", "Check permits", "subagent"),
        ],
      }),
    );
    const assignment = await send("Check the private Quasar booking.", {
      mode: "work",
    });
    const worker = app.get(EmployeeWorker);
    await worker.one();
    turn.mockResolvedValueOnce(output({ answer: "390 seats confirmed." }));
    await replayWake(db, worker, model, assignment.runId);
    await db.employeeTopic.deleteMany({ where: { employeeId } });

    delete process.env.PROBOXAI_EMPLOYEE_MODEL_LED_PROJECTS;
    turn.mockResolvedValueOnce(output({ answer: "No outstanding work." }));
    const status = await send("How is my project going?");
    await drain();
    expect(
      (await run(status.runId)).work.find((w) => w.key === "_route"),
    ).toMatchObject({
      state: "done",
      model: settings.plannerModel,
      observations: [],
      result: "No outstanding work.",
    });
    expect(provider).toHaveBeenCalledTimes(prior);
  } finally {
    turn.mockRestore();
    specialist.mockRestore();
    reviewer.mockRestore();
    provider.mockRestore();
    process.env = old;
    if (employeeId)
      await db.projectEmployee.deleteMany({
        where: { id: employeeId, ownerId, projectId },
      });
  }
}

async function replayWake(
  db: PrismaService,
  worker: EmployeeWorker,
  model: EmployeeModel,
  runId: string,
) {
  const seats = { runId_key: { runId, key: "seats" } };
  await db.employeeWork.update({
    where: { runId_key: { runId, key: "permit" } },
    data: {
      state: "leased",
      leaseUntil: new Date(Date.now() + 3600000),
      fence: { increment: 1 },
    },
  });
  expect(await worker.one()).toBe(true);
  const pending = await db.employeeRun.findUniqueOrThrow({
    where: { id: runId },
  });
  expect(pending.progressDueAt).toBeInstanceOf(Date);
  expect(+pending.progressDueAt! - Date.now()).toBeLessThanOrEqual(15000);
  expect(await worker.reviewProgress()).toBe(false);
  const sweep = async () => {
    await db.employeeRun.update({
      where: { id: runId },
      data: { progressDueAt: new Date(Date.now() - 60000) },
    });
    return worker.reviewProgress();
  };
  const decision = (choice: "sleep" | "wake") => ({
    answers: [
      { name: "wake", type: "choice" as const, choice, confidence: 0.9 },
    ],
    inputTokens: 5,
    outputTokens: 1,
  });
  const classify = jest
    .spyOn(model, "classify")
    .mockResolvedValueOnce(decision("sleep"))
    .mockResolvedValueOnce(decision("wake"));
  const primary = jest.spyOn(model, "reviewProgress").mockResolvedValueOnce({
    value: {
      update: "390 seats confirmed. The permit is pending.",
      minutes: 60,
    },
    inputTokens: 25,
    outputTokens: 10,
  });
  try {
    expect(await sweep()).toBe(false);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(classify.mock.calls[0]![0]).toBe("deepmind");
    expect(classify.mock.calls[0]![1]).toMatchObject({
      questions: [{ name: "wake", type: "choice" }],
      parts: [],
      data: {
        workers: expect.arrayContaining([
          expect.objectContaining({ finding: "390 seats confirmed." }),
        ]),
      },
    });
    // Forcing the timer due again must not bypass a sleep on the same evidence.
    expect(await sweep()).toBe(false);
    expect(classify).toHaveBeenCalledTimes(1);
    expect(primary).not.toHaveBeenCalled();

    await db.employeeWork.update({
      where: seats,
      data: {
        result: "390 seats confirmed. The permit is pending.",
        digest: "seats-v2",
      },
    });
    expect(await sweep()).toBe(true);
    expect(classify).toHaveBeenCalledTimes(2);
    for (const [, batch] of classify.mock.calls)
      expect(JSON.stringify(batch)).not.toContain("Quasar");
    expect(primary).toHaveBeenCalledTimes(1);
    expect(primary.mock.calls[0]![1]).toMatchObject({
      message: "Check the private Quasar booking.",
    });
  } finally {
    classify.mockRestore();
    primary.mockRestore();
  }
}
