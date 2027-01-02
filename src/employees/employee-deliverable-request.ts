import type { Outcome } from "./employee-outcomes";

const formats = {
  pdf: "application/pdf",
  csv: "text/csv",
  tsv: "text/tab-separated-values",
  md: "text/markdown",
  txt: "text/plain",
  json: "application/json",
};
type Format = keyof typeof formats;
export type FileRequirement = { mime: string; name?: string };

const counts = [
  ["two", "pair of", "два", "две", "ikki", "ikkita"],
  ["three", "три", "uch", "uchta"],
  ["four", "четыре", "to'rt", "to'rtta"],
  ["five", "пять", "besh", "beshta"],
  ["six", "шесть", "olti", "oltita"],
  ["seven", "семь", "yetti", "yettita"],
  ["eight", "восемь", "sakkiz", "sakkizta"],
];

function quantity(prefix: string) {
  const before = prefix
    .trim()
    .replace(
      /(?:^|\s)(?:reports?|documents?|files?|tables?|summaries|sheets?) (?:in|as)(?: separate)?$/u,
      "",
    )
    .replace(
      /(?:^|\s)(?:отч[её]т[аыов]*|документ[аыов]*|файл[аыов]*|таблиц[ыау]?) в$/u,
      "",
    )
    .replace(
      /(?:^|\s)(?:separate|different|individual|more|additional|отдельных|разных|alohida|turli)$/u,
      "",
    )
    .trim();
  const token = before.endsWith("pair of")
    ? "pair of"
    : before.split(/\s+/u).at(-1)!;
  // Never silently reduce an impossible request to one output. Nine is
  // beyond a single model contract and forces clarification or more batches.
  if (/^\d+(?:ta)?$/u.test(token))
    return Math.min(9, Math.max(1, parseInt(token, 10)));
  return counts.findIndex((words) => words.includes(token)) + 2;
}

// Remove only delivery restrictions and acknowledgement requests. They
// still apply to the run, but are independent of the requested file count.
function deliveryText(text: string) {
  return text
    .normalize("NFKC")
    .trim()
    .replace(
      /^(?:please[, ]+)?(?:acknowledge first|first acknowledge|confirm receipt first|сначала подтверди(?:те)? получение|avval qabul qilganingizni tasdiqlang)[.!,:;\s]+(?:(?:and )?then |затем |keyin )?/iu,
      "",
    )
    .replace(
      /(?:^|[\s,])(?:(?:not|never|no|without) (?:(?:via|on|to|in) )?telegram|(?:don['’]t|do not) (?:send|post|share)(?: (?:it|this|anything|them))? (?:on|via|to|in) telegram|не (?:в |отправляй(?:те)? (?:в )?)?(?:телеграм|telegram)|telegram(?:ga|da)? (?:yubormang|emas))(?=[.,!?\s]|$)/giu,
      " ",
    )
    .trim()
    .replace(/^[.,;!\s]+/u, "")
    .replace(/\s*\r?\n\s*/gu, " ");
}

// Content instructions often repeat a name and mention other file types as
// data. Count the actual request once. Preserve later delivery instructions,
// alternatives and cancellations for the normal checks below.
function fileDirective(text: string) {
  const content =
    /^(?:[\p{L}\p{N}_][\p{L}\p{N}_().-]{0,110}\.(?:pdf|csv|tsv|md|txt|json)|it|each file|both files) (?:should|must) (?:explain|describe|contain|include|summarize|list|show)\b/iu;
  return deliveryText(text)
    .replace(/^не могли бы вы[,\s]+/iu, "")
    .replace(
      /\x60([\p{L}\p{N}_ .()-]{1,110}\.(?:pdf|csv|tsv|md|txt|json))\x60/giu,
      '"$1"',
    )
    .split(/(?<=[.!?])\s+/u)
    .filter(
      (sentence, i) =>
        !i ||
        !content.test(sentence) ||
        /\b(?:attach|send|deliver|export|create|prepare|generate|cancel|instead|never|not|without|no|or)\b/iu.test(
          sentence,
        ),
    )
    .join(" ");
}

// These are lower bounds only. They cannot start work, select an audience
// or expand an authorization. Preserve the exact declared name and type.
export function requestedFiles(text: string): FileRequirement[] {
  const request = fileDirective(text);
  const line = request.toLowerCase().replace(/[’‘ʻʼ]/gu, "'");
  if (
    !line ||
    line.length > 4800 ||
    /[\r\n<>\x60]|(?:^|[\s,])(?:describe|explain|summarize|review|read|analyze|discuss|sample|template text|объясни|прочитай|изучи|проверь|расскажи|tushuntir|tekshir)(?:[\s,.!?]|$)|(?:^|[\s,])(?:not|no|without|don't|never|if|how|instructions?|tutorial|example|resend|again|previous|existing|yesterday['s]*|original|remind|schedule|every|when|instead|or|не|без|если|как|пример|вместо|повторно|снова|старый|предыдущий|каждые|напомни|или|emas|agar|qanday|misol|qayta|avvalgi|oldingi|eslat|yoki)(?:[\s,.!?]|$)|(?:yuborma|tayyorlama|biriktirma|jo'natma)(?:ng)?(?:\s|[.!?]|$)/u.test(
      line,
    )
  )
    return [];
  const cleaned = line.replace(
    /["“«][\p{L}\p{N}_ .()-]{1,110}\.(?:pdf|csv|tsv|md|txt|json)["”»]/gu,
    "file",
  );
  if (/["“”«»]/u.test(cleaned)) return [];
  const direct =
    /^(?:(?:please|kindly)[\s,]+)?(?:(?:can|could|would|will) you (?:please )?)?(?:send|attach|give|deliver|provide|share|export|generate|make|prepare|write|produce|create|turn|convert|save|supply|put|i (?:need|want|would like)|i'd like)\b/u.test(
      line,
    ) ||
    /^(?:пожалуйста[,\s]+)?(?:(?:можешь|можете|не могли бы вы) )?(?:пришл|присла|отправ|прикреп|подготов|сдела|созда|выгру|сохран|дай|мне нуж)/u.test(
      line,
    ) ||
    /(?:^|\s)(?:biriktir|yubor|jo'nat|ber|tayyorla|yarat)(?:ing|ng|a olasizmi|ib bering)?(?:[\s,.?!]|$)/u.test(
      line,
    );
  if (
    !direct ||
    !/(?:\b(?:send|attach|deliver|downloadable|export|give me|share|provide|produce|supply|create|generate|make|prepare|file[s]?|as (?:a |an )?(?:pdf|csv|tsv|markdown|json|txt))\b|пришл|присла|отправ|прикреп|подготов|созда|выгру|файл|скача|бириктир|yubor|jo'nat|biriktir|tayyorla|yarat|fayl)/u.test(
      line,
    )
  )
    return [];

  // "Convert A.pdf to B.csv" and "attach a CSV from Source.pdf" do not
  // require redelivering the input. Keep names and quantities on the output side.
  const output = request
    .replace(
      /^(?:please )?(?:convert|turn|export)\s+.+?\s+(?:as|into|to)\s+/iu,
      "",
    )
    .replace(/\s+(?:from|using|based on|из|на основе)\s+.+$/iu, "");
  const required: FileRequirement[] = [];
  // Format labels and names may describe the same object ("two PDFs,
  // A.pdf and B.pdf"). Merge by the greater count, not by addition.
  const token =
    /(?<![\p{L}\p{N}_])(?:["“«]([\p{L}\p{N}_ .()-]{1,110}\.(pdf|csv|tsv|md|txt|json))["”»]|([\p{L}\p{N}_][\p{L}\p{N}_().-]{0,110}\.(pdf|csv|tsv|md|txt|json))|(pdf|csv|tsv|md|txt|json|markdown|text file)s?)(?![\p{L}\p{N}_])/giu;
  const buckets = new Map<
    Format,
    { count: number; names: Set<string>; additional: number }
  >();
  for (const match of output.matchAll(token)) {
    const format = (match[2] ?? match[4] ?? match[5])!.toLowerCase();
    const ext = (
      format === "markdown" ? "md" : format === "text file" ? "txt" : format
    ) as Format;
    const bucket = buckets.get(ext) ?? {
      count: 0,
      names: new Set<string>(),
      additional: 0,
    };
    const name = match[1] ?? match[3];
    if (name) bucket.names.add(name);
    else {
      const prefix = output
        .slice(0, match.index)
        .toLowerCase()
        .replace(/[’‘ʻʼ]/gu, "'")
        .trim();
      // "A.pdf and another PDF" needs two receipts. A leading total
      // ("two PDFs, A.pdf and another PDF") describes the same group.
      if (
        bucket.names.size &&
        /(?:^|\s)(?:and|plus|и|va)(?: (?:a|one|another|an|second|two|three|four|five|six|seven|eight|\d+|more|additional|ещ[её]|один|два|yana|bitta|ikkita)){0,3}$/u.test(
          prefix,
        )
      )
        bucket.additional += quantity(prefix);
      else bucket.count += quantity(prefix);
    }
    buckets.set(ext, bucket);
  }
  for (const [ext, bucket] of buckets) {
    const mime = formats[ext];
    for (const name of bucket.names) required.push({ mime, name });
    const minimum = Math.max(
      bucket.count,
      bucket.names.size + bucket.additional,
    );
    for (let i = bucket.names.size; i < minimum && required.length < 32; i++)
      required.push({ mime });
  }
  return required;
}

// A board receipt must survive an incomplete model proposal, even when
// the owner also asks for files. Never infer authority from this minimum.
export function requestedTasks(text: string): Outcome[] {
  const s = deliveryText(text)
    .toLowerCase()
    .replace(/[’‘ʻʼ]/gu, "'");
  if (
    !s ||
    s.length > 4800 ||
    /[\x60<>“”«»"]|(?:^|\s)(?:not|no|don't|without|instead|unless|if|how|example|existing|не|без|если|как|пример|emas|agar|qanday)(?:\s|[,.!?]|$)/u.test(
      s,
    )
  )
    return [];
  if (
    !/^(?:(?:please|kindly)[\s,]+)?(?:(?:can|could|would|will) you (?:please )?)?(?:open|make|create|add|save|put|attach|prepare|send|deliver)\b|^(?:пожалуйста[,\s]+)?(?:создай|добавь|заведи|открой|подготовь|пришли)|(?:^|\s)(?:yarat|qo'sh|och)(?:ing)?(?:[.!? ]|$)/u.test(
      s,
    )
  )
    return [];
  const target =
    /(?:^|\s)(?:board tasks?|tasks? (?:to|on|in) (?:my |the |our )?(?:project )?board|задач[уи]? на доск[еу]|vazifa(?:ni)?(?: doskaga)?)(?=[.!?,:\s]|$)/u.exec(
      s,
    );
  if (
    !target ||
    (!s.includes("board") && !s.includes("доск") && !s.includes("doska"))
  )
    return [];
  const prefix = s.slice(0, target.index).trim();
  if (
    !/(?:^|[\s,])(?:open|make|create|add|save|put|создай(?:те)?|добавь(?:те)?|заведи(?:те)?|открой(?:те)?|doskaga)(?: [\p{L}\p{N}']+){0,3}$/u.test(
      prefix,
    ) &&
    !/(?:^|\s)(?:and|и|va)(?: (?:a|one|two|three|four|две|три|ikki|ikkita|\d+))?$/u.test(
      prefix,
    ) &&
    !/^vazifa(?:ni)? doskaga (?:qo'sh|yarat|och)/u.test(
      s.slice(target.index).trim(),
    )
  )
    return [];
  return Array<Outcome>(quantity(prefix)).fill("task");
}

// A request for text in chat ("draft a reply") is different from saving
// a private Space article. Only a direct request to persist it adds a floor.
export function requestedDrafts(text: string): Outcome[] {
  const line = deliveryText(text)
    .toLowerCase()
    .replace(/[’‘ʻʼ]/gu, "'")
    .replace(/\s+/gu, " ")
    .replace(/[.!]\s*no other deliverables[.!]?\s*$/u, "");
  if (
    !line ||
    line.length > 4800 ||
    /[\x60<>]|(?:^|[\s,])(?:no|not|never|don't|without|instead|unless|if|example|how|previous|existing|or|не|без|если|пример|как|вместо|или|emas|agar|misol|qanday|yoki)(?:\s|[,.!?]|$)/u.test(
      line,
    )
  )
    return [];
  // A separate request to save a draft can follow a file request. Keep
  // quoted examples and instructions outside this fallback.
  if (
    /^(?:(?:please|kindly)[,\s]+)?(?:(?:can|could|would|will) you (?:please )?)?(?:(?:attach|send|deliver|create|prepare|export|generate)\b|прикреп|пришл|подготов|отправ)/u.test(
      line,
    ) &&
    !/["“”«»]|\b(?:instructions?|phrase|wording|example|tutorial)\b|инструкц|пример/u.test(
      line,
    )
  ) {
    const clauses = line.split(
      /(?:\s+(?:and|и)\s+|[.;]\s+)(?=(?:(?:please|then) )?(?:save|create|сохрани|создай))/u,
    );
    if (clauses.length > 1)
      return clauses.flatMap((part) =>
        directDrafts(part.replace(/^then /u, "")),
      );
  }
  return directDrafts(line);
}

function directDrafts(line: string): Outcome[] {
  // Restrict modifiers to determiners, quantities and the actual destination.
  // "Save a link about a draft" must not require a new Space article.
  const en =
    /^(?:(?:please|kindly)[,\s]+)?(?:(?:can|could|would|will) you (?:please )?)?(save|create|write|make|put|add)\s+((?:(?:a|an|the|my|our|new|private|separate|different|individual|one|two|three|four|five|six|seven|eight|\d+|pair of) )*)(spaces? )?(drafts?|articles?)\b/u.exec(
      line,
    );
  if (en) {
    const space =
      en[3] ||
      /\b(?:in|to|into) (?:the |my |our )?(?:private )?spaces?\b/u.test(line);
    if (space || (en[1] === "save" && en[4]!.startsWith("draft"))) {
      const prefix = en[2]!.replace(/\b(?:new|private) /gu, "");
      return Array<Outcome>(quantity(prefix)).fill("draft");
    }
  }
  const ru =
    /^(?:пожалуйста[,\s]+)?(?:сохрани(?:те)?|создай(?:те)?)\s+((?:(?:новый|новые|новых|личный|личных|отдельных|один|два|три|четыре|пять|шесть|семь|восемь|\d+) )*)черновик(?:а|и|ов)?(?:\s|[.!?,]|$)/u.exec(
      line,
    );
  if (ru)
    return Array<Outcome>(
      quantity(ru[1]!.replace(/(?:новый|новые|новых|личный|личных) /gu, "")),
    ).fill("draft");
  const uz =
    /^(?:iltimos[,\s]+)?(?:spaces?(?:da|ga)? )?((?:[\p{L}\d']+ ){0,3})(?:qoralama|draft)(?:ni)?\s+(?:saqlang|yarating)(?:\s|[.!?,]|$)/u.exec(
      line,
    );
  return uz
    ? Array<Outcome>(quantity(uz[1]!.replace(/(?:yangi|shaxsiy) /gu, ""))).fill(
        "draft",
      )
    : [];
}

export function fileOutcomes(files: FileRequirement[]): Outcome[] {
  return files.map((f) => (f.mime === formats.pdf ? "pdf" : "document"));
}

export function requiredFiles(target: unknown): FileRequirement[] {
  const files = (target as { requiredFiles?: unknown } | null)?.requiredFiles;
  if (!Array.isArray(files)) return [];
  return files.filter(
    (file): file is FileRequirement =>
      !!file &&
      typeof file === "object" &&
      Object.values(formats).includes(file.mime) &&
      (file.name === undefined || typeof file.name === "string"),
  );
}
