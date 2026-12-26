CREATE INDEX CONCURRENTLY "ArticleProposalCandidate_review_sequence_idx"
  ON "ArticleProposalCandidate" ("resolutionReviewId", "submittedSequence");
