# Project employee

The employee belongs to one sponsor in one project. Settings → Agents controls its name, standing instructions, delegated actions, unattended operation and pause. The project inbox keeps independent topics in one conversation. Replies bind to a message ID, including older messages. A revision targets an initiative and its expected brief revision.

## API contract

All routes use the normal authenticated API under `projects/:projectId/employee` and its browser gateway. Current project membership, an open account, `projects.read` and the explicitly assigned `employees.manage-own` permission are required. The sponsor is resolved from the authenticated identity. The browser cannot choose the agent actor, target owner, tool endpoint or model credentials.

| Method and path               | Operation                                                                                                    |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------ |
| GET /                         | Read current settings, recent messages, work and pending decisions                                           |
| PUT /                         | Create with expectedRevision 0 or update the current mandate by revision                                     |
| POST /messages                | Send a keyed brief, explicit reply or revision                                                               |
| GET /messages/:id             | Read the anchored conversation around an authorized message                                                  |
| GET /search                   | Search authorized native sources by q, optional type, since and until                                        |
| POST /work/:id/decisions      | Answer, deny or approve the exact displayed action at its current fence and brief revision                   |
| POST /interactions/:id/answer | Answer the current managed worker question with its expected version, brief revision and per-question values |
| POST /runs/:id/control        | Cancel pending work or retry a reconciled blocked step                                                       |
| POST /schedules               | Save a keyed, timezone-labelled wake with an absolute instant and optional fixed interval                    |
| DELETE /schedules/:id         | Disable future occurrences                                                                                   |

Message and schedule keys are UUIDv4. Reusing a key with different input returns 409. A reply alone grants no action. Approved public task content and the exact destination are bound to the review. Private draft creation uses the sponsor's existing draft forest. The work receipt records the employee, sponsor, action, resource identity, revision and content digest.

## Running an installation

1. Apply `20261212020000_employee_continuity` after the model routes migration. Stop old consumers during cutover. The migration releases unapplied legacy budget and transient model waits for current runs. A restarted consumer can immediately make billable calls. Existing employees retain per-action review until the sponsor chooses unattended operation. Assign `employees.manage-own` and `projects.read` to eligible project members through workspace role management. Each delegated operation also requires its native permissions.
2. Use the same provider keys on the server and any dedicated worker. The planner and analysis worker can use different providers. The shared catalog determines which active, available, unexpired models are offered.
3. Run the built API normally for an embedded queue consumer. For a dedicated process, set `PROBOXAI_EMPLOYEE_WORKER=off` on API replicas and use `pnpm start:employee` for the consumer. Both read the same PostgreSQL database. Replicas executing managed Sessions also need the same managed storage and installation configuration.
4. In **Settings → Agents**, select the project and models, provide a name and mandate and select capabilities. Saving a new agent with Tasks or Sessions selected offers **Run delegated actions without waiting for approval**. This setting applies to pending and future delegated actions. Shared tasks and managed Sessions otherwise wait for review. Pause and cancellation still fence work. Private drafting and analysis run without an open browser.

### Continuous operation

The queue survives restarts in PostgreSQL. Workers listen on `probox_employee_ready` with one session-bound database connection each. Transaction commits send a payload-free wakeup. A two-second sweep covers missed notifications, delayed retries, schedules and abandoned leases. Use a direct or session-pooled database connection for low latency. The dispatch pool claims independent ready items in one statement and replenishes a free slot immediately. `PROBOXAI_EMPLOYEE_CONCURRENCY` sets simultaneous dispatches per process and defaults to four. Additional requests stay queued.

There is no daily, per-request or workspace call quota. The old `maxCalls` and `dailyCalls` inputs are ignored. Zero on the corresponding settings and run limit means unmetered. Usage and attempts remain visible. Provider pricing, rate limits, installation availability, connector permissions and any project video spend policy continue to apply. Recurring work accepts positive whole-minute periods. There is no fixed number of schedules or open requests. A recurring schedule coalesces missed intervals while an occurrence is running. A decision on an earlier occurrence does not prevent future checks.

An authorized inbox or anchored message GET returns a `version`. Pass it as `sinceVersion` on a subsequent read of that same view. The server rechecks access and evidence, then returns only `{version, unchanged: true}` for an exact match. Discard the previous snapshot on identity, project or anchor changes.

### Shared provider configuration

| Provider        | Server variable     | API                                                                                         |
| --------------- | ------------------- | ------------------------------------------------------------------------------------------- |
| OpenAI          | `OPENAI_API_KEY`    | [Responses](https://developers.openai.com/api/reference/resources/responses/methods/create) |
| Anthropic       | `ANTHROPIC_API_KEY` | [Messages](https://platform.claude.com/docs/en/api/messages/create)                         |
| Google DeepMind | `GEMINI_API_KEY`    | [Gemini generateContent](https://ai.google.dev/api/generate-content)                        |

Keep credentials in the service environment. Server-side calls use the selected provider’s fixed endpoint. The employee never reads interactive Codex sign-in data. Set `PROBOXAI_EMPLOYEE_PROVIDER` to `deepmind`, `openai` or `anthropic` to choose the initial provider. Without an override, the first provider in that order with a shared key and an eligible model supplies its catalog default. The optional initial `PROBOXAI_EMPLOYEE_PLANNER_MODEL` and `PROBOXAI_EMPLOYEE_WORKER_MODEL` values are raw model IDs for that provider. A particular agent can use any eligible combination from the two menus.

`GET /employee` returns `runtime.models` with provider labels and qualified keys. The runtime booleans describe configuration. Use the live check below to confirm account access. `PUT /employee` accepts `plannerModel` and `workerModel` keys such as `deepmind:gemini-3.5-flash-lite`. Set `workerModel` to null to use the planner for writing. Older clients may omit both fields and keep the saved selection. Native defaults are saved with the employee or on the first reservation by an existing employee. Later calls and user-requested retries use the saved models. No automatic provider failover occurs.

Existing Chat Completions gateways remain supported in gateway-only mode. Configuring `PROBOXAI_EMPLOYEE_MODEL_URL` or `PROBOXAI_EMPLOYEE_MODEL_KEY` selects that mode. It requires a valid HTTPS or loopback URL and an explicit planner model. Only the gateway-specific key can be sent there. Leave both gateway settings unset for the shared providers. See [.env.example](../.env.example).

### Verify and recover

From the built release with the worker's environment, run `pnpm check:employee` to inspect catalog availability without calling a model. Use `pnpm check:employee --live` for one synthetic call per configured provider, or `pnpm check:employee --live deepmind:gemini-3.5-flash-lite` for one selected model. This explicit operator test incurs provider usage outside employee budgets and reads only the model catalog. It prints model names and safe results.

A missing model or executor queues its step for another configuration check without consuming calls. Timeouts, rate limits, failed authentication and invalid responses back off durably without a retry-count cutoff. A saved model change wakes affected calls. The inbox reports the failure category, attempt count and next retry. Native writing returns text directly. Planning and legacy gateways keep their JSON contracts. Token allowance expands on retries within the selected model's capacity. Native destinations still validate their own content. Provider refusals, changed evidence, revoked authority and ambiguous external effects cannot be treated as successful work.

The planner emits an ordered dependency graph. PostgreSQL owns message deduplication, claim leases, approval versions and effect receipts. A mandate change invalidates pending work. Future scheduled briefs use the new mandate and current permissions. A selective revision preserves unrelated work and invalidates downstream decisions. A managed Session wakes its parent when the checkpoint and terminal state commit. A valid lease and continued authority replace the previous 15-minute Session timeout.

## Managed specialist Sessions

### Claude and Image Editor

From v0.4.19 an installation can set `PROBOXAI_EMPLOYEE_IMAGE_WORKER` to the exact local Docker ID of its tested `PROBOXAI_PLUGIN_IMAGE` on the rootless Unix socket. This enables the managed Image Editor for employees whose selected writing model is an eligible Anthropic model. The worker process has a fresh profile, read-only pinned inputs, one managed workspace and no network. The API sends the assignment, approved tool definitions, results and visual previews to the selected Claude model using the shared key. This path supports deterministic local image work and PNG export. It never switches providers. The API reports `runtime.imageSessions` separately from general coding availability.

On app2, use the [image rollout](../deploy/app2-release-0.4.19.sh) with the exact backend commit, approved worker ID and queued message ID. The rollout runs the normal pinned backend upgrade, then checks grants, model availability, the actual editor over stdio, preview and export, and the Claude token-count endpoint with a synthetic prompt. The provider probe does not include the owner's brief. Enabling the worker can start billable Claude calls for eligible queued image work. Read back the existing delivery with `node scripts/employee-image-status.mjs MESSAGE_ID` from the configured release. It compares the committed revision to the checked output. Repeating this read never submits a new brief.

### General coding Sessions

Set `PROBOXAI_EMPLOYEE_SESSION_IMAGE` to an operator-pinned Docker image by digest, `PROBOXAI_EMPLOYEE_SESSION_NETWORK` to its isolated network, `PROBOXAI_EMPLOYEE_SESSION_GATEWAY` to the HTTPS Responses gateway URL and `PROBOXAI_EMPLOYEE_SESSION_MODEL` to a supported model in the installation catalog. Configure the existing Session encryption key ring. Send only Session and turn IDs for gateway metering. Keep the image and network separate from host credentials and interactive user profiles.

The planner receives eligible project tools through `sessionTools`. An Image Editor installation uses the managed executable in the pinned worker image. It supports local composition, inspection and PNG export. Managed mode excludes provider-backed AI image generation and web image search. Video requires a separately provisioned combined image, ledger and provider broker. It uses a turn-specific socket and an MP4 output. Only installed, preauthorized local tools are exposed. Tool-specific denials and prompts exclude those operations. A changed installation or grant invalidates the delegated authority.

Give a Session an owner-managed Task, a managed job and immutable input revision IDs. For media, the planner can request a new Task and job together if task creation is delegated. New destinations are created transactionally. Direct unattended selection of existing IDs requires the owner's message or mandate to name them. Saving a Session output requires `sessions.manage` and native Files permissions.

The Session must stop with an observed local exit and a checkpoint. For media the broker checks the assigned output name, decodes PNGs or checks the MP4 container structure, and binds the size and digest to that checkpoint. Unattended work can proceed automatically. Otherwise a sponsor approves the checkpoint. Project Files verifies the selected bytes and saves a keyed revision under the job. A changed or missing export cannot produce a success receipt. A coding checkpoint records the workspace state. It cannot establish that the code is correct. Unresolved questions go to the sponsor. Permission escalations are declined.

To steer a running specialist, revise its brief and select that workstream. The worker binds the new instruction to the observed Session and native turn. It records the dispatch intent before contacting the runtime and reconciles its acknowledgement. The sponsor reviews the resulting checkpoint against the revised brief. A finished or ambiguous previous attempt keeps its original receipt and parks the affected work for verification.

## Sources and verification

The owner and the employee share the same project search. It ranks exact identifiers, literal text and PostgreSQL keyword matches, with limited Uzbek/English/Russian vocabulary expansion. Results are resolved against current native records. Private drafts, published articles, original project Tasks, managed file metadata and inbox decisions each have source links. Generated answers that depend on those records are rechecked on read. “Last night” uses the caller’s IANA timezone and the interval from 18:00 to 06:00. A Figma design review binds a sponsor-supplied file, frame and version to a human review receipt.

Run `pnpm test:employee` with PostgreSQL command-line tools on PATH. It creates and removes its own loopback database, exercises the NestJS HTTP API and uses synthetic provider responses. To include the browser journey, build the frontend and set `EMPLOYEE_BROWSER_CHECKOUT` to its absolute path before running the same test. The managed Session integration uses the real dispatch and checkpoint paths with a fixture process at the runner boundary.

Set `EMPLOYEE_BENCHMARK=1` for `pnpm test:employee` to measure three five-call requests after a warm-up with a separate worker and a synthetic loopback model. This measures HTTP intake through PostgreSQL completion, including dispatch latency.

For a separate paid acceptance run use `pnpm test:employee --live deepmind:gemini-3.5-flash-lite` or substitute another qualified model in the seed catalog. This runs one synthetic scheduled calculation in a disposable database and verifies the report through the inbox API. No production schedule is used. Linux container and provider acceptance require the corresponding installation.
