import { Prisma } from "@prisma/client";
import { MAX_ARTICLE_TEXT_LENGTH } from "./article-forest";

// Summary decoders still check the full retained structure. Replace only a
// proven valid text field. UTF-8 byte count bounds UTF-16 units from above,
// so larger multibyte strings and malformed values go to the normal decoder.
export function summarySnapshot(column: Prisma.Sql, path = "{text}") {
  const field = Prisma.sql`${path}::text[]`;
  return Prisma.sql`CASE
    WHEN jsonb_typeof(${column} #> ${field}) = 'string'
      AND octet_length(${column} #>> ${field}) <= ${MAX_ARTICLE_TEXT_LENGTH}
    THEN jsonb_set(${column}, ${field}, '""'::jsonb, false)
    ELSE ${column} END`;
}
