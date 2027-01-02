import {
  projectChecksEnabled,
  runProjectCheck,
} from "../src/employees/employee-check-runner";
import {
  demoPage,
  demoHtml,
  demoCss,
  expectCheckedPage,
} from "./employee-check-fixture";

const interpreter = process.env.EMPLOYEE_TEST_PROJECT_CHECK_PYTHON;
const offline = interpreter ? describe : describe.skip;

const fixture = (html = demoHtml, css = demoCss) => ({
  ...demoPage,
  files: [
    { path: demoPage.entry, text: html },
    { path: demoPage.files[0]!, text: css },
  ],
});
const active = () => true;
const original = process.env;
beforeEach(() => {
  process.env = {
    ...original,
    PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON: interpreter,
  };
});
afterEach(() => {
  process.env = original;
});

it("does not launch a project checker without an explicit absolute interpreter", async () => {
  process.env.PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON = "python3";
  expect(projectChecksEnabled()).toBe(false);
  await expect(runProjectCheck(fixture(), active)).rejects.toThrow(
    "unavailable",
  );
});

offline("offline project_check with native sandboxed Chromium", () => {
  it("checks both actual pointer and keyboard cycles at two viewport widths", async () => {
    const result = await runProjectCheck(fixture(), active);
    expectCheckedPage(result);
    expect(result).not.toContain(demoPage.message);
  }, 30000);
  it("rejects missing and remote static assets before browser startup", async () => {
    for (const replacement of [
      "missing.css",
      "https://outside.invalid/styles.css",
    ]) {
      const result = await runProjectCheck(
        fixture(demoHtml.replace("styles.css", replacement)),
        active,
      );
      expect(JSON.parse(result)).toMatchObject({
        build: "invalid_static_reference",
        passed: false,
      });
      expect(result).not.toContain(replacement);
    }
  }, 10000);
  it("reports a broken script and mobile overflow without copying console errors", async () => {
    const broken = fixture(
      demoHtml.replace(
        "const control",
        "throw Error('PRIVATE_DIAGNOSTIC'); const control",
      ),
      demoCss + " body{min-width:48rem}",
    );
    const result = await runProjectCheck(broken, active);
    const report = JSON.parse(result);
    expect(report).toMatchObject({
      passed: false,
      viewports: [
        { width: 390, fitsViewport: false, failedStage: "interaction" },
        { width: 1280, fitsViewport: true, failedStage: "interaction" },
      ],
    });
    expect(report.viewports[0].browserErrors).toBeGreaterThan(0);
    expect(result).not.toContain("PRIVATE_DIAGNOSTIC");
  }, 30000);
  it("blocks external connections and detects them without launching a server", async () => {
    const attempt = fixture(
      demoHtml.replace(
        "<script>",
        `<script>fetch("https://outside.invalid/").catch(()=>{});`,
      ),
    );
    const report = JSON.parse(
      await runProjectCheck({ ...attempt, button: "", message: "" }, active),
    );
    expect(report.passed).toBe(false);
    expect(
      report.viewports[0].browserErrors + report.viewports[0].blockedRequests,
    ).toBeGreaterThan(0);
    expect(report.viewports[0].firstClickVisible).toBeUndefined();
  }, 30000);
  it("catches overflow visible only when the details are expanded", async () => {
    const wide = fixture(demoHtml, demoCss + " #details {min-width: 52rem}");
    const report = JSON.parse(await runProjectCheck(wide, active));
    expect(report).toMatchObject({
      passed: false,
      viewports: [
        { width: 390, fitsViewport: false, secondClickHidden: true },
        { width: 1280, fitsViewport: true, passed: true },
      ],
    });
  }, 30000);
  it("halts the isolated process on cancellation without returning a passing receipt", async () => {
    let active = true;
    const cancelled = runProjectCheck(fixture(), () => active);
    active = false;
    await expect(cancelled).rejects.toThrow("unavailable");
  }, 6000);
});
