# Backend changelog

## 0.26.0 — Private reactions and verified project work

- Owners can add, change and remove [private reactions](Docs/project-employee.md#two-way-emoji-reactions).
  Corrections and recovery notices arrive as separate messages, preserving the original reply.
- Runs and schedules retain the authorized Telegram destination. The inbox
  shows delivery status and keeps ambiguous historical deliveries private.
- Agents recheck project paths and file versions before applying reviewed
  changes. Linux runners can opt into isolated builds and offline browser checks.
- Updated the WebSocket dependency to `ws` 8.23.4. The [app2 rollout](Docs/release-0.26.0-rollout.md)
  upgrades v0.25.1 with six migrations and keeps Session CLI 0.179.0.
  Update the matching frontend before reopening intake.

## 0.25.1 — Delegated project Sessions on Linux

- The read-only project shell can start the selected CLI helper on Linux.
  The permission profile also hides the contents of protected directories
  such as `.ssh` and `.git`.
- The [app2 rollout](Docs/release-0.25.1-rollout.md) checks the selected
  CLI before the backup and again with the fresh build. It uses the
  supported OpenAI adapter with a local test server and a dummy key.
  The upgrade from v0.24.0 includes the v0.25.0 migration unchanged.

## 0.25.0 — Agent conversations and project file review

- [Project agents](Docs/project-employee.md#conversation-reliability) can
  acknowledge work before continuing, correct a quoted private reply in
  place and update a failure explanation after recovery. A receipt lookup
  lets clients check whether a send succeeded after a lost response.
- The agent checks delivery receipts for declared outcomes. A newer owner
  reply can pause automatic review while the agent checks the instruction.
- [Delegated coding Sessions](Docs/project-employee.md#coding-and-project-work)
  use a read-only shell and a scoped tool for project edits. Review exact
  paths in the app before moving protected files to Trash.
- The [app2 rollout](Docs/release-0.25.0-rollout.md) verifies the selected
  Session CLI and a PostgreSQL backup before applying the issue report
  and message revision migration. Publish the matching frontend after
  checking the API and both worker lanes.

## 0.24.0 — Session corrections and verified media exports

- Send [corrections](Docs/project-employee.md#delegated-ai-sessions) while
  a Session is queued, starting or running. The worker sends them to the
  original turn in order. Ask the agent which instructions were received
  and which still need review.
- Check a running Session's progress without loading the live transcript.
  The agent can explain a failed correction separately from the original job.
- [Image Editor and Video](Docs/project-employee.md#managed-media) now
  verify the assigned export independently of temporary files. Project
  Files checks the name, size and digest again before saving it.
- Follow the [app2 rollout](Docs/release-0.24.0-rollout.md) to update the
  API and both embedded worker lanes together. No migrations are required.

## 0.23.0 — Media Session queue and agent inbox previews

- [Managed media Sessions](Docs/managed-project-library.md#media-session-queue)
  share two execution slots across the API and agent workers. Eligible
  startup failures can retry after 5 and 15 seconds if the model has not
  started and the workspace is empty. Work and evidence shows pending
  retries and the reason a job stopped.
- The [agent inbox](Docs/project-employee.md#inbox-thumbnails-and-original-files)
  loads small image and video previews and fetches originals on demand.
  Conversation reads batch database queries and can reuse recent snapshots
  in Redis after checking access.
- Follow the [app2 rollout](Docs/release-0.23.0-rollout.md) to check FFmpeg,
  verify a database backup and migrate the API and workers together.
  Publish the matching frontend after API verification.

## 0.22.0 — Personal memory, project plugins and language preferences

- Search [personal notes](Docs/project-employee.md#personal-memory) by category
  and see who saved each one. The agent can record findings and lessons during
  work. Existing notes stay under owner control. Editing an automatic note
  protects it from further automatic changes.
- [Enable project plugins](Docs/project-plugins.md#share-a-connection-with-a-project-agent)
  for an agent to use your connections on requests and scheduled assignments.
  Review the tool and arguments for each proposed call. Project denials and
  prompts still apply.
- Save the [interface language](Docs/browser-auth-creation-transport.md#interface-language)
  across signed-in devices. English, Russian and Uzbek are supported.
- Follow the [app2 rollout](Docs/release-0.22.0-rollout.md) to verify a
  PostgreSQL backup and apply both migrations with the API stopped. Upgrade
  the frontend after checking the API and before accepting new agent work.

## 0.21.1 — Read-only inputs for Video and Image Editor

- Fixed managed Sessions where a private service umask prevented Video and
  Image Editor from opening pinned files. The backend now grants the mapped
  worker read access to new and retained inputs, including nested PSD files.
- If the worker cannot read its inputs, the Session stops before model
  execution and reports `INPUT_PERMISSION_DENIED` without exposing file paths.
- The [app2 rollout](Docs/release-0.21.1-rollout.md) checks both plugins with
  synthetic files before switching the API. No migrations or image updates
  are required.

## 0.21.0 — Telegram conversations, project milestones and Session follow-ups

- Send `/agent` in a [verified private Telegram chat](Docs/project-employee.md#telegram-conversations)
  to enable a project agent. Exchange messages and files, answer questions
  and review requests. Use `/agentoff` to disable that conversation.
- Ask an agent to wait until a specific date and time within an assignment.
  Work resumes after the deadline and all prerequisites. An optional
  [Decisions provider](Docs/employee-decisions.md#when-the-manager-wakes)
  can flag an early progress review when a subagent reports a finding.
- Delegated Sessions now launch automatically within workspace permissions,
  even with [Ask me](Docs/project-employee.md#approvals) selected. Private
  uploads and unrestricted execution still require separate consent. Owners
  can steer an active Session, continue a completed task, revise media or
  restart an eligible failed Image Editor job with its original inputs.
- Follow the [app2 rollout](Docs/release-0.21.0-rollout.md) to drain work,
  back up PostgreSQL and apply the Telegram migration before switching the
  API and workers together. Upgrade the frontend after verifying the API.

## 0.20.0 — Project agents, private delegation and progress reports

- Select a single primary in [agent settings](Docs/project-employee.md).
  Choose two priorities from quality, speed and cost. The primary can
  consult project sources, recall earlier decisions and delegate private
  tasks. Agent call budgets no longer stop work. Provider charges apply.
- Ask for the current stage of a task in the inbox. The agent can also
  send a short update when a long assignment changes. Reactions attach
  to the original message and can accompany the start of work.
- Use the [app2 rollout](Docs/release-0.20.0-rollout.md) to verify a
  backup, apply both migrations and restart the API and workers together.
  Update the frontend after checking the new API.

## 0.19.0 — Project task views, creation receipts and Session revisions

- Load compact [task cards and counts](Docs/redis-and-task-views.md) by
  status or priority. Board events include the committed revision. Reads
  still check access when the optional Redis cache serves a page.
- Save a project task, assignees, deadline and checklist together. If the
  response is lost, recover the receipt with the original request ID or
  retry the same draft without creating a duplicate.
- Ask a [project agent](Docs/project-employee.md) to change a proposed Session’s
  model or reasoning effort before launch and review the updated selection.
- Follow the [app2 rollout](Docs/release-0.19.0-rollout.md) to back up
  PostgreSQL, configure a private Redis cache and apply both migrations
  before switching the API. Upgrade the frontend after the backend.
  Existing task routes remain available.

## 0.18.0 — Agent file retrieval, image reviews and decision providers

- Find and [resend earlier deliveries](Docs/project-employee.md#resending-an-earlier-file)
  by name, subject or local date. The agent checks access again and sends
  the original revision. Workers with the optional [PDF renderer](Docs/project-employee.md#creating-a-private-pdf)
  can also create private reports.
- Review up to eight matching Image Editor assignments together. Each verified
  PNG appears in the inbox as soon as it is saved, even if other work stalls.
- Choose an optional [decision provider](Docs/employee-decisions.md) and
  control whether the other provider can receive evidence on failure.
  On model-led turns, the provider can suggest which open question a reply
  answers. Task review comparisons cannot authorize changes.
- Follow the [app2 rollout](Docs/release-0.18.0-rollout.md) to back up
  PostgreSQL and apply the image review and decision migrations before
  switching the API and workers. Upgrade the inbox UI after the backend.

## 0.17.0 — Model-led turns and message reactions for project agents

- Opt selected projects into [model-led turns](Docs/project-employee.md#model-led-turns).
  Each run keeps its original engine across restarts. The agent can review scoped
  Session history, deliver inspected Project Files and verify completed steps.
- Exclude expired memories from recall and refresh the inbox when source
  permissions change.
- Include an optional `reaction` on owner messages in snapshots and updates.
  A standalone emoji acknowledgment leaves the original message in place.
- Follow the [app2 rollout](Docs/release-0.17.0-rollout.md) to back up the
  database and apply both migrations. Keep the project list empty until
  the workers and inbox UI support model-led turns.

## 0.16.0 — Agent conversation links and faster Sessions and Spaces

- Use the optional `workId` on agent messages to match a question or an
  explicit answer to its exact step, even when several questions share a run.
  Unavailable sources keep their work IDs private.
- Page through Sessions with indexed cursors and avoid loading retained
  payloads for routine history reads. Release idle stream subscriptions.
- Reduce the amount of article text loaded for Spaces lists and reviews.
  Reuse publication validation while the underlying records remain unchanged.
  See the [local benchmarks](Docs/sessions-spaces-performance.md).
- Avoid rewriting unchanged browser credentials while retaining key rotation
  and session revocation checks.
- Follow the [app2 rollout](Docs/release-0.16.0-rollout.md) to back up the
  database and build three PostgreSQL indexes concurrently before activation.
  The selected Session CLI stays in place.

## 0.15.0 — Grouped articles and longer drafts in Spaces

- Save, review and publish articles with up to 10,000,000 UTF-16 code units
  of text. The larger request limit applies only to draft creation and edits.
- Create and move private drafts under another draft or a published article.
  Deleting a draft moves its children up one level and keeps prior revisions.
- Let project owners with editing permission remove a published article
  after resolving conflicting reviews. Child articles move up one level.
  Private drafts and version history stay intact.
- Follow the [Spaces rollout](Docs/spaces-rollout.md) to upgrade from 0.14.1.
  Check the proxy body limit before releasing the frontend. The upgrade
  keeps the active Session CLI and requires no database migration.

## 0.14.1 — Clarification for ambiguous agent requests

- Ask the owner to clarify when the router is unsure or its corrected reply
  is still unusable. Keep existing work unchanged and use the owner's actual
  assignments for numbered choices.
- Distinguish malformed JSON from a decision with invalid fields. Give the
  router a correction on retry without repeating private provider output.
- Follow the [app2 rollout](Docs/release-0.14.1-rollout.md) to upgrade from
  0.14.0. The patch keeps the active Session CLI and requires no migration.

## 0.14.0 — Longer AI Sessions and timeout details

- Let active App Server runs continue for up to 12 hours by default. Stop
  runs after two hours without progress. Operators can set the total limit
  with `PROBOXAI_SESSION_MAX_MINUTES`. The Video broker follows that limit
  with five minutes for startup and shutdown.
- Report which limit expired and its duration on the failed turn in live
  events, history and archives. A user stop remains a separate outcome.
- Follow the [app2 rollout](Docs/release-0.14.0-rollout.md) to upgrade from
  0.13.0. It keeps the active Codex package and requires no database migration.

## 0.13.0 — Agent recovery and failed Session details

- Explain blocked steps, failed replies, delayed schedules and unconfirmed
  stops in the owner's private conversation. Withdraw alerts when the
  underlying issue clears. Keep the explanation out of Telegram.
- Carry a selected upload across follow-up questions after checking ownership
  and file version. Reuse completed evidence and stop repeated planning when
  searches produce no new information.
- Include a redacted message or HTTP status when available for a failed
  Session turn. Older events still work without these optional fields.
- Use the [app2 rollout](Docs/release-0.13.0-rollout.md) to upgrade from
  0.12.1. It preserves the selected Codex package and adds two database
  triggers in one migration for live alert updates.

## 0.12.1 — Web and Telegram notifications for project agents

- Show the signed-in owner's recent agent reports, completed assignments,
  questions, review requests, blockers and Session requests. Recheck project
  access and hide obsolete requests on every read.
- Deliver live updates through the existing browser socket. A focused browser
  can confirm display without marking an alert read or extending sign-in.
- After 20 seconds without confirmation, the API can notify a verified private
  Telegram chat in English, Uzbek or Russian. Messages omit the brief and
  result. Uncertain sends require investigation before any retry.
- Follow the [app2 rollout](Docs/release-0.12.1-rollout.md) for a direct
  upgrade from 0.9.1 through 0.12.0. The new migration adds notification
  delivery records and account-scoped socket tickets. Upgrade the backend
  before releasing the browser notification center.

## 0.12.0 — Agent task watches, run history and Spaces article reviews

- Check open, due today or overdue tasks for the project or the agent's
  owner. Scheduled watches send an initial report and then report changes
  only. Checks run without a model call and support English, Uzbek and Russian.
- Browse background runs by schedule or status and inspect recent milestones,
  retries and decisions. Access to evidence is checked again on each read.
- Submit a saved Spaces draft for review in one browser request. Owners can
  select reviewers and reviewers can vote on the frozen changes. Later private
  edits stay out of the version that gets published.
- Follow the [app2 rollout](Docs/release-0.12.0-rollout.md) before enabling
  watches. Upgrade the API and all schedule consumers together. The upgrade
  adds one migration from 0.11.0 or 0.10.0. From 0.9.1 it also requires the
  two model input migrations and the shared Codex 0.179.0 package.

## 0.11.0 — One Codex runtime for AI Sessions

- Run GPT-6.3 Astra audio and Persistent reasoning on the same ProboxAI
  Codex 0.179.0 fork as Gemini and Claude. Remove the separate npm binaries.
- Select one immutable package for host and project worker Sessions. See
  the [Session deployment guide](Docs/session-app-server.md#gpt-63-astra).
- This release adds no migrations. Upgrades from 0.9.1 also require the two
  model input migrations introduced in 0.10.0.

## 0.10.0 — Native media and model input settings for AI Sessions

- Configure native inputs per model and see which choices the runner supports.
  Claude audio and video preferences can be saved for future use. They stay
  inactive until the Messages API and adapter support them.
- Attach audio to GPT-6.3 Astra and select Persistent reasoning when needed.
  The existing two-hour Session limit still applies.
- Send audio and video to the seven configured Gemini models, including on
  follow-ups and live edits. Larger requests use Google Files, which can
  retain uploaded recordings for up to 48 hours.
- Preserve thread continuity when switching between Gemini and Claude, and
  retain early child-turn events once the parent confirms ownership.
- Upgrading from 0.9.1 requires both model policy migrations and the
  [updated Codex fork](https://github.com/shaxzodrashid/ProboxAI/commit/5f4e8e3b5a641768901cd32962e3c401c0c8b9da)
  on the host and in the plugin worker. See the
  [Session runner guide](Docs/session-app-server.md#gemini-and-claude).

## 0.9.1 — Telegram contact verification

- Accept international phone numbers with or without a leading `+` when users
  share their own contact with the Telegram bot in a private chat.
- Reply when a contact is invalid or already linked elsewhere. A retry can
  confirm the same pending account without replacing an existing Telegram link.
- Upgrade from 0.9.0 without a database migration or configuration change.
  Keep pending Telegram updates so the bot can process delivery retries.

## 0.9.0 — Live inbox updates for always-on agents

- Notify subscribed browsers when an agent conversation or its settings change.
  Each connection uses a single-use ticket and receives only cursor updates
  and heartbeats. Check current access before sending each cursor.
- Fetch changed messages and runs over HTTP. Reconcile missed changes after
  reconnecting and return a fresh snapshot when the cursor is too old.
  Existing clients can keep using conditional inbox reads.
- Upgrade from 0.8.2 with the [app2 rollout](Docs/release-0.9.0-rollout.md).
  It requires the employee inbox migration, a persistent PostgreSQL listener
  and WebSocket forwarding on the public API.

## 0.8.2 — Reliable message retries for always-on agents

- Retry a brief routing failure quietly on OpenAI, Anthropic Claude, Google
  Gemini and the configured model gateway. Keep the original message and
  the selected provider. The OpenAI JSON input fix from 0.8.1 is included.
- Show one notice when routing keeps failing, a retry must wait at least
  30 seconds, or the selected model needs attention. Respect rate limits
  and keep refusals final.
- Record the message ID, provider, attempt and failure category for operators.
  Distinguish timeouts, network interruptions and HTTP errors without logging
  message text, credentials or provider response bodies.
- Upgrade from 0.8.1 without a database migration or configuration change.

## 0.8.1 — OpenAI message routing for always-on agents

- Include an explicit JSON instruction in the input sent to OpenAI for message
  routing, planning and automatic reviews. This fixes HTTP 400 errors that
  could leave even a greeting queued for repeated retries.
- Preserve plain chat, analysis and attachment data. Pending requests can
  resume on their next scheduled retry after deployment.
- Upgrade from 0.8.0 without a database migration or configuration change.

## 0.8.0 — Task-based AI Session delegation

- Let always-on agents choose a provider, model, thinking effort and permission
  mode for each Session from the owner's available options. Honor explicit
  instructions and use saved model preferences as a starting point.
- Run coding Sessions in the owner's project with the usual Session runner
  and project plugins. No separate worker image, gateway, Project Files grant
  or sandbox configuration is needed for coding.
- Show the selected settings in work details and bind approval to those
  choices. Send eligible tool requests to the owner's inbox and recheck access
  before execution. Existing managed assignments retain their approved scope.
- Upgrade from 0.7.0 without a database migration. Project edits take effect
  while the Session runs.

## 0.7.0 — ProboxAI Context and employee files and schedules

- Bundle ProboxAI Context 1.0.0 for project installation. Sessions can search,
  read and cite permitted project sources and follow conversation timelines.
  Each lookup checks the requesting member's access and active turn.
- Accept private employee attachments and pinned Project Files revisions,
  extract document text, and return downloadable reports. Require review
  before delegating private files to a specialist.
- Support numbered answers, memory corrections, and sponsor-approved schedules
  with local weekdays, end dates and occurrence limits.
- Align task list and detail fields. Apply the additive employee attachment
  and calendar migration before switching the API and its consumers together.

## 0.6.4 — Google Fonts in managed Image Editor workspaces

- Connect authorized project Sessions and employee image jobs to a persistent
  Google Fonts cache through a read-only socket mount. Keep the worker's network
  restrictions and existing project tool policy.
- Report when an OpenAI project account needs to sign in before a turn starts.
- Include the app2 installer recovery, PostgreSQL backup and classic Docker
  builder compatibility fixes.

## 0.6.3 — OpenAI Sessions with project plugins

- Keep the installation key in memory when a project plugin profile requests
  file-based Codex login storage. Preserve the separate MCP OAuth store and
  the existing login behavior for Sessions without an installation key.

## 0.6.2 — OpenAI Session authentication and GPT-6.3 Astra

- Use the installation's OpenAI API key for new and resumed OpenAI turns
  when configured. Keep the existing Codex login path when the key is absent.
- Include GPT-6.3 Astra in new catalogs. Existing installations use Model
  Catalog to publish the model without changing the provider default.
- Add an optional 36-folder Image Editor and Video worker check.

## 0.6.1 — Video worker deployment on app2

- Build the pinned VideoPlugin checkout using plain Docker without requiring
  Buildx. The upgrade runs directly from v0.5.1 and retains the v0.6.0 migration.
- Test the existing employee Image Editor on the combined image and update
  its pin alongside the plugin worker when already enabled.

## 0.6.0 — Video in project Sessions

- Add the Video broker, project spending limits and quote confirmations.
- Stream large media transfers and support managed files up to 1 GiB.

## 0.5.1 — Employee conversation fixes

- Employees distinguish their own names from the owner's name in greetings.
- Recent activity questions include verified deliveries from the last seven
  days. Follow-ups retain the employee's status reply without turning an
  offer of work into an assignment.
- The app2 patch upgrades v0.5.0 without changing the database schema, the
  public API or the configured approval policy.

## 0.5.0 — Conversational project employees

- The inbox accepts one conversation. Each new assignment starts with a saved
  acknowledgement or a specific question. Chat, project lookup and progress
  checks can run while the execution workers are busy. Explicit API modes and
  schedules still work under `/api/v1`.
- Resolve follow-ups against authorized assignments. Continue after a missing
  answer or a research step, preserve unrelated work and check actual outputs.
  Update an unchanged employee draft or append a media revision to its own file.
- Add an optional **Approve for me** mode with independent review of shared
  tasks, managed Session assignments and checkpoints. Preserve the existing
  manual and unattended modes. Review never grants a permission.
- Add private memory, source-linked retrieval, an optional local E5 index,
  a public-page reader, sponsor-specific avatars and configurable library identity.
- Stop older consumers before migration. Follow the
  [employee rollout and verification guide](Docs/project-employee.md).
  Optional services and billable model checks require separate configuration.

## 0.4.19 — Isolated Image Editor Sessions

- A project employee can use its selected Claude worker with an approved local
  Image Editor installation. Only the API process contacts Anthropic. The
  rootless editor runs without network access or a personal plugin profile.
- Inspect the current preview before export, then verify the PNG and retain the
  existing checkpoint approval and Project Files delivery rules.
- No database changes. The [app2 rollout](deploy/app2-release-0.4.19.sh) tests
  the pinned editor and Claude tool schema before enabling the image worker.
  General coding and Video Sessions retain their existing prerequisites.

## 0.4.18 — Continuous project employees

- Wake workers on PostgreSQL commits and recover missed work from durable leases.
  Keep retrying temporary failures with backoff and show the next attempt in the inbox.
- Remove application call quotas, open brief and schedule counts, and the
  15-minute Session cutoff. Older eligible jobs can resume and incur provider charges.
- Support explicit unattended task and specialist delegation. Existing employees
  keep per-action review. Authorize managed media tools per project, inspect the
  output and save a verified revision in Project Files.
- Use the [app2 cutover](deploy/app2-release-0.4.18.sh) from v0.4.17. Review
  eligible jobs before restarting consumers. The isolated worker and media
  providers require separate configuration. See the [operator guide](Docs/project-employee.md).

## 0.4.17 — Shared models for project employees

- Agents can use the server's OpenAI, Anthropic and Google DeepMind keys with
  independent planning and writing models from the shared catalog.
- Scheduled runs wait for missing configuration and daily budget resets.
  Authentication errors stop for review and retries keep successful work.
- Apply the additive employee model migration before switching the API.
  Existing gateways remain supported. The optional coding Sessions executor
  still requires separate isolation. See the [operator guide](Docs/project-employee.md)
  and [app2 cutover script](deploy/app2-release-0.4.17.sh).

## 0.4.16 — Project Employee

- Project members with the new `employees.manage-own` permission can manage a
  personal employee, send briefs, review proposed work and schedule follow-ups.
- Employees can search authorized project sources, create private drafts and
  request approval for project tasks and managed specialist Sessions.
- Apply the Project Employee migration before switching the API. The migration
  registers the permission and preserves existing role grants. Model access and
  specialist Sessions require installation configuration. See the
  [Project Employee operator guide](Docs/project-employee.md).

## 0.4.15 — Project Files, Trash and managed plugin updates

- Project Files supports authenticated image, PDF, video and text previews.
  Video previews and original downloads support byte ranges. The browser
  also has access to existing file operations and their authorized readback.
- File listings expose allowed actions and flag PSDs with inspection companions.
  Trash reports restore availability and keeps files recoverable when their
  original folder is missing.
- Project managers can update a managed Image Editor package when the worker
  publishes a newer compatible version. Updates preserve the installation ID,
  approvals and connections.
- Updates NestJS, Swagger, and HTTP parsing dependencies within their current
  major versions, including fixes for proxy address handling and file uploads.

The database schema and worker image are unchanged from v0.4.14.
See the [app2 rollout and acceptance checks](Docs/release-0.4.15-rollout.md).

## 0.4.14 — Managed project library

Adds managed folders, private job workspaces, pinned PSD inputs and revision approvals. Apply the additive library migration before switching the API. The existing Image Editor worker image is reused. See the [library runbook](Docs/managed-project-library.md).

## 0.4.13 — PSD layer annotations

- Read revision-pinned layer inspections and accept structured review notes
  in managed sessions using the existing project Files permissions.
- Upgrade the hosted Image Editor runtime to emit portable inspection bundles.
  The rollout uses the existing database schema.

See the [app2 deployment commands](Docs/release-0.4.13-rollout.md).

## 0.4.12 — app2 preflight compatibility with older Python

The worker launcher test reads the mock's recorded arguments in the tuple
format supported by Python 3.6 and later. All launcher assertions and real
worker checks still run before activation. This patch leaves the v0.4.11
application and worker launcher unchanged.

See the [app2 deployment commands](Docs/release-0.4.12-rollout.md).

## 0.4.11 — native shell startup on rootless plugin workers

- Native shell commands can start when the worker kernel denies a private
  procfs mount. On that host the shell gets an empty, read-only `/proc`.
  Hosts that permit the mount keep their normal private process information.
- The app2 preflight exercises both the configured worker and a worker with
  procfs mounting explicitly denied. It reports the shell's stderr on failure.

Upgrade directly from v0.4.9 with the current worker image and database schema.
See the [app2 deployment commands](Docs/release-0.4.11-rollout.md).

## 0.4.10 — Image Editor project access and plugin session shells

- The rootless worker can create Image Editor projects and export files at the
  selected project root. The backend prepares access to service-owned files
  when a session starts. Read-only and Plan sessions keep a read-only mount.
- Installing the bundled Image Editor approves its local tools by default,
  including for existing installations. Explicit project rules still apply.
- Native shell commands can run inside the plugin session sandbox. Project
  files remain subject to the session's read-only or workspace-write setting.

The database schema, dependencies and worker image are unchanged from v0.4.9.
See the [app2 rollout and worker checks](Docs/release-0.4.10-rollout.md).

## 0.4.9 — Image Editor readiness in AI Sessions

- Turns that request Image Editor wait for its tools on the session's own
  Codex thread. A startup failure produces a specific error for that turn.
- Ordinary turns can complete while the editor server is unavailable.

This release uses the current app2 plugin worker and the 0.4.8 database schema.
See the [app2 rollout](Docs/release-0.4.9-rollout.md).

## 0.4.8 — session attachments, mentions and execution settings

- Attach files when starting a session, sending a follow-up or steering a live
  turn. The web and REST endpoints accept multipart uploads, and Telegram accepts
  media, documents and albums. New turns show attachment names in history.
- The session composer can look up project people with `@` and accessible files,
  Space documents, installed plugins, tasks and AI threads with `$`.
- Sessions save the approval mode and filesystem sandbox independently. Follow-ups
  can change either setting, and unrestricted filesystem access requires an
  independently isolated runner.

Apply the session attachments migration before activation. See the
[app2 rollout](Docs/release-0.4.8-rollout.md).

## 0.4.7 — rootless plugin worker file access

- Plugin-enabled sessions read a temporary copy of the managed model catalog
  mounted read-only in the worker.
- Legacy Codex thread import stages the source rollout and creates a private
  `0600` copy in the target project profile. The backend cleans up
  the temporary input after use.

This release uses the v0.4.6 worker image and database schema. See the
[app2 rollout](Docs/release-0.4.7-rollout.md).

## 0.4.6 — Image Editor in the project Marketplace

- Project managers can install Image Editor in each project independently. Its managed tools edit and export files in the selected session workspace under the project's approval and filesystem permissions.
- The Linux worker includes the pinned editor runtime and skills. The app2 staging check installs the package in a fresh profile and exports a PNG before the worker is activated.

This release uses the 0.4.5 database schema. See the [app2 deployment commands](Docs/release-0.4.6-rollout.md).

## 0.4.5 — project plugin marketplace and browser OAuth

- Managers can confirm a package version and detect concurrent tool policy changes. Project readers can browse plugin descriptions and check their own connections.
- Direct OAuth returns the member to the configured frontend with a single-use receipt. Hosted connector readiness uses the member’s callable tools.
- Operators can stage a pinned OpenAI catalog and install a real package using a rootless worker on app2. The API can select a Docker endpoint just for plugin workers.

This release uses the existing project plugin schema. See [Project plugins](Docs/project-plugins.md) for worker activation.

## 0.4.4 — session inspector and runner permissions

- The session inspector shows the root checklist, saved goal, latest turn's
  Plan Mode status and last captured Git summary. The summary counts unstaged
  tracked changes under the session directory and lists up to 100 files.
- Turn-scoped agent details can show the agent’s most recent message or current
  checklist step and fill in identity details discovered after startup. On a
  compatible runner, the active root turn can list up to 50 redacted background
  command labels through the browser gateway.
- Project execution context and session details report the runner’s available
  permission presets. Follow-ups can include the previously observed sandbox
  to reject a conflicting change before execution. Shared runners also reject
  full access requested through the legacy sandbox field.

Version 0.4.4 uses the 0.4.3 schema and dependencies. Deploy the matching web
client to expose the inspector and updated composer. See the
[rollout and acceptance checks](Docs/release-0.4.4-rollout.md).

## 0.4.3 — project plugins, profile editing and session controls

- Install versioned Codex marketplace packages per project, connect individual
  accounts and apply project tool policies. Plugin-enabled sessions bind their
  thread and credentials to the requesting user's project profile. The install
  list shows each member's connection status, next action and effective policy.
- Stage and discard avatar uploads, manage contact aliases and select contacts
  through the browser gateway. Users can save a separate privacy preference
  for online status and last-active time.
- Select a model, reasoning effort and permission preset when submitting a
  follow-up. Session details report model transitions at the turn that first
  uses the new selection. Existing sandbox-only clients remain compatible.
- Populate the two article draft permission definitions on migration-only
  installations, so operators can assign them through the existing role API.

Apply the five migrations before activating the backend. Project plugins also
require a configured worker. See the [0.4.3 rollout](Docs/release-0.4.3-rollout.md).

## 0.4.2 — one-time MCP tool approvals in web sessions

- Session managers can review a pending Image Editor call and its redacted
  arguments in the web conversation. Approving permits one call. A repeat call
  requires another decision. A pending request survives a browser refresh while
  the same turn is running.
- New and resumed sessions use an approval policy that can prompt for MCP calls.
  Shared hosts allow approval for the workspace-bound pilot attached to that
  turn. Native command and file escalation still require an isolated runner.

Deploy the matching web client to display the new `mcp` interaction kind.
Version 0.4.2 uses the 0.4.1 database schema and dependencies. Verify a fresh
Workspace write turn against the configured pilot by approving one call and
declining the next. The [session contract](Docs/session-app-server.md) covers
the approval scope and expiry.

## 0.4.1 — Spaces drafts and live AI Session controls in the browser

- Create the first private article in an empty Space and edit existing drafts
  through the authenticated browser gateway. Saves use the draft revision and
  preserve the published article tree.
- Start a native Codex goal on session creation or a follow-up. Browse live
  interactions, send steering, answer pending requests, manage goals, inspect
  agents, and select the next turn's model through the browser gateway.
- Return JSON null for an absent or cleared live goal and recover per-agent
  token usage from terminal events when earlier events fall outside the read window.

Uses the existing 0.4.0 database schema and dependencies.

## 0.4.0 — bidirectional Codex App Server sessions

- Run managed sessions over private stdio JSON-RPC. Resume existing Codex
  threads and preserve session history and turn receipts.
- Add live steering, interruption, questions, native approval decisions,
  Plan Mode, goal controls, and between-turn model and effort selection.
- Show live progress and sub-agent activity in backend history and Telegram.
  Record token usage by agent and aggregate the observed contributions.
- Allow native escalation only in an independently isolated runner. Codex
  native approvals use a separate path from ProboxAI AI approvals.

No new database migration or dependency is required relative to 0.3.9.
See the [app2 rollout commands](Docs/release-0.4.0-rollout.md).

## 0.3.9 — browser model catalog management

- Expose Model Catalog through the browser gateway for operators with
  `settings.manage` on the installation allowlist.
- Support conditional catalog edits and repair of an unavailable model selection
  on an idle session, preserving the thread and prior turns.
- Verify the running catalog gateway during browser-enabled deployments before
  accepting the candidate. No new migration or Codex build is required from 0.3.8.

## 0.3.8 — managed model catalog

- Manage model availability, priority, reasoning efforts and retirement through
  an installation-wide, operator-only API backed by PostgreSQL.
- Publish a shared, versioned JSON catalog for backend session selection, Telegram
  and the compatible Codex CLI. Support OpenAI, Anthropic and Google DeepMind for
  new sessions and retain saved model selections for existing sessions.

The release requires the additive managed-model migration and a catalog-compatible
Codex build for runner parity. See the [app2 rollout notes](Docs/release-0.3.8-rollout.md).

## 0.3.7 — session activity, Telegram tracking and browser workspace access

- Include bounded tool activity snapshots in authorized session history and
  SSE, with command output, MCP details, file diffs and supported image previews.
  Wake local SSE readers when runner events commit. The app-server transport
  adds live provider deltas when explicitly enabled.
- Add opt-in Telegram live trackers and recent-session widgets. Send each
  completed turn's final answer separately with MarkdownV2 formatting.
- Allow authorized browser access to revisioned profile edits and receipts,
  avatar previews, project directory reads and published article content.
  Published article trees also include document titles.

One additive Telegram tracker migration is required relative to v0.3.6.
See [app2 rollout and activation checks](Docs/release-0.3.7-rollout.md).

## 0.3.6 — newest-first session history and browser origins

- Add opt-in backward pagination to persisted session history. Read the newest
  events first, then request older pages within the first page's fixed high-water
  boundary. Preserve assigned-manager authorization and explicit missing-history
  errors; existing ascending history and SSE contracts remain unchanged.
- Support multiple exact browser frontend origins through
  `BROWSER_SESSION_ORIGINS`, with precedence over the legacy singular setting.
  Retain same-origin proxies, CSRF, JSON, Fetch Metadata and secure cookie checks;
  reject mixed HTTP/HTTPS and require HTTPS for all production origins.
- Add origin validation, backward-history and HTTP pagination regression coverage.

No new migrations or dependencies relative to v0.3.5. Additional frontend origins
require explicit backend configuration and same-origin proxy routing. See
[rollout notes](Docs/release-0.3.6-rollout.md). Preparation and Git publication do
not prove production deployment.

## 0.3.5 — project task boards and member rosters

- Add opt-in unified original/shared task queries with destination-local status,
  filtered counts, generation-bound pagination and canonical completion readback.
  Existing queries retain their original-only default.
- Persist card positions and support revision-safe placement on original/shared
  workflow moves, including neighbor validation and durable retry recovery.
- Add authenticated board SSE invalidations backed by persisted state, with
  current membership, session revocation and credential expiry checks.
- Expose fresh audience-authorized assignee avatars and project member rosters.
  Project-list photos require projects.read-all plus profile audience permission;
  ordinary project members receive roster names without photo metadata.
- Extend the browser proxy for task-board operations and avatar content, retaining
  authentication, CSRF and upstream permission checks; document frontend behavior.

One additive card-position migration is required relative to v0.3.4. Deploy the
backend and browser proxy together; frontend rollout and SSE capacity acceptance
remain separate. See [rollout notes](Docs/release-0.3.5-rollout.md). Preparation and
Git publication do not prove production deployment.

## 0.3.4 — rolling browser sessions and device authentication

- Add explicitly opted-in rolling browser sessions with a default 90-day
  inactivity window, foreground activity renewal and no default calendar cap.
  Clients without the rolling policy header retain capped browser sessions.
- Rotate browser-managed refresh credentials atomically, retain consumed hashes
  for replay detection, and support retained encryption keys during key rotation.
- Add owned-device listing/revocation, account-wide revocation and current device
  checks for newly issued JWTs and both persisted SSE paths. Direct-client refresh
  retains its existing fixed, nonrotating contract.
- Require recent authentication for sensitive administration and device revocation;
  add password confirmation and session-bound Telegram OTP confirmation for
  passwordless accounts without introducing a new login or password bypass.
- Document client activity/deadline handling, step-up, retention and rollback gates.

Two additive migrations are required relative to v0.3.3. Existing sessions retain
their deadlines; frontend rolling-policy integration remains a separate gate.
See [rollout notes](Docs/release-0.3.4-rollout.md). Preparation and Git publication
do not prove production deployment.

## 0.3.3 — browser authentication and article coordination

- Add anonymous browser registration and password recovery through existing OTP
  validation, with encrypted server-side purpose tokens and session-bound handles.
  Retain Origin, CSRF, JSON and original account authorization requirements.
- Allow browser project creation submissions, outcome readback and read-only
  department/template selectors; document authentication and project flows.
- Freeze and validate one combined article comparison before KEEP_BOTH voting.
  Preserve common text once, exact contribution history and valid forest changes;
  reject incompatible or oversized combined results without truncation.
- Bound pending review batches to two authors and two active versions. Reject
  excess batches for coordination while retaining drafts, snapshots and history.
- Include the deterministic history-cursor tampering test from 0.3.2.

Two additive migrations are required relative to v0.3.1 and v0.3.2. Browser
sessions remain opt-in; publication does not activate production configuration.
Existing release tags remain immutable. See [rollout notes](Docs/release-0.3.3-rollout.md).
Git publication does not prove deployment.

## 0.3.2 — deterministic history cursor tampering test

- Change an actual authentication-tag bit in the group-history cursor rejection
  test, then encode the altered bytes canonically. Replacing the final characters
  with AA occasionally left a valid random token unchanged, causing a false
  failure during server deployment preparation.
- Retain key-rotation, version, round-trip, nonce, length and bound checks. Cursor
  encryption, validation and runtime behavior are unchanged; no checks are skipped.

No new migrations, dependencies or production configuration relative to v0.3.1.
Earlier release tags remain immutable. Publication does not prove deployment.

## 0.3.1 — bounded deployment test memory

- Run Jest in one child worker and recycle it after a suite exceeds the 128 MB
  idle-memory threshold. Remove runInBand, which retains the whole run in the
  coordinator process and prevents worker recycling.
- Transpile test files with isolated ts-jest compilation; retain the separate
  strict whole-project typecheck in both precommit and deployment preparation.
- Use the previously verified 30-second Jest case budget for native helper tests.
  No application, database or native-helper timeout or assertion is weakened.
- Apply this configuration to ordinary pnpm test, including server deployment
  preparation and local commit hooks. The 0.3.0 server attempt exhausted Node's
  roughly 2 GB heap during Jest before build, migration readiness or runtime cutover.

No runtime API, dependency, schema or deployment credential change. No new
migrations relative to v0.3.0; the 21-migration delta from v0.2.2 still applies.
The immutable v0.3.0 release remains preserved. Publication does not prove deployment.

## 0.3.0 — stable backend release

- Promote the merged development contracts to a stable package release, preserving
  their original tracked introduction versions and foundation/supported scope.
- Include task creation retry/readback, project-scoped session queries, current
  task assignee/workflow display, shared manual availability, atomic Profile Save,
  and case-insensitive Contact revocation fixes from the development checkpoints.
- Include the later browser session/CSRF boundary, durable session intent and
  follow-up recovery, current project authority, shared human tasks/checklists,
  group admission/text/history/reactions, article draft/review/publication
  foundations, and bounded file Trash recovery. Native directory restoration is
  limited to the documented Windows runtime and NTFS configuration.
- Restore the machine-readable release catalog from the committed feature
  availability document and explicitly track it despite the general Docs JSON
  ignore rule. Fresh checkouts now validate and regenerate the same release data.
- Correct the article regression assertion for a request made after account
  revocation: the existing authentication guard returns 401. Revocation during
  an already authenticated approval still returns 403; runtime behavior is unchanged.

There are 21 added migrations relative to `v0.2.2`. The production migration ledger,
backup, writer coordination and explicit migration procedure must be verified
before runtime cutover. Browser sessions remain opt-in; this release does not
activate unfinished agent domains or claim complete product workflows. Existing
development handoff statements describe their original checkpoints, not this
release's publication or deployment status. Git publication is not deployment.
See the [0.3.0 rollout notes](Docs/release-0.3.0-rollout.md).

## 0.3.0-dev.10 — verified API documentation handoff

- Export all 160 registered local operations and their source-derived DTO/security
  contracts without starting application services or running workflows.
- Prepare deduplicated documentation for the existing private Postman workspace:
  preserve 81 saved scenarios, add 80 missing operations, keep environment values
  and credentials untouched. Validate refs, placeholders and request templates.
- Record remaining product/security/storage decisions and backend/UI boundaries.

External synchronization is blocked by automatic approval review: the first
collection replacement was rejected and no write succeeded. The exact local
artifacts and pending plan are in [the API handoff](Docs/api/README.md).
No push, public publishing, deployment or production migration.

## 0.3.0-dev.9 — atomic Profile Save

- Add coherent edit read and guarded whole-Save commit/readback for profile fields,
  supplied privacy and optional shared manual availability in one transaction.
- Cover legacy and internal writers with an aggregate generation; preserve
  standalone status revision/errors and truthful human mutation history.
- Add minimal private root receipts for exact retries and unknown-outcome recovery.

Additive migration20261016020000 preserves existing content, policies and status
history. Frontend/Figma wiring and agent activation remain unfinished. See
[contract](Docs/atomic-profile-save-contracts.md) and [UI handoff](Docs/backend-ui-handoff.md).
No push, deployment or production migration.

## 0.3.0-dev.8 — shared manual availability and UI handoff

- Add self read/set/clear and public read for one shared Available/Away/Busy value.
  No selected default, audience-specific rule or automatic presence inference.
- Coordinate human writes with revisions, request receipts and truthful employee
  history; exact retries never overwrite a newer status. Agent execution stays off.
- Retain legacy STATUS audience metadata without applying it to shared availability;
  other profile privacy remains independent. Add the ongoing backend/UI handoff.

Additive migration20261016010000 has no user/policy/grant backfill. Custom text,
badge symbols, expiry and coordinated main-profile/status Save remain unfinished.
See [status contract](Docs/shared-manual-status-contracts.md) and
[UI impact](Docs/backend-ui-handoff.md). No deployment or live credentials.

## 0.3.0-dev.7 — inactive delegated bio domain foundation

- Model trusted employee/agent separation, exact manual approval, revision-safe
  bio changes, frozen replay and actual-actor history behind mandatory ports.
- Model separate content/privacy scopes, one-time owner permission snapshots and
  permanent downward removal; human overwrite clears the current AI badge.
- Missing identity or atomic persistence fails closed. No production adapters,
  routes, Nest registration, credentials or migration; current writers unchanged.

In-memory tests prove domain rules and simulated transactions only. Activation
requires real agent authentication, persistence, coordinated human writers and
permission-loss hooks together; no live functionality or checklist closure is
claimed. See [activation boundaries](Docs/delegated-bio-foundation-contracts.md).

## 0.3.0-dev.6 — task text limit compatibility

- Preserve existing creation limits on human detail edits: title240 and
  description16000, using shared limits and the same class-validator length
  semantics in DTOs and service guards. Valid existing Unicode text can round-trip.
- Keep checklist title200, execution-only criteria8000, title trimming and
  nonblank checks, ownership, revisions and frozen replay contracts unchanged.

This fixes TASK04's bounded text-limit compatibility gap. No migration, new
permission, provider or profile policy is introduced. See the
[text limit contract](Docs/task-text-limit-contracts.md).

## 0.3.0-dev.5 — recoverable task creation

- Add optional requestId to existing POST/tasks: same owner/workspace/key and
  canonical input replay the original201 task; changed reuse conflicts409.
- Atomically store a narrow frozen receipt with the task. Create-only owners
  can reconcile through GET/tasks/creations/:requestId without task-read grants.
- Preserve legacy no-key behavior, field limits and creator/execution-manager
  defaults. Recheck current creation authority under the workspace lock.

Additive migration20261016000000 adds opt-in receipts without backfill or grants;
fresh and legacy-data isolated migration checks passed. This closes TASK04's
bounded uncertain-create recovery subset, not new project-task creation or the
full Task Manager. See [recovery contract](Docs/task-creation-recovery-contracts.md).

## 0.3.0-dev.4 — task identity in project session queries

- Add current task identity/title and explicit board project ID only to the
  existing project-filtered assigned-session index. Reuse current project
  membership, session-read, assigned-manager and workspace checks.
- Preserve global/task-only summaries, session keyset ordering/cursors and saved
  execution context. Select only page task IDs/titles in the same snapshot;
  expose no project label, description, criteria or new capability guarantee.

This closes MAIN01's bounded project-session task-identity subset. Broader Home
feeds, project-label/capability composition and complete counts remain open.
No migration, new permission or agent/profile policy is introduced. See the
[task identity contract](Docs/project-session-task-identity-contracts.md).

## 0.3.0-dev.3 — public task assignee identities

- Include current allowlisted public names on fresh member-only human task
  detail, list and query items, shared by task and checklist assignee IDs.
- Reuse structured names and verbatim legacy display fallback, without private
  aliases, profile fields or invented avatar delivery. Retained inactive or
  foreign-workspace IDs have no hydrated identity.
- Preserve frozen mutation/audit responses, assignment eligibility and task query
  generation. Public identity is current per-page display metadata.

This closes the public-name read subset of TASK04/TASK05 only. No migration,
new grant or profile/status policy is introduced. See the
[assignee identity contract](Docs/task-assignee-identity-contracts.md).

## 0.3.0-dev.2 — human task workflow display

- Add current `workflowStatus` to member-only human task detail, compatibility list
  and bounded query items, sharing the board's allowlisted identity, label, semantic
  color, position and fixed palette. No additional board or management grant.
- Keep frozen mutation/audit responses and legacy execution-task contracts unchanged;
  no historical snapshot rewrite or runner-status inference.
- Match status-name validation to the existing 120-Unicode-code-point database
  boundary, preserving valid astral names and rejecting oversized presentation
  sequences before writes. Unknown display metadata fails unavailable.

This closes TASK02's resolved per-task workflow-display subset, with no migration,
new colors, publication, deployment or profile policy. See the
[workflow display contract](Docs/task-workflow-display-contracts.md).

## 0.3.0-dev.1 — explicit project-task session query

- Add an optional `projectId` filter to the existing assigned-session index,
  using the task's explicit board/project association and current project
  membership alongside existing assignment, workspace and session-read checks.
- Intersect task/status filters, bind project-scoped cursors to canonical identity,
  preserve unfiltered cursor compatibility and the existing minimal response.
  Saved execution project/cwd never substitutes for the board association.
- Verify membership/assignment/workspace revocation, archives, broad-grant denial,
  execution-context separation, validation and OpenAPI through isolated HTTP tests.
  No migration, new grant, runner action or production change is introduced.

This closes the bounded MAIN01 project-task query subset; broader Home feeds,
counts and action/capability composition remain incomplete. See
[project session query contract](Docs/project-session-query-contracts.md).

## 0.2.3-dev.1 — profile Contact revocation correction

- Remove caller-owned directed Contact grants and private aliases with
  case-insensitive UUID matching. A valid uppercase or mixed-case DELETE can no
  longer report success while leaving Contacts-only biography or birthday access.
- Revoke matching historical text spellings without rewriting account identities;
  preserve other owners' Contacts and all separately selected audience policies.
- Cover actual HTTP/PostgreSQL redaction after removal, repeated requests,
  historical references, authentication and validation. No schema migration or
  new profile/status/default policy is introduced. See
  [contract and verification](Docs/profile-contact-revocation-contracts.md).

Local development checkpoint only. No push, deployment or production action.

## 0.2.2 — concurrent profile test-server lifetime

- Give the self-profile HTTP suite an explicitly listening loopback server for its
  entire lifetime. Supertest no longer owns a temporary listener that it can close
  after the first response while the eight-request batch is still in flight.
- Await every concurrent read with allSettled before asserting success, preventing
  pending reads after a transport failure from consuming a later test's one-shot
  authentication mock. Preserve all response, side-effect and strict404 assertions.
- Address app2's Node22 preparation failure in the concurrent status read and its
  following workspace-change check. Preparation stopped before migrations or a
  runtime switch; the 0.1.0 backend remained active.

This patch changes test infrastructure and release metadata, with no API or schema
change. The original 20-migration rollout and immutable earlier tags are preserved.

## 0.2.1 — deterministic deployment package manager

- Pin `pnpm@10.13.1`, the version used by local release verification, in
  package.json so an immutable candidate cannot select an unrelated global version.
- Pass noninteractive Corepack download settings through the scrubbed preparation
  environment, disable latest-version lookup and automatic package metadata edits,
  and assert those settings in the deployment sandbox.
- Address app2's failed 0.2.0 preparation: Corepack selected pnpm12.11.2, prompted
  for download and then could not find its cached launcher. The failure happened
  before production migrations or a runtime switch; the 0.1.0 baseline stayed active.

This patch adds no schema migration. The original 20-migration rollout still applies.
The immutable `v0.2.0` tag is preserved.

## 0.2.0 — stable release

- Promote the bounded backend contracts from `0.2.0-dev.1` and deployment tooling
  from `0.2.0-dev.2` to a stable package version. Preserve each feature's original
  introduction reference and foundation/supported scope.
- Support the existing ordered systemd environment-file list in the deployment
  CLI, including private-file validation, configuration checks and read-only
  candidate migration status. Retain the single-file configuration contract.
- Document the app2 baseline cutover, exact runtime paths and recovery procedure.
- Rollout from baseline `0.1.0` requires 20 database migrations, duplicate-draft and
  default-department preflight, a verified database backup, and coordinated shutdown
  of old writers/executors. Migrations add permission definitions without granting
  them to existing roles. No seed or automatic data reconciliation is included.

Release preparation is not proof of production deployment. See the
[rollout procedure](Docs/release-0.2.0-rollout.md).

## 0.2.0-dev.2 — deployment tooling checkpoint

- Linux/systemd CLI for help/status/logs, backend-only stop/resume and main-only
  restart/deploy through isolated build/test, read-only migration readiness,
  bounded health/version verification and known-good runtime rollback.
- Protect dirty/divergent source, serialize lifecycle operations, scrub build
  credentials and retain private diagnostics/failed candidates. No automatic
  migrations, seeds, service-unit edits or destructive schema commands.
- Bash syntax, ShellCheck and mocked/sandboxed lifecycle/configuration regressions
  are part of the actual precommit hook. Production service integration and
  operator-controlled one-time release-directory setup remain unverified.
- Archive release consistency validation supports manifests produced from verified
  Git commits without requiring a .git directory inside immutable release artifacts.

No production deployment or database migration was performed. Progress belongs to
dev; stable production release selection is separate. See [CLI contract](Docs/deployment-cli.md).

## 0.2.0-dev.1 — development checkpoint

First tracked backend gap checkpoint for dev; commit and tag only after verification.
Not deployed. The release tag identifies the actual implementation commit; this
entry records the implementation scope, not historical introduction dates.

- Self identity, independent creation/profile names, optional bio, profile audiences,
  directed contacts, private aliases and safe account discovery.
- Administrative lifecycle/role revisions; department/template validation and
  concurrency; typed command arguments and effective upload contracts.
- Durable project creation, enqueue recovery and deletion outcomes; archive and
  member-only human task visibility; permitted active-workspace member picker.
- Human task workflow statuses, assignments, checklists/deadlines/order, plain
  comments, priority and bounded filtered/sorted queries with scoped summaries.
- Durable session acceptance/replay/state, assigned-session index, saved execution
  context, initialization event recovery and canonical assistant text.
- Creator-only chat group metadata and creation receipt recovery. Conversations,
  invitations, agent identity and history delivery remain incomplete.
- Contract review removes worker paths/leases/raw errors from ordinary project
  initialization summaries and fixes case-insensitive deletion retry identity and
  concurrent request-reuse validation. File recovery remains partial for external
  writers and unselected restoration/expiry policies.
- Semantic version catalog, generated feature availability and precommit consistency
  checks. Release versions do not change /api/v1 compatibility routing.

See [feature availability](Docs/backend-feature-availability.md) for exact bounded
contracts and evidence. Verification is recorded in the commit message and local
contract review record; no production migration or deployment is implied.

## Baseline: package snapshot 0.1.0

Observed at `31fdd5a9d9a9bf19d6268c24504496bb54b75e2a`. There were no release tags.
Historical feature introduction versions and deployment history are unknown;
this is a documented code baseline, not a fabricated historical release.
