# Codex App Server sessions

The backend runs `PROBOXAI_BIN app-server --listen stdio://` for the duration
of a leased run. It starts or resumes the saved Codex thread and closes the
connection at run completion. A later run resumes that thread using the same
service account and Codex home. Existing session IDs, turn receipts, archives
and SSE cursors are unchanged. `PROBOXAI_RUNNER_TRANSPORT` is obsolete.

## GPT-6.3 Astra

All Session providers use the same ProboxAI fork based on [Codex 0.179.0](https://github.com/openai/codex/releases/tag/rust-v0.179.0).
Install the static package on the Docker host. Set `PROBOX_DEPLOY_CODEX_BUNDLE`
to its absolute directory when deploying the API. The release keeps a
`.codex-runtime` link to this package. Later updates inherit the previous
selection and rollback restores the previous release. The host launcher must
honor `PROBOXAI_CODEX_BIN`. Project Session workers mount the same package
read-only. Plugin management and the isolated employee gateway keep their
existing launchers. Without a deployed bundle, development uses the configured
host CLI or the worker image. Astra rejects older versions before login.

To opt in to Persistent, select `providerId: "openai"`, `model: "gpt-6.3-astra"`
and `reasoningEffort: "persistent"` on creation or a follow-up. Like other
efforts, it stays selected until changed. The seeded default remains `medium`.
The usual [Session time limits](#session-time-limits) and approval policies still apply.
`mode: "goal"` uses the separate Codex goal API and accepts a text objective
with workspace references. Use a normal turn for native media.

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

`GET /sessions/model-catalog` returns each model's `inputModalities`.
Installation operators can change these through the existing managed model
POST or PATCH routes. For example, send `{"inputModalities":["text","image","audio"]}`
to `PATCH /admin/model-catalog/providers/openai/models/gpt-6.3-astra`. Include
the current record revision in `If-Match` for a conditional edit. Text is required.
Omitting the field on creation defaults to text and image. The backend captures
the policy when a turn is accepted and applies it to live steering as well.
Turning off a modality suppresses automatic native input. It does not revoke
workspace file access or remove earlier inputs from the Codex thread.

### Gemini and Claude

Apply `20261216120000_gemini_and_claude_input_policies` after the Astra
migration. Build the host and project plugin worker binaries from the
upgraded fork
on `codex/proboxai` before enabling Gemini media. A text-only turn can still run on
an older worker. ProboxAI checks `model/list` before forwarding media and
reports `CODEX_GEMINI_MEDIA_UNAVAILABLE` if the fork lacks the requested inputs.

The seven Gemini models in the seed catalog accept text, image, audio and
video. Gemma keeps text and image. A catalog administrator can select any
subset containing text. For example, to enable recordings while leaving
automatic image inclusion off, PATCH
`/admin/model-catalog/providers/deepmind/models/gemini-4-carbon` with
`{"inputModalities":["text","audio","video"]}`. Include a current `If-Match`
revision when editing shared settings. Upload the normal multipart files on
the first turn, follow-up or live steer. No client-supplied filesystem paths
or recording URLs are needed.

The administrator sees three fields. `inputModalities` is the saved policy,
`supportedInputModalities` lists implemented inputs, and
`effectiveInputModalities` is the intersection. The Session picker and CLI
catalog receive only the active list under `inputModalities`.
For `anthropic/claude-*`, an administrator may stage audio and video now.
The [Claude Messages API](https://platform.claude.com/docs/en/api/http/messages/create)
currently has no matching content blocks. Claude receives no recording bytes.
Enabling them later requires an adapter and a verified model capability update.

Gemini recognizes WAV, MP3, M4A, audio WebM, Ogg, FLAC, AAC, Opus and AIFF.
Video formats include MP4/M4V, MOV, MPEG, WebM, AVI, FLV, WMV and 3GPP.
Video includes any soundtrack. Disabling standalone audio does not mute videos.
The fork takes a snapshot of each eligible recording up to 50 MiB. The
originals stay in the workspace and recordings can persist in private Codex
history. Larger or unrecognized uploads stay as file references.

The fork sends native [audio](https://aistudio.google.com/docs/audio) and
[video](https://aistudio.google.com/docs/video-understanding) through Gemini
Interactions. At 20 MB of encoded request data it moves the largest recordings
to the [Google Files API](https://aistudio.google.com/docs/files) until the
request fits. Only the Google endpoint is eligible for this transfer. Google
retains uploaded files for up to 48 hours. File handles are reused within a
turn and a resumed turn can upload retained media again. If Google processing
fails, the request fails instead of claiming the model reviewed the recording.

To verify a candidate binary locally, set `PROBOXAI_GEMINI_TEST_BIN` to the
absolute path of the rebuilt fork. With FFmpeg and OpenSSL available, run
`pnpm exec jest --runInBand test/gemini-native.integration.spec.ts`.
The fixture uses a temporary profile, generated clips, dummy keys and local
HTTPS endpoints. It compares the media bytes before and after resuming the
thread, then checks a switch to Claude. The fork resumes the saved provider
and applies the new selection with `thread/settings/update` before sending
the next turn. Unsupported recordings are omitted from Claude's request.
This test does not check provider billing or account access.

### OpenAI

GPT-6.3 Astra accepts native audio. The backend checks the filename,
size and header for WAV, MP3, M4A, audio WebM and Ogg and passes eligible files as
`localAudio`. Unsupported files and those exceeding the 50 MiB inline data URL
limit stay as workspace references. [OpenAI audio limits](https://developers.openai.com/api/docs/guides/audio-understanding)
also apply. The provider can reject a recording over 20 minutes or a request
exceeding 64 MiB of decoded audio across the conversation.

For Astra, video files remain workspace references. The
OpenAI adapter does not send video inline. The [Responses API video tool](https://developers.openai.com/api/docs/guides/tools-video-understanding)
requires a separate video reference and tool execution flow.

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

## Session time limits

The backend stops an App Server run after two hours without reported progress.
Messages, command output, tool progress, plan changes and accepted user input
reset that timer. Polling, lease renewals, retries and token counts do not.
A silent render can still hit this limit. Goal token budgets remain advisory.

The absolute limit is 12 hours by default. Set `PROBOXAI_SESSION_MAX_MINUTES`
to a whole number from 1 to 1440 to change it for new runs. A value of 120
restores the previous fixed two-hour limit. Invalid nonempty values fall back
to 120. The Video broker's orphan guard allows five extra minutes for startup
and shutdown. Normal process exit still triggers prompt cleanup.

When either limit expires, the backend records a [timeout reason](session-ui-event-catalogue.md#failed-turns-in-view-details)
and requests a native interruption. After ten seconds it terminates an
unresponsive local process. The turn fails even if the runner acknowledges
the interruption. An explicit user stop remains separate. No work is replayed
automatically. Once the stop is confirmed, check saved outputs before resuming
the thread or goal with another authorized turn.

## CLI verification

Verify the deployed custom Codex binary against the real integration test
before switching traffic. To run the smoke test on a development host, set
`PROBOXAI_APP_SERVER_TEST_BIN` to the absolute CLI path and run
`pnpm exec jest --runInBand test/app-server-real.integration.spec.ts` with
loopback access. The test uses a local mock model endpoint.
