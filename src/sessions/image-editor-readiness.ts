export const imageEditorServer = "image-editor";
export const imageEditorSelector = "image-editor@image-editor-local";

const failureCodes = [
  "IMAGE_EDITOR_STARTUP_FAILED",
  "IMAGE_EDITOR_STARTUP_TIMED_OUT",
  "IMAGE_EDITOR_TOOLS_UNAVAILABLE",
] as const;

export type ImageEditorFailure = (typeof failureCodes)[number];

export function isImageEditorFailure(
  code: unknown,
): code is ImageEditorFailure {
  return failureCodes.some((failure) => failure === code);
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
