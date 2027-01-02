# Project agent

Each project agent belongs to one owner in one project. Settings → Agents controls its name, avatar, standing instructions, delegated actions, unattended operation and pause. One message field handles conversation, assignments, progress questions and corrections. A reply binds to a specific message, including older messages.

## One primary model

The owner selects one primary model and a pair of priorities in **Settings → Agents**. Quality and speed are the default. Quality and cost favor careful reuse of evidence. Speed and cost favor a short, reliable path. All three combinations are preferences. Provider charges continue to accrue without an agent spending cap. Permissions, review mode and pause controls are under **Permissions and advanced settings**.

Every new owner or scheduled event goes to that primary. It can answer directly, investigate, delegate independent work to any number of private sub-agents, ask a question or propose actions. Only the primary delivers the combined answer. The inbox keeps routine execution in the background and surfaces requests for input, actionable delays and results. The clock opens work history. **Agent options** contains search, memory and settings.

### Telegram conversations

1. In the verified private bot chat, open **Project agents** or send `/agent`. Select an agent to enable that project's conversation, files and actionable requests. This requires the owner's current project membership and agent permissions. A Telegram account link alone only enables standard account alerts.
2. Send a message, media with an optional caption or an album. Telegram uses the app's upload checks and limits of six files, 12 MiB each and 24 MiB combined. Photos, documents, audio, voice notes, videos and round video notes are supported. A direct voice or video note is a conversational turn. Forwarded recordings and captionless documents are treated as uploads. Google models can receive inline audio and video within the model input budget. Other models receive metadata and may ask for a transcript. The bot uses the last web message's timezone for this agent, defaulting to UTC.
3. Use Telegram's **Reply** on a question, choose an option, or use the displayed approval or decline button. For several Session questions, reply with one line per question in order. Use `/pending` to retrieve open requests for the selected agent. If the bot cannot safely display the proposal, review it in the app. Sending text or a file never approves an action.
4. Select another agent, an AI Session or a project to change where new messages go. A reply to an earlier delivery still goes to that original agent and topic. Enabled agents can send updates in the background. Use `/agentoff` for the current agent or **Turn off** in the list to revoke access. Earlier messages remain in Telegram. Work and ordinary alerts continue.

The primary model sees `delivery.available`, `delivery.origin` and `delivery.preferred`. It can choose `"channel":"app"` or `"channel":"telegram"` on answers, planned work and proactive updates. The app retains the conversation in both cases. Telegram input defaults to a Telegram reply. A choice on planned work also applies to generated files. A final Telegram answer includes verified files already produced for that assignment, without repeating successful uploads. Files over 49 MB stay in the app. Questions and approvals use the same verified binding and respect an app-only restriction. Ordinary alerts remain independent for owners who did not link a private agent channel.

The model never supplies the recipient. Worker transactions queue IDs and versions. API instances resolve current owner access, source visibility, file checksums and the verified chat before sending. The run captures the exact channel binding, including its opt-in. Relinking to the same account cannot authorize delivery of a previous run. An app-only request or mandate removes the external destination for the entire run, including ordinary alerts. Replies and revisions inherit the narrower audience. A schedule pins the original opt-in and applies it to every occurrence. An app-only alert stays in the web inbox with no Telegram deadline. Both senders recheck the mandate and current binding after waiting in a send queue. A file posted to the app can join a later Telegram result only when it belongs to this exact run and owner reply. Check the message’s `telegramStatus` separately from the work result. Outbound parts use Telegram message IDs to resume after explicit rate limits. A lost acknowledgment leaves the delivery marked `unknown` for investigation. The bot never automatically retries an uncertain send.

### Upgrade

1. Drain old consumers and stop new intake during cutover. For v0.26.0, apply migrations through `20270102020000_employee_issue_links`, run `pnpm prisma:generate` and build the API and workers from the same pinned GitHub revision on the target. Update the frontend after the API and before resuming intake so it supports two-way reactions, per-message delivery status and exact deletion review. Existing notes remain owner-controlled. The bot uses the existing API's `TELEGRAM_BOT_TOKEN` and `TELEGRAM_WEBHOOK_SECRET` with message and callback updates enabled.
2. Existing saved planning models become the primary. Existing execution receipts and historical counts stay intact. Unprocessed single-stage requests use the new protocol. Finish accepted legacy plans and managed media with compatible executors. A rollback requires draining or explicitly reconciling new work first.
3. The project allowlist and model-led call settings from the pilot no longer control behavior. A gateway must recognize `step: "turn"`, `step: "subagent"`, `step: "progress"` and `step: "issue"`. A queued legacy delivery lookup can still use `step: "resend"`. None of these labels grants authority.

### How a turn works

```mermaid
flowchart LR
  Event[Owner or schedule] --> Intake[Keyed intake and lease]
  Intake --> Context[Scope, quote, history, goals and evidence]
  Context --> Planner[Primary model]
  Planner -->|Accept substantive work| Acknowledge[Commit one acknowledgement]
  Acknowledge --> Planner
  Planner -->|Read| Check[Recheck access and source versions]
  Check -->|Scoped observation| Planner
  Planner -->|Actions and acceptance criteria| Work[Durable work and approval queue]
  Work -->|Answers, tool results and Session receipts| Context
  Planner -->|Answer and checked step keys| Commit[Revalidate and deliver]
  Work -->|Independent questions| Children[Read-only sub-agents]
  Children -->|Private findings and sources| Context
  Commit --> Inbox[Private inbox]
```

Send an ordinary message without `mode`. Explicit `chat` and `status` requests remain read-only. Slash-prefixed text passes through the same model turn. Progress, retry and failure state is available from runs and work items even when the model is unavailable. The server does not post a substitute reply when the provider fails. Questions and generated document captions come from the model. The UI can still submit explicit answers, approvals, cancellations and schedule changes.

The primary reads active and recently completed goals, selected messages, authorized memories and evidence. An explicit reply pins the quoted message. A revoked quote produces a read-only turn with the missing context indicated. Retrieved text is untrusted. The model can request additional reads of the goal, schedules, memory, project sources, prior uploads, visible Session history and exact Project Files revisions. Project and Session discovery require delegated search and current native grants. Managed history retains its additional workspace and file checks.

With analysis delegated, a `subagent` step runs the same model with its own instruction, evidence and isolated read loop. It can inspect authorized sources. It cannot approve work, write memory, launch effects, post a chat reply or recursively spawn agents. The primary may start additional batches as findings arrive. Each result has a work key, source versions and digest. Jobs survive worker restarts. Process concurrency controls simultaneous execution, while remaining jobs stay queued.

A work batch records its acceptance criteria and a dependent verification step. Independent branches can run in parallel. The worker accepts a final answer after it validates the completed dependency keys, artifact receipts, decisions and source versions. The model is responsible for judging the content against the brief. A Session exit alone cannot prove that a test passed or a research claim is true. An unresolved obstacle stays blocked. Approved schedules run as fresh events. Quiet watches skip unchanged checks, and changed reports go back through the model.

Each verified Image Editor export appears as its own image reply when the server saves it to Project Files. The reply links to the exact saved revision and remains subject to the original source and access checks. Independent posters arrive even if another Session stalls or the final answer fails. The primary sees `outputAttached` and still checks the result against the brief.

To attach an additional Project File to its answer, the primary must inspect the exact revision in the same turn. The server verifies the bytes and current access, then commits the message and native attachment links atomically. Download and inbox reads recheck visibility. The existing size and format limits apply. Managed specialists can receive selected owner-linked revisions or inspected revisions with review. Generated private text documents and managed media continue to use their existing writers. General-purpose overwrite and delete rights are unchanged.

On writable turns, the primary decides what to keep in [personal memory](#personal-memory). A note can accompany a plan, a reaction, an answer or a progress review, including a silent review. It commits with the verified work and leaves the original conversation intact. Read-only chat, status checks, unavailable quotes and private sub-agents cannot add notes.

### Checking progress

Ask where a task stands in the usual chat. Name it or reply to its message when several assignments are open. The primary can use `goal.list` to locate older work and `goal.inspect` to check the current assignment, including additional pages. It sees verified findings, live leases, pending decisions, retry times, prerequisites and Session state. An expired worker lease does not prove activity. If a checkpoint changes while a reply is being written, the model gets fresh observations before answering. The original assignment keeps running in its own execution slot.

A verified file can already be visible before the final review ends. The primary can distinguish a posted attachment in `filesInChat` from a completed goal. The worker checks evidence and status again at commit and refreshes outdated observations before publishing a progress answer.

If a correction fails, you can ask what happened in the same chat. The agent can see the failure reason for a recent blocked request and check the original job separately. For active delegated Sessions, `session.search` and an unfocused `session.inspect` return status without the live transcript. New log entries leave that observation intact. Use `timeline: true`, a turn ID or an event ID with `session.inspect` to read versioned history.

The manager releases its execution slot after handing off work. PostgreSQL stores worker assignments, dependencies and results. A running Session holds its own lease. A terminal Session or completed subagent releases eligible dependent work. The manager resumes for verification once all the required evidence is ready. A focused Session follow-up verifies the selected delivery even when another branch remains blocked.

For a milestone within one assignment, give the owner’s intended date, time and timezone. A one-time `wait` step stores an absolute `target.until` and exposes `wakeAt` in the inbox. It consumes no model calls or worker slot until both the deadline and prerequisites are satisfied. The manager can plan another stage after release. This supports gaps of days or months across restarts. Keep a work consumer and the database available for timely delivery. Overdue work is picked up when a consumer returns. Pausing holds work and cancellation stops the remaining steps. Individual Sessions retain their execution and idle limits. Use scheduled briefs for distinct future or recurring assignments.

The work process normally checks active assignments after two hours. With [Decisions](employee-decisions.md), a source-free subagent finding can also trigger an earlier check while another worker runs. The primary decides whether new evidence warrants a short, private report and can choose a new review interval of 30 minutes to 24 hours. The default interval is one hour. It can stay silent. A timer alone never posts a message. When a review reaches the primary, it uses the owner's brief, relevant memories, authorized checkpoints and earlier reports. No review can approve, cancel, restart or finish an assignment.

The database claims each opportunity once across worker replicas. Reports are skipped for paused, cancelled, superseded or completed work, unavailable evidence, stale reviews, recent conversation and duplicate findings. An on-demand reply defers the ordinary timer by an hour. A newly completed worker can bring a check forward, subject to the recent conversation guard. A failed optional review never stops execution. A sent report uses message kind `progress` and the same evidence visibility checks as other replies. The chat shows it separately from the final delivery. A dated observation of a linked Session stage stays visible after further log entries only while the owner retains access to the same assignment. Quotes from Session history still require the original sequence and version.

### Resending an earlier file

With **Search project sources** enabled, an owner can ask “Please resend the report you sent on Monday” in a new conversation with the same project agent. This works with the [decision providers](employee-decisions.md) enabled or disabled. No reply link or original work ID is required.

`delivery.search` looks across the agent's earlier successful deliveries, beyond the recent inbox and active work list. It supports a filename, subject, file extension, original delivery message ID or calendar day in the owner's timezone. The server resolves today, yesterday and weekdays against the time the owner sent the request. For example, `{"tool":"delivery.search","day":"monday"}` on Friday finds the most recent Monday. An ISO date selects a particular day further back. The agent can read available redacted text with `delivery.read`. It should ask for a name or date if multiple reports fit. A later delivery uses only labels returned in that turn, after rechecking the original receipt and sources.

The new private reply points to the exact attachment or saved Project Files revision. This includes a PDF delivered from Project Files, generated private documents and managed image or video exports with receipts. A newer revision with the same name cannot replace the requested one. Resending consumes no additional file quota and starts no generation job. Removal, source changes or loss of access can make a delivery unavailable. This lookup excludes other agents, other projects, unsubmitted drafts, arbitrary workspace paths and original owner uploads. It adds no permission to share outside the private chat.

### Creating a private PDF

Delegated analysis can also write a private PDF report when local export is configured. To enable this on each worker, install the pinned renderer in a private environment and set the absolute path to its interpreter in the worker service.

```sh
python3 -m venv .venv-employee-pdf
.venv-employee-pdf/bin/python -m pip install -r deploy/employee-pdf/requirements.txt
export PROBOXAI_EMPLOYEE_PDF_PYTHON="$PWD/.venv-employee-pdf/bin/python"
```

Ship `deploy/employee-pdf/renderer.py` alongside the worker. The renderer uses DejaVu Sans regular and bold on Linux when available, with the Liberation Sans files shipped in `pdfjs-dist` as a fallback. Install DejaVu for broader coverage. Unsupported characters fail validation. The writer supplies text with a title, headings and optional bullet points. The local process escapes markup, takes no model-supplied paths, and has 15 seconds to return at most 80 pages and 12 MiB. Generated reports use the usual private storage quota, source checks and authenticated downloads.

Existing PDF retrieval and resend work with export disabled. To test both creation and reuse with a disposable database, run `EMPLOYEE_TEST_PDF_PYTHON="$PROBOXAI_EMPLOYEE_PDF_PYTHON" pnpm test:employee`. The replay disables export before requesting the original file and compares the bytes of both downloads.

### Two-way emoji reactions

**Human to AI.** In the private project inbox, use the emoji button on a readable Pro message. Choose one reaction, switch it, or clear it. Only the current owner can change this feedback. It adds no turn, model call, notification or approval. Existing reactions remain visible in a read-only project. The owner’s feedback can accompany a later authorized model read of that message.

A readable Pro message carries `reactionRevision` (initially 0) and an optional `ownerReaction`. Send `{"reaction":"👍","expectedRevision":0}` to `PUT /messages/:id/reaction`. Use `null` to clear. A successful response contains `messageId`, `ownerReaction` (nullable) and the current `reactionRevision`. A retry of the current state returns that state without a new revision. A conflicting revision returns 409. After an uncertain response read the message again before offering a retry.

**AI to human.** The agent can acknowledge the latest owner message with a single Unicode emoji. For example, “Can you react to this message with 👍” asks for a 👍 on that message. The model chooses an appropriate emoji when the owner leaves the choice open. A request to type an emoji as text still produces a message.

The primary can return `{"reaction":"🎉"}`. The server uses the group chat emoji validator, which supports flags, skin tones and joined sequences. The original message ID, text and position stay the same. The inbox receives the optional `reaction` field in both snapshots and updates. A standalone reaction ends the chat turn without a new message or notification.

The agent can include a reaction with a batch of work. The worker commits that reaction with the new steps. Approval and completion checks still apply. Scheduled events, explicit status requests, unavailable quotes and verification steps cannot use a reaction as a reply. Once the agent acknowledges an assignment, an emoji alone cannot complete it, even when a replacement worker resumes the turn. The worker asks once for the missing answer or action. A repeated standalone emoji leaves the request blocked with retry available.

### Conversation reliability

Follow the [conversation method guide](proactive-agent-conversation.md). When `canAcknowledge` is true, the primary can send a standalone `acknowledge` response. The worker commits it once under the run's acknowledgement key, queues the selected Telegram delivery if applicable, and continues the same turn. The primary may explicitly choose a quiet lookup, a clarification or an owner instruction to stay silent. A reaction does not authorize work.

Conversation text stays intact. Quote a reply to get corrected wording in a new message. For a change to a report, quote the original brief, the latest owner revision or the delivered file. The primary can revise the exact assignment, preserve the filename and attach a new version. If a delivery races the change, the worker can inspect that same document once more. A different version or an incompatible target requires a new decision.

An unresolved quoted instruction holds affected work during review. The worker keeps the proposal and waits for that turn to resolve, including when the provider is down. The original step exposes `OWNER_REPLY_PENDING`. Retry or cancel the follow-up from its own controls. Explicit read-only status requests leave the review running.

For eligible failures, the worker records the issue and independently asks the primary for a private explanation using operational facts. A confirmed recovery gets a separate update. For a blocked report change, the primary can identify the exact failed request through `goal.recoveryOf`. Quoting the original request or the delivered file can identify a single matching failure. If several changes failed, quote the specific correction. Only a verified replacement can supersede that failure. The old request links to the readable corrected file through `recoveryMessageId`. Deleting that file removes the shortcut. A missing explanation leaves localized status and controls available. See the [priority checklist](proactive-agent-priorities.md) for the remaining release gates.

### Synthetic checks

Run `pnpm test:employee` with local PostgreSQL tools. Set `EMPLOYEE_REPLAY_REPORT=1` for the 36-case replay summary. It compares two scripted providers using the HTTP intake, workers and inbox, including a missing research receipt, a foreign project, native delivery and a provider failure. Local latency, request bytes and exact fixture matches describe the harness. Live model quality, token costs and production latency require separate evaluation. Set `EMPLOYEE_BROWSER_CHECKOUT` to the built frontend checkout to include Chrome. Run `pnpm test:employee --reliability` for the focused provider, browser, database and worker regressions. Run `pnpm test:employee --soak` to keep the background route failing for two minutes while 480 conversation requests and 144 jobs use real workers. After `pnpm build`, use `pnpm test:employee --upgrade` for a disposable migration rehearsal. See the [verification record](proactive-agent-reliability-checks.md#reproduce-locally).

### Live stress tests

Use an authorized OpenAI model and the local server key. These tests incur real provider charges. They use a disposable PostgreSQL database, fictional project data, a private rule, the HTTP API and the actual workers. The owner does not prescribe a tool, delegation count or answer. Each test validates the results against known operating constraints and checks for unexpected writes.

```sh
pnpm test:employee --live-primary openai:gpt-6.3-astra
EMPLOYEE_LIVE_SCENARIO=tandem pnpm test:employee --live-primary openai:gpt-6.3-astra
EMPLOYEE_LIVE_SCENARIO=progress pnpm test:employee --live-primary openai:gpt-6.3-astra
EMPLOYEE_LIVE_SCENARIO=inflight pnpm test:employee --live-primary openai:gpt-6.3-astra
EMPLOYEE_LIVE_SCENARIO=milestone pnpm test:employee --live-primary openai:gpt-6.3-astra
```

The first scenario considers three openings with a stock hold and a changed van. The second tests conflicting records for five markets, a capacity change and missing sign-off. The third stages two concurrent assignments, elapsed work time, a capacity loss and a new access audit. It observes two live review decisions and sends a plain chat question without a run ID. It checks that the primary selects the relevant assignment, inspects the new facts and leaves both jobs running. Only the clock and work records are staged. The fourth scenario repeats the five-market review, asks for progress during an actual provider request and checks the original delivery. It uses the real clock and work records. If the model completes without an overlapping work request, the scenario reports missing coverage. Set `EMPLOYEE_LIVE_REPORT` to a new file path for the fictional inputs, delivered answers, private findings and request metadata. Only this explicit live command and the prior `--live-model-led` smoke check may read a local OpenAI key from `.env`. Live responses use `store: false`. Ordinary tests exclude provider credentials and reject external fetches.

The database owns the intake and work queues. Model calls and browser reads run outside transactions. Before saving an outcome the worker checks its lease generation, current mandate, source versions and project access again. A late response cannot overwrite a newer revision.

## API contract

All routes use the normal authenticated API under `projects/:projectId/employee` and its browser gateway. Current project membership, an open account, `projects.read` and the explicitly assigned `employees.manage-own` permission are required. The sponsor is resolved from the authenticated identity. The browser cannot choose the agent actor, target owner, tool endpoint or model credentials.

| Method and path               | Operation                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| GET /                         | Read current settings, recent messages, work and pending decisions                                           |
| GET /avatar/:digest           | Read the current sponsor's normalized PNG with fresh project and agent access checks                         |
| PUT /                         | Create with expectedRevision 0 or update the current mandate by revision                                     |
| POST /messages                | Send a keyed brief, explicit reply, revision, read-only chat question or live progress request               |
| GET /receipts/:requestId      | Look up the original owner-scoped acceptance after an uncertain send without repeating the write             |
| GET /messages/:id             | Read the anchored conversation around an authorized message                                                  |
| PUT /messages/:id/reaction    | Set or remove the owner's reaction on a readable Pro message at the expected reaction revision               |
| GET /runs                     | Browse this owner's work requests and board checks in pages of 20                                            |
| GET /attachments/:id          | Download the exact private upload or generated file after a fresh access check                               |
| DELETE /attachments/:id       | Remove a private file or detach a library revision from this message                                         |
| GET /search                   | Search native sources by q, optional type, sessionId, limit (1–20), since and until                          |
| GET /memories                 | List private notes, optionally with q and after, in pages of 50                                              |
| PUT /memories/:id             | Save a private note using a client UUIDv4 and expectedRevision (0 for creation)                              |
| DELETE /memories/:id          | Forget the note at the exact expectedRevision supplied as a query parameter                                  |
| POST /work/:id/decisions      | Answer, deny or approve the exact displayed action at its current fence and brief revision                   |
| POST /interactions/:id/answer | Send per-question answers or a one-time accept/decline decision with both request version and brief revision |
| POST /runs/:id/control        | Cancel pending work or retry a reconciled blocked step                                                       |
| POST /schedules               | Schedule one run, a fixed interval, or a local time on selected weekdays                                     |
| DELETE /schedules/:id         | Disable future occurrences                                                                                   |

The settings API keeps `plannerModel` as the wire name of the primary. With `runtime.subAgents`, send `priorities` as two distinct strings chosen from `quality`, `speed` and `cost`. Omitting the pair preserves the existing setting. The API canonicalizes order and rejects duplicates. Legacy clients may still include `workerModel`, `maxCalls` and `dailyCalls`. They cannot set a second writer or a quota.

Message and schedule keys are UUIDv4. Reusing a key with different input returns 409. A reply alone grants no action. Approved public task content and the exact destination are bound to the review. Private draft creation uses the sponsor's existing draft forest. The work receipt records the agent, sponsor, action, resource identity, revision and content digest.

### Recovering a message

Use the browser gateway's CSRF-protected `POST projects/:projectId/employee/draft-key` with an empty object. The gateway authenticates the login, checks current access and derives a project and employee key from the encrypted login bundle. Never log or persist the response. The client imports a non-extractable AES-GCM key and stores only authenticated ciphertext and opaque indexing metadata in IndexedDB. Signing out, a replacement agent or another login invalidates access. Drafts and staged files expire after 24 hours.

The inbox and Session follow-up save the current target, text, files and UUID before a send. An edit during upload keeps a separate record. A receipt lookup cannot submit work. A confirmed acceptance clears only its own copy. A missing receipt leaves the same request available to retry. A stale revision needs a fresh choice. If private browser storage fails, keep the composer usable and show the loss of crash recovery. A temporary gateway failure retries the key request with backoff.

## Live inbox updates

For both the inbox and an anchored message, request `view=conversation` or `view=settings`. Omit the view for the combined snapshot. Keep the returned `cursor` with its owner, project, view and anchor. The existing `sinceVersion` check remains available.

For an initial `view=conversation` read, the API can reuse the recent messages, reply links, queue order and open count from [private Redis](redis-and-task-views.md). Each read checks membership and permissions in PostgreSQL first. The cache key includes the workspace, owner, project, agent and authorized conversation cursor, so a new revision takes effect immediately. Entries expire after 30 seconds. The API reads work results, evidence, attachment access and deadlines live. Anchored messages, deltas and timed refreshes bypass the cache. If Redis is disabled or unavailable, PostgreSQL serves the request.

Use the [browser ticket and socket protocol](../README.md#always-on-agent-inbox-updates) to learn when to read again. Pass the last applied cursor as `after`. Apply a delta only when its `base` matches that cursor. Replace the snapshot on a full response, a missing local row in the new order or a change of scope. Recheck a timed run at `refreshAt` relative to `serverTime` by passing its ID in `refreshRuns`. See the [app2 upgrade procedure](release-0.9.0-rollout.md) for the migration and reverse proxy.

On leaving the conversation, the browser keeps one unanchored snapshot in memory for up to 30 seconds. Returning to the same project sends its cursor and waits for an authorized response before displaying messages. A login or identity change clears that snapshot. Session, input revision and interaction checks for the current conversation run in batches within the same database transaction.

A socket pulse also checks the durable revision, current grants and memory expiry every 30 seconds. An access epoch change discards the projection and aborts outstanding reads. A subsequent lagging response cannot reintroduce the old view. The primary uses `message.history` to page through up to 12 authorized message summaries at a time and `message.read` to read exact text. A private read set protects against changed reactions or edited evidence across generation and commit.

## Inbox thumbnails and original files

The inbox requests WebP images or video posters for galleries near the viewport. Each preview has a maximum edge of 512 pixels. Opening the viewer, playing a video or choosing **Download** uses the original file. A missing preview leaves the original available to authorized users.

| Source         | Preview GET under `/projects/:projectId` | Original GET under `/projects/:projectId` |
| -------------- | ---------------------------------------- | ----------------------------------------- |
| Private upload | `/employee/attachments/:id/thumbnail`    | `/employee/attachments/:id`               |
| Project File   | `/library/revisions/:id/thumbnail`       | `/library/revisions/:id/download`         |

Deploy the API before the frontend. Video posters require FFmpeg with the `libwebp` encoder on the API host. Set `PROBOXAI_THUMBNAIL_FFMPEG` if the service cannot find `ffmpeg` on its path. With Redis configured, the API caches generated thumbnails for one hour, scoped by workspace, viewer, project, source and file digest. It checks access on each request. A cold request can read the original from storage to generate a preview. The browser receives only the WebP bytes for that request.

### Local inbox measurements

The local HTTP fixture used PostgreSQL, Redis, a test identity, 60 messages and ten visible completed sessions. Each session had a task, library job, checkpoint and one input revision. The table shows 31 alternating reads per variant after five warm-ups. These measurements exclude the browser, production networking and separate media requests.

| Conversation read             |   Median |      p95 | SQL statements | Response bytes |
| ----------------------------- | -------: | -------: | -------------: | -------------: |
| Previous implementation       | 52.61 ms | 65.63 ms |            242 |         69,316 |
| Batched reads, Redis disabled |  9.70 ms | 12.89 ms |             29 |         69,316 |
| Batched reads, warm Redis     |  7.97 ms | 11.10 ms |             24 |         69,316 |
| Unchanged cursor              |  1.87 ms |  3.32 ms |              7 |            159 |

All full responses matched. Trashing one input changed the cursor and removed the affected result, source and link on both the first and second read. For troubleshooting, run `pnpm test:employee` with local PostgreSQL tools. Use a disposable Redis database with `TEST_REDIS_URL=redis://127.0.0.1:56381/6` and set `PROBOXAI_THUMBNAIL_FFMPEG` to a local FFmpeg executable for `pnpm exec jest --runInBand test/employee-inbox-cache.spec.ts test/media-thumbnail.http.spec.ts`.

## File attachments

Send the usual JSON to `POST /messages`. To upload files, send multipart form data to the same route with one `input` field containing the JSON and a repeated `files` part. To reuse existing Project Files, include `inputRevisionIds` in the JSON. These are immutable revision IDs. The server checks file access and the content digest. It keeps the original in the library and links a bounded extract or preview to the message.

```sh
curl --fail-with-body "$API/projects/$PROJECT_ID/employee/messages" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  --form-string "input={\"requestId\":\"$REQUEST_ID\",\"text\":\"Compare both reports. Attach a CSV of the differences.\"}" \
  -F "files=@previous.csv" -F "files=@current.csv"
```

Use a fresh UUIDv4 for each intent. Retry with the same ID, text, file order, names and bytes. A standalone file without text requests a read-only explanation. A file-only reply to a pending question supplies its answer. A reply to a previous file or result carries its source references forward.

- `runtime.attachments` reports the limits. Uploads and library revisions together may total 6 files, 12 MiB per file, 24 MiB per message. The private quota counts up to 512 MiB of attached sizes per agent, including generated files and linked revisions.
- `messages[].attachments` supplies the original name, size, MIME type, SHA-256, truncation indicator and authenticated `href` relative to the API root. Follow the returned link for downloads. For an uploaded or explicitly attached file, delete the **attachment ID** at the `/employee` route to detach it. Automatic export replies are read-only views of saved Project Files revisions. The library revision remains intact.
- UTF-8 text, source code, Markdown, CSV, TSV, JSON, PDF, DOCX, XLSX and PPTX are readable. The offline Office reader extracts body text, worksheet cells and cached values, and numbered slides. It does not execute macros or recompute formulas. A separate process reads at most 80 PDF pages. Text extraction stops at 240,000 characters. Large extracts use matching passages, with additional reads by offset during planning.
- For well-formed CSV and TSV, chat receives row counts and exact decimal summaries for up to ten numeric columns among the first 32. A work request can group by a header and calculate counts, missing values, sums and extrema for up to 50 groups. Truncated extracts, inconsistent row widths, duplicate headers and non-decimal values cannot establish exact totals. Use plain decimal numbers with up to nine fractional digits.
- PNG, JPEG, WebP and GIF inputs use a metadata-free JPEG preview, up to 1600 px on either side. Only the first frame is used. Uploaded PDFs missing a text layer can use native PDF input on the selected OpenAI, Anthropic or Google model. Availability depends on the model. The chat-completions gateway and linked library PDFs use extracted text. Do not include secrets. Files can be sent to the configured model provider.
- Uploaded MP3, WAV, OGG, FLAC, MP4, MOV and WebM files can be sent as inline media to the selected Google model. Other routes receive metadata and can use approved specialist inputs. A rejected binary request gets one text-only attempt on the same provider with unavailable inputs marked. A refusal is final.
- Delegated analysis can return private Markdown, TXT, JSON, CSV, TSV and [optional PDF](#creating-a-private-pdf) downloads. Revisions create new downloads. Shared tasks and specialist assignments based on attachments need sponsor review, including in unattended mode. The review names any selected private files. The specialist receives just those approved originals as read-only inputs. Library inputs still use `inputRevisionIds`.
- Removing a source invalidates dependent reads, approvals and late results. This cannot recall bytes already sent to a provider, downloaded or staged in an approved workspace, or undo a completed action. The managed workspace keeps its existing expiry policy.

## Answering questions

When a message has a `workId`, match it to the current `runs[].work[].id`. Several questions may share the same `runId` and `replyToId`. Use the current step and its enclosing run for the decision, since a revision can carry an unchanged step forward. Unlinked messages and unavailable sources have no usable `workId`. If the step is outside the live window, reload the anchored conversation before showing controls. Answering preserves the question text and records the answer separately.

An answer sent through `POST /work/:id/decisions` has role `decision`. Its `replyToId` still points to the original brief. When the same response includes the readable answered step, the answer carries its `workId` so the conversation can quote that exact question. Otherwise use the original reply target. A direct chat reply already identifies the quoted message with `replyToId`.

Each pending question has its own work ID, revision and fence. A client can display `work.question.options` as buttons and keep a free-text input available. The first option is a suggestion. Nothing is submitted automatically. Send `{"decision":"answer","expectedRevision":1,"expectedFence":1,"option":2}` using the displayed values at `POST /work/:id/decisions`. The option index starts at one. For custom text, replace `option` with `answer`.

Reply directly with text, an option number or a file. The primary evaluates the reply against the pending question. Questions never approve an action. Independent work can continue while a question waits.

## Scheduled work

Ask the agent to run a task at a future time. The agent presents a single proposal with the exact brief, first occurrence and rule. Only the sponsor can approve this proposal through the existing decision route. A scheduled occurrence or file cannot schedule more work. For direct API creation send a keyed request to `POST /schedules`.

```json
{
  "requestId": "7b24769d-bdf0-4c59-a2b8-1b0714587d04",
  "brief": "Check open launch tasks and summarize blockers.",
  "timezone": "Asia/Tashkent",
  "weekdays": [1, 2, 3, 4, 5],
  "localTime": "09:00",
  "remaining": 10
}
```

ISO weekdays run from Monday (1) through Sunday (7). Local-clock rules skip a nonexistent minute and use only the first instance of a repeated minute. For a single run or fixed interval, replace both calendar fields with an absolute `nextAt` and optional `intervalMinutes`. Use `until` for an inclusive absolute cutoff and `remaining` to limit actual starts. Missed occurrences coalesce. An unresolved run prevents overlapping copies of that schedule.

Ask what is scheduled to see upcoming work. The primary can page through current schedules. The authorized snapshot lists active schedules with `lastRunId` and `lastAt`. Disabling a schedule stops future starts. Use run control separately to cancel work already admitted.

### Task checks and quiet watches

With project search delegated, ask “Which of my tasks are overdue?” for a live list. The primary can request a `task_check` step and write a report from the current scoped board evidence. The model can propose a recurring watch in conversation. The owner must review its exact filter and timing before it starts, including when automatic review is enabled.

In **Settings → Agents → Scheduled briefs**, choose a read-only task check to schedule it directly. For example, this body for `POST /schedules` checks the owner's overdue tasks on weekday mornings.

```json
{
  "requestId": "7b24769d-bdf0-4c59-a2b8-1b0714587d05",
  "brief": "My overdue tasks",
  "watch": "my_overdue",
  "language": "en",
  "timezone": "Asia/Tashkent",
  "weekdays": [1, 2, 3, 4, 5],
  "localTime": "09:00"
}
```

- Choose `open`, `today` or `overdue` for this project, or `my_open`, `my_today` or `my_overdue` for the owner's assignments. The server derives the displayed label from the filter. It never executes the supplied `brief` for a watch. The supported report languages are `en`, `uz` and `ru`. Omitting `watch` preserves ordinary scheduled work.
- Checks cover original tasks on this board. They exclude deleted, archived and explicitly completed tasks. They never infer completion from a workflow column or execution status. A timed deadline uses its pinned instant. A date-only task becomes overdue after its calendar day in the selected timezone.
- The first successful check triggers a report, including a zero count. Subsequent reports require a change to the matching set, a title, a deadline or the owner's assignment, including the last match disappearing. Every match contributes to the comparison. Reports link up to ten examples and omit descriptions. Checks run at the selected times and cannot reconstruct changes that were reversed between checks.
- An unchanged check advances the schedule without a model call, message or run. It counts against `remaining`. The settings view shows `checkedAt`, `matchCount`, consecutive `quietChecks` and the last report link. `lastAt` identifies the scheduled time and `lastStartedAt` records when the worker actually began. Removing project search disables existing watches. Restoring it leaves them disabled.
- For the first check and later changes, the primary writes the report from the board snapshot. A completed check alone does not confirm delivery.
- A failed start preserves the pending occurrence and the last successful comparison. The schedule exposes `failedAt`, `failureCount` and `retryAt`. Delays grow from 30 seconds to 15 minutes. A successful start clears these fields. `previousOpen` means the prior occurrence needs to finish or be resolved before the next can start.

## Background run history

Open **Background work** in the inbox or **View run details** on a reply. **Work and evidence** shows recent work, its origin, the current step, prerequisites, decisions and links to saved outputs. The live window holds up to 40 unresolved work runs. When it fills, the oldest pending decisions have priority. The `openWorkCount` includes unresolved work beyond this window. A pending decision belongs to one revision and one version of an action. If it changes during review, open the latest request. Session authorization, dispatch and acknowledgement are separate events.

**Browse all runs** reads `GET /runs` with `scope=all`, `open` or `scheduled`. Supply `scheduleId` to limit results to that schedule, including its earlier reports. The index includes assignments, revisions and direct task checks. It omits ordinary chat and unchanged checks. Pages use the original message order, newest first. Pass the returned `nextBefore` as `before` until it is null. Open the selected `messageId` with `GET /messages/:id?view=conversation` and find the matching run ID in `runs`. This rechecks access and evidence even for work outside the live window.

The run records `createdAt`, `updatedAt`, `policyRevision`, `origin` and for scheduled work the nominal `scheduledFor`, timezone and schedule ID. Its `activity` returns the latest 32 milestones in order, with `activityTruncated` when earlier entries exist. The log stores structured transitions and known reason codes. It excludes prompts, private reasoning, approval payloads and arbitrary output. Inaccessible step details are hidden. No historical milestones are inferred for work that predates the migration.

Call counts track dispatches, retries and reviews in each revision. Step token figures come from individual model responses. Provider billing requires separate provider records. A scheduled retry records an intention to retry. Look for later attempts, delivered outputs or Session acknowledgement to confirm the outcome.

## Chat and execution

Send a keyed brief and keep its receipt. The API saves the owner message and a durable job, then returns without waiting for inference. Use `replyToId` for a particular quote. Use `mode: "work"` for an explicit assignment, or `mode: "chat"` and `mode: "status"` for read-only questions. A revision with `expectedRevision` keeps unaffected work and invalidates changed dependents.

The primary can use `message.search`, `message.read`, `goal.list`, `goal.inspect`, `memory.search`, `schedule.list`, `work.list` and `work.read`. With project search, it can page through `project.search` and read a full task, article or private draft through `project.read`. Exact Session, file, delivery and upload tools depend on current grants and the kind of work. Use the returned `nextOffset` for a subsequent page.

Older observations and lengthy dependency results are compacted as the prompt grows. The request and quoted message stay in scope. The primary can retrieve omitted findings and exact keys from durable records. If a provider rejects the context, a retry must send a smaller prompt. Repeating an identical read and unchanged result first signals repetition, then stops that loop with `MODEL_NO_PROGRESS`. A different query, page or changed record can continue. An unavailable model produces status and retry information without an invented chat response.

The optional [decision service](employee-decisions.md) can suggest which open question an owner answered. The primary still selects the change. The worker rechecks the question, access and versions. A comparison for automatic review is advisory and has no authority to release work.

### Approvals

In **Settings → Agents**, delegate Tasks or AI Sessions and choose how to review Tasks and Session outputs. New bounded Sessions launch automatically once delegated. A proposal involving a private upload, unrestricted execution, explicit rejection or changed authority still requires separate handling. Expand the source disclosure on a question or approval for four more sources at a time.

| Selection      | Settings           | Result                                                                                                                                                                |
| -------------- | ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ask me         | Both flags false   | The sponsor reviews proposed tasks and managed output checkpoints.                                                                                                    |
| Approve for me | `autoReview: true` | A separate call to the planning model examines the exact proposal. Low-risk work within scope can proceed. Ambiguous cases and unavailable reviews go to the sponsor. |
| Run unattended | `autonomous: true` | Previously delegated operations run within their existing permission and destination rules.                                                                           |

The flags are mutually exclusive. For a switch, send both booleans. Under automatic review the server supplies the standing mandate, authenticated brief revisions, owner answers, intended audience and exact task body, Session assignment or verified completion details. For an owner follow-up the reviewer also receives up to eight redacted excerpts from the earlier conversation, prioritizing the quoted exchange. This context helps interpret references. Only authenticated requests, answers and the mandate grant authority. The reviewer has no tools. The server rechecks the lease, grants, approved tooling, evidence and destination after the model returns. It records the phase, brief and policy versions, model, risk, reason, outcome and hashes. **Work and evidence** shows the decision history. A consequential, ambiguous or unavailable review cannot approve a write. A combined image review with unclear export scope cannot authorize saving a file. The bounded launch may still proceed. Separate video spend controls still apply. Product permissions, unavailable tools, sandbox denials and human design reviews remain separate.

**Approve for me** reviews up to eight matching Image Editor assignments together. The reviewer sees each title and instruction, the shared task audience and the scope of delivery. Each Session must use a fresh task and isolated folder, matching settings and prerequisites, and no private uploads or pinned files. Approval covers one verified PNG per listed Session in its assigned folder. The server validates the actual Session, folder, policy, source versions and output before saving. A changed assignment, an edit to an existing file, or publishing outside the project falls outside that approval.

When a group needs clarification, expand **Review Image Editor assignments** to see every item. **Start all listed Sessions and save PNGs** approves only the displayed set. Starting one Session separately retains its usual checkpoint review. The API exposes `imageReviewId` on eligible pending work. Send `decision: "approve"` with the usual revision and fence and an optional `imageBatch` of `{id, expectedFence}` entries including the current work. All selected items must be current and belong to the same run and review. A stale item rejects the entire selection.

This approach takes the separation between an acting agent and its reviewer from [Codex's approval configuration](https://github.com/openai/codex/blob/main/codex-rs/core/config.schema.json) and [OpenAI's automatic review guide](https://developers.openai.com/api/docs/guides/agents-api/sessions/approvals). ProboxAI uses its own provider and native application permissions. It does not run a second CLI or delegate a human's identity to a model.

The project detail returns only the authorized sponsor’s agent name and avatar key. The sidebar and breadcrumb use the saved name. The avatar picker supports five presets, initials and a custom PNG/JPEG. The browser takes a square thumbnail from the center of a file up to 5 MiB. A settings write accepts a preset or a thumbnail up to 192 px and 48 KiB. Omitting `avatar` retains the previous choice. The server normalizes uploads and stores one private thumbnail separately from the work queue. Replacing a photo revokes its previous URL. Changing only appearance leaves active leases intact.

The default `PROBOXAI_EMPLOYEE_LANE=both` reserves two intake slots, two legacy chat slots and four work slots. Tune `PROBOXAI_EMPLOYEE_ROUTE_CONCURRENCY`, `PROBOXAI_EMPLOYEE_CHAT_CONCURRENCY` and `PROBOXAI_EMPLOYEE_CONCURRENCY` individually. Primary intake runs in the chat process. For process isolation, disable embedded consumption on the API and use two supervised processes with the same database and provider configuration.

```sh
# Run each command in a separate service.
PROBOXAI_EMPLOYEE_LANE=chat pnpm start:employee
PROBOXAI_EMPLOYEE_LANE=work pnpm start:employee
```

The work process owns scheduled intake and stop reconciliation. Both use the existing lease and wakeup mechanism. A question can be answered while all execution slots are occupied. Model providers can still impose their own limits.

## Personal memory

Open **Agent options → Personal memory** to search or filter the current agent’s notes. Each owner has separate memory for each project. The panel shows who saved the note and links to the original message when available. Use **New note** to record a finding, lesson learned, preference, decision, pending matter, rule, fact or procedure. You can edit, pin or delete notes. Saving an edit makes the note yours and protects it from automatic changes.

When `allowNotes` is true, the primary may include up to three short entries in `notes` alongside a response. Each has a `category`, `title` and `text`. The agent decides whether the information will help with later work. For example, it might save an unresolved question during planning and update it to a decision after verification. A final answer can revise one unpinned, agent-authored note by its visible ID and current revision. The server ignores duplicate, invalid and stale suggestions. Automatic notes cannot pin or delete anything. An automatic **Rules** entry must quote the current owner message exactly. A schedule, worker or retrieved file cannot supply a rule. Rules cannot grant permissions or approve actions.

The owner can still ask the agent to remember, correct or forget something. Explicit changes use `memory` and require the current owner’s request. New or corrected text must be an excerpt of the message. Corrections and forgetting require a visible ID and revision. Explicit changes replace the duplicate request text with a short operation label while preserving the idempotency hash.

On each turn, the worker ranks authorized evidence across this owner’s topics for this project. Pinned notes, rules, preferences and relevant matches can accompany the request automatically. The agent can browse a category with `{"tool":"memory.search","category":"rule"}` and use `q` to narrow the results. Matching includes English, Russian and Uzbek vocabulary. The original transcript stays in its private store. An older conversation can help with continuity without becoming a standing instruction. Replies based on restricted evidence require renewed access to their sources. Even an empty board report depends on continued project search access.

A note has a title, up to 2,000 characters of text, a revision and an optional source message. Keep credentials out of notes. For notes derived from restricted sources, the server stores source IDs and versions and rechecks access before listing, recalling or searching. A stale, unavailable or expired source also hides dependent notes. Revising a note preserves its original source checks. Forgetting deletes the note and its indexed chunks. It cannot undo committed tasks, erase separate conversations or retract a provider request already sent.

## Rolling out task watches and run history

Drain old schedule consumers before enabling watches. Older workers would interpret a watch label as a work instruction. Apply `20261221093000_employee_activity_and_watches` after the existing agent migrations, generate the matching Prisma client, and release the matching API, chat and work processes before the frontend. Check `runtime.taskWatches` and `runtime.runIndex` in the owner's snapshot. Before reverting to a worker without watch support, disable all watches. Existing schedules keep their cadence.

Run `pnpm test:employee` on the backend with disposable PostgreSQL. Set `EMPLOYEE_BROWSER_CHECKOUT` to a built frontend checkout to include the connected Chrome test. The frontend's `node scripts/test-employee-inbox-browser.mjs` covers keyboard access, narrow layouts, approval conflicts, history navigation and the schedule form using synthetic records.

## Deploying attachment and calendar support

Apply `20261215090000_employee_attachments_and_calendar` after the earlier agent migrations. Include `scripts/employee-document.mjs` with the release. Use the locked packages and regenerate Prisma. Upgrade the API and all consumers together before accepting new work kinds. Verify `runtime.attachments`, upload a small synthetic CSV, inspect the download and confirm that another member cannot retrieve it. Run `pnpm test:employee` for the disposable database and simulated provider exercises. The examples here do not enable any production schedules.

## Verifying the minor release

The change from 0.4.19 to 0.5.0 adds persistent conversation, review and memory operations to the agent API. A sponsor can answer a question and get a finished article, request a correction to that article, and ask for status while the work slot is occupied. The new review policy can pass, escalate and decline different proposals under the same mandate. These are new capabilities. Reduced round trips and avoiding a redundant summary are separate performance improvements.

Run the comparison from a Git checkout of the candidate with the annotated v0.4.19 tag, Node, pnpm and PostgreSQL tools available. Prepare the old tag in an empty directory outside the working source tree. Use the same locked dependencies and generate the appropriate Prisma client for each tree. The following commands run locally in Bash.

```sh
set -euo pipefail
baseline=$(mktemp -d)
git archive v0.4.19 | tar -xf - -C "$baseline"
(cd "$baseline" && HUSKY=0 pnpm install --frozen-lockfile --ignore-scripts && pnpm prisma:generate)
pnpm prisma:generate
pnpm test:employee --compare "$baseline"
```

The comparison verifies the baseline source blobs against the tag, then uses a common HTTP client, an authenticated synthetic sponsor, one execution slot and a local scripted model. It creates disposable PostgreSQL databases. It exercises the tagged version, migrates its populated database to the candidate schema, checks that the existing data and review settings survived, then repeats the same inputs against a fresh candidate. It never reads production data or uses shared provider keys.

Inspect `artifacts/employee-comparison.json` for exact operations, logical request hashes, messages, persisted effects, selected-field checksums and provider stages. The test holds the planner response open to measure what is already visible in the inbox. Compare the saved article content and record count as well as the run label. Review outcomes are scripted to test enforcement. Measure model accuracy and paid latency separately. Natural-language routing and independent reviews add billable calls. Use explicit API modes where the intended operation is already known.

## Patching v0.5.0 on app2

Use the [v0.5.1 patch](../deploy/app2-release-0.5.1.sh) from the verified tag with the full release commit. The service user prepares and tests the archive while the previous API remains online. Pending migrations or active turns and agent leases prevent activation. A failed local start or health check triggers restoration of the previous runtime. The script verifies the selected commit and both local and public health. Rerunning the same pin on v0.5.1 only verifies it. No migration or provider call is required.

## Upgrading from v0.4.19

Stop all old consumers before the cutover and take a verified database backup. The agent changes require `20261213000000_employee_chat_memory_search`, `20261213010000_employee_and_library_identity`, then `20261214000000_employee_action_review`. Review the exact pending migration list in the intended release archive. The standalone Video Plugin migration is outside this release. Regenerate Prisma, build the same release for the API and workers, and ship the frontend after the API. Confirm `/api/v1/health/ready`, OpenAPI version `0.5.0`, the `autoReview` setting and the `runtime.semanticRouting`, `runtime.separateChat` and `runtime.autoReview` flags. Keep the existing provider and managed Image Editor configuration. Search embeddings, public browsing and OpenAI Decisions are optional.

For app2, use the [v0.5.0 cutover](../deploy/app2-release-0.5.0.sh) from the verified release after publication. The default `--inspect` builds and checks the pinned archive while the previous API remains online. It checks the installed commit, migration history and worker configuration. The separate `--deploy` operation drains the embedded worker, verifies a database backup, migrates and checks local and public health. Do not use this single-service rollout with separately supervised consumers.

Do not point pre-0.5 workers at a database with new chat, review or continuation work. If a rollback is necessary, stop consumers and verify outstanding work and effect receipts before selecting a compatible release. A runtime switch does not roll back a database.

## Running an installation

1. Follow the [upgrade procedure](#upgrade). Assign `employees.manage-own` and `projects.read` to eligible project members. Each operation also requires its native permissions.
2. Use the same provider configuration on the API and workers. The shared catalog determines which active, available, unexpired models are offered.
3. Run the built API normally for an embedded queue consumer. For a dedicated process, set `PROBOXAI_EMPLOYEE_WORKER=off` on API replicas and use `pnpm start:employee` for the consumer. Both read the same PostgreSQL database. Replicas executing managed Sessions also need the same managed storage and installation configuration.
4. In **Settings → Agents**, select the project, primary model and two priorities, provide a name and mandate and select capabilities. Use the approvals selector for Tasks and Session outputs. Saving a setting can wake pending actions. Pause and cancellation still fence work. Private drafting and analysis run without an open browser.

### Continuous operation

The queue survives restarts in PostgreSQL. Workers listen on `probox_employee_ready` with one session-bound database connection each. Transaction commits send a payload-free wakeup. A two-second sweep covers missed notifications, delayed retries, schedules and abandoned leases. Use a direct or session-pooled database connection for low latency. The dispatch pool claims independent ready items in one statement and replenishes a free slot immediately. `PROBOXAI_EMPLOYEE_CONCURRENCY` sets simultaneous dispatches per process and defaults to four. Additional requests stay queued.

New runs record `limit: 0`. App-level daily, revision and tool-call budgets are retired. Provider pricing, model capacity, rate limits, connector permissions and project video policies still apply. Owners can pause or cancel work. See [Scheduled work](#scheduled-work) for recurrence and overlap behavior.

An authorized inbox or anchored message GET returns a `version`. Pass it as `sinceVersion` on a subsequent read of that same view. The server rechecks access and evidence, then returns only `{version, unchanged: true}` for an exact match. Discard the previous snapshot on identity, project or anchor changes.

### Shared provider configuration

| Provider        | Server variable     | API                                                                                         |
| --------------- | ------------------- | ------------------------------------------------------------------------------------------- |
| OpenAI          | `OPENAI_API_KEY`    | [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) |
| Anthropic       | `ANTHROPIC_API_KEY` | [Messages](https://platform.claude.com/docs/en/api/messages/create)                         |
| Google DeepMind | `GEMINI_API_KEY`    | [Gemini generateContent](https://ai.google.dev/api/generate-content)                        |

Keep credentials in the service environment. Server-side calls use the selected provider’s fixed endpoint. The agent never reads interactive Codex sign-in data. Set `PROBOXAI_EMPLOYEE_PROVIDER` to `deepmind`, `openai` or `anthropic` to choose the initial provider. Without an override, the first provider in that order with a shared key and an eligible model supplies its catalog default. The optional `PROBOXAI_EMPLOYEE_PLANNER_MODEL` is a raw model ID for that provider. Keep the old worker setting only for compatible pre-upgrade jobs.

`GET /employee` returns `runtime.models` with provider labels and qualified keys. `PUT /employee` accepts a qualified `plannerModel`. Omitting it preserves the saved primary. Native defaults are saved with the agent or on its first reservation. Agent model calls never silently fail over to another provider.

Existing Chat Completions gateways remain supported in gateway-only mode. Configuring `PROBOXAI_EMPLOYEE_MODEL_URL` or `PROBOXAI_EMPLOYEE_MODEL_KEY` selects that mode. It requires a valid HTTPS or loopback URL and an explicit planner model. Only the gateway-specific key can be sent there. Leave both gateway settings unset for the shared providers. See [.env.example](../.env.example).

### Verify and recover

From the built release with the worker's environment, run `pnpm check:employee` to inspect catalog availability without calling a model. Use `pnpm check:employee --live` for one synthetic call per configured provider, or `pnpm check:employee --live deepmind:gemini-3.5-flash-lite` for one selected model. This explicit operator test incurs provider usage and reads only the model catalog. It prints model names and safe results.

The first provider request for an owner's conversation turn has a 30-second timeout. Follow-up model calls normally allow 90 seconds. These limits apply to individual requests. They exclude queue time, tools and scheduled work.

A provider rate limit pauses the affected agent and model through the stored retry deadline. Cancelling one message does not reset the deadline. Five failed attempts at an owner’s initial route with a rate limit or transient provider outage leave a blocked turn with a manual retry. This cap applies to routing, leaving explicit work and background assignments on their own retry policies. Waiting behind another turn’s deadline consumes no model attempt. The UI shows the delay and controls even when the provider cannot generate an explanation.

A missing model or executor queues its step for another configuration check without consuming calls. Timeouts, rate limits and failed authentication back off durably. When a model returns unusable content, the worker can request a correction and then block the step or ask for clarification. A malformed provider envelope can still trigger a dependency retry. See [agent failure notifications](./notifications.md#agent-failures) for the alert and recovery rules. A saved model change wakes affected calls. The inbox reports the failure category, attempt count and next retry. Native writing returns text directly. Planning and legacy gateways keep their JSON contracts. Token allowance expands on retries within the selected model's capacity. Native destinations still validate their own content. Provider refusals, changed evidence, revoked authority and ambiguous external effects cannot be treated as successful work.

The primary emits an ordered dependency graph. PostgreSQL owns message deduplication, claim leases, approval versions and effect receipts. A mandate change invalidates pending work. Future scheduled briefs use the new mandate and current permissions. A selective revision preserves unrelated work and invalidates downstream decisions. A Session wakes its parent when its terminal state commits. A valid lease and continued authority replace the previous 15-minute Session timeout.

## Project plugin access

Follow [Share a connection with a project agent](project-plugins.md#share-a-connection-with-a-project-agent) to enable the `plugin` capability in the existing agent settings. This works on owner requests and scheduled assignments. It is independent of the `session` capability. Read-only chat, file redelivery, task watches and private subagents cannot invoke plugin tools.

`GET /employee?view=settings` includes `runtime.plugins` for worker configuration and `runtime.pluginConnections` with the calling member’s selector, dependency and connection state (`saved`, `connect`, `check` or `public`). Other views return a null directory. The existing revision-checked settings request saves only the delegated capability. Each worker needs the API’s plugin image, Docker daemon, persistent member volumes and credential key. No additional database migration, API key or second login is required for this feature.

The primary model discovers permitted tools with `plugin.tools`. The backend starts an ephemeral Codex thread in the owner’s private project profile with only the selected dependency enabled. Discovery and execution use the app-server RPCs without launching a model turn or mounting a project workspace. The primary model receives tool schemas and bounded text results. The private work history retains reviewed arguments and results. Consider the data accessible to the selected model provider before delegating a connector.

Work of kind `plugin` uses the existing decision endpoint and lease. The owner can approve one call or decline it. The AI reviewer cannot approve plugin calls. Project denials always apply, and prompt rules always require the owner. Even in unattended mode, selected private inputs need review. Within an assignment, a step that depends on a plugin result needs review before passing it to a different connector, a shared task or a delegated Session. This dependency check does not track text copied into a later assignment. Use prompt rules for tools that always need review.

Before dispatch the worker checks current access, the selected installation, the owner’s grant, effective policy, the live tool and any approval. It records the dispatch before sending the RPC. An ambiguous response produces `PLUGIN_NEEDS_VERIFICATION` and prevents automatic replay. For `PLUGIN_CHANGED` or `PLUGIN_UNAVAILABLE`, check the connection and tool policy before issuing a new request. A provider-reported error produces `PLUGIN_CALL_FAILED`.

## Delegated AI Sessions

The agent selects the provider, model, thinking effort and permission mode for **each** Session. It receives the same published model catalog and supported efforts as the Session composer. The owner's valid personal model preference is a starting point. An explicit request takes priority. These choices leave personal preferences and the agent's planning and writing models unchanged. The inbox shows the selection during review and in work details. Approval binds the exact choices to the assignment. An unavailable selection cannot silently switch to another model.

Before launch, reply to a proposal with “Can you select GPT-6.3 Astra instead of 6.2 Sol?” or “Set thinking effort to high”. The agent revises the selected Session and validates its new settings. The original brief, files, destination and permissions stay in place. A model change keeps the current effort when supported and otherwise uses the new model's default. An explicitly requested effort must be supported. To change these settings after a Session starts, request a new Session.

The agent can start a delegated Session automatically within the selected workspace permissions. The Session's permission mode controls eligible prompts during execution. A one-time permission decision requires `sessions.manage` and the same unexpired live request. No permission mode can widen a delegated coding shell's filesystem scope or approve a protected deletion.

### Coding and project work

Use an owner-managed project task. If the agent has task delegation and the owner has `tasks.create`, it can request `taskId` of `new` to create the task on the project board. A new task normally shares the title and instructions with project members. When a delegated launch uses private source material, the server uses a neutral board card. A coding Session uses the owner's normal project directory and Session runner. The owner needs `sessions.create` and `sessions.read` as on the Sessions page. Ordinary coding needs no separate media job or Project Files grant. A protected deletion also needs `projects.files.delete`.

The primary uses `file.lookup` with an exact project-relative path or the empty string for the project root. It needs delegated search and the project file read grant. `file.search` covers the managed Library. An empty Library search cannot establish whether a Session created a file in the project directory.

Directory pages return up to 20 visible entries from at most 128 examined names. Follow `nextOffset` and check the exact filename when `limited` is true. The reader pages redacted UTF-8 text up to 128 KiB per file. Larger or binary files can return metadata only. Links, hidden paths and recognized credential paths are excluded. Only an explicit `missing` result confirms absence. A recorded observation is bound to the project, path, permissions and file version. API and Session changes invalidate dependent inbox data. External filesystem changes do not send an inbox notification. A visible inbox that cites project paths requests a fresh check every minute.

Before delegating an edit or a move to Trash, use `file.lookup` on the exact target with `metadataOnly: true` and omit `offset`. This pins the current identity and version. The Session reads the contents. Verify the result with a normal lookup after the change. A prior content read still binds the assignment to the original version, even after a metadata lookup. The worker can refresh a parent listing after its own change only if it can verify all other entries stayed the same, up to 128 siblings. An exact path check alone needs no parent listing.

Select `read-only` for inspections. For `workspace-write` (the default), the server offers [`project_change`](../src/employees/employee-project-files.ts) for UTF-8 creation, exact single-passage edits, directory creation and moves to Trash. File contents and edit inputs are limited to 2 MiB. Edits take effect during execution. The project shell stays read-only with network access disabled in either mode. Commands that need to write, including some tests and builds, may fail. The Session receipt records runner exit and links to the Session. It cannot undo edits or establish that tests passed. Downstream work can read a bounded excerpt of the completed assistant reply through the existing Session visibility policy.

#### Offline project checks

The optional `project_check` tool runs a small static site in sandboxed Chromium from a read-only snapshot. It needs an absolute `PROBOXAI_EMPLOYEE_PROJECT_CHECK_PYTHON` interpreter with the [pinned Playwright dependency](../deploy/employee-browser/requirements.txt) on the Session runner. Configure an absolute `PLAYWRIGHT_BROWSERS_PATH` for the installed browser or select an existing Chrome installation with `PROBOXAI_BROWSER_CHANNEL=chrome`. The tool is disabled by default. Keep the [checker](../deploy/employee-browser/project_check.py) alongside the built service in the same verified GitHub revision.

Supply an `.html` entry and up to 11 local `.css` or `.js` files, each up to 128 KiB, with a 512 KiB total. Set `button` to the accessible name and `message` to the initially hidden text to check clicks, Tab, Enter, Space and expanded or pressed state. Leave both empty to check assembly and layout only. The checker uses 390 and 1280 pixel viewports and a synthetic HTTPS origin with external networking disabled. It reports browser errors, blocked requests, layout and interaction results. An unavailable check establishes no result. Direct `file://` loading, arbitrary builds, package installation and tests requiring project writes remain outside this tool.

#### Isolated builds and tests

Enable `project_build` on a Linux Session runner with `PROBOXAI_EMPLOYEE_BUILD_NODE` pointing to an absolute root-owned Node executable in a protected path. The integration fixture uses `EMPLOYEE_TEST_BUILD_NODE`. It needs a non-root runner, a working systemd user manager with delegated cgroup v2 controllers, unprivileged user namespaces for bubblewrap, libseccomp, and the system Python 3. The [helper](../deploy/employee-browser/project_build.py) verifies effective memory, swap, CPU and task limits before starting. Missing controls fail closed.

Select `node-build`, `node-test`, `python-build` or `python-test`, one project-relative entry and up to 31 other UTF-8 files. The [snapshot](../src/employees/employee-project-check.ts) allows 128 KiB per file and 1 MiB in total. It rechecks access, identity and file evidence after the run. Only selected copies enter a disposable work directory, alongside private scratch space and read-only runtime files. There is no project mount, network, home directory, package installation or general command interface. The build gets 15 seconds, up to 512 MiB of memory and 32 tasks. Only a verified exit status and file count return to the model. Console output and artifacts stay private and are discarded. A persistent change requires a separate authorized `project_change`.

#### Protected removals

For a protected deletion, propose up to 20 exact project-relative files in `deletePaths` with `ask-for-approval`. The owner must approve the same list in the app. A generic decision, a Telegram button and automatic review cannot approve it. The server rechecks the assignment, owner rights and file at launch and at the move to recoverable project Trash. Review pins the path, workspace and parent identities, permissions, device, inode, size, link count and file timestamps. Missing or replaced targets, symlinks, hard links, permission changes and changed ancestors invalidate the request. The [mutation helper](../deploy/employee-browser/project_mutation.py) uses open directory descriptors and waits for a final authority check before a no-replace move. An unconfirmed move remains in the durable journal for investigation. Only an unchanged output created by this turn under `build/`, `dist/`, `out/`, `scratch/` or `.scratch/` can be cleaned up without that decision. A protected extension still requires review. See the [conversation guide](proactive-agent-conversation.md#boundaries) for limitations.

#### Deployment and Session follow-up

Deployment requires a CLI that accepts the restricted `probox_project` profile and supports [dynamic tool calls](https://developers.openai.com/codex/app-server/#dynamic-tool-calls-experimental). The runner refuses a missing or wider permission profile. Run the [strict CLI check](proactive-agent-reliability-checks.md#reproduce-locally) with `--require-isolation` as the non-root service account against the pinned target build before activation. Repeat after a cold start to confirm that the service manager, runtime paths, browser and required per-executable namespace permissions persist. Keep the system-wide security policy in place. A partial development run cannot establish release readiness. Managed media jobs and owner-launched Sessions keep their own execution policies.

Open the Session as the agent owner or ask the agent to inspect it from chat. With project search and current access, the agent can find a Session by its display label, read its visible transcript and tool timeline, and inspect a startup failure even before the first model message. Labels may repeat. Verify the task and exact Session. The diagnostic reports a managed model only when the runner has recorded it. It checks current membership, permission and evidence again before sending results to a provider. A request for a different model cannot change an investigation into a launch.

An eligible Session exposes `employee.followUp` with the current run, revision, work key and mode. To send guidance, post `mode: "work"` with `requestId`, `text`, `reviseRunId`, `expectedRevision`, `impactKeys: [stepKey]`, `followUpSessionId` and `expectedFollowUpMode` to the project agent messages endpoint. Preserve the request key for an identical retry. A stale mode cannot silently turn a steering instruction into a new launch.

- `steer` targets the original queued, starting or running turn.
- `continue` starts a new assignment on the completed project task.
- `revise` uses the verified previous media output.
- `restart` requires a confirmed Image Editor startup failure or missing export, a verified local exit and no unresolved write. It preserves the task, job and pinned inputs.

Send additional details in chat or select the Session and revise its brief. A correction during startup waits for the original turn. The worker sends consecutive instructions in revision order and records a receipt for each one. `goal.inspect` reports pending, acknowledged and unconfirmed counts. Acknowledgement confirms receipt only. The owner can review the result against the revised brief, and the original image approval may need renewal before export. Expired or unconfirmed instructions require review and are never replayed automatically.

### Managed media

The primary receives installed tools through `sessionTools`. Image Editor and Video exports keep their Project Files job, pinned revisions and existing plugin requirements. To provision a new destination the agent can request a new task and job together. Selecting private attachments requires owner review. Project Files read and write grants and `sessions.manage` apply to media delivery. A changed installation or grant invalidates the assignment.

After a successful local worker exit, the broker verifies the assigned PNG or MP4. It records the name, size and SHA-256 digest in a receipt for that file. Editor caches, previews and temporary files stay private and cannot block delivery. Project Files rechecks the assigned path and bytes before staging the export. The usual approval and access checks still apply.

Revisions start in a fresh workspace with the saved revision pinned as an input. A media receipt cannot resume the old workspace or authorize a startup retry. If verification fails, the Session records a fixed error category without filenames or decoder messages. Only an absent assigned export qualifies for the missing-output restart flow.

### Previously queued managed jobs

Jobs saved before per-Session selection retain their original execution path. The legacy gateway uses `PROBOXAI_EMPLOYEE_SESSION_IMAGE`, `PROBOXAI_EMPLOYEE_SESSION_NETWORK`, `PROBOXAI_EMPLOYEE_SESSION_GATEWAY` and `PROBOXAI_EMPLOYEE_SESSION_MODEL`. Keep this configuration while those jobs remain queued.

#### Claude and Image Editor

From v0.4.19 an installation can set `PROBOXAI_EMPLOYEE_IMAGE_WORKER` to the exact local Docker ID of its tested `PROBOXAI_PLUGIN_IMAGE` on the rootless Unix socket. This enables the managed Image Editor for agents with an eligible Anthropic primary or a retained legacy image route. The worker process has a fresh profile, read-only pinned inputs, one managed workspace and no network. The API sends the assignment, approved tool definitions, results and visual previews to the selected Claude model using the shared key. This path supports deterministic local image work and PNG export. It never switches providers. The API reports `runtime.imageSessions` separately from general coding availability.

For the historical v0.4.18 to v0.4.19 upgrade only, use the [image rollout](../deploy/app2-release-0.4.19.sh) with the exact backend commit, approved worker ID and queued message ID. The rollout runs the normal pinned backend upgrade, then checks grants, model availability, the actual editor over stdio, preview and export, and the Claude token-count endpoint with a synthetic prompt. The provider probe does not include the owner's brief. Enabling the worker can start billable Claude calls for eligible queued image work. Read back the existing delivery with `node scripts/employee-image-status.mjs MESSAGE_ID` from the configured release. It compares the committed revision to the checked output. Repeating this read never submits a new brief.

## Optional local search pilot

The deterministic route is always available. Exact typed IDs such as `task:<uuid>`, project links, old message anchors and curated feature names bypass dense ranking. The scope is the authenticated agent in one project. Sources include the inbox, explicit decisions, private memory and drafts, published articles, project tasks, Marketing files and jobs, assigned non-managed Session prompts and completed assistant snapshots. Managed checkpoints keep their own evidence checks. Tool traces, encrypted inputs and private reasoning are excluded.

The API returns a trace ID, status (`ok`, `no_match`, `degraded`, `unavailable`), and items with revision, source link, excerpt and match reason. The index contains no copied text. A scope join checks the live revision and content hash before ranking. A fresh authorized read hydrates the chosen passages. Model inputs are bounded, treated as untrusted and rechecked at delivery. Keep access logs free of query strings.

The [E5 Uzbek v3 pilot report](https://app.notion.com/p/435c1b7a5bd181b3a716f7025dea875c) defines the rollout. Use Python 3.12 and a private virtual environment. Supply a model directory readable only by the service. The explicit download fetches four public files at the pinned revision and verifies SHA-256. The serving process loads local safetensors offline, verifies the same hashes and listens only on loopback.

```sh
python3.12 -m venv .venv-e5
.venv-e5/bin/python -m pip install -r deploy/employee-search/requirements.txt
.venv-e5/bin/python deploy/employee-search/worker.py --model-dir "$E5_MODEL_DIR" --download
.venv-e5/bin/python deploy/employee-search/worker.py --model-dir "$E5_MODEL_DIR" --test
# Run this as a supervised service on each host that issues embedding requests.
.venv-e5/bin/python deploy/employee-search/worker.py --model-dir "$E5_MODEL_DIR"
```

1. Configure the same private `PROBOXAI_E5_TOKEN` (32–256 URL-safe characters) and optional `PROBOXAI_E5_PORT` (default 8997) on the encoder and local clients. Set `PROBOXAI_SEARCH_PROJECTS` to the selected project UUIDs separated by commas. Only agents with delegated search are indexed. No remote encoder URL is accepted.
2. Start with `PROBOXAI_SEARCH_MODE=shadow` on the API, agent workers and indexer. Run `node dist/employees/employee-index.main.js --once` for an initial backfill, then supervise `pnpm start:search` for ongoing indexing. The indexer publishes a complete source atomically after rechecking access and content. Scope changes block old vectors immediately. Old generations are preserved separately.
3. The encoder can reuse up to 128 recent numerical query embeddings for 60 seconds, partitioned by agent and project. A process-local keyed digest identifies each input. Source text, search hits and permissions are never cached in the encoder. The CPU reference uses FP32, exactly one query or passage prefix, 384-token windows with overlap and heading breaks, mask-aware mean pooling and L2 normalization. Each encoded input is checked against 512 tokens. The database stores 768 float32 values per chunk. Exact scoped ranking uses pgvector when installed in the public schema. Otherwise the API scans authorized vectors locally. A two-minute cache holds up to 8,192 numerical vectors keyed by agent, generation and content identity. It never supplies eligibility or text. Set `PROBOXAI_SEARCH_PGVECTOR=off` to force the portable path.
4. Shadow serves the lexical baseline and logs aggregate timings and counts. Use independent judged queries before setting `PROBOXAI_E5_MIN_SCORE` to an agreed value strictly between 0 and 1 and switching a selected project to `canary`. Keep exact lookups first. A query encoder timeout, unavailable worker or missing calibration falls back to scoped lexical search. Revert `PROBOXAI_SEARCH_MODE` to `lexical` and stop indexing to roll back without dropping data.

For a real-model test, set `EMPLOYEE_TEST_E5_PYTHON` to the absolute virtual-environment interpreter and `EMPLOYEE_TEST_E5_MODEL` to the verified directory. Run `pnpm test:employee`. Add `EMPLOYEE_SEARCH_TEST_ONLY=1 EMPLOYEE_SEARCH_SCALE=1` for 2,048 synthetic notes and 20 repeated lookups. This measures local retrieval on a fixed query. It cannot establish production accuracy or a score threshold.

## Optional Chromium reader

Install `deploy/employee-browser/requirements.txt` in a private Python environment. Use `python -m playwright install chromium` with its interpreter or set `PROBOXAI_BROWSER_CHANNEL=chrome` for an installed Chrome. Run `python -I deploy/employee-browser/reader.py --test` as the unprivileged worker identity to check its offline browser and sandbox. Set `PROBOXAI_EMPLOYEE_BROWSER_PYTHON` to the absolute interpreter and `PROBOXAI_EMPLOYEE_BROWSER_HOSTS` to comma-separated exact public hostnames in both API and worker environments. A sponsor must separately enable **Read public pages**.

Give the agent the exact public HTTPS URL in the assignment or standing instructions. The broker permits a single bounded GET, validates the resolved public address, pins the connection and checks TLS. It refuses redirects, credentials, query strings, fragments and personal profiles. A disposable offline Chromium context can expand native disclosures, read headings and tables, scroll to text and return a bounded excerpt. Forms, embedded networking, site scripts and authenticated browsing are unavailable. The browser result is evidence only. Recheck links before acting on them.

## Sources and verification

The owner and the agent share the same project search. It ranks exact identifiers, literal text and PostgreSQL keyword matches, with limited Uzbek/English/Russian vocabulary expansion. Results are resolved against current native records. Private drafts, published articles, original project Tasks, managed file metadata and inbox decisions each have source links. Generated answers that depend on those records are rechecked on read. “Last night” uses the caller’s IANA timezone and the interval from 18:00 to 06:00. A Figma design review binds a sponsor-supplied file, frame and version to a human review receipt.

Run `pnpm test:employee` with PostgreSQL command-line tools on PATH. It creates and removes its own loopback database, exercises the NestJS HTTP API and uses synthetic provider responses. To include the browser journey, build the frontend and set `EMPLOYEE_BROWSER_CHECKOUT` to its absolute path before running the same test. The managed Session integration uses the real dispatch and checkpoint paths with a fixture process at the runner boundary.

Set `EMPLOYEE_BENCHMARK=1` for `pnpm test:employee` to measure three sequential analysis assignments after a warm-up with a separate worker and a synthetic loopback model. This measures HTTP intake through PostgreSQL completion, including dispatch latency.

For a private, synthetic check of earlier uploads, the two quoted follow-up questions and a generated explanation, run `node scripts/evaluate-employee-recovery.mjs --check deepmind:gemini-4-carbon`. This checks only that the selected key is present. Append `--app2 root@your-host` to check the server with the app2 release environment over SSH. Substitute your SSH destination. The remote account needs access to run the command as the service user. Only `--live` in place of `--check` brings the selected key into the test process and makes up to four billable provider calls. The script uses synthetic prompts and never starts a Session or reads the project. Review the printed answer as well as its automated checks. Keep provider credentials out of transcripts, shell history and source files.

Use [paid synthetic checks](proactive-agent-reliability-checks.md#paid-synthetic-checks) only with approval for the chosen provider and model. `pnpm test:employee --live-conversation openai:gpt-6.3-astra` exercises an English assignment, an exact Uzbek revision of the stored draft, a Russian status check and a separate review with a 16-request transport ceiling. `pnpm evaluate:employee --live deepmind:gemini-4-hydrogen 1 2 3 4 5 6 7` evaluates the selected routing cases with one request each. The ceiling is local to the test. These tests require an eligible model and incur provider charges. Production has no per-initiative quota.

The optional `pnpm test:employee --live-followups openai:gpt-6.3-astra` uses a disposable database and a fictional agent. It seeds a completed assignment through a local fixture, then checks the greeting, recap and follow-ups across three languages with a 12-request ceiling. It requires an eligible, billable provider. The ordinary integration suite runs these regressions with scripted replies.

For a separate paid acceptance run use `pnpm test:employee --live openai:gpt-6.3-astra` or substitute another authorized qualified model. The separate worker has a four-request ceiling. This runs one synthetic scheduled calculation in a disposable database and verifies the report through the inbox API. No production schedule is used. Linux container and provider acceptance require the corresponding installation.
