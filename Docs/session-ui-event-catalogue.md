# Session UI event catalogue — 2026-10-11

## Failed turns in View details

For a server-confirmed `FAILED` turn, match `runner.error` by session and turn.
REST and SSE use the same optional `data.failure` object. An example follows.

```json
{
  "projectionVersion": 1,
  "failure": {
    "version": 1,
    "message": "Invalid signature in thinking block. The tools list changed.",
    "httpStatusCode": 400
  }
}
```

The runner keeps the first usable non-retrying root error, with a fallback to
`turn/completed.turn.error` for failed turns. A rejected startup RPC can also
supply this detail. The message is redacted plain text, capped at 1,024 characters.
The HTTP status is optional and comes from structured status fields (400–599).
At least one field is present. The same restricted fields go into the archive.

For a backend timeout, REST, SSE and the archive retain a public code and
the configured duration in whole minutes (1–1440). For example, the API returns
`{"projectionVersion":1,"code":"SESSION_RUN_IDLE_TIMEOUT","limitMinutes":120}`.
`SESSION_RUN_IDLE_TIMEOUT` measures time without progress.
`SESSION_RUN_TIME_LIMIT` measures total run time. Display the applicable
duration and a localized explanation in View details.

Show the detail on demand above the activity for its turn. Preserve the existing
localized startup codes. If no reason was recorded, indicate that and suggest
checking the last action and saved files. Never infer a timeout from elapsed
time alone. The event alone never determines the final turn status.

## Earlier updates

**16 November update:** the [current tool disclosure and streaming contract](session-command-disclosure-contracts.md#current-contract--16-november-2026)
supersedes the metadata-only limitations below. V4 provides bounded command/MCP
input/output/progress, read specifications, file diffs and raster image previews.
The default managed app-server transport supplies live snapshots; REST and SSE
share the projection, including verified archive recovery. Prior entries below
retain their historical discovery dates and are not current feature exclusions.

**17 October provisional command update:** [Command disclosure contracts](session-command-disclosure-contracts.md)
supersede the command-detail exclusion below only for the exact allowlisted labels
and validated terminal exit codes in new v3 command events. Output text remains
omitted, including empty provider output. Historical rows remain omitted; SESSION07
is still partial. The user's strict safe-only decision is provisional and revisitable.

This describes the local backend patch, not a deployed API or complete vendor protocol. bin/proboxai.mjs forwards Codex arguments/streams; the runner accepts arbitrary JSONL objects. No provider schema/normalization layer exists here. Synthetic tests do not prove every vendor event.

**12 October SESSION09 update:** [Assistant text contracts](session-assistant-text-contracts.md) supersede this milestone's assistant-text row and missing-text-semantics statements below. Installed Codex 0.162.1 and its matching upstream source were verified: exec JSON emits completed full assistant items, without assistant starts/updates/token deltas. New completed text uses projectionVersion 2 and explicit snapshot identity/revision/phase/continuation metadata. Historical raw/v1 text remains unverified and provisional; unsupported live partial text is a neutral omission. REST/SSE share the same projection. Other tool/detail/summary gaps below remain unchanged. The dated table retains the prior discovery evidence.

| Public event / item type                                                       | Exact retained data                                                                                                    | UI support                                                                                                |
| ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| item.started / item.updated / item.completed, agent_message                    | projectionVersion:1, item:{id,type,text}, truncated                                                                    | Assistant text; item completion is not committed run completion.                                          |
| Same events, command_execution                                                 | projectionVersion:1, item:{id,type,status}, omitted:true, omissionReason:TOOL_DETAILS_EXCLUDED                         | Command activity/status only.                                                                             |
| Same events, file_change                                                       | Same tool summary                                                                                                      | File-change activity/status only.                                                                         |
| Same events, mcp_tool_call                                                     | Same tool summary                                                                                                      | Generic tool activity/status.                                                                             |
| Same events, collab_tool_call                                                  | Same tool summary                                                                                                      | Agent-task activity/status.                                                                               |
| Same events, web_search                                                        | Same tool summary                                                                                                      | Search activity/status.                                                                                   |
| thread.started, turn.started, turn.completed, turn.failed, runner.error, error | projectionVersion:1, authoritative:false, omitted:true, omissionReason:RUNNER_DETAILS_EXCLUDED                         | Generic runner lifecycle, never committed backend completion.                                             |
| runner.omitted                                                                 | projectionVersion:1, omitted:true, omissionReason:UNSUPPORTED_EVENT                                                    | Stable unavailable-details fallback preserving sequence. Original unsupported type/payload is not public. |
| session.state (SERVER)                                                         | projectionVersion:1, authoritative:true, sessionStatus, nullable turnStatus, stopConfirmation, nullable recoveryReason | Authoritative committed state/recovery banner.                                                            |
| session.interruption (SERVER)                                                  | projectionVersion:1, authoritative:true, requested:true, signalAccepted                                                | Stop requested/signal accepted; acceptance does not prove exit.                                           |

Tool status: in_progress/completed/failed/declined. Missing or unrecognized status defaults to completed for item.completed, otherwise in_progress. Item IDs match [a-zA-Z0-9_-]{1,128} or are null; known secret values in IDs cause ID omission.

Public command string, per-tool cwd, stdout/stderr, exit code, arguments and results are unavailable. Internally stdout JSONL and stderr are archived separately; neither is a public terminal-output contract. file_change contains no paths, read/add/edit/delete classification, counts, patch or before/after text. No standalone file_read event contract exists; reads can happen inside commands/MCP calls but cannot be classified publicly. Tool/server names, child-agent IDs, search queries/URLs/citations are excluded.

No public session tool-approval event/endpoint, progress percentage or exposed reasoning summary exists. The approval database model and project-owner deletion approval are not tool-approval contracts. A generic Working indicator may follow authoritative RUNNING state. Reasoning effort and reasoning-token metrics are metadata, not reasoning text. Hidden reasoning and unsupported reasoning items are omitted; never fabricate a summary. Visible prose is agent_message only.

## Envelope, updates and replay

Each event: {id,sessionId,turnId,sequence,type,createdAt,source,legacyProjection,data}. id is an event UUID; turnId can be null. Sequence orders all events within one session across turns. createdAt is persistence time, not a tool execution-duration measurement. SERVER source is reserved for current-version session.state/session.interruption. Legacy rows are reprojected with legacyProjection=true and never promoted to authoritative state. No viewer-as-author field exists.

Deduplicate by (sessionId,sequence). Group items by (sessionId,turnId,item.id); null IDs use sequence fallback, never merge nulls. Item IDs alone are not cross-turn identity. Text updates have no delta-versus-cumulative flag, offset or revision. Do not blindly concatenate updated text. Conservatively replace a known item with the latest observed frame, provisional until item.completed. Exact delta rendering needs verified provider normalization. Whole-session completion requires SERVER session.state or fresh session snapshot.

Authenticated current OPEN accounts with matching workspace, assigned-manager scope and sessions.read can read:

- GET /api/v1/sessions/:id: coherent session and chronological turns. Session cwd/model/effort and turn prompts/request IDs/token metrics follow DTOs; these are not per-tool payloads.
- GET /api/v1/sessions/:id/events?after=0&limit=100: after exclusive, limit 1..100, optional untilSequence. Response session/events/after/nextCursor/highWaterSequence/hasMore/historyAvailability=RETAINED_WITH_EXPLICIT_OMISSIONS. Capture first highWaterSequence as untilSequence for bounded pagination. Later snapshots can have larger lastSequence than that fixed boundary.
- GET /api/v1/sessions/:id/events/stream?after=<last-processed-sequence>: persisted replay then polling; SSE id is numeric sequence, type is envelope type, data is entire envelope. Last-Event-ID is an alternative; both must agree. untilSequence is unsupported on SSE.

Save processed cursor, reconnect after it, deduplicate delivery repeats. Stream rechecks authorization each batch and closes at token expiry. Refresh authentication/read REST history as appropriate; do not retry revoked access endlessly. Bad cursors 400/409; missing sequence 409 SESSION_HISTORY_UNAVAILABLE, never empty successful history. Missing/deleted session 404. Transport errors need authenticated REST reconciliation. No retention/pruning duration is promised.

POST /api/v1/sessions/:id/interrupt requires sessions.manage, assigned manager and {turnId:UUIDv4} bound to observed turn. Response interrupted (signal accepted), turnId, stopConfirmation, requestedAt, nullable signalAcceptedAt. Old targets cannot stop replacements; stale target 409. Unknown acknowledgment 503: read back same target, do not pick another automatically.

Stop evidence NOT_OBSERVED/NOT_STARTED/STOP_UNCONFIRMED/LOCAL_EXIT_OBSERVED. Local child close does not prove descendant containment. OWNER_LOST settles persisted state INTERRUPTED while preserving uncertainty. New follow-ups under STOP_UNCONFIRMED remain blocked pending approved acknowledgment policy.

## Bounds and missing richer contracts

Assistant text caps at 16,384 JavaScript characters with truncated marker. Known environment secret values at least 8 characters under matching secret-variable names are replaced with [REDACTED]. Best-effort exact replacement is not exhaustive; assistant text can contain private data, paths or secrets. Keep safe text/Markdown rendering.

New public persistence excludes raw tools/errors/reasoning. Existing JSONL/stderr/final binary Git diff archives remain server-side under existing storage policy. workspace.diff, workspace.diff_failed, runner.invalid_json publicly become runner.omitted. No public session-archive/diff download route. Separately authorized project-file routes show current filesystem, not historical tool reads/edits. Telegram generic labels/counters and reauthorized assistant-link downloads do not establish structured tool result contracts.

Terminal panes, command previews, file-read excerpts, historical diffs, tool args/results, approvals and exposed summaries need approved additive contracts. Verify actual runner schemas, visibility/retention, field bounds/redaction and permissions before projections/DTOs with replay/auth tests. Do not expose archives as a shortcut or infer provider schemas from a UI design.

## Endpoint gaps for the Space/UI checklist

These are missing capabilities, not approved payload names or implemented endpoint paths. The existing events/history/SSE routes would need additive contracts where indicated. No new external integration is implied. Parent/UI worker owns checklist IDs and additions.

| Gap                        | Exact information absent from public API                                                                                              | Missing endpoint/contract and UI impact                                                                                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Command details            | Command string/argv, per-command working directory, command execution identity beyond item ID, execution timestamps/duration          | No command-detail read endpoint; existing command event is type/status only. Cannot render actual terminal command headings or duration.                                                                                                                                                                                  |
| Terminal output            | stdout/stderr content, stream discriminator, chunk order/offset, encoding, truncation boundary, numeric exit code                     | No bounded output read/stream endpoint. Current SSE streams session envelopes, not stdout/stderr. Cannot build terminal panes or exit-code badges. Private runner stdout JSONL and stderr archives are separate, but do not constitute a public output contract.                                                          |
| File-read activity         | Explicit read operation, project-relative path, revision/content identity, excerpt/range, read result/error                           | No file-read event/detail endpoint. Reads hidden within command/MCP activity cannot be classified from current projection. Cannot show “read file” cards or historical excerpts.                                                                                                                                          |
| File edits and diffs       | Per-file add/modify/delete/rename operation, old/new path, before/after revision, patch/body, binary indicator, bounded hunk metadata | No session-change/diff read endpoint. file_change has only ID/type/status; final workspace.diff is publicly omitted. Cannot show changed-file lists, diff drawers or historical edit evidence. GET /api/v1/projects/:id/files and /files/download read current files under project authorization, not a session revision. |
| Tool call/result detail    | Tool/server name, allowlisted arguments, structured result/error, result truncation, call/result linkage beyond item ID               | No tool-detail/result read endpoint. Cannot label specific tools or inspect results; generic tool cards remain available.                                                                                                                                                                                                 |
| Search / agent-task detail | Search query and sourced URLs/citations; child-agent identity/task/result                                                             | No public detail endpoint/projection. Cannot show source lists or linked child-task timelines.                                                                                                                                                                                                                            |
| Text update semantics      | Whether text is delta or cumulative; revision/offset and final-text reconciliation semantics                                          | Existing event contract lacks normalization fields. Cannot safely append tokens from item.updated; use latest-frame replacement until a verified additive contract exists.                                                                                                                                                |
| Exposed reasoning summary  | Provider-approved public summary content and summary lifecycle/type                                                                   | No exposed summary projection/endpoint. Show generic working state only. Hidden reasoning access is not a gap to implement. Effort/token metadata is already available.                                                                                                                                                   |
| Tool approvals             | Approval ID, pending action summary, scoped allowed decisions, current status/expiry, decision audit and idempotency                  | No session approval list/read/decision endpoints or public approval event. Cannot enable approve/deny controls. Requires separate security/product contract; project deletion approvals are unrelated.                                                                                                                    |
| Detailed errors/progress   | Safe error code/message tied to item, bounded retryability, actual progress units/total where provider offers them                    | Current error lifecycle details are omitted; item failed/declined and committed FAILED/recovery state remain available. No detailed progress/error endpoint. Cannot promise percentage progress or actionable provider error copy.                                                                                        |
| Unconfirmed-stop recovery  | Authorized acknowledgment action, audited decision identity, trusted process-stop/containment evidence                                | No acknowledgment/reconciliation write endpoint. STOP_UNCONFIRMED banner is real, but “resume anyway” must stay disabled pending approved policy.                                                                                                                                                                         |

For each richer read/stream contract, require stable session/turn/item binding, current authorization, replay ordering, explicit bounds/omissions, storage/retention decisions and safe rendering. An event-detail endpoint is optional architecture, not a mandate: small approved fields could instead extend the existing persisted event projection. Public raw archive access is not the default remedy.

Sources: src/sessions/{safe-session-event,durable-session-events,sessions.service,sessions.controller,dto,session-projections,proboxai-runner.service}.ts; src/telegram/{telegram-rendering,telegram-session-relay.service}.ts; bin/proboxai.mjs. See Docs/session-durability-contracts.md for migrations and validation.
