# Backend feature availability

Generated from package.json and backend-release-catalog.json. Run `pnpm release:docs` to update; `pnpm release:check` verifies consistency.

Current package release: **0.26.0**. Dev prereleases are progress snapshots, not production deployments. URL compatibility remains **/api/v1**.

Baseline package snapshot: 0.1.0 at commit `31fdd5a9d9a9bf19d6268c24504496bb54b75e2a`. Observed package snapshot only. Legacy feature introduction versions and release/deployment history are unknown.

Available since refers to the first tracked Git release containing this bounded backend contract. A foundation does not close its larger checklist feature. Each release tag resolves to the actual implementation commit; no historical introduction version is inferred.

| Feature / bounded contract                                                                  | Available since | Scope      | Evidence                                                       |
| ------------------------------------------------------------------------------------------- | --------------- | ---------- | -------------------------------------------------------------- |
| English, Russian and Uzbek interface preferences across signed-in devices                   | 0.22.0          | supported  | [Contract](../Docs/browser-auth-creation-transport.md)         |
| Atomic account lifecycle and role changes                                                   | 0.2.0-dev.1     | supported  | [Contract](../Docs/admin-atomicity-contracts.md)               |
| Project agent notifications, account subscriptions, display and read receipts               | 0.12.1          | supported  | [Contract](../Docs/notifications.md)                           |
| Private alerts for agent failures, delayed work and unconfirmed stops                       | 0.13.0          | supported  | [Contract](../Docs/notifications.md)                           |
| Earlier uploads, evidence reuse and recovery from repeated searches                         | 0.13.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Localized Telegram fallback for unconfirmed project agent alerts                            | 0.12.1          | supported  | [Contract](../Docs/notifications.md)                           |
| Canonical article publication                                                               | 0.3.0           | foundation | [Contract](../Docs/article-canonical-publication-contracts.md) |
| Article conflict ballots                                                                    | 0.3.0           | foundation | [Contract](../Docs/article-conflict-ballot-contracts.md)       |
| Spaces draft grouping, deletion and article text up to 10,000,000 UTF-16 units              | 0.15.0          | supported  | [Contract](../Docs/article-private-draft-contracts.md)         |
| Frozen keep-both comparison and bounded pending article coordination                        | 0.3.3           | foundation | [Contract](../Docs/article-keep-both-coordination.md)          |
| Private article drafts and independent reading order                                        | 0.3.0           | foundation | [Contract](../Docs/article-private-draft-contracts.md)         |
| Article proposal foundations                                                                | 0.3.0           | foundation | [Contract](../Docs/article-proposal-foundations-contracts.md)  |
| Owner removal of published Spaces articles with child and history preservation              | 0.15.0          | supported  | [Contract](../Docs/article-canonical-publication-contracts.md) |
| Snapshot article publication review and electorate decisions                                | 0.3.0           | foundation | [Contract](../Docs/article-publication-review-contracts.md)    |
| Article reviewer resolution                                                                 | 0.3.0           | foundation | [Contract](../Docs/article-reviewer-resolution-contracts.md)   |
| Atomic human Profile Save with stale-draft protection and whole-operation receipts          | 0.3.0-dev.9     | supported  | [Contract](../Docs/atomic-profile-save-contracts.md)           |
| Credential rejection versus authentication availability                                     | 0.2.0-dev.1     | supported  | [Contract](../Docs/authentication-availability-contracts.md)   |
| Browser submission of saved drafts, reviewer selection, ballots and publication             | 0.12.0          | supported  | [Contract](../Docs/browser-article-reviews.md)                 |
| Browser registration, recovery and keyed project creation transport                         | 0.3.3           | foundation | [Contract](../Docs/browser-auth-creation-transport.md)         |
| Browser live session controls and native goal startup                                       | 0.4.1           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Operator Model Catalog and saved model selection repair through the browser gateway         | 0.3.9           | supported  | [Contract](../Docs/MODEL_PROVIDER_SESSION_MANAGEMENT.md)       |
| Browser creation and revision of private Spaces drafts                                      | 0.4.1           | supported  | [Contract](../Docs/article-private-draft-contracts.md)         |
| Browser avatar uploads, contact selection and presence privacy settings                     | 0.4.3           | supported  | [Contract](../Docs/profile-privacy-foundations.md)             |
| Project file previews, browser file operations and Trash restore availability               | 0.4.15          | supported  | [Contract](../Docs/release-0.4.15-rollout.md)                  |
| Unified task board queries, card placement, invalidation streams and assignee avatars       | 0.3.5           | foundation | [Contract](../Docs/frontend/tasks.md)                          |
| Browser cookie sessions with CSRF and bounded proxy admission                               | 0.3.0           | foundation | [Contract](../Docs/browser-session-local-implementation.md)    |
| Exact browser frontend origin allowlist with secure same-origin proxies                     | 0.3.6           | supported  | [Contract](../Docs/browser-session-origins.md)                 |
| Browser access to profile edits, project directory and published Spaces                     | 0.3.7           | supported  | [Contract](../Docs/release-0.3.7-rollout.md)                   |
| Active-human group metadata and creator-only retry/readback                                 | 0.2.0-dev.1     | foundation | [Contract](../Docs/chat-group-metadata-contracts.md)           |
| Independent checklist deadlines and whole-list ordering                                     | 0.2.0-dev.1     | supported  | [Contract](../Docs/checklist-order-contracts.md)               |
| Inactive domain rules for owner-approved delegated bio edits                                | 0.3.0-dev.7     | foundation | [Contract](../Docs/delegated-bio-foundation-contracts.md)      |
| Systemd deployment CLI and sandbox lifecycle verification                                   | 0.2.0-dev.2     | foundation | [Contract](../Docs/deployment-cli.md)                          |
| Optional independent review of shared tasks, managed Sessions and output checkpoints        | 0.5.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Private agent uploads, linked library revisions, document analysis and report downloads     | 0.7.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Delegated inspection of approved public pages in disposable Chromium                        | 0.5.0           | foundation | [Contract](../Docs/project-employee.md)                        |
| Sponsor-approved local weekday schedules with end dates and occurrence limits               | 0.7.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Contextual intake, acknowledgement before work, independent chat and assignment corrections | 0.5.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Model-led follow-up suggestions and comparisons with automatic task reviews                 | 0.18.0          | foundation | [Contract](../Docs/employee-followup-pilot.md)                 |
| Optional OpenAI and Google DeepMind decision providers with per-agent fallback controls     | 0.18.0          | supported  | [Contract](../Docs/employee-decisions.md)                      |
| Continue from answers, revise private drafts and append verified media revisions            | 0.5.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Find and resend the original private file revision after rechecking access                  | 0.18.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Review matching Image Editor assignments together and deliver each verified PNG separately  | 0.18.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Always-on agent inbox subscriptions and incremental conversation and settings reads         | 0.9.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Sponsor-owned memory, source-linked retrieval and optional project-scoped semantic search   | 0.5.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Agent emoji acknowledgments on owner messages in inbox snapshots and updates                | 0.17.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Link agent messages and explicit answers to the exact readable work step                    | 0.16.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Private PDF reports on workers configured with the local renderer                           | 0.18.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Model-led turns with durable work and scoped evidence, enabled for all agents in 0.20.0     | 0.17.0          | foundation | [Contract](../Docs/project-employee.md)                        |
| Coding delegation in the owner's project with the normal Session runner and plugins         | 0.8.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Numbered answers and file replies to pending agent questions                                | 0.7.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Read-only clarification when the agent cannot interpret a request after retry               | 0.14.1          | supported  | [Contract](../Docs/project-employee.md)                        |
| Owner-scoped background run history, schedule filters and activity details                  | 0.12.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Owner inbox decisions for eligible live Session tool requests                               | 0.8.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Revise a proposed Session’s model or reasoning effort before launch                         | 0.19.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Per-task Session model, thinking effort and permission choices                              | 0.8.0           | supported  | [Contract](../Docs/project-employee.md)                        |
| Read-only board checks and scheduled task reports when matches change                       | 0.12.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Priority, deadlines and bounded human task queries                                          | 0.2.0-dev.1     | supported  | [Contract](../Docs/exact-deadline-sort-contracts.md)           |
| Deletion identity/readback and recoverable local boundaries                                 | 0.2.0-dev.1     | foundation | [Contract](../Docs/file-deletion-journal-contracts.md)         |
| Durable file Trash restore and expiry coordination                                          | 0.3.0           | foundation | [Contract](../Docs/file-trash-recovery-contracts.md)           |
| Explicit group admissions and current membership authority                                  | 0.3.0           | foundation | [Contract](../Docs/group-admission-contracts.md)               |
| Frozen group history visibility boundaries                                                  | 0.3.0           | foundation | [Contract](../Docs/group-message-history-contracts.md)         |
| Own visible group message reactions                                                         | 0.3.0           | foundation | [Contract](../Docs/group-message-reactions-contracts.md)       |
| Admitted human group text with keyed retry recovery                                         | 0.3.0           | foundation | [Contract](../Docs/group-text-sending-contracts.md)            |
| Human task edits, assignees, checklists, comments and moves                                 | 0.2.0-dev.1     | foundation | [Contract](../Docs/human-task-collaboration-contracts.md)      |
| Optional plain bio, limit1000 and private default                                           | 0.2.0-dev.1     | supported  | [Contract](../Docs/human-task-query-bio-evidence.md)           |
| Image Editor project root access, installation defaults and sandboxed plugin shells         | 0.4.10          | supported  | [Contract](../Docs/project-plugins.md)                         |
| Image Editor tool readiness for turns that request it                                       | 0.4.9           | supported  | [Contract](../Docs/project-plugins.md)                         |
| Bounded initialization event recovery                                                       | 0.2.0-dev.1     | supported  | [Contract](../Docs/initialization-event-readback-contracts.md) |
| In-place updates for a managed Image Editor Marketplace package                             | 0.4.15          | supported  | [Contract](../Docs/project-plugins.md)                         |
| Shared media Session queue with two execution slots and bounded startup retries             | 0.23.0          | supported  | [Contract](../Docs/managed-project-library.md)                 |
| Read-only pinned inputs and preflight diagnostics for Video and Image Editor Sessions       | 0.21.1          | supported  | [Contract](../Docs/managed-project-library.md)                 |
| Single-file receipts and export verification for delegated Image Editor and Video work      | 0.24.0          | supported  | [Contract](../Docs/managed-project-library.md)                 |
| Configured, supported and effective Session inputs per model                                | 0.10.0          | supported  | [Contract](../Docs/session-app-server.md)                      |
| Project library, revision approvals and isolated job workspaces                             | 0.4.14          | supported  | [Contract](../Docs/managed-project-library.md)                 |
| Installation-wide model and reasoning effort management with a shared Codex catalog         | 0.3.8           | supported  | [Contract](../Docs/MODEL_PROVIDER_SESSION_MANAGEMENT.md)       |
| Isolated plugin shells on hosts that deny private procfs mounts                             | 0.4.11          | supported  | [Contract](../Docs/release-0.4.11-rollout.md)                  |
| Project-scoped Context plugin with read-only overview, search, source reads and timelines   | 0.7.0           | supported  | [Contract](../Docs/project-plugins.md)                         |
| Profile audiences, directed contacts and private aliases                                    | 0.2.0-dev.1     | supported  | [Contract](../Docs/profile-picker-contracts.md)                |
| Self birthday and independently authorized date parts                                       | 0.2.0-dev.1     | foundation | [Contract](../Docs/profile-privacy-foundations.md)             |
| Owner-scoped send receipts and acknowledgements                                             | 0.25.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Pinned Telegram recipients, inbox-only delivery and per-message status                      | 0.26.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Receipt checks for declared outcomes and explicit PDF requests                              | 0.25.0          | foundation | [Contract](../Docs/proactive-agent-conversation.md)            |
| Scoped project edits and exact owner approval for protected moves to Trash                  | 0.25.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Permission-checked inbox snapshots, image thumbnails and video posters                      | 0.23.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Durable failure explanations and updates after recovery                                     | 0.25.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| One-time waits that resume an assignment after a deadline and its prerequisites             | 0.21.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Optional isolated project builds and offline browser checks                                 | 0.26.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Ordered corrections to queued and running Sessions with per-instruction receipts            | 0.24.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Personal notes with authorship, categories and source access checks                         | 0.22.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Opt-in project plugin calls with member connections and single-call reviews                 | 0.22.0          | supported  | [Contract](../Docs/project-plugins.md)                         |
| One primary model with private delegation, relevant memory and two work priorities          | 0.20.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Two-way private reactions and corrections in separate replies                               | 0.26.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| On-demand status and model-selected updates for long assignments                            | 0.20.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Optional Decisions filtering for progress reviews after subagent findings                   | 0.21.0          | supported  | [Contract](../Docs/employee-decisions.md)                      |
| Project path receipts and version checks for reviewed file changes                          | 0.26.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Session follow-ups and recovery from eligible Image Editor failures                         | 0.21.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Automatic launch of delegated Sessions within workspace permissions                         | 0.21.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Opt-in private Telegram conversations with project agents, files, questions and approvals   | 0.21.0          | supported  | [Contract](../Docs/project-employee.md)                        |
| Archive retention and member-only human task reads                                          | 0.2.0-dev.1     | supported  | [Contract](../Docs/project-archive-human-task-contracts.md)    |
| Durable project creation outcome and retry readback                                         | 0.2.0-dev.1     | supported  | [Contract](../Docs/project-creation-readback-contracts.md)     |
| Personal project agent, delegated work, reviews and schedules                               | 0.4.16          | supported  | [Contract](../Docs/project-employee.md)                        |
| Continuous agent dispatch, automatic recovery and optional unattended execution             | 0.4.18          | supported  | [Contract](../Docs/project-employee.md)                        |
| Claude image Sessions with an offline project Image Editor worker                           | 0.4.19          | supported  | [Contract](../Docs/project-employee.md)                        |
| Scoped agent media Sessions and verified Project Files delivery                             | 0.4.18          | foundation | [Contract](../Docs/project-employee.md)                        |
| Shared provider credentials for project agents                                              | 0.4.17          | supported  | [Contract](../Docs/project-employee.md)                        |
| Setup enqueue failure reconciliation                                                        | 0.2.0-dev.1     | supported  | [Contract](../Docs/project-enqueue-recovery-contracts.md)      |
| Project-scoped Image Editor installation and workspace-bound editing                        | 0.4.6           | supported  | [Contract](../Docs/project-plugins.md)                         |
| Project list member names and audience-authorized read-all photos                           | 0.3.5           | supported  | [Contract](../Docs/frontend/projects.md)                       |
| Project plugin installations, personal connections and tool policies                        | 0.4.3           | supported  | [Contract](../Docs/project-plugins.md)                         |
| Permitted active-workspace project member discovery                                         | 0.2.0-dev.1     | supported  | [Contract](../Docs/project-member-picker-contracts.md)         |
| Current persisted project authority at mutation admission                                   | 0.3.0           | supported  | [Contract](../Docs/project-mutation-authority-contracts.md)    |
| Project plugin marketplace and member OAuth return through the browser gateway              | 0.4.5           | supported  | [Contract](../Docs/project-plugins.md)                         |
| Member-scoped session index for explicit project-board tasks                                | 0.3.0-dev.1     | supported  | [Contract](../Docs/project-session-query-contracts.md)         |
| Task identity in project session queries                                                    | 0.3.0-dev.4     | supported  | [Contract](../Docs/project-session-task-identity-contracts.md) |
| Create a project task and checklist in one transaction and recover the receipt on retry     | 0.19.0          | supported  | [Contract](../Docs/redis-and-task-views.md)                    |
| Compact task cards, counts and column pagination with optional Redis caching                | 0.19.0          | supported  | [Contract](../Docs/redis-and-task-views.md)                    |
| Portable PSD layer inspection and revision-pinned session annotations                       | 0.4.13          | supported  | [Contract](../Docs/psd-layer-annotation-contract.md)           |
| REST follow-up dispatch recovery and session read availability                              | 0.3.0           | supported  | [Contract](../Docs/rest-followup-recovery-contracts.md)        |
| Opt-in rolling browser sessions, device revocation and recent authentication                | 0.3.4           | foundation | [Contract](../Docs/rolling-authentication-contracts.md)        |
| Self-scoped identity and independent names                                                  | 0.2.0-dev.1     | supported  | [Contract](../Docs/self-profile-contract.md)                   |
| Stored self Telegram link readback                                                          | 0.2.0-dev.1     | supported  | [Contract](../Docs/self-telegram-link-contracts.md)            |
| Canonical assistant text reconstruction                                                     | 0.2.0-dev.1     | supported  | [Contract](../Docs/session-assistant-text-contracts.md)        |
| GPT-6.3 Astra audio input and optional Persistent reasoning                                 | 0.10.0          | supported  | [Contract](../Docs/session-app-server.md)                      |
| Session attachments for browser, REST and Telegram turns                                    | 0.4.8           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Bidirectional Codex sessions and live Telegram controls                                     | 0.4.0           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Permission-scoped project people and resource suggestions for session mentions              | 0.4.8           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Authorized saved project/directory execution context                                        | 0.2.0-dev.1     | supported  | [Contract](../Docs/session-directory-context-contracts.md)     |
| Durable turn acceptance, replay and terminal state                                          | 0.2.0-dev.1     | foundation | [Contract](../Docs/session-durability-contracts.md)            |
| Redacted error messages and HTTP status for failed Session turns                            | 0.13.0          | supported  | [Contract](../Docs/session-ui-event-catalogue.md)              |
| Atomic follow-up model selection and accepted model change history                          | 0.4.3           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Gemini audio and video inputs for Session turns and live edits                              | 0.10.0          | supported  | [Contract](../Docs/session-app-server.md)                      |
| Newest-first persisted session history with fixed-boundary older pages                      | 0.3.6           | supported  | [Contract](../Docs/session-assistant-text-contracts.md)        |
| Independent session approval mode and filesystem sandbox selection                          | 0.4.8           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Bounded assigned session index                                                              | 0.2.0-dev.1     | supported  | [Contract](../Docs/session-index-contracts.md)                 |
| Session inspector for the root checklist, goal, Plan Mode and captured Git summary          | 0.4.4           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Durable session intents, protected history and bounded retained projections                 | 0.3.0           | foundation | [Contract](../Docs/session-intent-history-contracts.md)        |
| Authorized tool activity snapshots with opt-in app-server streaming                         | 0.3.7           | supported  | [Contract](../Docs/session-command-disclosure-contracts.md)    |
| One-time MCP tool approvals for active sessions                                             | 0.4.2           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Runner permission preset discovery and follow-up sandbox preconditions                      | 0.4.4           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Session permission presets with isolated-runner enforcement                                 | 0.4.3           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Configurable Session run duration and a two-hour inactivity limit                           | 0.14.0          | supported  | [Contract](../Docs/session-app-server.md)                      |
| Session timeout reasons and durations in live events, history and archives                  | 0.14.0          | supported  | [Contract](../Docs/session-ui-event-catalogue.md)              |
| Redacted background command labels for an active root turn                                  | 0.4.4           | supported  | [Contract](../Docs/session-app-server.md)                      |
| Shared checklist tree admission and validation                                              | 0.3.0           | foundation | [Contract](../Docs/shared-checklist-tree-contracts.md)         |
| Shared human task reads and revision-safe collaboration                                     | 0.3.0           | foundation | [Contract](../Docs/shared-human-task-contracts.md)             |
| One shared manual availability with self revision and retry recovery                        | 0.3.0-dev.8     | supported  | [Contract](../Docs/shared-manual-status-contracts.md)          |
| Public identity on fresh human task reads                                                   | 0.3.0-dev.3     | supported  | [Contract](../Docs/task-assignee-identity-contracts.md)        |
| Transactional board revisions and live updates for project task views                       | 0.19.0          | supported  | [Contract](../Docs/redis-and-task-views.md)                    |
| Revision-safe project workflow statuses                                                     | 0.2.0-dev.1     | supported  | [Contract](../Docs/task-board-status-contracts.md)             |
| Opt-in task creation retry and readback                                                     | 0.3.0-dev.5     | supported  | [Contract](../Docs/task-creation-recovery-contracts.md)        |
| Human task edits preserve existing creation text limits                                     | 0.3.0-dev.6     | supported  | [Contract](../Docs/task-text-limit-contracts.md)               |
| Current workflow label and palette on member task reads                                     | 0.3.0-dev.2     | supported  | [Contract](../Docs/task-workflow-display-contracts.md)         |
| Telegram turn answers with opt-in live tracker and recent-session widgets                   | 0.3.7           | supported  | [Contract](../Docs/release-0.3.7-rollout.md)                   |
| Department/template response, validation and concurrency contracts                          | 0.2.0-dev.1     | supported  | [Contract](../Docs/template-department-contract-fixes.md)      |
| Video marketplace and Session budgets                                                       | 0.6.0           | supported  | [Contract](../Docs/video-plugin.md)                            |
| Bounded native Windows directory restoration                                                | 0.3.0           | foundation | [Contract](../Docs/windows-directory-restore-contracts.md)     |

## Release references

- **0.26.0**: `refs/tags/v0.26.0`, production, deployment-unverified.
- **0.25.1**: `refs/tags/v0.25.1`, production, deployment-unverified.
- **0.25.0**: `refs/tags/v0.25.0`, production, deployment-unverified.
- **0.24.0**: `refs/tags/v0.24.0`, production, deployment-unverified.
- **0.23.0**: `refs/tags/v0.23.0`, production, deployment-unverified.
- **0.22.0**: `refs/tags/v0.22.0`, production, deployment-unverified.
- **0.21.1**: `refs/tags/v0.21.1`, production, deployment-unverified.
- **0.21.0**: `refs/tags/v0.21.0`, production, deployment-unverified.
- **0.20.0**: `refs/tags/v0.20.0`, production, deployment-unverified.
- **0.19.0**: `refs/tags/v0.19.0`, production, not-deployed.
- **0.18.0**: `refs/tags/v0.18.0`, production, not-deployed.
- **0.17.0**: `refs/tags/v0.17.0`, production, not-deployed.
- **0.16.0**: `refs/tags/v0.16.0`, production, not-deployed.
- **0.15.0**: `refs/tags/v0.15.0`, production, not-deployed.
- **0.14.1**: `refs/tags/v0.14.1`, production, not-deployed.
- **0.14.0**: `refs/tags/v0.14.0`, production, not-deployed.
- **0.13.0**: `refs/tags/v0.13.0`, production, not-deployed.
- **0.12.1**: `refs/tags/v0.12.1`, production, not-deployed.
- **0.12.0**: `refs/tags/v0.12.0`, production, not-deployed.
- **0.11.0**: `refs/tags/v0.11.0`, production, not-deployed.
- **0.10.0**: `refs/tags/v0.10.0`, production, not-deployed.
- **0.9.1**: `refs/tags/v0.9.1`, production, not-deployed.
- **0.9.0**: `refs/tags/v0.9.0`, production, not-deployed.
- **0.8.2**: `refs/tags/v0.8.2`, production, not-deployed.
- **0.8.1**: `refs/tags/v0.8.1`, production, not-deployed.
- **0.8.0**: `refs/tags/v0.8.0`, production, not-deployed.
- **0.7.0**: `refs/tags/v0.7.0`, production, not-deployed.
- **0.6.4**: `refs/tags/v0.6.4`, production, not-deployed.
- **0.6.3**: `refs/tags/v0.6.3`, production, not-deployed.
- **0.6.2**: `refs/tags/v0.6.2`, production, not-deployed.
- **0.6.1**: `refs/tags/v0.6.1`, production, not-deployed.
- **0.6.0**: `refs/tags/v0.6.0`, production, not-deployed.
- **0.5.1**: `refs/tags/v0.5.1`, production, not-deployed.
- **0.5.0**: `refs/tags/v0.5.0`, production, not-deployed.
- **0.4.19**: `refs/tags/v0.4.19`, production, not-deployed.
- **0.4.18**: `refs/tags/v0.4.18`, production, not-deployed.
- **0.4.17**: `refs/tags/v0.4.17`, production, not-deployed.
- **0.4.16**: `refs/tags/v0.4.16`, production, not-deployed.
- **0.4.15**: `refs/tags/v0.4.15`, production, not-deployed.
- **0.4.14**: `refs/tags/v0.4.14`, production, not-deployed.
- **0.4.13**: `refs/tags/v0.4.13`, production, not-deployed.
- **0.4.12**: `refs/tags/v0.4.12`, production, not-deployed.
- **0.4.11**: `refs/tags/v0.4.11`, production, not-deployed.
- **0.4.10**: `refs/tags/v0.4.10`, production, not-deployed.
- **0.4.9**: `refs/tags/v0.4.9`, production, not-deployed.
- **0.4.8**: `refs/tags/v0.4.8`, production, not-deployed.
- **0.4.7**: `refs/tags/v0.4.7`, production, not-deployed.
- **0.4.6**: `refs/tags/v0.4.6`, production, not-deployed.
- **0.4.5**: `refs/tags/v0.4.5`, production, not-deployed.
- **0.4.4**: `refs/tags/v0.4.4`, production, not-deployed.
- **0.4.3**: `refs/tags/v0.4.3`, production, not-deployed.
- **0.4.2**: `refs/tags/v0.4.2`, production, not-deployed.
- **0.4.1**: `refs/tags/v0.4.1`, production, not-deployed.
- **0.4.0**: `refs/tags/v0.4.0`, production, not-deployed.
- **0.3.9**: `refs/tags/v0.3.9`, production, not-deployed.
- **0.3.8**: `refs/tags/v0.3.8`, production, not-deployed.
- **0.3.7**: `refs/tags/v0.3.7`, production, not-deployed.
- **0.3.6**: `refs/tags/v0.3.6`, production, not-deployed.
- **0.3.5**: `refs/tags/v0.3.5`, production, not-deployed.
- **0.3.4**: `refs/tags/v0.3.4`, production, deployment-unverified.
- **0.3.3**: `refs/tags/v0.3.3`, production, deployment-unverified.
- **0.3.2**: `refs/tags/v0.3.2`, production, deployment-unverified.
- **0.3.1**: `refs/tags/v0.3.1`, production, deployment-unverified.
- **0.3.0**: `refs/tags/v0.3.0`, production, deployment-unverified.
- **0.3.0-dev.10**: `refs/tags/v0.3.0-dev.10`, dev, not-deployed.
- **0.3.0-dev.9**: `refs/tags/v0.3.0-dev.9`, dev, not-deployed.
- **0.3.0-dev.8**: `refs/tags/v0.3.0-dev.8`, dev, not-deployed.
- **0.3.0-dev.7**: `refs/tags/v0.3.0-dev.7`, dev, not-deployed.
- **0.3.0-dev.6**: `refs/tags/v0.3.0-dev.6`, dev, not-deployed.
- **0.3.0-dev.5**: `refs/tags/v0.3.0-dev.5`, dev, not-deployed.
- **0.3.0-dev.4**: `refs/tags/v0.3.0-dev.4`, dev, not-deployed.
- **0.3.0-dev.3**: `refs/tags/v0.3.0-dev.3`, dev, not-deployed.
- **0.3.0-dev.2**: `refs/tags/v0.3.0-dev.2`, dev, not-deployed.
- **0.3.0-dev.1**: `refs/tags/v0.3.0-dev.1`, dev, not-deployed.
- **0.2.3-dev.1**: `refs/tags/v0.2.3-dev.1`, dev, not-deployed.
- **0.2.2**: `refs/tags/v0.2.2`, production, deployment-unverified.
- **0.2.1**: `refs/tags/v0.2.1`, production, deployment-unverified.
- **0.2.0**: `refs/tags/v0.2.0`, production, deployment-unverified.
- **0.2.0-dev.2**: `refs/tags/v0.2.0-dev.2`, dev, not-deployed.
- **0.2.0-dev.1**: `refs/tags/v0.2.0-dev.1`, dev, not-deployed.
