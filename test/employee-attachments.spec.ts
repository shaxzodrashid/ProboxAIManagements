import { crc32 } from "node:zlib";
import sharpModule = require("sharp");
import {
  prepareAttachment,
  filePassages,
  attachmentContext,
} from "../src/employees/employee-attachments";
import {
  documentFile,
  summarizeTable,
  tableProfile,
} from "../src/employees/employee-documents";
import { validatePlan } from "../src/employees/employee-contract";
import {
  replyAnswer,
  questionTarget,
} from "../src/employees/employee-questions";
import { sessionAttachmentRoute } from "../src/browser-sessions/browser-session-uploads";
import { browserProxyAllowed } from "../src/browser-sessions/browser-session.controller";
import { randomUUID } from "node:crypto";
const sharp = sharpModule as unknown as typeof sharpModule.default;
it.each([
  ["voice.wav", "RIFF....WAVE", "audio/wav"],
  ["clip.mp4", "....ftypisom", "video/mp4"],
  ["track.ogg", "OggS........", "audio/ogg"],
  ["track.mp3", "ID3.........", "audio/mpeg"],
  ["clip.mov", "....ftypqt  ", "video/quicktime"],
])("isolates binary transport for %s", async (name, signature, mime) => {
  const bytes = Buffer.from(signature);
  const f = await prepareAttachment(name, bytes);
  expect(f.mime).toBe(mime);
  const id = randomUUID();
  const read = jest.fn(async () => ({ bytes }));
  const tx = {
    employeeAttachment: {
      findMany: async () => [
        {
          id,
          name,
          sha256: f.sha256,
          size: bytes.length,
          mime,
          preview: null,
          excerpt: null,
          libraryRevisionId: null,
        },
      ],
      findUniqueOrThrow: read,
    },
  };
  const refs = [{ type: "attachment", id, version: f.sha256 }];
  const match = await attachmentContext(
    tx as any,
    { id: "employee" } as any,
    refs,
    "describe",
    "gateway",
  );
  expect(match.parts).toEqual([]);
  expect(read).not.toHaveBeenCalled();
  const native = await attachmentContext(
    tx as any,
    { id: "employee" } as any,
    refs,
    "describe",
    "deepmind",
  );
  expect(native.parts).toEqual([
    { name, mime, data: bytes.toString("base64") },
  ]);
  await expect(
    prepareAttachment(name, Buffer.from("wrong-header")),
  ).rejects.toThrow();
});

// Small uncompressed archives exercise the real Office parser without
// embedding private documents or requiring a desktop Office installation.
function archive(entries: Record<string, string>) {
  const files: Buffer[] = [],
    directory: Buffer[] = [];
  let position = 0;
  for (const [name, xml] of Object.entries(entries)) {
    const bytes = Buffer.from(xml),
      path = Buffer.from(name);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(bytes.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(path.length, 26);
    const item = Buffer.alloc(46);
    item.writeUInt32LE(0x02014b50);
    item.writeUInt16LE(20, 4);
    header.copy(item, 6, 4, 30);
    item.writeUInt32LE(position, 42);
    directory.push(item, path);
    files.push(header, path, bytes);
    position += header.length + path.length + bytes.length;
  }
  const end = Buffer.alloc(22),
    index = Buffer.concat(directory);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(directory.length / 2, 8);
  end.writeUInt16LE(directory.length / 2, 10);
  end.writeUInt32LE(index.length, 12);
  end.writeUInt32LE(position, 16);
  return Buffer.concat([...files, index, end]);
}
function pdf() {
  const text = "BT /F1 14 Tf 30 80 Td (Fixture PDF) Tj ET";
  let data = "%PDF-1.4\n";
  const offsets = [];
  for (const body of [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    "<< /Length " + text.length + " >>\nstream\n" + text + "\nendstream",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ]) {
    offsets.push(data.length);
    data += offsets.length + " 0 obj\n" + body + "\nendobj\n";
  }
  const start = data.length;
  data +=
    "xref\n0 6\n0000000000 65535 f \n" +
    offsets.map((n) => String(n).padStart(10, "0") + " 00000 n \n").join("");
  return Buffer.from(
    data +
      "trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n" +
      start +
      "\n%%EOF\n",
  );
}
it("extracts real PDF page text", async () => {
  const result = await prepareAttachment("brief.pdf", pdf());
  expect(result.excerpt).toContain("[Page 1]\nFixture PDF");
});
it("reads Word text, shared and inline spreadsheet cells and slides in numeric order", async () => {
  const doc = archive({
    "word/document.xml":
      "<w:document><w:p><w:r><w:t>Привет &amp; Salom</w:t></w:r></w:p></w:document>",
  });
  expect((await prepareAttachment("draft.docx", doc)).excerpt).toContain(
    "Привет & Salom",
  );
  const sheet = archive({
    "xl/worksheets/sheet1.xml":
      '<worksheet><row><c r="A1" t="s"><v>0</v></c><c r="B1"><f>1+1</f><v>2</v></c><c r="C1" t="inlineStr"><is><t>Q1</t></is></c></row></worksheet>',
    "xl/sharedStrings.xml": "<sst><si><t>Sales</t></si></sst>",
  });
  expect((await prepareAttachment("book.xlsx", sheet)).excerpt).toContain(
    "A1=Sales\tB1=2\tC1=Q1",
  );
  const slides = archive({
    "ppt/slides/slide10.xml": "<a:t>Last</a:t>",
    "ppt/slides/slide2.xml": "<a:t>First</a:t>",
  });
  expect((await prepareAttachment("slides.pptx", slides)).excerpt).toMatch(
    /First[\s\S]*Last/,
  );
});
it("rejects unsupported binary, encrypted or active inputs and unsafe archive paths", async () => {
  for (const [name, bytes] of [
    ["bad.txt", Buffer.from([0, 1, 2])],
    ["bad.pdf", Buffer.from("not a PDF")],
    ["bad.png", Buffer.from("<svg/>")],
    ["empty.txt", Buffer.alloc(0)],
    [
      "bad.docx",
      archive({ "word/document.xml": "<!DOCTYPE invalid><w:t>a</w:t>" }),
    ],
    [
      "macro.docx",
      archive({
        "word/document.xml": "<t>a</t>",
        "word/vbaProject.bin": "ignored",
      }),
    ],
    ["bad.pptx", archive({ "../slide1.xml": "<t>a</t>" })],
  ] as const)
    await expect(prepareAttachment(name, bytes)).rejects.toThrow();
});
it("normalizes the visual input but preserves the original and redacts obvious credentials from excerpts", async () => {
  const input = await sharp({
    create: { width: 2000, height: 800, channels: 3, background: "blue" },
  })
    .png()
    .withMetadata()
    .toBuffer();
  const f = await prepareAttachment("wide.PNG", input);
  expect(f.bytes).toEqual(input);
  const info = await sharp(f.preview!).metadata();
  expect(info).toMatchObject({ format: "jpeg", width: 1600, height: 640 });
  expect(info.exif).toBeUndefined();
  const text = await prepareAttachment(
    "a.txt",
    Buffer.from("api_key=hidden\n" + "a".repeat(241000)),
  );
  expect(text.truncated).toBe(true);
  expect(text.excerpt).not.toContain("hidden");
});
it("keeps matching passages from a large file and preserves offsets", () => {
  const data = "a".repeat(130000) + "needle " + "x".repeat(12000);
  const passages = filePassages(data, "needle", 3000);
  expect(passages.some((p) => p.text.includes("needle"))).toBe(true);
  expect(passages.map((p) => p.text).join("").length).toBeLessThanOrEqual(3000);
  for (const p of passages)
    expect(data.slice(p.offset, p.offset + p.text.length)).toEqual(p.text);
});
it("counts multiline quoted rows with exact decimal arithmetic and refuses partial totals", () => {
  expect(
    tableProfile(
      "city,price,units\n" + "Tashkent,1.50,1\n".repeat(5000) + "Buxoro,10,\n",
      "text/csv",
    ),
  ).toEqual({
    rows: 5001,
    columns: 3,
    numeric: [
      { header: "price", sum: "7510", min: "1.5", max: "10", missing: 0 },
      { header: "units", sum: "5000", min: "1", max: "1", missing: 1 },
    ],
  });
  expect(tableProfile("city,price\nA,1,2", "text/csv")).toBeUndefined();
  const t = { attachmentId: randomUUID(), column: "net", groupBy: "city" };
  const data = 'city,net\n"A,B","0.1"\n"A,B",0.20\n"A,B",\n"C\nD",-4\n';
  expect(summarizeTable(data, ",", t)).toEqual({
    rows: 4,
    groups: [
      { key: "A,B", rows: 3, missing: 1, sum: "0.3", min: "0.1", max: "0.2" },
      { key: "C\nD", rows: 1, missing: 0, sum: "-4", min: "-4", max: "-4" },
    ],
  });
  for (const bad of [
    "a,b",
    "city,net\nA,notMoney",
    "city,net\nA,1,2",
    'city,net\nA,"broken',
    "city,net,net",
  ])
    expect(() => summarizeTable(bad, ",", t)).toThrow();
});
it("checks exports, choices and confines employee multipart routes", () => {
  expect(() => documentFile("bad.csv", "city,price\nA,=1+1")).toThrow();
  expect(() => documentFile("bad.json", "{oops}")).toThrow();
  expect(documentFile("prices.csv", "name,net\nA,-3.14").mime).toBe("text/csv");
  const step = {
    kind: "document",
    key: "file",
    title: "save",
    instruction: "export",
    dependencies: [],
  };
  for (const name of ["../x.md", "x.exe", "X.html", "bad\n.md", "con.txt"])
    expect(() =>
      validatePlan({ steps: [{ ...step, target: { name } }] }),
    ).toThrow();
  expect(() =>
    questionTarget({ options: [{ label: "One" }, { label: "one" }] }),
  ).toThrow();
  const target = questionTarget({
    options: [{ label: "Daily" }, { label: "Weekly" }],
  });
  expect(replyAnswer({ instruction: "How often?", target }, "2")).toBe(
    "Weekly",
  );
  expect(
    replyAnswer({ instruction: "How often?", target }, "Every 10 days"),
  ).toBe("Every 10 days");
  const path = "projects/" + randomUUID() + "/employee";
  expect(sessionAttachmentRoute("POST", path + "/messages")).toBe(true);
  expect(sessionAttachmentRoute("POST", path + "/schedules")).toBe(false);
  expect(sessionAttachmentRoute("GET", path + "/messages")).toBe(false);
  const url = path + "/attachments/" + randomUUID();
  expect(browserProxyAllowed("GET", url)).toBe(true);
  expect(browserProxyAllowed("DELETE", url)).toBe(true);
  expect(browserProxyAllowed("POST", url)).toBe(false);
});
