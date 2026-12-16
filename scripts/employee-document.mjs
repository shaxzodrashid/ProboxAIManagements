// A short-lived reader. Inputs and results travel through pipes only. Never
// resolve relationships, unpack paths on disk, run macros or evaluate formulas.
import { promisify } from "node:util";
import { once } from "node:events";
import yauzl from "yauzl";
import sax from "sax";

const limit = 240000;
let text = "",
  truncated = false;
function append(value) {
  if (value.length > limit - text.length) truncated = true;
  text += value.slice(0, limit - text.length);
}

async function pdf(data) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({
    data: new Uint8Array(data),
    verbosity: 0,
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    useWorkerFetch: false,
    maxImageSize: 16000000,
  });
  try {
    const doc = await task.promise;
    if (doc.numPages > 80) truncated = true;
    let hasText = false;
    for (
      let n = 1;
      n <= Math.min(80, doc.numPages) && text.length < limit;
      n++
    ) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      const lines = content.items
        .map((item) => (item.str ? item.str + (item.hasEOL ? "\n" : " ") : ""))
        .join("")
        .trim();
      if (lines) hasText = true;
      append("[Page " + n + "]\n" + (lines || "[No text layer]") + "\n");
      page.cleanup();
    }
    if (!hasText) text = "";
    if (text.length === limit) truncated = true;
  } finally {
    await task.destroy();
  }
}

function xml(name, data, strings) {
  if (/<!DOCTYPE|<!ENTITY/i.test(data)) throw new Error();
  const parser = sax.parser(true);
  const shared = name === "xl/sharedStrings.xml";
  const sheet = name.startsWith("xl/worksheets/");
  let active = false,
    current = "",
    type,
    address,
    depth = 0;
  parser.onopentag = (node) => {
    if (++depth > 96) throw new Error();
    const key = node.name.split(":").at(-1);
    if (key === "si" || key === "c") {
      current = "";
      type = node.attributes.t;
      address = node.attributes.r;
    }
    if (key === "t" || (sheet && key === "v")) active = true;
    if (key === "tab") append("\t");
    if (key === "br") append("\n");
  };
  parser.ontext = parser.oncdata = (value) => {
    if (!active) return;
    if (shared || sheet) current += value;
    else append(value);
  };
  parser.onclosetag = (tag) => {
    depth--;
    const key = tag.split(":").at(-1);
    if (key === "t" || key === "v") active = false;
    if (shared && key === "si") {
      if (strings.length >= 150000) throw new Error();
      strings.push(current);
    }
    if (sheet && key === "c") {
      const value =
        type === "s" && /^\d+$/.test(current)
          ? strings[Number(current)]
          : current;
      if (value === undefined) throw new Error();
      if (value) append((address ? address + "=" : "") + value + "\t");
    }
    if (key === "p" || key === "row") append("\n");
  };
  parser.write(data).close();
}

async function office(format, data) {
  const zip = await promisify(yauzl.fromBuffer)(data, {
    lazyEntries: true,
    strictFileNames: true,
  });
  const allowed = {
    docx: /^word\/document\.xml$/,
    pptx: /^ppt\/slides\/slide\d+\.xml$/,
    xlsx: /^xl\/(?:sharedStrings|worksheets\/sheet\d+)\.xml$/,
  }[format];
  try {
    if (!allowed || zip.entryCount > 2048) throw new Error();
    let total = 0;
    const parts = new Map();
    for (let i = 0; i < zip.entryCount; i++) {
      const pending = once(zip, "entry");
      zip.readEntry();
      const [entry] = await pending;
      const name = entry.fileName;
      if (/vbaProject\.bin$/i.test(name)) throw new Error();
      if (!allowed.test(name)) continue;
      total += entry.uncompressedSize;
      if (
        entry.isEncrypted() ||
        parts.has(name) ||
        total > 24 * 1024 * 1024 ||
        parts.size >= 256
      )
        throw new Error();
      const stream = await promisify(zip.openReadStream.bind(zip))(entry);
      const chunks = [];
      let size = 0;
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > entry.uncompressedSize) throw new Error();
        chunks.push(chunk);
      }
      parts.set(
        name,
        new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)),
      );
    }
    const strings = [];
    for (const name of [...parts.keys()].sort((a, b) =>
      a.localeCompare(b, "en", { numeric: true }),
    )) {
      if (text.length >= limit) {
        truncated = true;
        break;
      }
      if (name !== "xl/sharedStrings.xml" && format !== "docx")
        append("\n[" + name.split("/").at(-1).slice(0, -4) + "]\n");
      xml(name, parts.get(name), strings);
    }
    if (!text.trim()) throw new Error();
  } finally {
    zip.close();
  }
}

try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const data = Buffer.concat(chunks);
  const format = process.argv[2];
  if (format === "pdf") await pdf(data);
  else await office(format, data);
  process.stdout.write(JSON.stringify({ text, truncated }));
} catch {
  process.exitCode = 1;
}
