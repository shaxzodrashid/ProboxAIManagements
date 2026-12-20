-- Keep the requested policy. The catalog published for execution is narrowed
-- to the modalities that the selected provider adapter actually implements.
ALTER TABLE "ManagedModel"
  DROP CONSTRAINT "ManagedModel_inputModalities_check",
  ADD CONSTRAINT "ManagedModel_inputModalities_check" CHECK (
    "inputModalities" @> ARRAY['text']::TEXT[]
    AND "inputModalities" <@ ARRAY['text', 'image', 'audio', 'video']::TEXT[]
    AND (
      NOT ("inputModalities" && ARRAY['audio', 'video']::TEXT[])
      OR ("providerId" = 'openai' AND "id" = 'gpt-6.3-astra'
          AND NOT ('video' = ANY ("inputModalities")))
      OR ("providerId" = 'deepmind' AND "id" IN (
        'gemini-3.1-pro-preview', 'gemini-3.8-flash', 'gemini-3.6-flash',
        'gemini-3.5-flash-lite', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen'
      ))
      OR ("providerId" = 'anthropic' AND "id" LIKE 'claude-%')
    )
  );

UPDATE "ManagedModel"
SET "inputModalities" = ARRAY['text', 'image', 'audio', 'video']::TEXT[]
WHERE "providerId" = 'deepmind'
  AND "inputModalities" = ARRAY['text', 'image']::TEXT[]
  AND "id" IN (
    'gemini-3.1-pro-preview', 'gemini-3.8-flash', 'gemini-3.6-flash',
    'gemini-3.5-flash-lite', 'gemini-4-carbon', 'gemini-4-argon', 'gemini-4-hydrogen'
  );
