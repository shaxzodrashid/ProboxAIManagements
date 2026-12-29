import { selectedChannel } from "../src/employees/employee-channel-contract";
import { progressDecision } from "../src/employees/employee-progress-contract";
import { parseTurnResponse } from "../src/employees/employee-turn-contract";

const report = {
  steps: [
    {
      key: "report",
      kind: "document",
      title: "Write the report",
      instruction: "Summarize the approved figures.",
      dependencies: [],
      target: { name: "results.pdf" },
    },
  ],
  acceptance: "Owner receives the verified report.",
};
const reply = { answer: "Here is your report." };
const progress = { send: true, update: "The deadline moved up by two days." };

describe("Private project agent delivery choices", () => {
  it.each(["app", "telegram"])(
    "preserves %s across file plans, verified attachments, resends and progress",
    (channel) => {
      for (const response of [
        { ...reply, channel },
        { ...report, channel },
        { ...reply, channel, resend: ["D1"] },
        {
          ...reply,
          channel,
          revisionIds: ["3a9cb3e5-2ed2-4deb-8ebb-0eaae6299f88"],
        },
      ])
        expect(parseTurnResponse(response)).toEqual(response);
      expect(progressDecision({ ...progress, channel })).toEqual({
        channel,
        update: progress.update,
        minutes: 60,
      });
    },
  );

  it("inherits the assignment by default and falls back to the inbox when unavailable", () => {
    const linked = { available: ["app", "telegram"] };
    expect(selectedChannel(undefined, linked)).toBeUndefined();
    expect(selectedChannel("telegram", linked)).toBe("telegram");
    expect(selectedChannel("app", linked)).toBe("app");
    expect(selectedChannel("telegram", { available: ["app"] })).toBe("app");
    expect(selectedChannel(undefined, { available: ["app"] })).toBe("app");
    expect(selectedChannel("telegram")).toBe("app");
  });

  it("rejects other destinations, recipient overrides and attempts to bypass file checks", () => {
    for (const channel of [null, "", "email", "@other", 1, ["telegram"]]) {
      expect(() => parseTurnResponse({ ...reply, channel })).toThrow();
      expect(() => parseTurnResponse({ ...report, channel })).toThrow();
      expect(() => progressDecision({ ...progress, channel })).toThrow();
    }
    const channel = "telegram";
    for (const raw of [
      { ...reply, channel, chatId: 10 },
      { ...report, channel, recipient: "someone" },
      { ...reply, channel, revisionIds: ["/tmp/file"] },
      { ...reply, channel, resend: ["https://example.com"] },
      { tool: "goal.inspect", channel },
      { reaction: "👍", channel },
    ])
      expect(() => parseTurnResponse(raw)).toThrow();
    expect(() => progressDecision({ send: false, channel })).toThrow();
    expect(() =>
      progressDecision({ ...progress, channel, chatId: 10 }),
    ).toThrow();
  });
});
