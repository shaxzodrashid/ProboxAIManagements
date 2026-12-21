import {
  firstOccurrence,
  nextLocalTime,
  nextOccurrence,
  scheduleRule,
  scheduleHash,
} from "../src/employees/employee-calendar";
import { fingerprint, validatePlan } from "../src/employees/employee-contract";
const days = [1, 2, 3, 4, 5, 6, 7];
const daily = {
  brief: "Summarize yesterday",
  timezone: "America/New_York",
  localTime: "09:00",
  weekdays: days,
};
it("binds the reviewed watch filter and language, rejects extra operations, and preserves legacy keys", () => {
  const rule = scheduleRule(daily);
  expect(scheduleHash(rule)).toBe(
    scheduleHash({ ...rule, watch: undefined, language: undefined }),
  );
  const watch = scheduleRule({ ...daily, watch: "my_overdue", language: "uz" });
  expect(scheduleHash(watch)).not.toBe(scheduleHash(rule));
  expect(scheduleHash(watch)).not.toBe(
    scheduleHash({ ...watch, language: "ru" }),
  );
  expect(scheduleHash(watch)).not.toBe(
    scheduleHash({ ...watch, watch: "overdue" }),
  );
  for (const input of [
    { watch: "anything" },
    { language: "invalid" },
    { watch: { filter: "all" } },
    { send: "outside" },
  ])
    expect(() => scheduleRule({ ...daily, ...input })).toThrow();
});
it.each([
  [
    "America/New_York",
    days,
    "09:00",
    "2026-03-07T14:00:00Z",
    "2026-03-08T13:00:00.000Z",
  ],
  [
    "America/New_York",
    days,
    "02:30",
    "2026-03-08T05:00:00Z",
    "2026-03-09T06:30:00.000Z",
  ],
  [
    "America/New_York",
    days,
    "01:30",
    "2026-11-01T04:00:00Z",
    "2026-11-01T05:30:00.000Z",
  ],
  [
    "America/New_York",
    days,
    "01:30",
    "2026-11-01T05:31:00Z",
    "2026-11-02T06:30:00.000Z",
  ],
  [
    "Asia/Tashkent",
    [1, 2, 3, 4, 5],
    "09:00",
    "2026-12-18T04:00:00Z",
    "2026-12-21T04:00:00.000Z",
  ],
  [
    "Asia/Kathmandu",
    [1],
    "00:00",
    "2026-12-20T18:14:59Z",
    "2026-12-20T18:15:00.000Z",
  ],
  [
    "Pacific/Kiritimati",
    [1],
    "00:00",
    "2026-12-20T09:00:00Z",
    "2026-12-20T10:00:00.000Z",
  ],
] as const)(
  "keeps wall-clock time in %s across skipped or repeated minutes",
  (zone, d, time, now, expected) => {
    expect(nextLocalTime(zone, [...d], time, new Date(now)).toISOString()).toBe(
      expected,
    );
  },
);
it("preserves fixed interval idempotency and coalesces missed runs without drifting", () => {
  const r = scheduleRule({
    brief: "test",
    timezone: "UTC",
    intervalMinutes: 60,
    nextAt: "2027-02-01T12:30:00+05:00",
  });
  expect(scheduleHash(r)).toBe(
    fingerprint(["test", "2027-02-01T07:30:00.000Z", 60, "UTC"]),
  );
  const now = new Date("2027-02-01T12:38:12Z");
  const s = {
    nextAt: new Date(r.nextAt!),
    intervalMinutes: 60,
    timezone: "UTC",
    remaining: 2,
    localTime: null,
    weekdays: [],
    until: null,
  };
  expect(nextOccurrence(s, now)?.toISOString()).toBe(
    "2027-02-01T13:30:00.000Z",
  );
  expect(nextOccurrence({ ...s, remaining: 1 }, now)).toBeNull();
  expect(
    nextOccurrence({ ...s, until: new Date("2027-02-01T13:29:59Z") }, now),
  ).toBeNull();
  expect(() => firstOccurrence(r, now)).toThrow();
});
it.each([
  { weekdays: [] },
  { weekdays: [8] },
  { weekdays: [1, 1] },
  { timezone: "invalid" },
  { localTime: "24:00" },
  { nextAt: "2027-01-01T00:00:00Z" },
  { intervalMinutes: 5 },
  { remaining: 0 },
  { until: "2027-02-30T10:00:00Z" },
  { ownerId: "x" },
])("rejects invalid calendar rules %p", (change) => {
  expect(() => scheduleRule({ ...daily, ...change })).toThrow();
});
it("restricts a scheduling proposal to a single standalone step", () => {
  const s = {
    kind: "schedule",
    key: "daily",
    title: "Schedule digest",
    instruction: "Schedule digest",
    target: daily,
    dependencies: [],
  };
  expect(validatePlan({ steps: [s] })).toEqual({ steps: [s] });
  expect(() => validatePlan({ steps: [s, { ...s, key: "other" }] })).toThrow();
  expect(() => validatePlan({ steps: [s], resume: true })).toThrow();
});
