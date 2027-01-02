# Proactive agent reliability after v0.25.1

The 31 December 2026 live test used API v0.25.1 and frontend `84df508`. It recorded **7 passes, 4 partial results and 2 failures** for Astra in one private conversation. The three Carbon probes and one Neon probe encountered rate limits. Those four probes provide no evidence for comparing answer quality.

v0.25.1 brought the v0.25.0 conversation changes into production and fixed the delegated Linux CLI startup and directory restrictions. It included acknowledgements, keyed send receipts, quiet work, checks for declared outputs, independent chat, Session diagnostics and owner-reviewed Trash. See the [release history](../CHANGELOG.md) and [priority checklist](proactive-agent-priorities.md).

The checks below cover local changes prepared for [v0.26.0](release-0.26.0-rollout.md). The owner replaced case 05 with two-way emoji reactions in the private project inbox. A wording correction is a new message. An assignment revision can still change a document or an authorized project file.

## Priority comparison

Verification on 2 January 2027 used the local API and frontend, private synthetic data and disposable databases. The live provider was OpenAI `gpt-6.3-astra`. No change was published, no production migration ran and the Telegram transport was simulated. The December results below remain the last evidence from a deployed stack.

| Item  | What passed locally                                                                                                                                                                                                                                                                                                                                                  | Boundary of the evidence                                                                                                                                             |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| R1    | Reconnect gaps, old cursors, history pages, simultaneous reactions, reauthorization before a provider call and before commit                                                                                                                                                                                                                                         | The server checks the current binding and permissions again. Revocation cannot recall content already seen.                                                          |
| R2    | Four renderer crashes with a controlled endpoint and two against PostgreSQL. Restored file bytes, quotes, request identity, changed input and receipts. A delayed key response preserved a newer reply selection. Two tabs converged on one accepted request.                                                                                                        | Recovery needs a successful encrypted storage commit, the same browser login and project access within 24 hours. A missing receipt never triggers an automatic send. |
| R3    | Astra chose reactions on two announcements and answered two questions. Owner feedback changed, conflicted and cleared against the returned message. The browser reconciled a lost response.                                                                                                                                                                          | The deployed app and live Telegram integration still need separate acceptance.                                                                                       |
| R4    | In [two minutes of sustained failures](#sustained-outage) on each host, all 480 questions received a reply. All 144 queued jobs then recovered. A blocked maintenance sweep and a full work lease did not stop chat.                                                                                                                                                 | Synthetic load measures service behavior on the test host.                                                                                                           |
| R5–R6 | The [transition replay](../test/employee-issue-scenarios.ts) checked 104 failure or delay notices and 88 recovery receipts per language in English, Russian and Uzbek. A revoked grant parked the report. A recovered failure kept its original reaction.                                                                                                            | Localized fallback covers the recognized reason codes. A provider outage can still delay a free-form answer.                                                         |
| R7    | Killed and restarted workers, raced duplicate requests, interrupted browser uploads, checked ambiguous receipts and timed individual stages.                                                                                                                                                                                                                         | End-to-end delivery to an external network can remain unknown after a lost acknowledgement.                                                                          |
| S1    | Astra read a failed Session with three attempts and selected the requested model, effort and approval mode. Revoking access in two further Astra investigations blocked the diagnostic before provider dispatch or answer commit.                                                                                                                                    | The selection check stopped at the persisted proposal. It never launched a billable Session.                                                                         |
| S2    | Node and Python builds and tests wrote to disposable snapshots on Linux. The pinned CLI exercised a build and the offline Chromium check.                                                                                                                                                                                                                            | Four fixed recipes, selected files and trusted runtimes only. Missing isolation disables the feature.                                                                |
| S3    | Linux tests covered reviewed Trash, path and content changes, alternate links, concurrent writes, revocation and credential isolation. The pinned CLI ran on ARM64 and x86-64.                                                                                                                                                                                       | Check the exact release executable, service account and sandbox on the target host before rollout.                                                                   |
| M1–M2 | Tested answers, acknowledgements, clarifications, quiet work, silence, reactions, diagnosis, rejection and recovery. The [adapter tests](../test/employee-model.spec.ts) replay OpenAI, Anthropic and Gemini in three languages. The separate [behavior tests](../test/employee-behavior-live.ts) score methods, data and destinations with a real provider.         | Only Astra used paid inference. Scripted provider replies exercise validation and failure handling.                                                                  |
| A1    | Killed the worker after the acknowledgement transaction and before file work. Two replacement workers competed while five clients reused the key. One assignment, acknowledgement, outbox row for the acknowledgement and file survived.                                                                                                                             | Exactly-once applies to the committed logical receipt. Unknown external acceptance is never blindly replayed.                                                        |
| A2    | Validated mixed and plural outputs, names, MIME types, digests, private article revisions, board receipts, exact reply and channel. Five extra paraphrases now reject an unsupported completion, including the [same request](../test/employee-delivery-fixtures.ts) sent to Astra. Tested an app-only quote, relink and a mandate change while dispatch was queued. | A new output needs its own proof. Identical bytes count once. An ambiguous historical destination stays private.                                                     |

The remaining B, C and D priorities retain their original [acceptance criteria](proactive-agent-priorities.md#b--p1-privacy-and-continuity). The checks here cover only their overlap with the requested work.

## Case-by-case evidence

The live column preserves the original result. The local column describes assertions made with scripted model responses. These checks exercise the API, database and workers. They cannot measure how often a live model will select the right method or write a useful answer.

| Case                            | Live    | Local regression                                                                                                                                                                                             |
| ------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 01 · Session report             | Pass    | The acknowledgement precedes investigation. The downloaded report includes the selected Session title, request and response.                                                                                 |
| 02 · Progress during delivery   | Partial | Post the file while the status answer is being generated. Refresh the observation and mention the file already in chat. Distinguish posting from final review.                                               |
| 03 · Quoted report change       | Fail    | Change the report while queued, leased, posted or complete. Quote the file or the latest owner revision. Keep the filename, include the Uzbek date and reject a sibling target.                              |
| 04 · Recovery                   | Partial | Verify the replacement before closing a failed correction. Recover from a standalone request or a quote of the failure, original request or report. Leave ambiguous cases open. Hide links to removed files. |
| 05 · Retired edit scenario      | Fail    | Verify two-way reactions, replacement, removal, lost responses, reload and conflicting tabs. Preserve text and decisions. Reject an emoji alone after a work promise even if a different worker resumes.     |
| 06 · Offline demo               | Partial | Create the three requested files through the Session tools. Render the static snapshot in Chromium at 390 and 1280 pixels. Verify two clicks, Tab, Enter, Space, accessibility state and overflow.           |
| 07 · Conversation during coding | Pass    | Return only the exact earlier Session title while another coding Session holds its lease. Leave the active work unchanged.                                                                                   |
| 08 · Quiet missing-file check   | Pass    | Verify absence by exact path. Leave one explanation and a `RESOURCE_NOT_FOUND` status.                                                                                                                       |
| 09 · Scheduled verification     | Partial | Require approval, make one fixture occurrence due, inspect an actual project directory and distinguish a listing from verified behavior.                                                                     |
| 10 · Reminder proposal          | Pass    | Check the local time, one occurrence and review state. The proposal alone creates no active schedule.                                                                                                        |
| 11 · Cancellation               | Pass    | Quote and withdraw the pending proposal. No reminder is scheduled.                                                                                                                                           |
| 12 · Targeted headline          | Pass    | Change just the intended passage. Preserve the remaining HTML, CSS and README.                                                                                                                               |
| 13 · Reviewed removal           | Pass    | Move only the approved README to recoverable Trash. Deny wrong paths, changed targets, revoked evidence and lost permissions.                                                                                |

The [conversation replay](../test/employee-conversation-stress.ts) covers 01–02, 05 and 07–11. The [PostgreSQL suite](../test/project-employee.persistence.spec.ts) covers the 03–04 timing and recovery cases, conflicting reactions, provider failures and the original A1–A6 regressions. The [delegated project journey](../test/employee-project-journey.ts) covers 06 and 12–13. It uses a scripted coding agent with real project files, grants, review decisions and a real browser. The [browser checks](../test/employee-check-runner.spec.ts) also exercise broken scripts, missing assets, prohibited requests, cancellation and mobile overflow.

## Outages and owner control

Simulate a provider outage before a call, between acknowledgement and follow-up, during progress review and at automatic approval. Check that a rate-limited agent and model share the latest retry deadline. An unsent request consumes no attempt. The fifth failed initial routing attempt on a transient outage or rate limit leaves the owner a blocked turn and explicit retry. A manual retry respects the stored deadline.

If an unprocessed quote could retract an action, the original proposal waits for that specific follow-up. Test both retrying a retraction and cancelling a failed question. A reviewer outage leaves the exact proposal for owner review. The app reports the status locally even if the model cannot explain it.

## Local verification

Results from 2 January 2027 overlap. Each count describes one run. Isolated suites deliberately skip cases that need other fixtures.

| Run                                                                    | Observed result                                                                                                                                                                                                                      |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| API Jest, isolated Redis, Chromium helper                              | 1,834 passed in 128 suites. 1,516 optional or fixture-specific tests skipped in this invocation.                                                                                                                                     |
| API PostgreSQL, worker, PDF, FFmpeg, local E5, built client and Chrome | 230 passed. Six live modes and the benchmark ran separately.                                                                                                                                                                         |
| Linux ARM64, PostgreSQL and real helpers                               | 228 passed. Nine optional tests required other fixtures. In a separate run, 73 runner checks passed together with the pinned CLI, a writable build and Chromium.                                                                     |
| Linux x86-64 under emulation                                           | 45 build, snapshot and receipt tests passed. CLI smoke verified a scoped edit and disposable build while denying protected reads and direct shell writes.                                                                            |
| Focused reliability checks                                             | 313 unit and 65 database scenarios passed on macOS with Chrome. Linux passed 320 unit and 64 database scenarios with its platform-specific helpers. These overlap the full suites.                                                   |
| Frontend `pnpm check`                                                  | 634 passed in 70 files. Build, preview, accessibility and the separate simulated inbox journey passed. Three consecutive Chrome and PostgreSQL runs passed after the local HTTP proxy took over interrupted ticket and key requests. |
| Release preparation                                                    | Rehearsed 93 → 99 migrations and the read-only rollout checks. All 152 release contracts, Bash syntax and ShellCheck passed. Separate Linux deployment simulations passed all 56 checks with mocked services.                        |

Both [36-turn replays](../test/employee-turn-replay.ts) used 47 scripted gateway requests. Each matched 35 replies and one expected silence. The [upgrade rehearsal](../scripts/test-employee-upgrade.mjs) starts from [v0.25.1](https://github.com/shaxzodrashid/ProboxAIManagements/tree/41f635d74437326857ff683ca9d5664354f0e84f) and checks historical text, edit revisions, reactions, acknowledgements and deliveries with zero, one and multiple historical bindings. Only a unique, matching private destination is retained. Reapplying the migrations leaves none pending.

The paid Astra checks used a disposable owner and project. A single sequence passed the English Space draft, exact Uzbek revision, Russian status question and separate review, three-language follow-ups, an independent scheduled-worker calculation, two-way reactions and the seven [behavior scenarios](../test/employee-behavior-live.ts). The article kept its ID and all wording except the requested time. That sequence persisted one acknowledgement after 1,620 ms for the two files and 1,619 ms for the Session proposal. The test verified the selected model and approval policy before dispatch. Separate stress tests covered delegation, memory, changed facts, progress, pending work and a milestone, with 18 routing checks and four recovery checks. Repeat samples vary. Record invalid replies and provider retries even if a later attempt succeeds.

The expanded nine-case Astra run used 16 provider requests. It acknowledged the two-file request in 2,126 ms and the Session proposal in 2,029 ms. Both file types and contents matched the exact project, owner, request and private app reply. Two of the nine cases used separate disposable Sessions for live access changes. Removing `sessions.read` just before sending the observation held the total at one provider request. Removing it after generation held the total at two requests. Both runs stopped with `SOURCE_CHANGED`. Neither made a provider call after revocation, posted an answer, launched a Session or queued a Telegram delivery. The [database tests](../test/project-employee.persistence.spec.ts) also remove the project membership mid-investigation. The original Session and both additional Sessions remained stopped.

### Runner evidence

The local Linux guests used Ubuntu 24.04 and kernel 6.8. The CLI source was `ae4882f63aaf81b594718bf0353d7afd3e1cd85c`, version `0.179.0`, fetched at its GitHub pin. The ARM64 executable had SHA-256 `440cc8bbfe3b5a2aeb0c2a31746733e3ca657fe5ce2da17c81965f4ab584f2d1`. The locally built x86-64 musl debug executable had SHA-256 `d37f03a5227405797adf7652acb7e0a1aebee1c7edbf4272fbd086c4d481bde7`. These identify disposable test binaries only. The release artifact needs its own verification. Browser checks used ARM64 and macOS. The x86-64 CLI exercised local builds without the optional browser.

A cold boot of the x86-64 guest cleared the temporary AppArmor namespace permissions. The 39 file and receipt tests passed and all six isolated builds refused to run. Installing persistent rules for the three specific executables inside this disposable guest and booting again restored all 45 checks. Jest exited with no open handles reported. The Ubuntu system-wide restriction on unprivileged user namespaces remained enabled. Repeat under the target's approved policy. Never disable host protections to force a passing result.

Use the service identity on the approved target after a cold start. The [strict CLI check](../scripts/test-employee-project-cli.mjs) requires a non-root Linux account, the selected build runtime and the browser interpreter. It requires receipts from both tools. Omitting either variable failed the strict test on the ARM64 guest. Supplying both allowed a test build and both Chromium viewports to pass. Use the ordinary CLI check without the flag for partial development tests only. The CLI smoke test uses a loopback provider fixture and a dummy credential.

## Reproduce locally

Use the repositories’ pinned Node and pnpm versions. Install frozen dependencies, generate the Prisma client and build the API and frontend. Run `pnpm check`, `pnpm audit:dependencies` and `node scripts/test-employee-inbox-browser.mjs` in the frontend. Set the browser channel or Playwright path for the installed Chromium. In the API, give the fixture PostgreSQL tools (`initdb`, `pg_ctl`, `createdb`), FFmpeg and the private Playwright and PDF Python environments. Use a canonical temporary directory such as `/private/tmp` on macOS. Use the optional Linux build variable only with the [required isolation controls](project-employee.md#isolated-builds-and-tests).

```sh
export EMPLOYEE_BROWSER_CHECKOUT="$(cd ../ProboxAI_Frontend && pwd)"
export EMPLOYEE_TEST_PROJECT_CHECK_PYTHON=/absolute/path/to/playwright-env/bin/python
export EMPLOYEE_TEST_PDF_PYTHON=/absolute/path/to/pdf-env/bin/python
export PROBOXAI_THUMBNAIL_FFMPEG=/absolute/path/to/ffmpeg
export PROBOXAI_BROWSER_CHANNEL=chrome
pnpm build
pnpm test:employee --upgrade
pnpm test:employee --reliability
pnpm test:employee --soak
EMPLOYEE_REPLAY_REPORT=1 pnpm test:employee
EMPLOYEE_BENCHMARK=1 pnpm test:employee
```

The full macOS run also set `EMPLOYEE_TEST_E5_PYTHON` to the offline E5 interpreter, `EMPLOYEE_TEST_E5_MODEL` to the verified local model directory, `HF_HUB_OFFLINE=1` and `EMPLOYEE_SEARCH_SCALE=1`. The [optional search fixture](project-employee.md#optional-local-search-pilot) used 2,048 synthetic sources and 20 searches. The median was 29 ms and the 95th percentile was 30 ms. Omitting the E5 settings skips this case.

Run the focused gate for changes to a prompt, tool, adapter, queue, messaging contract or recovery path. The offline harness uses a disposable loopback database, scripted model adapters and synthetic messages. It clears the provider keys. The client journey requires the frontend checkout variable above. For the Linux project tests, in a dedicated non-root test environment, use the protected Node executable and the pinned CLI.

```sh
export EMPLOYEE_TEST_BUILD_NODE=/absolute/path/to/protected/node
pnpm exec jest --runInBand test/employee-project-receipts.spec.ts test/employee-project-check.spec.ts test/employee-build-runner.spec.ts test/employee-check-runner.spec.ts
node scripts/test-employee-project-cli.mjs /absolute/path/to/verified/codex --require-isolation
```

### Paid synthetic checks

Run only with authorization for this provider and model. An explicit OpenAI live command reads the selected key from the process environment or the API checkout’s local `.env`. Do not pass credentials in command arguments. The test transport checks the provider URL, selected model, redirect policy, request limit and token ceiling. OpenAI requests require `store: false`. A failed or delayed provider can prevent completion. Never bypass a retry deadline to obtain a pass.

```sh
pnpm test:employee --live-model-led openai:gpt-6.3-astra
pnpm test:employee --live-reliability openai:gpt-6.3-astra
pnpm test:employee --live-conversation openai:gpt-6.3-astra
pnpm test:employee --live-followups openai:gpt-6.3-astra
pnpm test:employee --live openai:gpt-6.3-astra
pnpm test:employee --live-primary openai:gpt-6.3-astra
```

The reliability command checks seven behavior cases and two access changes with a ceiling of 36 requests and 4,096 output tokens per request. It never approves a proposed Session. See [live stress tests](project-employee.md#live-stress-tests) for optional scenarios. Never use real customer records in these checks.

## Timing check

An immediately due job could round up to the next millisecond and miss the queue notification. The database now truncates the default deadline to milliseconds. Explicit wait and retry timestamps are unchanged. A worker no longer has to wait for the periodic scan when this rounding occurred.

Four standalone worker runs on macOS before the fix recorded 5 of 12 acknowledgements over one second (maximum 1,941 ms). Four fresh, instrumented runs after the fix recorded 12 acknowledgements in 14–16 ms. All 124 immediately queued rows in the latter runs met the wake-up condition. The acknowledgement interval runs from intake message creation to the persisted reply. This small sample used PostgreSQL and a scripted loopback provider. It does not predict live model or network latency.

### Paired worker comparison

On 2 January, six fresh database and worker runs per revision alternated the starting version in each pair. The [standalone benchmark](../test/project-employee.persistence.spec.ts) test body, lockfile, Node version, loopback gateway and host were the same for the pinned v0.25.1 source and the local candidate. Each run included three quiet and three acknowledged jobs. Quiet jobs made five gateway calls each and acknowledged jobs made six each. Numbers in milliseconds include 18 measurements per row per revision.

| Interval                                  | v0.25.1 median / max | Local median / max | Over 1 second, old → local |
| ----------------------------------------- | -------------------- | ------------------ | -------------------------- |
| Intake to acknowledgement                 | 21 / 1,922           | 16 / 21            | 7 → 0                      |
| Intake to completion with acknowledgement | 85 / 2,004           | 82.5 / 91          | 7 → 0                      |
| Intake to quiet completion                | 74 / 2,062           | 83.5 / 104         | 4 → 0                      |

The long delays disappeared in this sample. The median quiet completion rose by 9.5 ms. Treat these as local scheduling measurements. They cannot predict external delivery or live model latency.

A separate HTTP run used 12 synthetic requests across three languages. The 95th percentiles in milliseconds were 4 for intake, 2 for receipt lookup, 27 to acknowledgement, 39 to the first tool result, 79 to completion, 12 for reading, 94 to a verified download, 5 for a reaction and 5 for its delta. Separate database measurements for both failure and recovery notices gave a 95th percentile of 4 ms in English and 3 ms each in Russian and Uzbek. Intervals overlap and must not be added.

### Sustained outage

Run `pnpm test:employee --soak` with the isolated PostgreSQL tools. The [test](../test/project-employee.persistence.spec.ts) starts independent work and conversation processes. It queues 24 jobs, adds a background job and four questions in each of 120 bursts about one second apart, and injects a 450 ms delay and HTTP 503 into background calls. English, Russian and Uzbek questions use the healthy conversation route. After two minutes the background route recovers. The test respects persisted retry deadlines and exercises the owner retry control only for exhausted jobs. Neither run needed that control.

| Host                  | Failed background calls | Replies | Chat p50 / p95 / max in ms | Jobs completed after service returned | Last job recovered in |
| --------------------- | ----------------------- | ------- | -------------------------- | ------------------------------------- | --------------------- |
| macOS ARM64           | 243                     | 480/480 | 111 / 173 / 214            | 144/144                               | 19.623 s              |
| Ubuntu 24.04 ARM64 VM | 249                     | 480/480 | 97 / 168 / 237             | 144/144                               | 19.747 s              |

This tests separation when a healthy route exists. A complete provider outage still needs the truthful offline status and retry path.

## Dependency review

No dependency changes were made during these checks. The 2 January pnpm audit reported **3 critical, 23 high, 17 moderate and 3 low** findings in the API dependency tree, including development dependencies. The frontend audit reported **4 moderate** findings. Counts refer to the scanner output and are not a count of independently reachable production issues.

- API runtime dependency `ws` 8.23.3 is affected by [GHSA-8862-65x6-997w](https://github.com/advisories/GHSA-8862-65x6-997w) and [GHSA-25qv-j4h4-x525](https://github.com/advisories/GHSA-25qv-j4h4-x525). Both list 8.23.4 as fixed. The [inbox socket](../src/browser-sessions/employee-sockets.ts) disables compression and limits payload, fragments and queued chunks. Those limits leave the affected package installed. The v0.26.0 release updates the direct dependency and lockfile to 8.23.4. The audit above predates that update.
- API tooling includes `ts-jest → handlebars` 4.7.9 (GHSA-8r5x-fm3f-whwj and GHSA-p8wg-vrv2-v86f), `eslint → cross-spawn` 7.0.6 (GHSA-ghv9-86vm-4v8m) and `prisma → @prisma/config → deepmerge-ts` 7.1.5 (GHSA-ggr8-5vv4-36mx). Review compatible parent releases and retest generation and migrations. The reported fix for deepmerge-ts crosses a major version.
- Frontend findings include `minimatch` 10.2.6 (GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4) and two `semver` versions, 6.3.1 and 7.8.5 (GHSA-rfgr-cjwv-66j6). Review the dependency paths and rerun both the high-severity gate and full audit after any update.

The checked manifests and lockfiles matched their pinned checkouts before and after testing. These are SHA-256 digests.

| Checkout                                            | package.json                                                       | pnpm-lock.yaml                                                     |
| --------------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------ |
| API `41f635d74437326857ff683ca9d5664354f0e84f`      | `404648633f3683a0536b47e9fc04da246eb7c9169d4a62437df98ccae5682d1f` | `17b935c4d36b7ec285e14cf831e3a395cf9fdcb8d25ecdd1eee276b9ca8b9d66` |
| Frontend `84df508769a7d9ac1618c959a6270212ce3067d0` | `49d79f099abcd7e23f2f61e1a3349de4b9ba40869dfdf66aeca7534d430697bd` | `8cdcd404de09f0d17255c5d9ee09661afe1a4a338fa48c11f7320f98f02fa853` |

## Release checks

These steps require separate release authorization. Nothing from this working tree was deployed. Use a synthetic owner, test project and private destinations controlled by the release team.

1. Record the approved API, frontend and CLI commit IDs. Follow [the deployment rule](../AGENTS.md). Fetch source and rollout scripts from GitHub on the target and verify each pin there. Resolve GitHub access on that host if necessary. Use a new reviewed rollout for these revisions. Do not reuse an old release script with different pins.
2. Build the candidate, verify artifacts and check the six migrations up to `20270102020000_employee_issue_links`. Back up the database and file storage. Examine `node scripts/inspect-employee-rollout.mjs inspect` privately. Inventory pending work, schedules, unknown deliveries and leases. Resuming work can incur charges. Block new intake, coordinate a drain of all consumers and confirm `idle` with the intended worker configuration. A separate-consumer installation needs its own coordinated drain. Resolve any refusal before migrating.
3. Migrate on the approved schedule, run the inspector with `ready` and verify the expected schema and executor. Keep incompatible old consumers stopped. Deploy the matching API and workers before the client. Check the document, PDF and browser helpers, including the snapshot, build and guarded mutation scripts. Confirm the non-root runtime, protected executable paths, cgroup limits and offline policy. Missing isolation must disable the operation.
4. Use `node scripts/test-employee-project-cli.mjs /absolute/path/to/verified/codex --require-isolation` with the [test environment](#reproduce-locally) on the target. Confirm writable scratch, no direct shell changes, credential denial, exact approved file versions and recovery after a crash. Revoke permissions during reads, a build and a pending removal. Change the file and a parent directory from another process. Inspect the private journal and reconcile any uncertain result before a retry.
5. Repeat the [13 cases](#case-by-case-evidence) and [fault checks](proactive-agent-conversation.md#release-tests) against the deployed stack. Use approved synthetic model calls and disposable accounts only. Verify both directions of reactions, stale tabs, reconnect, attachment recovery, explanations, approval and stop controls. Record timings for acknowledgement, first work, reply, recovery and downloads. Check exact private and app-only recipients. Use an explicitly approved Telegram test chat for opt-in, disable, relink, lost receipt and scheduled delivery. Never infer a destination from a new binding.
6. Stop activation for a missing or duplicate receipt, an unauthorized read, any stale overwrite, a false success or an unexplained release mismatch. Pause intake and consumers. Preserve outboxes, receipt IDs and protected file journals. Reconcile in-flight deliveries before resuming. Use a tested compatible rollback or recover from the coordinated backups with reconciliation. Do not replay ambiguous external sends or blindly start a previous worker against the new schema.
