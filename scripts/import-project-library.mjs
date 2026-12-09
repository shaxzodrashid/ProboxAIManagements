// Input manifest is curated: never infer approval or merge files by name.
import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
function operation(parts) {
  const h = sha(JSON.stringify(parts));
  return (
    h.slice(0, 8) +
    "-" +
    h.slice(8, 12) +
    "-4" +
    h.slice(13, 16) +
    "-a" +
    h.slice(17, 20) +
    "-" +
    h.slice(20, 32)
  );
}
export async function importLibrary(
  manifestPath,
  {
    apply = false,
    base = process.env.PROBOXAI_API_BASE,
    token = process.env.PROBOXAI_IMPORT_TOKEN,
    log = console.log,
  } = {},
) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")),
    root = await realpath(resolve(dirname(manifestPath), manifest.sourceRoot));
  if (
    !/^[0-9a-f-]{36}$/i.test(manifest.projectId) ||
    !Array.isArray(manifest.folders) ||
    !Array.isArray(manifest.files) ||
    manifest.folders.length + manifest.files.length > 1000
  )
    throw Error("Expected one curated batch of up to 1,000 records");
  const p = manifest.projectId;
  if (apply) {
    const url = new URL(base);
    if (
      url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      )
    )
      throw Error("HTTPS required");
    if (!token) throw Error("An authorized import token is required");
  }
  async function request(path, method = "GET", body) {
    const form = body instanceof FormData;
    const r = await fetch(
      base.replace(/\/$/, "") + "/projects/" + p + "/library" + path,
      {
        method,
        redirect: "error",
        headers: {
          Authorization: "Bearer " + token,
          ...(body && !form ? { "Content-Type": "application/json" } : {}),
        },
        ...(body ? { body: form ? body : JSON.stringify(body) } : {}),
      },
    );
    if (!r.ok)
      throw Error("Import request returned " + r.status + " for " + path);
    return r;
  }
  const names = new Set([""]),
    knownFolders = new Set([""]);
  const source = async (f) => {
    const t = resolve(root, f.source);
    const rel = relative(root, t);
    if (
      !rel ||
      isAbsolute(f.source) ||
      rel === ".." ||
      rel.startsWith(".." + sep) ||
      isAbsolute(rel) ||
      relative(t, await realpath(t)) !== ""
    )
      throw Error("Source must be a regular file within the archive");
    const st = await lstat(t);
    if (!st.isFile() || st.size !== f.size || st.size > 64 * 1024 * 1024)
      throw Error("Size mismatch: " + f.originalPath);
    const bytes = await readFile(t);
    if (sha(bytes) !== f.sha256)
      throw Error("Checksum mismatch: " + f.originalPath);
    return bytes;
  };
  // Verify all bytes, ancestry and mappings before the first network mutation.
  for (const f of [...manifest.folders, ...manifest.files]) {
    if (
      typeof f.originalPath !== "string" ||
      !f.originalPath ||
      !f.name ||
      names.has(f.originalPath) ||
      !knownFolders.has(f.parent)
    )
      throw Error("Ambiguous path or parent: " + f.originalPath);
    names.add(f.originalPath);
    if (f.kind) {
      if (!["folder", "campaign", "job"].includes(f.kind))
        throw Error("Invalid kind");
      knownFolders.add(f.originalPath);
    } else {
      await source(f);
      if (
        f.approval &&
        (!f.approval.slot || !Number.isInteger(f.approval.expectedVersion))
      )
        throw Error("Explicit reviewed slot and expected version required");
    }
  }
  const ids = new Map([["", p]]),
    mapping = [];
  if (!apply) {
    log({
      dryRun: true,
      folders: manifest.folders.length,
      files: manifest.files.length,
    });
    return mapping;
  }
  await request("", "POST", {});
  for (const f of manifest.folders) {
    const e = await (
      await request("/entries", "POST", {
        parentId: ids.get(f.parent),
        kind: f.kind,
        name: f.name,
        originalPath: f.originalPath,
        language: f.language,
        channel: f.channel,
        assetType: f.assetType,
        brief: f.brief,
      })
    ).json();
    const detail = await (await request("/entries/" + e.id)).json();
    if (
      detail.entry.originalPath !== f.originalPath ||
      detail.entry.parentId !== ids.get(f.parent) ||
      detail.entry.kind !== f.kind ||
      detail.entry.name !== f.name.normalize("NFC").trim()
    )
      throw Error("Folder mapping did not reconcile");
    ids.set(f.originalPath, e.id);
    mapping.push({ originalPath: f.originalPath, entryId: e.id });
  }
  for (const f of manifest.files) {
    const folderId = ids.get(f.parent),
      data = await source(f);
    const i = await (
      await request("/intents", "POST", {
        folderId,
        originalPath: f.originalPath,
        requestId: operation([p, f.originalPath, f.sha256]),
        name: f.name,
        sha256: f.sha256,
        size: f.size,
      })
    ).json();
    if (i.state === "pending") {
      const form = new FormData();
      form.append("file", new Blob([data]), f.name);
      await request("/intents/" + i.id + "/bytes", "POST", form);
    }
    const result = await (
      await request("/intents/" + i.id + "/save", "POST", {})
    ).json();
    if (result.state !== "saved")
      throw Error("Destination unavailable: " + f.originalPath);
    const rev = await (await request("/revisions/" + result.revisionId)).json();
    const verified = Buffer.from(
      await (await request("/revisions/" + rev.id + "/download")).arrayBuffer(),
    );
    if (
      verified.length !== f.size ||
      rev.sha256 !== f.sha256 ||
      sha(verified) !== f.sha256
    )
      throw Error("Readback mismatch");
    if (f.approval) {
      const { slot, expectedVersion } = f.approval;
      await request("/jobs/" + rev.jobId + "/approvals", "POST", {
        requestId: operation([p, rev.id, slot, expectedVersion]),
        slot,
        expectedVersion,
        revisionId: rev.id,
      });
      const d = await (await request("/entries/" + rev.jobId)).json();
      if (
        !d.slots.some(
          (x) =>
            x.slot === slot.normalize("NFKC").toLowerCase().trim() &&
            x.revision?.id === rev.id,
        )
      )
        throw Error("Approval changed during reconciliation");
    }
    mapping.push({
      originalPath: f.originalPath,
      entryId: rev.entryId,
      revisionId: rev.id,
      size: rev.size,
      sha256: rev.sha256,
    });
  }
  log({
    verified: true,
    folders: manifest.folders.length,
    files: manifest.files.length,
    mapping,
  });
  return mapping;
}
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  if (!process.argv[2])
    throw Error(
      "Usage: node scripts/import-project-library.mjs manifest.json [--apply]",
    );
  await importLibrary(process.argv[2], {
    apply: process.argv.includes("--apply"),
  });
}
