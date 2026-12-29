// Run as the API user after building the candidate. No project data, model
// requests, connector volumes, provider credentials or network in the worker.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { inspectMedia } from "../dist/employees/employee-output.js";
import { mediaFile } from "../dist/employees/employee-tools.js";
import { hash } from "../dist/library/library-policy.js";
import {
  checkpoint,
  prepareWorkspace,
  workspacePaths,
} from "../dist/library/library-workspace.js";
import { PluginWorker } from "../dist/plugins/plugin-worker.js";
import { prepareEditorWorkspace } from "../dist/plugins/worker-workspace.js";

process.umask(0o077);
const image = process.env.PROBOXAI_PLUGIN_IMAGE;
assert.match(image ?? "", /^sha256:[a-f0-9]{64}$/);
assert.match(process.env.PROBOXAI_PLUGIN_DOCKER_HOST ?? "", /^unix:\/\/\//);
const worker = new PluginWorker();
const actor = { projectId: randomUUID(), userId: randomUUID() };
const offline = { employee: { image, network: "none" }, entrypoint: "/bin/sh" };
const key = randomUUID();
const paths = workspacePaths(key);
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const clip = Buffer.from(
  await worker.text(
    actor,
    [
      "-ec",
      "ffmpeg -nostdin -v error -f lavfi -i color=c=blue:s=64x64:r=4:d=1 -c:v mpeg4 /tmp/test.mp4 && base64 /tmp/test.mp4",
    ],
    offline,
  ),
  "base64",
);
assert.equal(clip.toString("ascii", 4, 8), "ftyp");
const still = {
  id: randomUUID(),
  name: "image.png",
  sha256: hash(png),
  load: async () => png,
};
const movie = {
  id: randomUUID(),
  name: "clip.mp4",
  sha256: hash(clip),
  stream: async () => Readable.from([clip]),
};
const inputPath = (file) => "inputs/" + file.id + "/" + file.name;
const workId = randomUUID();
const mount = { managedInputs: paths.inputs };
let created = false;
try {
  await prepareWorkspace(key, null, 1, [still, movie]);
  created = true;
  for (const file of [still, movie]) {
    const source = await stat(join(paths.home, inputPath(file)));
    assert.equal(source.mode & 0o777, 0o400);
  }
  await prepareEditorWorkspace(
    worker,
    actor,
    paths.work,
    true,
    paths.work,
    mount,
  );
  // Also exercise the next generation, in which staging reuses both files.
  await prepareWorkspace(key, await checkpoint(paths.work), 2, [still, movie]);
  await prepareEditorWorkspace(worker, actor, paths.work, true, paths.work, {
    ...mount,
    employee: offline.employee,
  });
  assert.equal((await stat(paths.home)).mode & 0o777, 0o700);
  await worker.text(
    actor,
    [
      "-ec",
      `
for src in "$1" "$2" "/workspace/$1" "/workspace/$2"; do
  test -r "$src"
  test ! -w "$src"
done
test ! -w inputs
test ! -w /workspace/inputs
cd /workspace
trap 'rm -rf -- smoke.image-work video-output' EXIT
/opt/image-editor/.venv/bin/python -I - "$1" "$3" <<'PY'
import sys
from image_editor_plugin import server
server.registry.bind_managed_root("/workspace")
ws, _ = server.registry.register("/workspace")
project = "smoke.image-work"
doc = server.projects.create(ws, project, "Synthetic input", 64, 64)
asset = server.asset_import(ws, project, sys.argv[1], doc.revision)
assert asset["ok"]
assert server.export_png(ws, project, sys.argv[2], asset["revision"])["ok"]
PY
/opt/video/.venv/bin/python -I - "$2" <<'PY'
import sys
from video_plugin import media
from video_plugin.workspace import Workspace
ws = Workspace("/workspace")
assert media.probe(ws, sys.argv[1])["frame_count"] == 4
sheet = media.extract(ws, sys.argv[1], [], grid=(1, 2))
assert ws.path(sheet["path"]).stat().st_size > 0
PY
ffmpeg -nostdin -v error -i "$2" -c copy "$4"
`,
      "media-inputs",
      inputPath(still),
      inputPath(movie),
      mediaFile("image-editor", workId),
      mediaFile("video", workId),
    ],
    {
      ...offline,
      ...mount,
      cwd: paths.work,
      writable: true,
      imageEditorWorkspace: true,
    },
  );
  for (const tool of ["image-editor", "video"])
    await inspectMedia(key, workId, tool);
  console.log(
    "Verified Image Editor import/export, Video probe/contact sheet and MP4 readback with private pinned inputs",
  );
} finally {
  if (created) await rm(paths.home, { recursive: true, force: true });
}
