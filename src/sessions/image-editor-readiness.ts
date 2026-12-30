export {
  imageEditorServer,
  imageEditorSelector,
} from "../plugins/plugin-types";

// Only fixed diagnostics may cross the Session boundary. MCP errors and
// status responses can contain private paths, credentials or process output.
const failureStages = {
  IMAGE_EDITOR_STARTUP_FAILED: [
    "status_request_failed",
    "tools_error",
    "runtime_failed",
  ],
  IMAGE_EDITOR_STARTUP_TIMED_OUT: ["status_request_failed", "tools_error"],
  IMAGE_EDITOR_TOOLS_UNAVAILABLE: ["server_missing", "empty_tools"],
} as const;

export type ImageEditorFailure = keyof typeof failureStages;
export type ImageEditorDiagnostic = {
  [Code in ImageEditorFailure]: {
    code: Code;
    stage: (typeof failureStages)[Code][number];
  };
}[ImageEditorFailure];

// Issued by the managed App Server before submitting a prompt, after close.
export class ImageEditorStartupError extends Error {
  constructor(readonly diagnostic: ImageEditorDiagnostic) {
    super(diagnostic.code);
  }
}

export function isImageEditorFailure(
  code: unknown,
): code is ImageEditorFailure {
  return typeof code === "string" && Object.hasOwn(failureStages, code);
}

export function imageEditorFailureStage(
  code: ImageEditorFailure,
  stage: unknown,
) {
  return failureStages[code].find((value) => value === stage);
}

export function requestsImageEditor(prompt: string) {
  // Selecting the plugin inserts its marketplace selector into the prompt.
  if (
    /(?:^|[\s([`])\$image-editor@image-editor-local(?=$|[\s.,!?;)\]`])/i.test(
      prompt,
    )
  )
    return true;
  if (
    /\[@[^\]\r\n]+\]\(plugin:\/\/image-editor@image-editor-local\)/i.test(
      prompt,
    )
  )
    return true;
  if (
    /(?:^|[.!?\n])\s*(?:please\s+)?(?:use|open|run|invoke|call)\s+(?:the\s+)?`?image[ -]editor\b/i.test(
      prompt,
    )
  )
    return true;
  if (
    /^\s*(?:please\s+)?(?:edit|create|crop|resize|export|render|inspect)\b[^\r\n]*\b(?:using|with|in|via)\s+(?:the\s+)?`?image[ -]editor\b/i.test(
      prompt,
    )
  )
    return true;
  // A named tool call also counts when the user asks a capability question first.
  return (
    /\b(?:call|run|invoke)\s+`?(?:mcp__image_editor__|image-editor\.)\w+/i.test(
      prompt,
    ) ||
    (/\bimage[ -]editor\b/i.test(prompt) &&
      /\b(?:call|run|invoke)\s+`?(?:system_preflight|workspace_register)\b/i.test(
        prompt,
      ))
  );
}
