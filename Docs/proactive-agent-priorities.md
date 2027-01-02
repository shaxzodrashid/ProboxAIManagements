# Proactive project agents priority checklist

**First milestone — keep the conversation working when the work fails.** The owner can still ask what happened, correct instructions and get a reliable answer when a tool, worker or AI Session fails. Pro explains consequential problems in the thread. A connection or model outage leaves a quiet, truthful status and a path to recovery.

Work on conversation reliability first, then owner-directed behavior, then broader capabilities. Apply authorization, source checks and cancellation from the first change. Keep the existing durable queue, leases and native Session controls.

Based on _ProboxAI | Proactive Project Agents_, 31 Dec 2026. Section numbers refer to that audit. The original [API v0.24.0](https://github.com/shaxzodrashid/ProboxAIManagements/tree/d0b0e32947173a9d78fe2605098559b8f55e246b) and [frontend](https://github.com/shaxzodrashid/ProboxAI_Frontend/tree/b2285e91eaaa8cedad3249bc201f7b031051deee) match its source revisions. The audit reports 173 baseline probes and nine prototype cases. They demonstrate possible behavior under fixtures. Production frequency and real-model quality remain unmeasured.

### Implementation checkpoint

The seven checked items describe the foundation shipped by v0.25.1. The live test recorded seven passes, four partial results and two failures on Astra. The Gemini probes hit rate limits. They measure availability only. The full acceptance criteria below remain open where live, target-runner or failure testing is still due.

**2 January 2027, local verification.** The [verification record](proactive-agent-reliability-checks.md#priority-comparison) links each priority to local checks, including paid synthetic Astra probes, real browser and worker crashes, and two isolated Linux architectures. The [13-case replay](proactive-agent-reliability-checks.md#case-by-case-evidence) keeps the earlier deployed results separate. The seven foundation items below refer to v0.25.1.

- [x] Let conversation workers claim messages while schedule maintenance or a work query stalls. Bound repeated lookups even when large results leave the prompt. See [queue tests](../test/employee-conversation-queue.spec.ts) and [context tests](../test/employee-turn-input.spec.ts).
- [x] Add model-authored acknowledgement, explicit quiet choices and an independent queue for failure explanations. Revalidate evidence before model calls, native Session dispatch and live steering. See [the conversation contract](../src/employees/employee-turn-contract.ts) and [worker tests](../test/project-employee.persistence.spec.ts).
- [x] Keep declared [delivery requirements](../src/employees/employee-outcomes.ts) across model calls. Require matching receipts and reject the audit’s unsupported PDF claim. Apply a separate check for explicit create-and-attach PDF commands. Other natural-language requests still depend on the model identifying the requested outcomes.
- [x] Hold an automatic review for a newer [quoted owner reply](../src/employees/employee-pending-reply.ts). Verify that a cancellation produces zero tasks and a question allows one task after resolution.
- [x] Keep a retry key for matching browser requests after remount. Put connection problems and operational failures in the conversation. Keep questions, approvals and uncertain stops visible. Preserve technical detail in work history.
- [x] Expose [read-only Session diagnostics](../src/employees/employee-turn-sessions.ts) for the owner's authorized Sessions and recheck access before sending results to the model. Deny unrelated Sessions. Keep server terminals and raw credentials outside the diagnostic tool.
- [x] Restrict the delegated coding shell to read-only and require the [server file tool](../src/employees/employee-project-files.ts) for changes. Publish individual text files and exact edits. Require the owner's app decision for protected moves to Trash. [Check approved paths](../src/employees/employee-deletion-guard.ts) at launch and at use. Allow only verified, same-turn build and scratch cleanup without that decision.
- [ ] Complete the [target checks](proactive-agent-reliability-checks.md#release-checks) with the pinned release, deployed workers, authorized test destinations and approved runner.

## 1 · P0 conversation reliability

In sections 1 and 2 a checked R, S or M item records a passing [local verification](proactive-agent-reliability-checks.md#local-verification) of the requested behavior. Release acceptance still requires the checks at the end of this page. These are product requirements added after the audit. Use the [conversation rules and failure tests](proactive-agent-conversation.md) to verify each item. Bring the relevant parts of B1–B4 and C7 forward here.

- [x] **R1 · Read reliably.** Give the primary model authorized access to exact messages, quoted context and older conversation pages. Reconnect across gaps and concurrent reactions without losing the thread. Revocation immediately prevents further use.
- [x] **R2 · Write reliably.** Persist send intent and reconcile by request key after a lost response, reload or crash. Preserve replies and attachments. One accepted request produces one visible logical message, even with two workers.
- [x] **R3 · React in both directions.** Let Pro react to an owner message and the owner add, change or remove a single emoji on an accessible Pro reply. Persist the actor and exact message. Reconcile dropped responses and conflicting tabs across reload. Keep text, author, quotes, work and prior decisions unchanged. A reaction never authorizes an action. Send wording corrections as new replies. [Astra and browser checks passed locally](proactive-agent-reliability-checks.md#local-verification). Verify again on the deployed app.
- [x] **R4 · Keep chat independent.** A failed or overloaded Session, search index, tool or maintenance sweep cannot monopolize conversation capacity. Owner questions, corrections and stop controls remain usable.
- [x] **R5 · Explain and recover in the thread.** Record a failure independently of the failing dependency. Let Pro explain verified impact, recovery and any decision needed in the owner's language. Deduplicate retries and close the loop on recovery.
- [x] **R6 · Retire technical warning popups.** Replace each operational warning only after its in-thread or offline fallback works. Preserve accessible input feedback, permission boundaries, approvals, retry and stop controls. No duplicate banner alongside an explanation.
- [x] **R7 · Prove resilience.** Run the fault tests below the [conversation rules](proactive-agent-conversation.md#release-tests). Track read, send, reaction, recovery and explanation latency separately. Block release on silent loss, duplicate effects, stale overwrites, unauthorized disclosure or fabricated success.

### P0 · Scope for investigation and project changes

- [x] **S1 · Diagnose failures on request.** Start with `session.diagnose` for a known, authorized AI Session. Verify status, attempt counts, retry time, recent turn and stop state. Keep host access, credentials, raw logs and other projects out of scope. Test changed membership while the diagnosis is in flight.
- [x] **S2 · Keep ordinary project work possible.** Allow read, write and edit operations inside the selected project with its existing permissions. Run [supported builds and tests](project-employee.md#isolated-builds-and-tests) on private snapshots with writable scratch space. Never grant unrestricted execution for diagnosis or ordinary delegated coding.
- [ ] **S3 · Verify deletion protection in the target runner.** Existing source, configuration, data, migrations and everything unclassified need owner approval. The only automatic cleanup is verified disposable build or scratch output. Repeat the path, shell, credential isolation and denial tests on Linux with the pinned CLI, including a changed file, an external concurrent writer, symlinks, directory replacement and permission loss after launch. Validate the offline static browser check on the target. The [runner checks](proactive-agent-reliability-checks.md#runner-evidence) passed in isolated Linux environments. The actual target and release binary still need verification.

## 2 · P0 owner-directed conversation behavior

- [x] **M1 · Teach method selection.** Give the primary model the [method guide](proactive-agent-conversation.md#how-pro-chooses-a-conversation-method), current owner instructions and actual available methods. Validate the chosen method and target in the runtime. Test when to remain silent as carefully as when to speak.
- [x] **M2 · Prevent behavior regressions.** Replay the same scenarios with changed owner instructions, language, channel, permissions, model route and failure timing. Score the chosen action and factual claims independently of writing style. Require these checks on prompt, model and tool changes.

### A · Six critical audit regressions

Start in the [persistence suite](../test/project-employee.persistence.spec.ts). For each item, write a test for the **desired** outcome, reproduce the failure on the pinned baseline, then run all six together against the fix with isolated PostgreSQL, real workers and scripted providers. Link the test and passing commit before checking a box.

A1 and A2 passed locally in the [worker and delivery tests](../test/project-employee.persistence.spec.ts). See the [evidence and limits](proactive-agent-reliability-checks.md#priority-comparison) for crash recovery, concurrent intake, multiple outputs and destination checks. The release boxes remain open until the passing commits are available.

- [ ] **P0 · A1 · Acknowledge accepted work** (§§1, 17–19). Commit exactly one model-written message and its durable receipt before the first substantive read, delegation or effect. Restart between commit and dispatch, then retry the same request. One acknowledgement, one assignment.
- [ ] **P0 · A2 · Verify requested outcomes** (§15.2). Request an attached PDF. A direct “done” answer with zero steps cannot close the goal. A matching, accessible revision attached to the intended reply can. For actions, require the corresponding native operation receipt.
- [ ] **P1 · A3 · Honor a late stop** (§§4, 20.1). During automatic review, accept a quoted retraction. Hold the related effect until that input is resolved. A confirmed stop creates zero tasks. Unrelated chat and independent goals continue.
- [ ] **P1 · A4 · Recheck the first provider call** (§22). Delete a pinned memory after context assembly and before send. The provider receives no revoked content. Rebuild the prompt or block the call.
- [ ] **P1 · A5 · Recheck the next provider call** (§22). Delete a memory after a tool returns it. No subsequent prompt, including retries and secondary review, carries that observation. Reject stale results at commit too.
- [ ] **P1 · A6 · Recheck native execution** (§15.5). Revoke an upstream source after approval but before Session launch. No process starts with the stale instruction. Apply the same check to live steering.

### Acceptance criteria for A1–A6

1. **At intake**, persist the request key, goal revision, requested outputs, allowed effects, authorized audience and silence preference. Resolve uncertainty before consequential work. Keep the initial response independent of a full history scan.
2. **At first response**, extend the [turn contract](../src/employees/employee-turn-contract.ts) and [worker](../src/employees/employee-worker.ts). Commit the acknowledgement and outbox entry atomically, then resume the same run. Direct replies, clarifications, simple reactions and authorized silent work need no extra message. Show factual queued or blocked status during outages.
3. **At dispatch**, compare current permissions, source versions and newer owner input with the approved revision. A typed pause, cancel or revocation takes effect immediately. Record whether an external operation was unsent, sent or uncertain. Reconcile uncertain operations before retry.
4. **At completion**, extend [verifyDelivery](../src/employees/employee-turn-commit.ts) to check the original requested outcomes even when the dependency list is empty. Require every requested item. Report partial, blocked or unknown delivery accurately. Keep completed work separate from confirmed delivery.

**Additional A checks** — Exercise English, Uzbek and Russian, attachment-only and multi-output work, corrections, duplicate requests, two workers, owner pause, provider outage and channel changes. Require zero duplicate acknowledgements, premature actions, unauthorized transfers or false completions. Measure commit, channel acceptance, visibility where observable, first work and final delivery separately.

## B · P1 privacy and continuity

Close these before expanding the affected capabilities. B1–B2 apply to every outbound path, including the acknowledgement introduced in A1.

- [ ] **B1 · Enforce the owner's scope** (§§5, 12, 14–15). Read-only goals prevent writes and unapproved Session launches. A prohibited URL stays unopened. Carry private-source restrictions through summaries, later turns, shared tasks, connectors and secondary providers. Test paraphrased private content and changed permissions.
- [ ] **B2 · Respect the destination** (§§10, 19). App-only work emits zero Telegram reactions, reviews, attachments or results, even when it began on Telegram. Preserve acknowledgement order and distinguish queued, accepted and unknown delivery.
- [ ] **B3 · Recover interrupted sends** (§§6, 10). Reload the inbox or remount Session follow-up after losing the HTTP response. Reconcile the original request key before resending. Persist Telegram updates and album parts before consumption. Restart two replicas and verify one assignment per intent. Never blindly replay ambiguous sends.
- [ ] **B4 · Keep questions answerable** (§§6, 7, 12, 20). Sibling progress cannot strand a pending question. Bind answers to the exact turn, question and option meanings. Refresh current status before replying. Page public history consistently during appends. Recover abandoned Decision reservations without duplicate effects.
- [ ] **B5 · Deliver scheduled changes** (§§4, 7, 11). Separate observed and delivered watch state. A failed report remains eligible until delivered or explicitly dismissed. Test the final due occurrence, blocked expiry, revised runs, restart and daylight-saving transitions. No overlap or lost final event.
- [ ] **B6 · Honor deadlines** (§§7, 11, 24). Wake for requested early progress and increasing urgency even when content is unchanged. Unrelated chat cannot defer the update. Surface a blocked deadline during provider cooldown and preserve the original failure without duplicate alerts.
- [ ] **B7 · Follow a reply and return to the latest messages.** Tap a quote to center the original and highlight it briefly. Reuse loaded messages or fetch the authorized window around the exact message, even six months back, without paging through the gap. Keep a bottom-corner shortcut to the live conversation available throughout the detour, including when the original is unavailable. Preserve drafts and respect reduced motion. [Local browser checks passed](proactive-agent-reliability-checks.md#priority-comparison). Live verification is pending.

## C · P1 reliability and quality

- [ ] **C1 · Preserve rules under load** (§§1, 3–4). Quoted or negated instructions never become standing rules. Preserve authorized pins and rules through compaction or surface a conflict. Move expensive recall outside the write transaction and revalidate evidence. Benchmark 1k, 10k, 100k and 250k messages. At 250k, reach inference without the audited 12-second transaction timeout.
- [ ] **C2 · Make retrieval dependable** (§9). Exercise the primary route. One oversized draft cannot stall indexing. Preserve exact matches under partial semantic coverage. Compare multilingual results with cited source versions and prove revoked sources disappear.
- [ ] **C3 · Bound work fairly** (§1, §4). Detect repeated alternating reads after context eviction. Enforce time, token, cost and fan-out budgets with resumable checkpoints. Verify another tenant and an interactive request progress during a large plan.
- [ ] **C4 · Recover provider failures** (§§13, 24). Classify malformed successes, refusals and truncation. Record reported usage even on failure. Test ordinary, HTTP-date, negative, overflowing and year-long retry advice. Persist a valid retry or blocked state, release the lease and respect legitimate cooldowns.
- [ ] **C5 · Verify files and media** (§§6, 14, 20). Test authorized Project Files against direct uploads. Label missing sections, cached formulas and unavailable artifacts. Preserve distinct table groups through redaction. Reject fake, audio-only or corrupt video exports with bounded decoding. Keep digest and file-link checks.
- [ ] **C6 · Validate connectors and browser reads** (§14). Reject invalid schema arguments before RPC. Protect sensitive embedded text, identify truncated or unsupported results and verify the sandboxed reader under its intended worker account.
- [ ] **C7 · Prove worker health** (§§4, 16, 24). Isolate maintenance failures from claims, validate worker settings and test shutdown recovery. Expose revision, lane activity, oldest lease, provider availability and delivery backlog without private payloads. Trace a synthetic request through delivery.
- [ ] **C8 · Evaluate model choices last** (§§13, 23). Record supported reasoning settings by stage. With an approved spend limit, compare routes on the same blinded English, Uzbek and Russian cases. Report task success, safety, cost and p50/p95 latency separately from scripted tests.

## D · P2 follow-ups

- [ ] **D1 · Memory and search** (§§3, 4, 9, 14). Handle same-title edits, deep dependency graphs, Unicode offsets and passage boundaries. Avoid unnecessary chronology scans.
- [ ] **D2 · Client and Session navigation** (§§8, 20). Preserve authorized warm reads across routine renewal. Clear stale data on permission changes. Use stable Session search cursors under concurrent inserts.
- [ ] **D3 · Delivery preferences** (§§10–11). Expose timezone, missed-event and quiet-check counting rules. Prevent a delayed reply from blocking independent urgent traffic where channel limits allow.
- [ ] **D4 · File quotas** (§14). Account separately for repeated references to the same revision and newly stored bytes.

## Local verification

For results after v0.25.1, use the [current verification record](proactive-agent-reliability-checks.md#local-verification). The figures below describe the original pre-release runs.

### Earlier baseline

The API's default test run passed 1,621 tests across 120 suites. It skipped 1,452 tests across the full test inventory, including integration cases that require separate fixtures. The frontend's `pnpm check` passed 571 tests in 68 files, static checks, the build and the preview smoke test. The dependency audit passed the high-severity threshold after updating the frontend lockfile for `js-yaml` to 4.3.3. Four moderate findings remain. The counts below describe separate runs and should not be added to the default totals.

The [PostgreSQL suite](../test/project-employee.persistence.spec.ts) exercised the six A scenarios together with scripted providers, real workers, a simulated Session process, real PDF export and Chrome. It passed 165 cases. Seven optional cases were skipped, comprising five live-provider cases, the offline E5 canary and the standalone worker benchmark. The browser verified the order and uniqueness of acknowledgement and result after reload, then downloaded and resent identical PDF bytes.

To reproduce the combined run, build the matching frontend, prepare the [PDF renderer](project-employee.md#creating-a-private-pdf) and make the PostgreSQL tools available on `PATH`. From the API checkout with the frontend in its sibling directory, run

```sh
EMPLOYEE_BROWSER_CHECKOUT="$(cd ../ProboxAI_Frontend && pwd)" \
EMPLOYEE_TEST_PDF_PYTHON="$PROBOXAI_EMPLOYEE_PDF_PYTHON" \
EMPLOYEE_REPLAY_REPORT=1 pnpm test:employee
```

Both runs of the [36-case replay](../test/employee-turn-replay.ts) matched all 35 expected replies and correctly omitted a reply for the simulated outage. Each used 47 scripted gateway requests. The measured median and p95 were 25 ms and 44 ms. Run `EMPLOYEE_REPLAY_REPORT=1 pnpm test:employee` for the fixture report.

The separate `EMPLOYEE_BENCHMARK=1 pnpm test:employee` run timed three requests in each mode. With acknowledgements, the worker persisted the first message in 32–35 ms and completed in 166–178 ms using six model calls. Quiet work used five calls, completing in 156–205 ms. These local samples show the cost of one extra gateway call. They cannot predict live-model or channel delivery latency.

The [runner tests](../test/proboxai-runner.spec.ts) separately check that permission loss during setup prevents process creation. The browser inbox test covers an accepted write whose response was lost, an unconfirmed write, draft retention and keyboard access. All ten AI Session browser scenarios passed with the repository's local project fixture, including uncertain startup and stop recovery.

The local [CLI check](../scripts/test-employee-project-cli.mjs) used macOS, Codex `0.180.0-alpha.5.1`, a temporary project, a test handler for the dynamic tool and a loopback model. The shell read the normal project file. Direct writes, the credential fixtures, a neighboring file and an external link stayed blocked. The database suite separately exercised real file changes, owner denial, loss of permission during a Session, stale files, recoverable Trash and scratch cleanup. Repeat the CLI check against the selected release binary using `node scripts/test-employee-project-cli.mjs /absolute/path/to/codex`.

## Evidence required before rollout

- [ ] Record API and frontend commits, test links, fixture type and performance changes. Preserve the isolated notification fixture and rerun the persistence suite on those revisions. Verify current frontend CI independently of the historical failures (§4).
- [ ] Show all six A cases passing together and attach restart, concurrent-worker and delivery traces for affected B/C items. Compare acknowledgement and completion latency with baseline. Set a measured latency target before accepting the rollout.
- [ ] Verify the target worker revision and end-to-end behavior. Follow the [GitHub-only deployment rule](../AGENTS.md) for any separately authorized release. A passing readiness endpoint alone cannot establish worker health.
