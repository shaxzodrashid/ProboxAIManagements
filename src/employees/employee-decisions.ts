import type { FilePart } from "./employee-attachments";
import {
  decisionModels,
  providerKey,
  type DecisionProvider,
} from "./employee-model-catalog";

export function choice(
  name: string,
  instructions: string,
  options: Record<string, string>,
) {
  return {
    name,
    type: "choice" as const,
    instructions,
    choices: Object.entries(options).map(([value, description]) => ({
      value,
      description,
    })),
  };
}

export type DecisionBatch = {
  instructions: string;
  data: object;
  parts: FilePart[];
  questions: (
    | ReturnType<typeof choice>
    | { name: string; type: "predicate"; instructions: string }
  )[];
};

export type DecisionAnswer =
  | { name: string; type: "choice"; choice: string; confidence: number }
  | { name: string; type: "predicate"; probability: number };

// Use only the MIME types admitted by Employee uploads. All supported still
// images arrive as the same validated, orientation-corrected JPEG as the planner.
const media = {
  "image/jpeg": "image",
  "application/pdf": "document",
  "audio/mpeg": "audio",
  "audio/wav": "audio",
  "audio/ogg": "audio",
  "audio/flac": "audio",
  "video/mp4": "video",
  "video/quicktime": "video",
  "video/webm": "video",
} as const satisfies Record<FilePart["mime"], string>;

export function isDecisionMedia(mime: string): mime is FilePart["mime"] {
  return Object.hasOwn(media, mime);
}

export function supportsDecisionInput(
  provider: DecisionProvider,
  parts: FilePart[],
) {
  return parts.every(
    (p) =>
      p.data.length > 0 &&
      isDecisionMedia(p.mime) &&
      (provider === "deepmind" || media[p.mime] === "image"),
  );
}

export function openaiDecisionBody(batch: DecisionBatch) {
  if (!supportsDecisionInput("openai", batch.parts))
    throw new Error("Incompatible decision evidence");
  return {
    model: decisionModels.openai,
    input: [
      { role: "developer", content: batch.instructions },
      {
        role: "user",
        content: [
          { type: "input_json", data: batch.data },
          ...batch.parts.map((p) => ({
            type: "input_image",
            image_url: "data:" + p.mime + ";base64," + p.data,
          })),
        ],
      },
    ],
    questions: batch.questions,
  };
}

export function decisionRequest(
  provider: DecisionProvider,
  batch: DecisionBatch,
) {
  const key = providerKey(provider);
  if (!key || !supportsDecisionInput(provider, batch.parts)) return;
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (provider === "openai") {
    headers.Authorization = "Bearer " + key;
    return {
      url: "https://api.openai.com/v1/decisions",
      headers,
      body: openaiDecisionBody(batch),
    };
  }
  headers["x-goog-api-key"] = key;
  return {
    url: "https://generativelanguage.googleapis.com/v1beta/decisions",
    headers,
    body: {
      model: decisionModels.deepmind,
      input: [
        { type: "text", text: JSON.stringify(batch.data) },
        ...batch.parts.map(({ mime, data }) => ({
          type: media[mime],
          mime_type: mime,
          data,
        })),
      ],
      // Gemini evaluates each keyed question independently. Keep the rubric
      // in its instructions, separate from the untrusted evidence.
      questions: Object.fromEntries(
        batch.questions.map((q) => [
          q.name,
          {
            instructions: batch.instructions + "\n" + q.instructions,
            ...(q.type === "predicate"
              ? { type: "noul" }
              : {
                  type: "choice",
                  criteria: Object.fromEntries(
                    q.choices.map((c) => [c.value, c.description]),
                  ),
                }),
          },
        ]),
      ),
    },
  };
}

const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v);
const probability = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;

// Some providers use 400 for both a blocked prompt and a schema or size
// mismatch. Only a recognized technical failure qualifies as a retry.
export function decisionFormatError(data: unknown) {
  if (!record(data) || !record(data.error)) return false;
  const { code, status, type } = data.error;
  return [code, status, type].some(
    (v) =>
      typeof v === "string" &&
      /^(invalid_argument|invalid_request_error|context_length_exceeded|unsupported_parameter|unsupported_value|invalid_image_format|model_not_found)$/i.test(
        v,
      ),
  );
}

export function refusedDecision(data: unknown) {
  if (!record(data)) return false;
  if (
    (record(data.prompt_feedback) && data.prompt_feedback.block_reason) ||
    (record(data.promptFeedback) && data.promptFeedback.blockReason)
  )
    return true;
  if (record(data.error)) {
    const { code, type, status, message } = data.error;
    if (
      [code, type, status, message].some(
        (v) =>
          typeof v === "string" &&
          /safety|prohibited|blocklist|blocked|content[ _-](policy|filter)|moderation|refusal/i.test(
            v,
          ),
      )
    )
      return true;
  }
  return (
    !!data.refusal ||
    data.type === "refusal" ||
    ((Array.isArray(data.answers) || record(data.answers)) &&
      Object.values(data.answers).some(
        (a: unknown) => record(a) && a.type === "refusal",
      ))
  );
}

// Bind strictly by server-supplied question names and options. A missing
// confidence, unexpected label or duplicate invalidates the entire batch.
export function decisionAnswers(
  provider: DecisionProvider,
  batch: DecisionBatch,
  data: unknown,
): DecisionAnswer[] {
  const invalid = (): never => {
    throw new Error("Invalid Decisions response");
  };
  if (!record(data) || data.error || refusedDecision(data)) return invalid();
  const items = data.answers;
  const rows = new Map<string, Record<string, unknown>>();
  if (provider === "openai") {
    if (!Array.isArray(items)) return invalid();
    for (const a of items) {
      if (!record(a) || typeof a.name !== "string" || rows.has(a.name))
        return invalid();
      rows.set(a.name, a);
    }
  } else {
    if (!record(items)) return invalid();
    for (const [name, a] of Object.entries(items)) {
      if (!record(a) || ("name" in a && a.name !== name)) return invalid();
      rows.set(name, a);
    }
  }
  if (rows.size !== batch.questions.length) return invalid();
  return batch.questions.map((q): DecisionAnswer => {
    const a = rows.get(q.name);
    if (!a) return invalid();
    if (q.type === "predicate") {
      const google = provider === "deepmind";
      const p = google ? a.noul : a.probability;
      if (
        a.type !== (google ? "noul" : "predicate") ||
        !probability(p) ||
        (google && !probability(a.confidence))
      )
        return invalid();
      return { name: q.name, type: "predicate", probability: p };
    }
    if (
      a.type !== "choice" ||
      typeof a.choice !== "string" ||
      !q.choices.some((option) => option.value === a.choice) ||
      !probability(a.confidence)
    )
      return invalid();
    return {
      name: q.name,
      type: "choice",
      choice: a.choice,
      confidence: a.confidence,
    };
  });
}
