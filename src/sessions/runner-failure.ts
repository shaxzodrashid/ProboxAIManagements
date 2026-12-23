import { stripVTControlCharacters } from "node:util";
import { historyText } from "./session-history";

const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

// Some transports embed the provider's entire response in the first line.
// Keep only the provider message. Never forward the body or response headers.
function messageText(value: unknown) {
  if (typeof value !== "string") return "";
  const input = stripVTControlCharacters(value.slice(0, 16384)).trim();
  let line = input.split(/[\r\n\u2028\u2029]/, 1)[0]!;
  const start = line.indexOf("{");
  if (start >= 0) {
    const prefix = line.slice(0, start).trimEnd();
    try {
      const body = object(
        JSON.parse(input.slice(start, input.lastIndexOf("}") + 1)),
      );
      const message = object(body.error).message ?? body.message;
      line =
        typeof message === "string" ? (prefix + " " + message).trim() : prefix;
    } catch {
      line = prefix;
    }
  }
  const text = historyText(
    stripVTControlCharacters(line)
      .split(/[\r\n\u2028\u2029]/, 1)[0]!
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .replace(/-----BEGIN .*?PRIVATE KEY-----.*$/i, "[REDACTED]")
      .replace(/\b[a-z][a-z\d+.-]*:\/\/\S+/gi, "[REDACTED URL]")
      .replace(
        /(?:^|\s)(?:\/(?:home|Users|root|private|tmp|workspace|var)\/|[a-z]:\\)\S+/gi,
        " [REDACTED PATH]",
      )
      .replace(
        /(?:\b|_)(?:authorization|cookie|headers?|api[-_ ]?key|password|passwd|secret|(?:access|refresh|auth|id)?[_-]?token|prompt|(?:request|response)[ _-]?body|stack(?:trace)?)["']?\s*[:=].*$/i,
        "[REDACTED]",
      )
      .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[REDACTED]")
      .replace(/(?:\{|<[a-z/!]).*$/i, ""),
  ).trim();
  return text.length > 1024
    ? text.slice(0, 1023).replace(/[\uD800-\uDBFF]$/, "") + "…"
    : text;
}

function failure(message: unknown, status: unknown) {
  const text = messageText(message);
  const httpStatusCode =
    typeof status === "number" &&
    Number.isInteger(status) &&
    status >= 400 &&
    status <= 599
      ? status
      : undefined;
  if (!text && !httpStatusCode) return undefined;
  return {
    version: 1,
    ...(text ? { message: text } : {}),
    ...(httpStatusCode ? { httpStatusCode } : {}),
  };
}

/** Extract only public fields of a root TurnError or a rejected JSON-RPC request. */
export function runnerFailure(value: unknown) {
  const error = object(value);
  const info = object(error.codexErrorInfo);
  const variant =
    info.httpConnectionFailed ??
    info.responseStreamConnectionFailed ??
    info.responseStreamDisconnected ??
    info.responseTooManyFailedAttempts;
  return failure(
    typeof value === "string" ? value : error.message,
    object(variant).httpStatusCode,
  );
}

/** Reapply the current disclosure policy on replay, including newly configured secrets. */
export function storedRunnerFailure(value: unknown) {
  const detail = object(value);
  return detail.version === 1
    ? failure(detail.message, detail.httpStatusCode)
    : undefined;
}

// RPC rejections may also reach callers other than the Session runner. Keep
// their exception text generic and disclose details only on a failed run.
export class RunnerRequestError extends Error {
  readonly failure: ReturnType<typeof runnerFailure>;
  constructor(error: unknown) {
    super("Codex rejected the requested operation");
    this.failure = runnerFailure(error);
  }
}
