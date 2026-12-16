export function lexicalKey(value: string) {
  return value
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[’‘ʻʼ‛\x60´ʹ]/gu, "'")
    .replace(/\s+/gu, " ")
    .trim();
}
export function termsOf(value: string): string[] {
  return [
    ...new Set(
      lexicalKey(value).match(/[\p{L}\p{N}_-]+(?:'[\p{L}\p{N}_-]+)*/gu) ?? [],
    ),
  ];
}
const stopWords = new Set(
  (
    "the this and is for what was are how with that please can you did our about from give me my to this tell could would " +
    "как что это на по из для про скажи пожалуйста va bu qanday nima bilan uchun haqida menga"
  ).split(" "),
);
export const keywordsOf = (value: string) =>
  termsOf(value).filter((term) => term.length > 1 && !stopWords.has(term));
const vocabulary = [
  ["price", "pricing", "narx", "narxi", "narxlar", "цена", "цены", "стоимость"],
  ["quote", "quotes", "quotation", "taklif", "kotirovka", "смета", "сметы"],
  ["customer", "client", "mijoz", "клиент"],
  ["approved", "confirmed", "tasdiqlangan", "утвержден", "подтвержден"],
  ["decision", "decide", "decided", "qaror", "решение", "решили"],
  ["partner", "hamkor", "партнер", "партнёр"],
];
export function synonymsFor(words: readonly string[]) {
  return vocabulary.filter((row) => row.some((w) => words.includes(w))).flat();
}
// These aliases identify product features, never resources or authorization.
const features = [
  {
    title: "live steering",
    aliases: [
      "give guidance while an agent runs",
      "guide a running agent",
      "steer a running agent",
      "ishga yo'nalish berish",
      "направить работающего агента",
    ],
  },
];
export function featureAlias(q: string) {
  return features.find((f) =>
    f.aliases.includes(lexicalKey(q).replace(/[.?!]+$/u, "")),
  )?.title;
}
