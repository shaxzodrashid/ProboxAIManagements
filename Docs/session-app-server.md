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
| Change the model or effort between runs        | `PUT /sessions/:id/next-turn-model` with the current expected selection                                  |
| Send additional instructions                   | `POST /sessions/:id/turns/:turnId/steer` with `prompt` and a UUID `requestId`                            |
| List pending questions and decisions           | `GET /sessions/:id/turns/:turnId/interactions`                                                           |
| Answer or decide                               | `POST /sessions/:id/turns/:turnId/interactions/:interactionId` with `answers` or `decision`              |
| Inspect, update or clear a live goal           | `GET`, `PUT` or `DELETE /sessions/:id/turns/:turnId/goal`                                                |
| Read the last goal snapshot                    | `GET /sessions/:id/goal`                                                                                 |
| Inspect agent relationships and observed usage | `GET /sessions/:id/turns/:turnId/agents`                                                                 |
| Request interruption                           | `POST /sessions/:id/interrupt` with the ProboxAI turn ID                                                 |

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

## Runtime boundary

Run under the dedicated service account. Keep Codex credentials and persisted
thread files private. The backend scopes thread access to the assigned manager,
selects the approved working directory and removes credential variables from
agent shell environments. Plan Mode uses the read-only sandbox and excludes
the writable Image Editor pilot.

Only set `PROBOXAI_ISOLATED_RUNNER=true` after verifying that the configured
launcher supplies an independent per-session filesystem and process boundary.
That boundary must still apply if Codex runs an approved command outside its
own sandbox. The flag enables one-time native command and file approvals on
workspace-write turns and permits configured full-access runs. The default
shared-host configuration denies escalation. Codex's own sandbox and the project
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
