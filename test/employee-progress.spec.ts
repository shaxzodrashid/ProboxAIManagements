import { progressDecision } from "../src/employees/employee-progress-contract";

describe("optional progress decisions", () => {
  it("separates the decision to speak from scheduling the next opportunity", () => {
    expect(progressDecision({ send: false })).toEqual({
      update: null,
      minutes: 60,
    });
    expect(progressDecision({ send: false, nextReviewMinutes: 1440 })).toEqual({
      update: null,
      minutes: 1440,
    });
    expect(
      progressDecision({
        send: true,
        update: "  390 seats.  ",
        nextReviewMinutes: 30,
      }),
    ).toEqual({ update: "390 seats.", minutes: 30 });
  });
  it.each([
    undefined,
    null,
    [],
    {},
    { send: 1 },
    { send: false, update: "unexpected" },
    { send: true },
    { send: true, update: " " },
    { send: true, update: "forged\x00" },
    { send: true, update: "a".repeat(501) },
    { send: true, update: "text", steps: [] },
    { send: false, nextReviewMinutes: 29 },
    { send: false, nextReviewMinutes: 30.5 },
    { send: false, nextReviewMinutes: 1441 },
    { send: false, nextReviewMinutes: "60" },
  ])("rejects an unsafe or ambiguous review %#", (value) => {
    expect(() => progressDecision(value)).toThrow();
  });
});
