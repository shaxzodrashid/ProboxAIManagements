import { workTitle } from "../src/employees/employee-contract";
import { followupMode } from "../src/employees/employee-turn-policy";
import {
  priorityPair,
  workPreferences,
} from "../src/employees/employee-priorities";

describe("project agent turn settings", () => {
  beforeEach(() => {
    jest.replaceProperty(process, "env", {});
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("defaults to quality and speed and treats priorities as an unordered pair", () => {
    expect(priorityPair()).toEqual(["quality", "speed"]);
    expect(priorityPair(["cost", "speed"])).toEqual(["speed", "cost"]);
    expect(priorityPair(["cost", "quality"])).toEqual(["quality", "cost"]);
    for (const pair of [
      [],
      ["cost"],
      ["cost", "cost"],
      ["quality", "other"],
      ["quality", "speed", "cost"],
    ])
      expect(() => priorityPair(pair)).toThrow();
    expect(
      new Set(
        [
          workPreferences(),
          workPreferences(["cost", "quality"]),
          workPreferences(["cost", "speed"]),
        ].map((x) => x.guidance),
      ).size,
    ).toBe(3);
  });

  it("supports the old advisory mode switch without requiring the pilot", () => {
    expect(followupMode()).toBe("advice");
    process.env.PROBOXAI_EMPLOYEE_PRO_DECISIONS_MODE = "context";
    expect(followupMode()).toBe("context");
    process.env.PROBOXAI_EMPLOYEE_MODEL_LED_DECISIONS_MODE = "off";
    expect(followupMode()).toBe("off");
  });

  it("preserves natural titles outside the historical intake steps", () => {
    expect(workTitle({ key: "design", title: "Pro" }, true)).toBe("Pro");
    expect(workTitle({ key: "_plan", title: "Pro" }, false)).toBe("Pro");
    expect(workTitle({ key: "_plan", title: "Pro tools" }, true)).toBe(
      "Pro tools",
    );
  });
});
