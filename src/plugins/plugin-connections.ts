import { operationError } from "../openapi/operation-errors";
import {
  BadRequestException,
  GoneException,
  Injectable,
  NotFoundException,
  OnModuleDestroy,
  ServiceUnavailableException,
} from "@nestjs/common";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { createInterface } from "node:readline";
import { PluginWorker, configArgs, workerUnavailable } from "./plugin-worker";
import { PluginActor, RuntimeSettings, profileId } from "./plugin-types";
import { browserSessionConfig } from "../browser-sessions/browser-session.config";

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
export interface Attempt {
  projectId: string;
  id: string;
  owner: string;
  pluginId: string;
  dependency: string;
  expiresAt: number;
  status:
    "pending" | "callback_received" | "connecting" | "connected" | "failed";
  close: () => void;
  state?: string;
  redirect?: string;
  browserOrigin?: string;
  receipt?: string;
  callback?: string;
  deliver?: (url: string) => void;
  finished?: Promise<boolean>;
}
@Injectable()
export class PluginConnections implements OnModuleDestroy {
  private readonly attempts = new Map<string, Attempt>();
  constructor(private readonly worker: PluginWorker) {}
  onModuleDestroy() {
    for (const a of this.attempts.values()) a.close();
    this.attempts.clear();
  }
  private create(
    actor: PluginActor,
    pluginId: string,
    dependency: string,
    close: () => void,
  ) {
    const owner = profileId(actor);
    if (
      [...this.attempts.values()].some(
        (a) =>
          a.owner === owner &&
          a.pluginId === pluginId &&
          a.dependency === dependency &&
          ["pending", "connecting", "callback_received"].includes(a.status),
      )
    )
      throw operationError(
        409,
        "PLUGIN_ATTEMPT_PENDING",
        "A connection is already pending",
        "connectPlugin",
      );
    if (this.attempts.size >= 1000)
      throw new ServiceUnavailableException("Too many pending connections");
    const a: Attempt = {
      projectId: actor.projectId,
      id: randomUUID(),
      owner,
      pluginId,
      dependency,
      expiresAt: Date.now() + 300000,
      status: "pending",
      close,
    };
    this.attempts.set(a.id, a);
    setTimeout(() => {
      a.close();
      this.attempts.delete(a.id);
    }, 300000).unref();
    return a;
  }
  get(actor: PluginActor, id: string) {
    const a = this.attempts.get(id);
    if (!a || a.owner !== profileId(actor)) throw new NotFoundException();
    return a;
  }
  cancelInstallation(projectId: string, id: string) {
    for (const a of this.attempts.values())
      if (a.projectId === projectId && a.pluginId === id) {
        a.status = "failed";
        a.state = a.receipt = a.callback = undefined;
        a.close();
      }
  }
  cancel(actor: PluginActor, pluginId: string, name: string) {
    for (const a of this.attempts.values())
      if (
        a.owner === profileId(actor) &&
        a.pluginId === pluginId &&
        a.dependency === name
      ) {
        a.status = "failed";
        a.state = a.receipt = a.callback = undefined;
        a.close();
      }
  }
  async account(actor: PluginActor) {
    const rpc = this.worker.open(actor);
    let a: Attempt;
    try {
      a = this.create(actor, "account", "chatgpt", () => rpc.close());
    } catch (e) {
      rpc.close();
      throw e;
    }
    rpc.onEvent = (name, p) => {
      if (name === "account/login/completed") {
        a.status = p.success === true ? "connected" : "failed";
        rpc.close();
      }
    };
    rpc.onClose = () => {
      if (a.status === "pending") a.status = "failed";
    };
    try {
      await rpc.initialize();
      const v = await rpc.request<{
        verificationUrl: string;
        userCode: string;
      }>("account/login/start", { type: "chatgptDeviceCode" });
      return {
        attemptId: a.id,
        kind: "device_code",
        verificationUrl: v.verificationUrl,
        userCode: v.userCode,
        expiresAt: new Date(a.expiresAt),
      };
    } catch (e) {
      a.status = "failed";
      rpc.close();
      throw e;
    }
  }
  async oauth(
    actor: PluginActor,
    pluginId: string,
    dependency: string,
    settings: RuntimeSettings,
    registration?: "dcr" | "cimd",
    browserOrigin?: string,
  ) {
    if (browserOrigin !== undefined) {
      const config = browserSessionConfig(process.env);
      if (!config.enabled || !config.origins?.includes(browserOrigin))
        throw new BadRequestException("Unrecognized connection return origin");
    }
    const base = process.env.PROBOXAI_PLUGIN_CALLBACK_URL;
    if (!base)
      throw operationError(
        503,
        "PLUGIN_CALLBACK_UNAVAILABLE",
        "Configure the public plugin callback URL",
        "connectPlugin",
      );
    if (!URL.canParse(base))
      throw operationError(
        503,
        "PLUGIN_CALLBACK_UNAVAILABLE",
        "Invalid plugin callback configuration",
        "connectPlugin",
      );
    const expected = new URL(base);
    if (
      expected.protocol !== "https:" ||
      expected.search ||
      expected.hash ||
      expected.username ||
      expected.password ||
      !expected.pathname.endsWith("/plugins/oauth/callback")
    )
      throw operationError(
        503,
        "PLUGIN_CALLBACK_UNAVAILABLE",
        "Invalid plugin callback configuration",
        "connectPlugin",
      );
    const child = this.worker.launch(
      actor,
      [
        "mcp",
        "login",
        dependency,
        "--no-browser",
        ...(registration ? ["--oauth-client-registration", registration] : []),
        ...configArgs([
          ...settings.config,
          "mcp_oauth_callback_url=" + JSON.stringify(expected.href),
        ]),
      ],
      { env: settings.env },
    );
    let a: Attempt;
    try {
      a = this.create(actor, pluginId, dependency, () => child.kill());
      a.browserOrigin = browserOrigin;
    } catch (e) {
      child.kill();
      throw e;
    }
    child.stderr.resume();
    child.stdin.on("error", () => child.kill());
    let ended!: () => void;
    const closed = new Promise<void>((ok) => {
      ended = ok;
    });
    a.finished = new Promise<boolean>((ok) => {
      const end = (success: boolean) => {
        ended();
        if (!success && a.status !== "connected") a.status = "failed";
        ok(success);
      };
      child.once("close", (code) => end(code === 0));
      child.once("error", () => end(false));
    });
    const lines = createInterface({ input: child.stdout });
    let timer: NodeJS.Timeout | undefined;
    try {
      const auth = await Promise.race([
        new Promise<URL>((resolve) => {
          lines.on("line", (s) => {
            if (s.startsWith("https://") && s.length < 16384) {
              try {
                resolve(new URL(s));
              } catch {
                /* ignore non-URL output */
              }
            }
          });
        }),
        closed.then(() => {
          throw workerUnavailable();
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(workerUnavailable()), 25000);
        }),
      ]);
      const location = new URL(auth.searchParams.get("redirect_uri") ?? "");
      const state = auth.searchParams.get("state");
      if (
        !state ||
        auth.username ||
        auth.password ||
        location.origin !== expected.origin ||
        location.search ||
        location.hash ||
        !(
          location.pathname === expected.pathname ||
          (location.pathname.startsWith(expected.pathname + "/") &&
            /^[A-Za-z0-9_-]+$/.test(
              location.pathname.slice(expected.pathname.length + 1),
            ))
        )
      )
        throw operationError(
          409,
          "PLUGIN_CALLBACK_UNAVAILABLE",
          "Provider requires a different registered callback",
          "connectPlugin",
        );
      a.state = hash(state);
      a.redirect = location.href;
      a.deliver = (url) => child.stdin.end(url + "\n");
      return {
        attemptId: a.id,
        kind: "oauth",
        authorizationUrl: auth.href,
        expiresAt: new Date(a.expiresAt),
      };
    } catch (e) {
      a.status = "failed";
      child.kill();
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }
  receive(
    callbackId: string | undefined,
    query: Record<string, unknown>,
    browser = false,
  ) {
    if (
      Object.keys(query).some(
        (k) =>
          ![
            "state",
            "code",
            "iss",
            "error",
            "error_description",
            "error_uri",
            "scope",
            "session_state",
          ].includes(k),
      ) ||
      Object.values(query).some(
        (v) => typeof v !== "string" || v.length > 8192,
      ) ||
      typeof query.state !== "string" ||
      Boolean(query.code) === Boolean(query.error)
    )
      throw new BadRequestException("Invalid OAuth callback");
    const state = hash(query.state);
    const a = [...this.attempts.values()].find(
      (v) =>
        v.state === state && v.status === "pending" && v.expiresAt > Date.now(),
    );
    if (!a?.redirect)
      throw new GoneException("Unknown or expired OAuth callback");
    const callback = new URL(a.redirect);
    const expectedPath =
      new URL(process.env.PROBOXAI_PLUGIN_CALLBACK_URL!).pathname +
      (callbackId ? "/" + callbackId : "");
    if (callback.pathname !== expectedPath)
      throw new BadRequestException("Callback path mismatch");
    for (const [k, v] of Object.entries(query))
      callback.searchParams.set(k, v as string);
    a.state = undefined;
    let receipt: string | undefined;
    if (query.error) {
      a.status = "failed";
      a.close();
    } else {
      receipt = randomBytes(32).toString("base64url");
      a.receipt = hash(receipt);
      a.callback = callback.href;
      a.status = "callback_received";
    }
    // The receiving browser must authenticate as the initiating ProboxAI user.
    // Polling the attempt never reveals this one-time receipt or the provider code.
    const result = {
      attemptId: a.id,
      status: a.status,
      ...(receipt && { receipt }),
    };
    if (browser && a.browserOrigin) {
      const location = new URL(
        "/settings/installation/plugins/callback",
        a.browserOrigin,
      );
      location.hash = new URLSearchParams({
        projectId: a.projectId,
        ...result,
      }).toString();
      return { ...result, returnTo: location.href };
    }
    return { ...result, returnTo: undefined };
  }
  async finish(actor: PluginActor, id: string, receipt: string) {
    const a = this.get(actor, id);
    if (
      a.expiresAt <= Date.now() ||
      a.status !== "callback_received" ||
      !a.callback ||
      a.receipt !== hash(receipt)
    )
      throw new BadRequestException("Invalid completion receipt");
    a.status = "connecting";
    a.receipt = undefined;
    a.deliver!(a.callback);
    a.callback = undefined;
    if (!(await a.finished)) {
      a.status = "failed";
      throw operationError(
        409,
        "PLUGIN_OAUTH_FAILED",
        "OAuth exchange failed",
        "completePlugin",
      );
    }
    return a;
  }
}
