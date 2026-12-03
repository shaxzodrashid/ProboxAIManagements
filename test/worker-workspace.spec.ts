import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash } from "node:crypto";
import {
  PluginWorker,
  useWorkerProcfsProbe,
} from "../src/plugins/plugin-worker";
import { rootlessWorkspaceUid } from "../src/plugins/worker-workspace";

describe("worker filesystem identity", () => {
  it("translates the observed Image Editor UID through the service's actual rootless mapping", () => {
    expect(
      rootlessWorkspaceUid("1000\n0\n0 461 1\n1 165536 65536\n", 461),
    ).toBe(166535);
    expect(
      rootlessWorkspaceUid(
        "505\n0\n0 912 1\n1 700000 100\n101 900000 65536",
        912,
      ),
    ).toBe(900404);
  });
  it.each([
    ["1000\n461\n0 0 4294967295", 461], // rootful daemon
    ["1000\n0\n0 912 1\n1 700000 65536", 461], // another service account
    ["1000\n65534\n0 461 1\n1 700000 65536", 461], // staged file is not owned by namespace root
    ["0\n0\n0 461 1\n1 700000 65536", 461],
    ["1000\n0\n0 0 1\n1 700000 65536", 0],
  ] as const)("does not grant host ACLs for %s", (mapping, service) => {
    expect(rootlessWorkspaceUid(mapping, service)).toBeNull();
  });
  it("rejects malformed or incomplete maps", () => {
    expect(() => rootlessWorkspaceUid("data", 461)).toThrow();
    expect(() =>
      rootlessWorkspaceUid("1000\n0\n0 461 1\n1 60000 5", 461),
    ).toThrow();
  });
});

it("uses a default-deny seccomp profile only for plugin sessions, keeping management and mounts confined", () => {
  const env = jest.replaceProperty(process, "env", {
    ...process.env,
    PROBOXAI_PLUGIN_IMAGE: "fixture",
    PROBOXAI_PLUGIN_PROCFS_COMPAT: "true",
  });
  try {
    const worker = new PluginWorker();
    const actor = { projectId: "fixture", userId: "member" };
    const cwd = resolve("fixture-project");
    const session = worker.command(actor, ["app-server"], {
      cwd,
      imageEditorWorkspace: true,
      writable: false,
    });
    const profile = resolve(__dirname, "../deploy/plugin-session-seccomp.json");
    expect(session.args).toEqual(
      expect.arrayContaining([
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--read-only",
        "seccomp=" + profile,
      ]),
    );
    expect(
      session.args
        .filter((s) => s.includes("type=bind"))
        .every((s) => s.endsWith(",readonly")),
    ).toBe(true);
    expect(worker.command(actor, ["app-server"]).args).not.toContain(
      "seccomp=" + profile,
    );
    const launcher =
      "type=bind,source=" +
      resolve(__dirname, "../deploy/plugin-session-bwrap") +
      ",target=/usr/local/bin/bwrap,readonly";
    expect(session.args).toContain(launcher);
    expect(worker.command(actor, ["app-server"]).args).not.toContain(launcher);
    expect(
      worker.command(actor, ["plugin", "list"], { cwd }).args,
    ).not.toContain(launcher);
    const spec = JSON.parse(readFileSync(profile, "utf8"));
    expect(spec.defaultAction).toBe("SCMP_ACT_ERRNO");
    const additions = spec.syscalls.splice(-3);
    expect(additions).toMatchObject([
      {
        names: ["clone"],
        action: "SCMP_ACT_ALLOW",
        args: [
          {
            index: 0,
            op: "SCMP_CMP_MASKED_EQ",
            value: 0x97ffffff,
            valueTwo: 0x10020011,
          },
        ],
      },
      { names: ["mount", "pivot_root", "umount2"], action: "SCMP_ACT_ALLOW" },
      {
        names: ["unshare"],
        action: "SCMP_ACT_ALLOW",
        args: [{ index: 0, op: "SCMP_CMP_EQ", value: 0x10000000 }],
      },
    ]);
    // The baseline is exactly Moby v26.1.5, before the three reviewed additions.
    expect(
      createHash("sha256").update(JSON.stringify(spec)).digest("hex"),
    ).toBe("a1c88dd679944776676eede5dd9da92a058731b85b9a1409f304f6acb2ce94f4");
  } finally {
    env.restore();
  }
});

it("automatically selects the local service user's rootless socket and honors an explicit override", () => {
  const local = "unix:///run/user/461/docker.sock";
  expect(useWorkerProcfsProbe("", "linux", local, 461)).toBe(true);
  expect(useWorkerProcfsProbe("", "linux", local, 912)).toBe(false);
  expect(
    useWorkerProcfsProbe("", "linux", "unix:///var/run/docker.sock", 0),
  ).toBe(false);
  expect(useWorkerProcfsProbe("", "linux", "tcp://fixture:2376", 461)).toBe(
    false,
  );
  expect(useWorkerProcfsProbe("", "win32", local, 461)).toBe(false);
  expect(useWorkerProcfsProbe("false", "linux", local, 461)).toBe(false);
  expect(useWorkerProcfsProbe("true", "win32", "", 0)).toBe(true);
});
