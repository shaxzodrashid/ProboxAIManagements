import { BadRequestException } from "@nestjs/common";
export interface DesignTarget {
  url: string;
}
export function designTarget(input: unknown): DesignTarget {
  const raw = (input as DesignTarget)?.url;
  if (
    typeof raw !== "string" ||
    raw.length > 2000 ||
    Object.keys(input as object).length !== 1
  )
    throw new BadRequestException("Pinned design link required");
  const url = new URL(raw);
  const file = /^\/(?:design|file)\/([A-Za-z0-9]{6,80})(?:\/[^/]*)?\/?$/.exec(
    url.pathname,
  )?.[1];
  const node = url.searchParams.get("node-id"),
    version = url.searchParams.get("version-id");
  if (
    url.protocol !== "https:" ||
    url.hostname !== "www.figma.com" ||
    url.port ||
    url.password ||
    url.username ||
    !file ||
    !node ||
    !/^\d+[:-]\d+$/.test(node) ||
    !version ||
    !/^[A-Za-z0-9_-]{1,100}$/.test(version)
  )
    throw new BadRequestException(
      "Use a Figma link with an exact frame and version",
    );
  return {
    url:
      "https://www.figma.com/design/" +
      file +
      "/Review?" +
      new URLSearchParams({
        "node-id": node.replace(":", "-"),
        "version-id": version,
      }),
  };
}
export function ownerLinkedDesign(text: string, target: DesignTarget) {
  return (text.match(/https:\/\/www\.figma\.com\/[^\s<>)\]]+/g) ?? []).some(
    (value) => {
      try {
        return (
          designTarget({ url: value.replace(/[.,;!]$/, "") }).url === target.url
        );
      } catch {
        return false;
      }
    },
  );
}
