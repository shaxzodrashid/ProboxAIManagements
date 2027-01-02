import type { TurnResponse } from "./employee-turn-contract";

export type MethodContext = {
  canAcknowledge?: boolean;
  allowReaction?: boolean;
  acknowledged?: boolean;
  requiredOutcomes?: unknown[];
  message?: unknown;
  mandate?: unknown;
  event?: { kind?: string; replyToId?: string | null };
  attachments?: unknown[];
};

// Keep an exact, complete instruction. Sentences inside examples, quoted
// replies, code and Markdown block quotes are never owner preferences.
function* instructions(text: unknown) {
  if (typeof text !== "string") return;
  let fence: string | undefined;
  for (const raw of text.split(/\r?\n/u)) {
    const line = raw.trim();
    const marker = /^(?:\x60{3,}|~{3,})/.exec(line)?.[0];
    if (fence) {
      if (line.startsWith(fence)) fence = undefined;
      continue;
    }
    if (marker) {
      fence = marker;
      continue;
    }
    if (!line || line.startsWith(">")) continue;
    const unquoted = line.replace(
      /"[^"]*"|“[^”]*”|«[^»]*»|\x60[^\x60]*\x60|(?<!\S)(?:'[^']*'|‘[^’]*’)/gu,
      "\0",
    );
    if (/[\x60"“”«»]|(?:^|\s)['‘]|['’](?:$|\s)/u.test(unquoted)) continue;
    const sentences = unquoted.split(/(?<=[.!?。！？…؟])\s+/u);
    for (const sentence of sentences)
      if (!sentence.includes("\0")) yield sentence;
    if (sentences.length > 1 && !unquoted.includes("\0")) yield unquoted;
  }
}
function normalized(line: string) {
  return line
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’‘ʻʼ]/gu, "'")
    .replace(/\s+/gu, " ");
}

function quiet(line: string) {
  const s = normalized(line);
  if (
    /[?？]|(?:^|\s)(?:if|unless you|never|do not (?:just|only|work|be)|don't (?:just|only|work|be)|example|translate|ignore|если|пример|переведи|не только|не молчи|agar|misol|tarjima|emas)(?:\s|[.!,:]|$)/u.test(
      s,
    )
  )
    return false;
  return (
    /\b(?:quietly|silently|in silence|stay silent|keep quiet|(?:only|just) (?:send |give me |show |return |share |provide )?(?:me )?(?:the )?(?:final |finished )?(?:answers?|results?|findings|report|output|file|questions and results)|(?:result|answer|final) only|(?:skip|without|no|don't send|do not send|suppress) (?:any |the |an? |initial |progress |interim )*(?:notices?|confirmations?|acknowledg(?:e)?ments?|messages?|progress|updates?|replies|pings?))\b/u.test(
      s,
    ) ||
    /(?:молча|без (?:промежуточн[а-яё]* |лишних |предварительных )?(?:сообщен|подтвержден|уведомлен|обновлен)|не (?:пиши|отвечай|присылай) (?:пока|до |о ходе)|только (?:финальн[а-яё]* |готов[а-яё]* |конечн[а-яё]* )?(?:итог|результат|ответ|отчёт|файл))/u.test(
      s,
    ) ||
    /(?:jim (?:ishla|bajar)|indamay|jimgina|faqat (?:yakuniy |tayyor |oxirgi )?(?:javob|natija|hisobot|fayl)|oraliq (?:xabar|tasdiq)[^.!?]{0,32}(?:kerak emas|yuborma|yozma))/u.test(
      s,
    )
  );
}

function asksForReceipt(ctx: MethodContext) {
  return [...instructions(ctx.message)].some((line) =>
    /^(?:please |сначала |avval )?(?:acknowledge first|first acknowledge|confirm receipt first|подтверди(?:те)? получение|qabul qilganingizni tasdiqlang)(?:\s|[,.!]|$)/u.test(
      normalized(line),
    ),
  );
}

export function allowsQuiet(ctx: MethodContext, quote: string) {
  if (!quiet(quote) || asksForReceipt(ctx)) return false;
  return [ctx.message, ctx.mandate].some((text) =>
    [...instructions(text)].includes(quote),
  );
}

// A model may choose silence only on a standalone informational message.
// Never discard an assignment, pending question, quoted request or file.
export function noReplyRequested(text: unknown) {
  if (
    typeof text !== "string" ||
    text.length > 600 ||
    /[?？\x60"“”«»>]/u.test(text)
  )
    return false;
  const parts = normalized(text)
    .trim()
    .split(/[.!…]+ */u)
    .filter(Boolean);
  let explicit = false;
  for (const part of parts) {
    if (
      /^(?:please[,]? )?(?:no (?:response|reply)(?: or reaction)?(?: (?:is )?(?:needed|required|necessary))?|(?:do not|don't) (?:reply|respond)(?: or react)?|не отвечай(?:те)?|ответ(?:а)? (?:не нужно|не нужен|не требуется)|javob (?:bermang|kerak emas|shart emas))$/u.test(
        part,
      )
    ) {
      explicit = true;
      continue;
    }
    // Be conservative about dropping a turn. A courtesy or a short statement
    // of completed status is safe. An unknown clause might contain work.
    if (
      /^(?:fyi|for (?:your )?information(?: only)?|thanks?(?: you)?|к сведению|для информации|спасибо|ma'lumot uchun|rahmat)$/u.test(
        part,
      )
    )
      continue;
    if (
      /^(?:the|our|my) [\p{L}\d_-]+ (?:is|was|has been) (?:over|done|finished|completed|approved|confirmed|cancelled|closed|ready)$/u.test(
        part,
      )
    )
      continue;
    if (
      /^[\p{L}\d_-]+ (?:готов[ао]?|заверш[её]н[ао]?|закрыт[ао]?|согласован[ао]?|tasdiqlandi|tayyor|tugadi|yakunlandi)$/u.test(
        part,
      )
    )
      continue;
    return false;
  }
  return explicit;
}

function needsAnswer(ctx: MethodContext) {
  if (ctx.requiredOutcomes?.length || ctx.acknowledged) return true;
  if (typeof ctx.message !== "string") return false;
  const s = normalized(ctx.message).trim();
  // A question about an emoji still deserves an answer. The exception
  // requires an actual, unambiguous request to react to the current message.
  const reactOnly =
    /^(?:(?:can|could|would|will) you )?(?:please )?(?:just |only )?(?:react(?: to (?:this|my)(?: message)?)?(?: with (?:an? emoji|[^\p{L}\p{N}\s]+))?|(?:leave|give|send) (?:me )?(?:an? )?(?:reaction|emoji))[?!.]*$/u.test(
      s,
    ) ||
    /^(?:можешь |можете )?(?:поставь(?:те)?|оставь(?:те)?) (?:только )?реакцию(?: [^\p{L}\p{N}\s]+)?(?: на (?:это )?сообщение)?[?!.]*$/u.test(
      s,
    ) ||
    /^(?:shu xabarga )?(?:faqat )?(?:reaksiya|emodzi) (?:qo'yasizmi|qoldirasizmi|qo'ying|qoldiring)[?!.]*$/u.test(
      s,
    );
  if (reactOnly) return false;
  if (ctx.attachments?.length && !ctx.event?.replyToId) return true;
  return /[?？]|(?:^|[.!] )(?:please )?(?:answer|explain|check|investigate|create|prepare|stop|cancel|verify|send|find|review|summarize|show me|tell me|write|attach|run|describe|deliver|fix|generate|make|update|schedule)\b|(?:^|[.!] )(?:ответь|объясни|проверь|отправь|останови|отмени|расскажи|создай|исправь|подготовь|найди)|(?:^|\s)(?:tekshiring|tushuntiring|ayting|tayyorlang|yuboring|bekor qiling|yarating|toping|yozing)(?:[.! ]|$)/u.test(
    s,
  );
}

export function methodCorrection(ctx: MethodContext, value: TurnResponse) {
  if (ctx.event?.kind && ctx.event.kind !== "owner") return;
  const canStaySilent =
    ctx.allowReaction &&
    !ctx.acknowledged &&
    !ctx.requiredOutcomes?.length &&
    !ctx.event?.replyToId &&
    !ctx.attachments?.length &&
    noReplyRequested(ctx.message);
  if ("silent" in value) {
    if (!canStaySilent)
      return "Silence cannot end this request. Answer the owner, ask a focused question, or continue the work.";
    return;
  }
  if (canStaySilent)
    return 'The owner requested no reply. For this informational message return {"silent":true} without a reaction.';
  if ("tool" in value) return;
  if ("reaction" in value && value.reaction && ctx.allowReaction === false)
    return "Reactions are unavailable for this turn. Choose an answer or another available method.";
  if ("reaction" in value && !("steps" in value) && needsAnswer(ctx))
    return "The owner needs an answer or action. A reaction alone cannot complete this. Answer the question or continue the requested work.";
  if (
    ("acknowledge" in value || ("reaction" in value && value.reaction)) &&
    ctx.canAcknowledge &&
    !asksForReceipt(ctx) &&
    [...instructions(ctx.message)].some(quiet)
  )
    return "Respect the current owner's request for quiet. Do the work with the complete quiet instruction, or give the requested direct answer.";
}

export function maySkipForLookup(ctx: MethodContext) {
  return !asksForReceipt(ctx) && !ctx.requiredOutcomes?.length;
}
