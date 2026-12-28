import { parseTurnResponse } from "../src/employees/employee-turn-contract";

describe("Model-led acknowledgments", () => {
  it.each(["👍", "👌", "💜", "🇺🇿", "👩🏽‍💻", "❤️", "1️⃣", "🏳️‍🌈", "🫶🏽"])(
    "preserves the model's exact emoji %s",
    (reaction) => {
      expect(parseTurnResponse({ reaction })).toEqual({ reaction });
    },
  );

  it.each([
    { reaction: "" },
    { reaction: null },
    { reaction: "🏾" },
    { reaction: "ok" },
    { reaction: "🎉👍" },
    { reaction: "🎉\n" },
    { reaction: "❤️", messageId: "other" },
    { reaction: "✌️", answer: "OK" },
    { reaction: "🧡", tool: "schedule.list" },
    { reaction: "🙏", goal: { action: "cancel" } },
    { reaction: "🔥", verifiedKeys: [] },
    { reaction: "✅", memory: { action: "forget" } },
  ])("rejects invalid or ambiguous output %j", (output) => {
    expect(() => parseTurnResponse(output)).toThrow(
      "Invalid agent turn response",
    );
  });
});
