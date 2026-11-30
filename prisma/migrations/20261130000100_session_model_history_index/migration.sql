CREATE INDEX CONCURRENTLY "SessionEvent_sessionId_type_sequence_idx"
  ON "SessionEvent" ("sessionId", "type", "sequence");
