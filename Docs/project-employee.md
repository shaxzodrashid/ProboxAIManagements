# Project employee

The employee belongs to one sponsor in one project. Settings → Agents controls its name, standing instructions, capabilities, model-call limits and pause. The project inbox keeps independent topics in one conversation. Replies bind to a message ID, including older messages. A revision targets an initiative and its expected brief revision.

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

1. Apply the additive migration with `pnpm prisma:deploy` before deploying the updated services. Assign `employees.manage-own` and `projects.read` to eligible project members through existing workspace role management. Each delegated operation also requires its native permissions.
2. Set `PROBOXAI_EMPLOYEE_MODEL_URL` to an approved Chat Completions endpoint and `PROBOXAI_EMPLOYEE_PLANNER_MODEL` to a model it serves. The endpoint must accept a JSON object response, `store: false` and a bounded completion. A separate worker model and gateway credential are optional. Configuration is listed in [.env.example](../.env.example).
3. Run the built API normally for an embedded queue consumer. For a dedicated process, set `PROBOXAI_EMPLOYEE_WORKER=off` on API replicas and use `pnpm start:employee` for the consumer. Both read the same PostgreSQL database. Replicas executing managed Sessions also need the same managed storage and installation configuration.
4. In **Settings → Agents**, select the project, provide a name and standing mandate, set daily and per-initiative call limits and select capabilities. Open **Project employee** in the project. A saved brief survives a closed browser. Private draft creation and private analysis can proceed unattended. A project Task shows its proposed title and body for review before appearing on the board.

The planner emits a validated dependency graph of up to eight workstreams. The worker reserves model calls before dispatch and counts failed attempts. PostgreSQL owns message deduplication, the claim lease, its generation, approval versions and native effect receipts. Background reads and model calls run outside write transactions. Expired model attempts can restart within the budget. An accepted managed Session is reconciled using its stored ID. Changing a mandate fences pending work. A selective brief revision carries unrelated work forward and invalidates downstream decisions. Already-applied effects remain inspectable.

## Managed specialist Sessions

The workspace also has an installation-controlled UTC daily call ceiling, configured through `PROBOXAI_EMPLOYEE_WORKSPACE_DAILY_CALLS` and defaulting to 1,000. Reservations share the same workspace lock across all sponsors. Each model step records the selected message IDs and observed token usage without storing a second copy of the assembled prompt.

The optional coding adapter uses the existing Sessions and project-library contracts. Give the brief a sponsor-managed project Task ID, a managed job ID and up to ten immutable input revision IDs. The sponsor reviews the exact assignment. Each child uses a separate managed workspace, a fresh container profile and the operator-pinned image. Configure a non-default isolated Docker network that reaches only the approved Responses gateway, and enforce the gateway's per-session spending policy. The worker sends session and turn IDs to that gateway for metering. The model must exist in the installation model catalog. The existing Session input encryption key ring is required.

The broker rechecks current grants at intake, dispatch, spawn, heartbeat and review. Access to the owner’s plugin profile stays with the interactive integration. A matching sponsor decision can answer a specialist question in the same brief revision. Other supported questions go to the sponsor. Requests to escalate command, file or connector permissions are declined. The durable interaction distinguishes a requested answer, dispatch, acknowledgement and expiry. A stopped or unconfirmed external effect requires reconciliation. A successful worker exit still requires inspection of the exact workspace checkpoint before a dependent delivery proceeds.

To steer a running specialist, revise its brief and select that workstream. The worker binds the new instruction to the observed Session and native turn. It records the dispatch intent before contacting the runtime and reconciles its acknowledgement. The sponsor reviews the resulting checkpoint against the revised brief. A finished or ambiguous previous attempt keeps its original receipt and parks the affected work for verification.

## Sources and verification

The owner and the employee share the same project search. It ranks exact identifiers, literal text and PostgreSQL keyword matches, with limited Uzbek/English/Russian vocabulary expansion. Results are resolved against current native records. Private drafts, published articles, original project Tasks, managed file metadata and inbox decisions each have source links. Generated answers that depend on those records are rechecked on read. “Last night” uses the caller’s IANA timezone and the interval from 18:00 to 06:00. A Figma design review binds a sponsor-supplied file, frame and version to a human review receipt.

Run `pnpm test:employee` with PostgreSQL command-line tools on PATH. It creates and removes its own loopback database, exercises the NestJS HTTP API and uses a synthetic model gateway. To include the browser journey, build the frontend and set `EMPLOYEE_BROWSER_CHECKOUT` to its absolute path before running the same test. The managed Session integration uses the real dispatch and checkpoint paths with a fixture process at the runner boundary. Live provider, Linux container, connector-authoring and release acceptance require the corresponding installation.
