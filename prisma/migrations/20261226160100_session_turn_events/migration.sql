CREATE INDEX CONCURRENTLY "SessionEvent_sessionId_turnId_sequence_idx"
  ON "SessionEvent" ("sessionId", "turnId", "sequence");
