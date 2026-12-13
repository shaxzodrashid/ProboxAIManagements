import { BadRequestException, ConflictException } from "@nestjs/common";
import { execFile } from "node:child_process";
import { isAbsolute, join } from "node:path";
import { historyText } from "../sessions/session-history";

type BrowserAction = {
  kind: "expand" | "find" | "table" | "headings";
  text: string;
};
export type BrowserTarget = { url: string; actions: BrowserAction[] };

export function browserTarget(value: unknown): BrowserTarget {
  const invalid = () =>
    new BadRequestException("A public page and read-only actions are required");
  const v = value as BrowserTarget;
  if (
    !v ||
    typeof v.url !== "string" ||
    v.url.length > 1400 ||
    Object.keys(v).some((k) => !["url", "actions"].includes(k))
  )
    throw invalid();
  let page: URL;
  try {
    page = new URL(v.url);
  } catch {
    throw invalid();
  }
  if (
    page.protocol !== "https:" ||
    page.username ||
    page.password ||
    page.search ||
    page.hash ||
    page.port ||
    !/^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/u.test(
      page.hostname,
    ) ||
    /(?:\.local|\.internal|\.localhost|\.home|\.arpa|\.onion)$/u.test(
      page.hostname,
    ) ||
    v.url.includes("\\") ||
    /[\s\p{Cc}]/u.test(v.url) ||
    historyText(v.url) !== v.url
  )
    throw invalid();
  const actions = v.actions === undefined ? [] : v.actions;
  if (!Array.isArray(actions) || actions.length > 6) throw invalid();
  return {
    url: page.href,
    actions: actions.map((a) => {
      if (
        !a ||
        !["expand", "find", "table", "headings"].includes(a.kind) ||
        Object.keys(a).some((k) => !["kind", "text"].includes(k)) ||
        (a.kind !== "headings" &&
          (typeof a.text !== "string" ||
            !a.text.trim() ||
            a.text.length > 120 ||
            a.text.includes("\0")))
      )
        throw invalid();
      return { kind: a.kind, text: a.kind === "headings" ? "" : a.text.trim() };
    }),
  };
}
export function browserConfig() {
  const binary = process.env.PROBOXAI_EMPLOYEE_BROWSER_PYTHON;
  const hosts = (process.env.PROBOXAI_EMPLOYEE_BROWSER_HOSTS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (
    !binary ||
    !isAbsolute(binary) ||
    !hosts.length ||
    hosts.some((h) => !/^[a-z0-9.-]+$/u.test(h))
  )
    return null;
  return { binary, hosts };
}
export function admittedBrowserPage(target: BrowserTarget, ownerText: string) {
  const config = browserConfig();
  if (!config) throw new ConflictException("BROWSER_UNAVAILABLE");
  const links = ownerText.match(/https:\/\/[^\s<>)\]]+/giu) ?? [];
  if (
    !config.hosts.includes(new URL(target.url).hostname) ||
    !links.some((link) => {
      try {
        return (
          browserTarget({ url: link.replace(/[.,;!]$/u, "") }).url ===
          target.url
        );
      } catch {
        return false;
      }
    })
  )
    throw new ConflictException("OWNER_BROWSER_LINK_REQUIRED");
  return config;
}
export async function readBrowserPage(
  target: BrowserTarget,
  ownerText: string,
  signal: AbortSignal,
) {
  const config = admittedBrowserPage(target, ownerText);
  const env: NodeJS.ProcessEnv = {
    PROBOXAI_EMPLOYEE_BROWSER_HOSTS: config.hosts.join(","),
  };
  for (const name of [
    "PATH",
    "SystemRoot",
    "TEMP",
    "TMP",
    "HOME",
    "USERPROFILE",
    "LOCALAPPDATA",
    "PLAYWRIGHT_BROWSERS_PATH",
    "PROBOXAI_BROWSER_CHANNEL",
  ])
    if (process.env[name]) env[name] = process.env[name];
  const stdout = await new Promise<string>((resolve, reject) => {
    const child = execFile(
      config.binary,
      ["-I", join(__dirname, "../../deploy/employee-browser/reader.py")],
      {
        windowsHide: true,
        env,
        signal,
        timeout: 32000,
        maxBuffer: 256 * 1024,
        encoding: "utf8",
      },
      (error, out) =>
        error
          ? reject(new ConflictException("BROWSER_PAGE_UNAVAILABLE"))
          : resolve(out),
    );
    child.stdin?.on("error", () => {}).end(JSON.stringify(target));
  });
  const page = JSON.parse(stdout);
  if (
    page.url !== target.url ||
    typeof page.text !== "string" ||
    !page.text.trim() ||
    typeof page.title !== "string" ||
    !Array.isArray(page.observations) ||
    page.observations.some((x: unknown) => typeof x !== "string")
  )
    throw new ConflictException("BROWSER_PAGE_UNAVAILABLE");
  return historyText(
    [target.url, page.title, ...page.observations, page.text]
      .join("\n\n")
      .replaceAll("\0", "")
      .slice(0, 16000),
  );
}
