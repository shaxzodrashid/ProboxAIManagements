import { failureReasons } from "../src/employees/employee-failures";
import { systemIssueStatus } from "../src/employees/employee-issue-status";

describe("safe localized fallback updates", () => {
  it.each([...failureReasons])(
    "covers all phases and languages for %s",
    (reason) => {
      for (const phase of ["delayed", "blocked", "recovered"]) {
        const texts = ["en", "ru", "uz"].map((language) =>
          systemIssueStatus(reason, phase, language),
        );
        expect(new Set(texts).size).toBe(3);
        for (const text of texts) {
          expect(text).toBeTruthy();
          expect(text).not.toMatch(/[A-Z]{2,}_|\bhttps?:|[<>]|\/Users|\/home/u);
          expect(text!.length).toBeLessThan(220);
        }
        expect(texts[1]).toMatch(/[а-я]/u);
        expect(systemIssueStatus(reason, phase, "uz-Latn")).toEqual(texts[2]);
      }
    },
  );
  it("never interpolates arbitrary reasons, phases or locale tags", () => {
    expect(
      systemIssueStatus("file /private/path", "blocked", "en"),
    ).toBeUndefined();
    expect(
      systemIssueStatus("MODEL_UNAVAILABLE", "constructor", "ru"),
    ).toBeUndefined();
    expect(systemIssueStatus("MODEL_UNAVAILABLE", "blocked", "__proto__")).toBe(
      systemIssueStatus("MODEL_UNAVAILABLE", "blocked", "en"),
    );
  });
});
