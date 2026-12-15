// Exercise the released worker with a disposable database, Codex profile and synthetic project.
import { strict as assert } from "node:assert";
import { execFile, spawnSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { startVideoBroker, videoSelector } from "../src/plugins/video-broker";
import { PluginWorker } from "../src/plugins/plugin-worker";
import { prepareEditorWorkspace } from "../src/plugins/worker-workspace";
import { profileId, type Install } from "../src/plugins/plugin-types";

async function main() {
  const image = process.env.PROBOXAI_VIDEO_TEST_IMAGE;
  if (!image)
    throw Error("Set PROBOXAI_VIDEO_TEST_IMAGE to the local test image.");
  const db = "video-test-" + randomUUID(),
    password = randomBytes(24).toString("hex");
  const actor = { projectId: randomUUID(), userId: randomUUID() },
    session = randomUUID();
  const profile = "probox-plugin-" + profileId(actor),
    dir = await mkdtemp(join(tmpdir(), "probox-video-"));
  const docker = (args: string[]) =>
    promisify(execFile)("docker", args, {
      windowsHide: true,
      timeout: 90000,
      env: { ...process.env, POSTGRES_PASSWORD: password },
    });
  const sql = (statement: string) => {
    const result = spawnSync(
      "docker",
      [
        "exec",
        "-i",
        db,
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "postgres",
        "-q",
      ],
      { input: statement, encoding: "utf8", windowsHide: true, timeout: 30000 },
    );
    if (result.status !== 0)
      throw Error("Fixture SQL failed: " + result.stderr);
  };
  let broker: Awaited<ReturnType<typeof startVideoBroker>> | undefined;
  try {
    await docker([
      "run",
      "--rm",
      "-d",
      "--name",
      db,
      "--env",
      "POSTGRES_PASSWORD",
      "postgres:18-alpine",
    ]);
    let ready = false;
    for (let i = 0; i < 50; i++) {
      if (
        // Initialization starts a socket-only server before the final TCP listener.
        await docker([
          "exec",
          db,
          "pg_isready",
          "-h",
          "127.0.0.1",
          "-U",
          "postgres",
        ]).then(
          () => true,
          () => false,
        )
      ) {
        ready = true;
        break;
      }
      await delay(350);
    }
    assert.ok(ready);
    const ip = (
      await docker([
        "inspect",
        "--format",
        "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
        db,
      ])
    ).stdout.trim();
    sql('CREATE TABLE "Project"(id text primary key);');
    const { readFile } = await import("node:fs/promises");
    sql(
      await readFile(
        join(
          process.cwd(),
          "prisma/migrations/20261212000000_video_plugin/migration.sql",
        ),
        "utf8",
      ),
    );
    sql('INSERT INTO "Project" VALUES (\'' + actor.projectId + "');");
    process.env.PROBOXAI_PLUGIN_IMAGE = image;
    process.env.PROBOXAI_VIDEO_DATABASE_URL =
      "postgresql://postgres:" + password + "@" + ip + ":5432/postgres";
    process.env.PROBOXAI_VIDEO_GEMINI_KEY = "synthetic-host-only";
    const worker = new PluginWorker();
    const checkedWorker = async (
      actorArg: typeof actor,
      args: string[],
      options?: Parameters<PluginWorker["command"]>[2],
    ) => {
      const cmd = worker.command(actorArg, args, options);
      try {
        const running = promisify(execFile)(cmd.bin, cmd.args, {
          env: cmd.env,
          windowsHide: true,
          timeout: process.argv.includes("--many-folders") ? 300000 : 120000,
        });
        running.child.stdin?.end();
        return await running;
      } catch (error) {
        const stderr = (error as { stderr?: string }).stderr ?? "";
        throw Error(
          (args[0] === "plugin"
            ? "Marketplace install " + args[2]
            : "MCP call") +
            " failed (" +
            String(
              (error as { code?: unknown; signal?: unknown }).code ??
                (error as { signal?: unknown }).signal ??
                "unknown",
            ) +
            "): " +
            stderr.replaceAll(password, "[fixture]").slice(-1600),
        );
      }
    };
    await checkedWorker(actor, ["plugin", "add", videoSelector]);
    await checkedWorker(actor, [
      "plugin",
      "add",
      "image-editor@image-editor-local",
    ]);
    const install = {
      selector: videoSelector,
      approvals: [],
    } as unknown as Install;
    if (process.platform === "linux")
      await prepareEditorWorkspace(worker, actor, dir, true, __filename);
    broker = await startVideoBroker(actor, session, install, dir, true);
    const options = {
      entrypoint: "/opt/video/.venv/bin/python",
      cwd: dir,
      writable: true,
      imageEditorWorkspace: true,
      videoSocket: broker.volume,
    };
    const setup = String.raw`import asyncio,json,os,pathlib,subprocess,sys
from mcp import ClientSession,StdioServerParameters
from mcp.client.stdio import stdio_client
assert not os.getenv("FAL_KEY") and not os.getenv("VIDEO_DATABASE_URL") and os.getenv("GEMINI_API_KEY")!="synthetic-host-only"
p=next(pathlib.Path("/profile/.codex/plugins/cache/video-local/video").glob("*/.mcp.json"))
s=json.loads(p.read_text())["mcpServers"]["video"]
async def main():
 async with stdio_client(StdioServerParameters(command=s["command"],args=s["args"])) as streams,ClientSession(*streams) as c:
  await c.initialize()
  async def call(name,args):
   response=await c.call_tool(name,args)
   return json.loads(response.content[0].text)
  assert (await call("workspace_register",{"root":"/workspace"}))["workspace"]=="/workspace"
  assert (await call("system_preflight",{}))["providers"]["gemini"]
  assert (await call("workspace_register",{"root":"/tmp"}))["error"]["code"]=="input_constraint"
  result=await call("music_generate",{"model":"lyria-3-clip-preview","prompt":"Fixture cue","request_key":"test"})
  EXPECT
  if not pathlib.Path("/workspace/fixture.mp4").exists():
   editor=next(pathlib.Path("/profile/.codex/plugins/cache/image-editor-local/image-editor").glob("*/.mcp.json"))
   launch=json.loads(editor.read_text())["mcpServers"]["image-editor"]
   async with stdio_client(StdioServerParameters(command=launch["command"],args=launch["args"])) as ports,ClientSession(*ports) as image:
    await image.initialize()
    async def editor_call(name,args):
     response=await image.call_tool(name,args)
     data=response.structuredContent or json.loads(response.content[0].text)
     assert data["ok"],data
     return data
    registration=await editor_call("workspace_register",{"root":"/workspace"})
    project={"workspace_id":registration["outputs"]["workspace_id"],"project_path":"story.image-work"}
    created=await editor_call("project_create",{**project,"name":"Video fixture","width":96,"height":64})
    exported=await editor_call("export_png",{**project,"output_path":"opening.png","expected_revision":created["revision"]})
    if "--many-folders" in sys.argv:
     for index in range(36):
      folder=f"Campaign {index//6+1}/Job {index%6+1}"
      path=pathlib.Path("/workspace",folder)
      path.mkdir(parents=True)
      png=folder+"/opening.png"
      exported=await editor_call("export_png",{**project,"output_path":png,"expected_revision":exported["revision"]})
      assert (path/"opening.png").is_file()
      report=await call("media_probe",{"source":png,"output_dir":folder+"/review"})
      assert report.get("report","").startswith(folder+"/review/"),report
      assert pathlib.Path("/workspace",report["report"]).is_file()
   subprocess.run(["ffmpeg","-nostdin","-v","error","-loop","1","-framerate","10","-i","/workspace/opening.png","-t","1","-pix_fmt","yuv420p","-c:v","libx264","/workspace/fixture.mp4"],check=True)
  sheet=await call("video_contact_sheet",{"source":"fixture.mp4","rows":1,"columns":3})
  assert pathlib.Path("/workspace",sheet["path"]).is_file(),sheet
asyncio.run(main())`;
    await checkedWorker(
      actor,
      [
        "-c",
        setup.replace(
          "EXPECT",
          'assert result["error"]["code"]=="budget_unconfigured",result',
        ),
        ...(process.argv.includes("--many-folders") ? ["--many-folders"] : []),
      ],
      options,
    );
    sql(
      "INSERT INTO video_records VALUES ('" +
        actor.projectId +
        "','policy','current','{\"session_cap\":50000,\"monthly_cap\":80000,\"threshold\":10000}');",
    );
    await checkedWorker(
      actor,
      [
        "-c",
        setup.replace(
          "EXPECT",
          'assert result["status"]=="confirmation_required" and result["bound_micros"]==40000,result',
        ),
      ],
      options,
    );
    console.log(
      "Hosted Codex discovered both plugins, produced a contact sheet in the Session workspace, and enforced PostgreSQL budget setup and confirmation.",
    );
    if (process.argv.includes("--many-folders"))
      console.log(
        "Verified Image Editor exports and Video reports across 36 nested job folders.",
      );
  } finally {
    if (broker) await broker.stop();
    await docker(["rm", "-f", db]).catch(() => undefined);
    await docker(["volume", "rm", profile]).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  }
}
void main().catch((err) => {
  console.error(err instanceof Error ? err.message : "Hosted smoke failed");
  process.exitCode = 1;
});
