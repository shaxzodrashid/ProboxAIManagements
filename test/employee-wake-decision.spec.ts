import {
  shouldSleep,
  wakeBatch,
} from "../src/employees/employee-wake-decision";
import { waitTarget } from "../src/employees/employee-calendar";

describe("Optional manager reviews", () => {
  const sleep = {
    type: "choice" as const,
    name: "wake",
    choice: "sleep",
    confidence: 0.9,
  };
  it("defers only a single confident sleep decision", () => {
    expect(shouldSleep([sleep])).toBe(true);
    expect(shouldSleep()).toBe(false);
    expect(shouldSleep([sleep, sleep])).toBe(false);
    expect(shouldSleep([{ ...sleep, name: "intent" }])).toBe(false);
    expect(shouldSleep([{ ...sleep, choice: "wake" }])).toBe(false);
    for (const confidence of [0.89, NaN, 1.1])
      expect(shouldSleep([{ ...sleep, confidence }])).toBe(false);
  });
  it("projects only the permitted signals, with no identities or directions from the owner", () => {
    const signal = {
      kind: "session",
      stage: "in_session",
      title: "Internal",
      message: "Urgent!",
    };
    expect(wakeBatch([signal])).toMatchObject({
      data: { workers: [{ kind: "session", stage: "in_session" }] },
      parts: [],
    });
    expect(JSON.stringify(wakeBatch([signal]))).not.toMatch(/Internal|Urgent!/);
  });
  it("keeps incomplete, oversized and identifying findings with the primary", () => {
    for (const finding of [
      "[REDACTED]",
      "a".repeat(12001),
      "Event 912510ba-634c-471a-9cf3-481bdcf46bc3",
    ])
      expect(
        wakeBatch([{ kind: "subagent", stage: "completed", finding }]),
      ).toBeUndefined();
  });
});

describe("One-time project milestones", () => {
  it("normalizes a remote deadline with its explicit UTC offset", () => {
    expect(waitTarget({ until: "2028-02-29T17:30:00+05:00" })).toEqual({
      until: "2028-02-29T12:30:00.000Z",
    });
  });
  it("rejects ambiguous timestamps and attempts to create recurring effects", () => {
    for (const input of [
      null,
      {},
      { until: "2028-02-29T17:30:00" },
      { until: "2027-02-29T17:30:00Z" },
      { until: "2028-02-29T17:30:00Z", intervalMinutes: 10 },
    ])
      expect(() => waitTarget(input)).toThrow();
  });
});
