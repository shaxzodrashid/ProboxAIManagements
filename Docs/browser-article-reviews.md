# Review a Spaces article in the browser

The browser API exposes the following operations under
`/api/v1/browser/api/projects/:projectId`. Use the browser session cookie,
allowed origin and current CSRF token for writes. The bearer API uses the
same project routes under `/api/v1`. Project access and the caller's current
permissions are checked for each operation.

## Submit a saved draft

Save the [private draft](article-private-draft-contracts.md) first. Titles must
fit on one line and contain visible text. Titles and bodies are limited to
200 and 10,000,000 UTF-16 code units respectively. Read the published tree and
the current version of the document, if any.

Send `POST /article-submissions` with `If-Match` set to the quoted revision of
the caller's saved draft space. The body contains these fields.

| Field                           | Meaning                                                                                                                                       |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`                            | New UUID for this submission. Keep it for recovery.                                                                                           |
| `documentId`, `sourceArticleId` | The same UUID, identifying the selected draft and its publication target.                                                                     |
| `baseVersionId`                 | Current published version UUID, or `null` for an unpublished document.                                                                        |
| `baseForestRevision`            | Revision from `GET /article-tree`.                                                                                                            |
| `positions`, `readingOrder`     | Complete proposed tree of `{ id, parentId }` entries and ordered IDs. Include every published document and the selected article exactly once. |

Submission requires `articles.edit`. Reserving a new document also requires
`articles.create`. Reservation, the saved comparison and admission to the
review queue share one transaction. An invalid placement rolls back the
reservation. After a lost response, read `GET /article-proposal-candidates/:id`
before retrying. On a stale revision, refresh the draft and published state.
Inspect the returned state for a [coordination decision](article-keep-both-coordination.md).

## Review and publish

1. The author or current project owner can read the candidate list and details
   at `/article-proposal-candidates`. An author can submit a previously staged
   candidate with `POST /article-proposal-candidates/:id/submit` and its
   quoted revision. Browser clients cannot reserve raw identities or stage
   proposals separately.
2. The project owner selects reviewers by posting `{ id, voterIds }` to
   `/article-proposal-candidates/:id/reviewer-resolution` with the oldest
   submitted candidate's revision. This freezes the eligible submissions for
   that document. Later private edits remain private.
3. The owner and selected reviewers read `/article-resolution-reviews` and
   `/article-resolution-reviews/:id`. Selected reviewers post to
   `/:id/approval` for conflict-free content or `/:id/ballot` for
   [competing versions](article-conflict-ballot-contracts.md), relative to
   the review collection. The initial ballot revision is `"0"`.
4. Every selected reviewer must vote. Approval requires at least 60% of the
   full electorate. A compatible approved snapshot is published atomically.
   Check the returned publication state. If needed, the owner or a selected
   reviewer can post an empty object to `/article-resolution-reviews/:id/publication`
   to reconcile the [approved snapshot](article-canonical-publication-contracts.md).
   A changed base prevents an overwrite.

The PostgreSQL test in `test/browser-projects-auth.http.spec.ts` follows a
saved draft through publication and checks that a later edit stays private.
