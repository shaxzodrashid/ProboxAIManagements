import { join } from "node:path";
import {
  digest,
  prepareAttachment,
} from "../src/employees/employee-attachments";
import {
  documentTarget,
  documentFile,
} from "../src/employees/employee-documents";
import { pdfFile, pdfPython } from "../src/employees/employee-pdf";
import { failureText } from "../src/employees/employee-failures";

const name = "Orders.pdf";
const render = (body: string) =>
  pdfFile(name, body, new AbortController().signal);
const renderer = process.env.EMPLOYEE_TEST_PDF_PYTHON;
const initial = process.env;
beforeEach(() => {
  process.env = { ...initial };
  delete process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON;
});
afterEach(() => {
  process.env = initial;
});

it("enables PDF output only through the separate renderer and a safe report name", async () => {
  expect(documentTarget({ name })).toEqual({ name });
  expect(() => documentTarget({ name: "../file.pdf" })).toThrow();
  expect(() => documentTarget({ name, html: "<img>" })).toThrow();
  expect(() => documentFile(name, "%PDF-1.6")).toThrow();
  expect(pdfPython()).toBeNull();
  process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON = "python3";
  expect(pdfPython()).toBeNull();
  expect(await render("Orders")).toBe("PDF_UNAVAILABLE");
  process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON = join(
    __dirname,
    "missing-interpreter",
  );
  expect(await render("Orders")).toBe("PDF_UNAVAILABLE");
  for (const lang of ["en", "ru", "uz"] as const)
    expect(failureText("PDF_UNAVAILABLE", lang)).toContain("PDF");
});

it("rejects binary instructions, credentials, controls and overlong files before invoking Python", async () => {
  process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON = join(
    __dirname,
    "missing-interpreter",
  );
  process.env.TEST_API_KEY = "fixture-key-to-redact";
  for (const body of [
    "",
    "  %PDF-1.6",
    "secret\0",
    "\u202Eabc",
    process.env.TEST_API_KEY,
    "a".repeat(100001),
  ])
    expect(await render(body)).toBe("INVALID_DOCUMENT");
  await expect(
    pdfFile(name, "Orders", AbortSignal.abort()),
  ).rejects.toMatchObject({ name: "AbortError" });
});

(renderer ? it : it.skip)(
  "renders escaped report text with extractable characters and rejects missing glyphs or too many pages",
  async () => {
    process.env.PROBOXAI_EMPLOYEE_PDF_PYTHON = renderer;
    const body =
      '# Orders\n## Отчёт\n- Oʻzbekiston, maʼlumot\n<img src="/must-not-be-read"> & 2 < 3\n';
    const file = await render(body);
    if (typeof file === "string" || !file.bytes)
      throw new Error("Missing report");
    expect(file).toMatchObject({
      name,
      mime: "application/pdf",
      sha256: digest(file.bytes),
      size: file.bytes.length,
      excerpt: body,
      truncated: false,
      libraryRevisionId: null,
    });
    const parsed = await prepareAttachment(name, Buffer.from(file.bytes));
    for (const word of [
      "Отчёт",
      "Oʻzbekiston",
      "maʼlumot",
      "must-not-be-read",
      "2 < 3",
    ])
      expect(parsed.excerpt).toContain(word);
    expect(await render("Unsupported \u{10ffff}")).toBe("INVALID_DOCUMENT");
    expect(await render("Order\n".repeat(3000))).toBe("INVALID_DOCUMENT");
  },
  15000,
);
