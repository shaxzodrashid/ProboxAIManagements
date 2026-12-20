ALTER TABLE "ManagedModel"
  ADD COLUMN "inputModalities" TEXT[] NOT NULL DEFAULT ARRAY['text', 'image']::TEXT[],
  ADD CONSTRAINT "ManagedModel_inputModalities_check" CHECK (
    "inputModalities" @> ARRAY['text']::TEXT[]
    AND "inputModalities" <@ ARRAY['text', 'image', 'audio']::TEXT[]
    AND (NOT ('audio' = ANY ("inputModalities"))
         OR ("providerId" = 'openai' AND "id" = 'gpt-6.3-astra'))
  );

-- Preserve operator edits, availability, default effort and provider ordering.
UPDATE "ManagedModel"
SET "inputModalities" = ARRAY['text', 'image', 'audio']::TEXT[],
    "supportedReasoningEfforts" = CASE
      WHEN 'persistent' = ANY ("supportedReasoningEfforts") THEN "supportedReasoningEfforts"
      ELSE array_append("supportedReasoningEfforts", 'persistent')
    END
WHERE "providerId" = 'openai' AND "id" = 'gpt-6.3-astra';
