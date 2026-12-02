# Codex App Server sessions

The backend runs `PROBOXAI_BIN app-server --listen stdio://` for the duration
of a leased run. It starts or resumes the saved Codex thread and closes the
connection at run completion. A later run resumes that thread using the same
service account and Codex home. Existing session IDs, turn receipts, archives
and SSE cursors are unchanged. `PROBOXAI_RUNNER_TRANSPORT` is obsolete.

## Live controls

All routes below use the assigned manager's current account and permission
checks. A live mutation also checks the requested ProboxAI turn ID and its runner
lease. The backend chooses the Codex thread from the session record. Only the
local lease holder can dispatch live requests.

Backend 0.4.1 exposes the live controls below through the authenticated
browser gateway under `/api/v1/browser/api`. Browser writes use the session
CSRF token. In Goal mode the trimmed prompt supplies the objective (1–4,000
characters). Reading an absent live goal or clearing it returns JSON `null`.

| Operation                                      | REST route                                                                                               |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Start or resume a turn in Plan Mode            | Set `mode: "plan"` on session creation or `POST /sessions/:id/turns`                                     |
| Start a goal on a new or idle session          | Set `mode: "goal"` on session creation or `POST /sessions/:id/turns` and use the prompt as the objective |
| Send a follow-up with new execution settings   | Set `model`, `reasoningEffort` and optionally `providerId` on `POST /sessions/:id/turns`                 |
| Send additional instructions                   | `POST /sessions/:id/turns/:turnId/steer` with `prompt` and a UUID `requestId`                            |
| List pending questions and decisions           | `GET /sessions/:id/turns/:turnId/interactions`                                                           |
| Answer or decide                               | `POST /sessions/:id/turns/:turnId/interactions/:interactionId` with `answers` or `decision`              |
| Inspect, update or clear a live goal           | `GET`, `PUT` or `DELETE /sessions/:id/turns/:turnId/goal`                                                |
| Read the last goal snapshot                    | `GET /sessions/:id/goal`                                                                                 |
| Inspect agent relationships and observed usage | `GET /sessions/:id/turns/:turnId/agents`                                                                 |
| Request interruption                           | `POST /sessions/:id/interrupt` with the ProboxAI turn ID                                                 |

Follow-up acceptance validates the submitted selection and saves it for the session in the same transaction. An effort alone applies to the session model. A model alone uses its catalog default effort. Omitting all selection fields reuses the saved settings. Identical retries return the existing receipt even if catalog eligibility has since changed. Changing the selection under the same request ID returns 409.

`POST /sessions`, `POST /sessions/creations` and `POST /sessions/:id/turns` accept independent `sandbox` and `permissionMode` settings. The sandbox defines the session’s filesystem boundary. The permission mode selects how Codex handles eligible approvals. Creation requests that provide only `permissionMode` use the legacy sandbox defaults. Follow-ups inherit each setting when its field is omitted. Keyed retries include both settings when supplied.

| Permission mode    | Codex behavior                                                           |
| ------------------ | ------------------------------------------------------------------------ |
| `ask-for-approval` | Routes eligible approval requests to the user.                           |
| `approve-for-me`   | Routes eligible approval requests to Codex’s automatic reviewer.         |
| `full-access`      | Uses approval policy `never` and operates within the configured sandbox. |

Plan Mode executes read-only. Read-only runs block writes with any Codex permission mode. A request for `danger-full-access` requires an independently isolated runner and otherwise returns 409. Session reads expose the chosen `permissionMode`, or null for legacy sandbox-only sessions.

`GET /sessions/:id` returns `modelChanges` in acceptance order. Each entry contains the acceptance event’s `id`, `sequence`, `createdAt`, the new `turnId`, and the previous and effective models (`providerId`, `model` and `displayName`). The journal retains each selection edit. Details combine edits between two accepted turns into one transition and omit effort-only changes. Earlier records without a saved display name use the retained model ID. A selection submitted with the follow-up also carries `acceptedTurnId` in its `session.model-selection` event.

Answer keys come from the live question. Use the displayed option number
prefixed with `#` or enter custom text. Answer every question in a blocking
request. Async questions arrive as session events. Reply with ordinary input,
which steers the current turn or starts a follow-up after it ends. Instructions
for a v2 sub-agent go through the parent session.

SSE and history include plan progress, proposed plans, goal state, native
interactions, and agent lifecycle and activity. The terminal usage event uses
each observed thread's latest cumulative usage minus its resumed baseline.
It records per-thread contributions and marks missing reports or an estimated\nresume baseline as incomplete.
An active run's agent view shows root and individual agent counters. The terminal
view includes the aggregate. Cached input and reasoning tokens are subsets of
the provider's input and output counters.

## Session attachments

`POST /sessions`, `POST /sessions/creations`, `POST /sessions/:id/turns` and
`POST /sessions/:id/turns/:turnId/steer` accept `multipart/form-data` alongside JSON.
Send the JSON request object in a single `input` field and repeat `files` for
each attachment. The authenticated browser gateway forwards the same format with
its normal origin and CSRF checks. A message can include up to 10 files and
512 MiB of file data in total. Use the same filenames and bytes when retrying an
accepted keyed request with attachments.

The backend saves accepted files under the selected session working directory
and passes relative file references to Codex. Eligible images are also passed as
native image inputs. Creation and follow-up turns include `attachmentNames` in
history when files were supplied. Telegram users can send a file or album with an
optional caption. Telegram downloads have a 20 MiB per-file limit.

## Session composer mentions

`GET /sessions/projects/:projectId/mentions` is available through REST and the
browser gateway. Send `trigger=@` for current project members and the owner, or
`trigger=$` for project files, Space documents, installed plugins, tasks and the
caller's readable AI threads. The caller needs session create or manage access
and the applicable project and category permissions. Results match `q`
case-insensitively. Use `path` to scope the file search and `limit` to bound each
category to 1–50 results. Truncation flags indicate where a narrower search may
return more useful suggestions.

## Session inspector

The project execution context and session detail expose `availableSandboxModes` and `availablePermissionModes`. The composer can set both on creation and edit either for a follow-up. It sends `expectedSandbox` on follow-ups so a concurrent sandbox change returns 409 before execution. Replaying the same accepted request returns its original receipt.

`GET /sessions/:id/inspector` reads the latest root checklist, persisted goal objective, latest turn mode and last captured Git summary in one authorized database snapshot. Git counts cover unstaged tracked changes under the session folder when the runner captured its final diff. Missing, failed, binary or incomplete captures produce a null summary. The response lists up to 100 files.

`GET /sessions/:id/turns/:turnId/agents` supplies turn-scoped agents. `GET /sessions/:id/turns/:turnId/background-terminals` returns up to 50 redacted command labels reported by the active root thread. An unavailable lease or unsupported runner returns 409. Both reads use the browser gateway and the assigned manager’s current session-read permission.

## Runtime boundary

Run under the dedicated service account. Keep Codex credentials and persisted
thread files private. The backend scopes thread access to the assigned manager,
selects the approved working directory and removes credential variables from
agent shell environments. Plan Mode uses the read-only sandbox and excludes
the writable Image Editor pilot.

Only set `PROBOXAI_ISOLATED_RUNNER=true` after verifying that the configured
launcher supplies an independent per-session filesystem and process boundary.
That boundary must still apply if Codex runs an approved command outside its
own sandbox. An unrestricted session sandbox on an isolated runner allows
native requests to go through manual or automatic approval. Bounded session
sandboxes deny escape approvals. Codex's own sandbox and the project
path allowlist do not provide tenant isolation for reads. Native requests use
the session interaction endpoints independently of ProboxAI AI approvals.

With backend 0.4.2 and the matching web client, the conversation shows
the MCP server, tool and redacted arguments with
**Approve once** and **Decline**. On the shared host, the runner requests MCP
approvals for the workspace-bound Image Editor attached to the current turn.
Isolated writable runners can also review other configured MCP tools.
The decision applies to one call and awaiting requests can be reopened by
refreshing the conversation.

Questions and approvals belong to the active connection. They expire after ten
minutes or when the turn ends, and they are not reconstructed after a backend
restart. Reconnecting to SSE during a run can replay events and refresh the
live interaction list. A restarted worker follows the existing unconfirmed-exit
recovery path and never automatically replays a started turn.

Codex goal token budgets are advisory. The backend separately bounds an
unattended run to two hours, requests native interruption and terminates an
unresponsive local process. The saved goal can resume with the next authorized
turn. Verify the deployed custom Codex binary against the real integration test
before switching traffic. To run the smoke test on a development host, set
`PROBOXAI_APP_SERVER_TEST_BIN` to the absolute CLI path and run
`pnpm exec jest --runInBand test/app-server-real.integration.spec.ts` with
loopback access. The test uses a local mock model endpoint.
