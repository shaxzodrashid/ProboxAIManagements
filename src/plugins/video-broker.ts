import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { ServiceUnavailableException } from "@nestjs/common";
import { sessionMaxMinutes } from "../sessions/session-run-limits";
import type { Install, PluginActor } from "./plugin-types";
import { dockerStartupFailure, spawnFailure } from "./worker-startup";

const exec = promisify(execFile);
export const videoSelector = "video@video-local";
export async function startVideoBroker(
  actor: PluginActor,
  session: string,
  install: Install,
  cwd: string,
  writable: boolean,
  inputs?: string,
) {
  const image = process.env.PROBOXAI_PLUGIN_IMAGE;
  if (
    !image ||
    !process.env.PROBOXAI_VIDEO_DATABASE_URL ||
    [cwd, inputs].some((p) => p?.includes(","))
  )
    throw new ServiceUnavailableException(
      "Configure the Video worker and its account-limited database connection",
    );
  const id = randomUUID(),
    name = "probox-video-" + id,
    volume = name + "-socket";
  const overrides: NodeJS.ProcessEnv = {
    VIDEO_PROJECT: actor.projectId,
    VIDEO_ACTOR: actor.userId,
    VIDEO_SESSION: session,
    VIDEO_WRITABLE: writable ? "1" : "0",
    VIDEO_DATABASE_URL: process.env.PROBOXAI_VIDEO_DATABASE_URL,
    VIDEO_RULES: JSON.stringify(
      install.approvals.filter((r) => r.server === "video"),
    ),
    FAL_KEY: process.env.PROBOXAI_VIDEO_FAL_KEY,
    GEMINI_API_KEY: process.env.PROBOXAI_VIDEO_GEMINI_KEY,
    ELEVENLABS_API_KEY: process.env.PROBOXAI_VIDEO_ELEVENLABS_KEY,
    VIDEO_MODEL_MAX_USD: process.env.PROBOXAI_VIDEO_MODEL_MAX_USD,
  };
  const env = { ...process.env, ...overrides };
  if (process.env.PROBOXAI_PLUGIN_DOCKER_HOST) {
    env.DOCKER_HOST = process.env.PROBOXAI_PLUGIN_DOCKER_HOST;
    delete env.DOCKER_CONTEXT;
  }
  const network = process.env.PROBOXAI_VIDEO_NETWORK;
  if (network && !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(network))
    throw new ServiceUnavailableException("Invalid Video broker network");
  const docker = (args: string[]) =>
    exec("docker", args, {
      env,
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 1024 * 1024,
    });
  const stop = async () => {
    await docker(["rm", "-f", name]).catch(() => undefined);
    await docker(["volume", "rm", volume]).catch(() => undefined);
  };
  try {
    await docker([
      "volume",
      "create",
      "--label",
      "proboxai.video.socket=true",
      volume,
    ]);
    await docker([
      "run",
      "-d",
      "--init",
      "--rm",
      "--name",
      name,
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=512",
      "--memory=4g",
      ...(network ? ["--network", network] : []),
      "--env",
      "HOME=/tmp",
      "--env",
      "XDG_CONFIG_HOME=/tmp/video-config",
      "--env",
      "XDG_CACHE_HOME=/tmp/video-cache",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=2g",
      "--mount",
      "type=volume,source=" + volume + ",target=/run/video",
      "--mount",
      "type=bind,source=" +
        cwd +
        ",target=/workspace" +
        (writable ? "" : ",readonly"),
      ...(inputs
        ? [
            "--mount",
            "type=bind,source=" + inputs + ",target=/workspace/inputs,readonly",
          ]
        : []),
      ...Object.keys(overrides)
        .filter((k) => overrides[k] !== undefined)
        .flatMap((k) => ["--env", k]),
      "--entrypoint",
      "timeout",
      image,
      "--kill-after=10s",
      // Child close normally removes the broker. Allow for startup and
      // shutdown around the Session cap while keeping orphan cleanup bounded.
      `${sessionMaxMinutes() + 5}m`,
      "/opt/video/.venv/bin/video-broker",
    ]);
    for (let i = 0; i < 40; i++) {
      if (
        await docker([
          "exec",
          name,
          "test",
          "-S",
          "/run/video/broker.sock",
        ]).then(
          () => true,
          () => false,
        )
      )
        return { volume, stop };
      await delay(250);
    }
    throw new Error("readiness");
  } catch (error) {
    await stop();
    if (inputs && error instanceof Error) {
      const cause = error as Error & {
        code?: unknown;
        stderr?: unknown;
        stdout?: unknown;
      };
      const startup =
        spawnFailure(error) ??
        dockerStartupFailure(cause.code, cause.stderr, cause.stdout);
      if (startup) throw startup;
    }
    throw new ServiceUnavailableException(
      "The isolated Video provider service could not start",
    );
  }
}
