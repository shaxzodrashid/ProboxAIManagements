# ProboxAI

Session directory preflight and selected-project context: [contract](Docs/session-directory-context-contracts.md).

Durable REST follow-up recovery and session read availability:
[contract](Docs/rest-followup-recovery-contracts.md).

Current persisted authority at project mutation admission:
[contract](Docs/project-mutation-authority-contracts.md).

Persisted project initial-enqueue recovery: [contract](Docs/project-enqueue-recovery-contracts.md).

Original project-creation readback and keyed CLEAR: [contract](Docs/project-creation-readback-contracts.md).

NestJS control plane for authenticated, programmatic ProboxAI coding sessions.

## Programmatic runner contract

The backend launches the configured runner without a shell and speaks Codex App
Server JSON-RPC over private stdio. A connection stays live for the leased run,
including automatic goal continuations. Follow-up turns resume the same Codex
thread from its persisted history. Telegram uses the same authorized session
service as the REST API.

See the [App Server contract](Docs/session-app-server.md) for live controls,
deployment settings and the real-CLI integration test.
The [project plugin API](Docs/project-plugins.md) covers marketplace packages,
personal connections, native tool approval rules and worker configuration.
Install [ProboxAI Context](Docs/project-plugins.md#proboxai-context) to let AI
Sessions search and cite project documents, tasks, prior Sessions and chats.

Runner events persist bounded public projections and separately sanitized retained
detail with integrity metadata. Keyed initial runs use database archives; legacy
new archive files are sanitized. Existing old raw files are not rewritten. Final
Git diff and stderr capture are separate from their disclosure policy: detailed
tool/diff/stderr retrieval remains STRICT_METADATA. See
[retained history](Docs/session-intent-history-contracts.md) for exact limits,
protected execution input, retention, omissions and production prerequisites.

## Local setup

Install dependencies with `pnpm install`. The install runs Husky's `prepare`
script and configures the repository's Git hooks automatically.

The deployment checks also require Bash and ShellCheck on the development
machine. On Windows, install Git for Windows (which provides Bash) and ShellCheck:

```powershell
winget install --id koalaman.shellcheck --exact --source winget
```

Open a new terminal after installation so it picks up the updated `PATH`, then
verify with `shellcheck --version` and `pnpm deploy:check`. For custom executable
locations, set `PROBOX_TEST_BASH` and `PROBOX_SHELLCHECK` to their respective paths.

Every commit must pass the following checks:

- ESLint and Prettier checks for staged files.
- Release contract validation, deployment Bash syntax/ShellCheck, and deployment
  scenario tests.
- A full TypeScript typecheck, including tests.
- The complete Jest test suite.

Run the same gate manually with `pnpm precommit`. Fix reported issues and stage
the corrected files before committing again.

1. Install the local `proboxai` command with `pnpm link --global`, then copy
   `.env.example` to `.env` and set a strong `JWT_SECRET`, Telegram values,
   and the VPS-specific `PROBOXAI_*` paths.
2. Start PostgreSQL and MinIO with `docker compose up -d postgres minio`.
3. In development, create and commit the initial migration with
   `pnpm prisma:migrate -- --name init`; deploy committed migrations on the VPS
   with `pnpm prisma:deploy`. Then create the initial pending administrator with
   `pnpm db:seed-admin`.
4. Configure the Telegram webhook to `POST /api/v1/telegram/webhook` with the
   configured secret token.
5. Run `pnpm start`.

The seeded administrator must share their own phone contact with the Telegram
bot and then complete the platform registration flow described below.

## API reference

With the service running, the interactive OpenAPI reference is available at
`/api/v1/docs` (for example, `http://127.0.0.1:3000/api/v1/docs`). It documents
every public endpoint, validated request field, response schema, authorization
rule, status code, and project-path constraint. Use `POST /api/v1/auth/login` to
obtain an access token, then click **Authorize** and enter the token once to try
protected endpoints from the reference. Session event streaming is exposed
as `text/event-stream`; use an SSE client for that endpoint rather than Swagger's
standard request runner.

Admin and department operation results, corrective errors and compatibility
details are documented in [the response contract](Docs/admin-department-response-contracts.md).

Effective upload metadata, file Trash and safe template editor responses are
documented in [the file/template contract](Docs/file-template-contracts.md).
The working picker, private contact aliases and viewer-aware public profile reads are
documented in [their contract](Docs/profile-picker-contracts.md). Cross-workspace
roster discovery and remaining profile work are outlined in [the implementation
plan](Docs/profile-audience-implementation-plan.md).

## User identity and authentication

Frontend integration guidance: [documentation index](Docs/frontend/README.md) and
[Authentication APIs](Docs/frontend/authentication.md), covering browser sessions,
Telegram activation/recovery, request examples, validation, and error handling.

Self profile read/update and backwards-compatible structured creation names are
documented in [the profile contract](Docs/self-profile-contract.md). Apply the
additive `20261011000000_self_profile_names` migration before running this version.

Every user has a pre-registered full name and phone number, a role, and one of
four lifecycle states: `PENDING`, `OPEN`, `BANNED`, or `DELETED`. Administrators
create identities through `POST /api/v1/users`; new identities always start as
`PENDING`. A private self-contact shared with the Telegram bot links the Telegram
user and chat but deliberately leaves the identity pending. Only successful
platform registration creates a unique lowercase username, stores a scrypt
password hash, and changes the user to `OPEN`.

The identity migration preserves legacy Telegram links but moves legacy
`ACTIVE` users back to `PENDING`, because those users have no username/password
yet. Legacy suspended users become `BANNED`; legacy OTPs and session tokens are
invalidated during the migration.

Registration uses this ordered flow:

1. `POST /api/v1/auth/registration/otp/send` accepts `phoneNumber` and `locale`
   (`UZ`, `RU`, or `EN`). The phone must already be pre-created and linked to the
   Telegram bot. Telegram receives a formal localized message with the code
   hidden under a spoiler. The message states a one-minute validity period,
   while the backend keeps a five-minute technical window.
2. `POST /api/v1/auth/registration/otp/verify` accepts the phone and six-digit
   code. It returns a purpose-bound, single-use, 384-bit random temporary token
   valid for ten minutes.
3. `GET /api/v1/auth/usernames/availability?username=...` performs the quick
   case-insensitive availability check.
4. `POST /api/v1/auth/registration` accepts `username`, `password`, and
   `passwordConfirmation`; send the temporary token as a Bearer token. Passwords
   require 12–128 characters with uppercase, lowercase, number, and symbol, and
   cannot contain the username.

`POST /api/v1/auth/login` accepts username and password and returns a JWT access
token valid for 30 minutes plus an opaque random refresh token valid for 30 days.
`POST /api/v1/auth/refresh` accepts the refresh token and returns only a new
access token; it does not rotate the refresh token. Access authorization checks
the persisted user state, so banning or deleting an account blocks an already
issued access JWT immediately. `POST /api/v1/users/:id/ban` bans an identity,
and `DELETE /api/v1/users/:id` performs an auditable soft deletion; both revoke
all stored session tokens.

Password recovery follows the equivalent
`password-reset/otp/send` → `password-reset/otp/verify` → `password-reset`
sequence under `/api/v1/auth`. The final request accepts only `password` and
`passwordConfirmation`, uses its own purpose-bound temporary Bearer token, and
revokes every refresh token after changing the password.

## Routine production deployments (app2)

After the one-time release-directory and systemd setup, deploy a verified stable
release published to `main` with this single command from app2's root shell:

```bash
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy restart
```

It works from any directory. The command runs the configured wrapper as the
`proboxai` service user; the wrapper loads
`/srv/proboxai/operator/config.sh`. The lower-level `./deploy.sh restart` entry
point requires that service user and the deployment environment configuration.

The CLI fetches `main`, prepares an isolated release with frozen dependencies,
generates Prisma Client, runs release/deployment checks, typecheck, lint, tests
and build, then checks migration readiness. Preparation runs while the existing
backend remains available. After successful checks, it fast-forwards the clean
source checkout, briefly stops the backend, switches the release symlink and
starts the candidate. Success requires dependency readiness and the matching
OpenAPI release version. Dirty/divergent source and dev/prerelease versions are
rejected. Preparation failure keeps the existing runtime selected; a failed
runtime switch attempts restoration and verification of the previous release.

Wait for the shell prompt to return. A successful update prints
`Deployment healthy: <version>`. For a failed operation, inspect the private log
path printed by the CLI before retrying. Check the active release with:

```bash
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy status
```

**Releases with database migrations need an additional operator procedure.**
Pending or failed migrations stop the update before the runtime switch. Review
the migration/preflight requirements, coordinate writers, take and verify a
private database backup, explicitly apply the reviewed migrations from the
tested candidate and validate the resulting schema before activation. The CLI
does not apply migrations or seeds, and runtime rollback does not undo schema or
data changes. See the [CLI migration policy](Docs/deployment-cli.md#database-and-in-flight-work-policy)
and the [0.2.x rollout example](Docs/release-0.2.0-rollout.md).

The long baseline-copy, systemd, sudoers and tool-cache commands belong to the
[one-time app2 setup](Docs/deployment-app2.md). Routine code updates use the
single command above. The root-owned operator CLI is installed separately from
the source checkout; changes to the CLI itself require a reviewed update of
`/srv/proboxai/operator/deploy.sh`.

To stop and start the selected runtime without fetching or building an update:

```bash
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy stop &&
runuser -u proboxai -- /srv/proboxai/operator/proboxai-deploy resume
```

See the [CLI reference](Docs/deployment-cli.md) for configuration, logs, exit codes,
health checks and recovery behavior.

## VPS configuration

This section describes first-time installation on a new VPS. The configured app2
host uses the [routine deployment workflow](#routine-production-deployments-app2)
above.

Run the API as a dedicated, unprivileged `proboxai` user. The user must own the
application checkout, the permitted workspaces, and the session archive:

```bash
sudo useradd --system --create-home --home-dir /home/proboxai --shell /bin/bash proboxai
sudo install -d -o proboxai -g proboxai /opt/proboxai-api /opt/apps /opt/marketing /var/lib/proboxai/archive /var/lib/proboxai/template-uploads
sudo install -d -o root -g proboxai -m 0750 /etc/proboxai
```

Place the checkout in `/opt/proboxai-api` and make the configured
`PROBOXAI_BIN` executable by the `proboxai` user. `PROBOXAI_BIN` should be an
absolute path on a VPS: services do not use an interactive shell and therefore
must not rely on shell aliases or a user-specific `PATH`.

Store secrets outside the checkout in `/etc/proboxai/proboxai.env` (owned by
`root:proboxai`, mode `0640`). Example production configuration:

```dotenv
NODE_ENV=production
PORT=3000
DATABASE_URL=postgresql://proboxai:<strong-password>@127.0.0.1:5432/proboxai?schema=public
JWT_SECRET=<long-random-secret>
TELEGRAM_BOT_TOKEN=<bot-token>
TELEGRAM_WEBHOOK_SECRET=<random-webhook-secret>
PUBLIC_BASE_URL=https://proboxai.example.com
PROBOXAI_BIN=/usr/local/bin/proboxai
PROBOXAI_ARCHIVE_DIR=/var/lib/proboxai/archive
PROBOXAI_ALLOWED_WORKSPACE_ROOTS=/opt/apps,/opt/marketing
PROBOXAI_PROJECTS_HOME=/opt/apps
PROBOXAI_PROJECT_UPLOAD_MAX_BYTES=104857600
MINIO_ENDPOINT=http://127.0.0.1:9000
MINIO_REGION=us-east-1
MINIO_TEMPLATE_BUCKET=proboxai-configuration-templates
MINIO_ACCESS_KEY=<bucket-scoped-access-key>
MINIO_SECRET_KEY=<bucket-scoped-secret-key>
MINIO_FORCE_PATH_STYLE=true
MINIO_AUTO_CREATE_BUCKET=false
PROBOXAI_TEMPLATE_FILE_MAX_BYTES=104857600
PROBOXAI_TEMPLATE_TOTAL_MAX_BYTES=1073741824
PROBOXAI_TEMPLATE_SHELL=/bin/bash
PROBOXAI_TEMPLATE_COMMAND_OUTPUT_MAX_BYTES=1048576
PROBOXAI_UPLOAD_TEMP_DIR=/var/lib/proboxai/template-uploads
PROBOXAI_RUNNER_TOKEN=<runner-token-if-required-by-the-cli>
# Required only when managed sessions use an Anthropic model.
ANTHROPIC_API_KEY=<anthropic-api-key>
BOOTSTRAP_ADMIN_PHONE=+998000000000
BOOTSTRAP_ADMIN_NAME=ProboxAI Administrator
```

`DATABASE_URL` should point at a database not exposed to the public internet.
Likewise, expose only the reverse proxy on ports 80/443; keep PostgreSQL and
the application port (`3000`) bound to the VPS loopback interface or private
network. Do not commit this file or reuse the development Docker credentials.

For the first installation, install dependencies and apply migrations as the
service user:

```bash
sudo -u proboxai corepack pnpm install --frozen-lockfile
sudo -u proboxai corepack pnpm prisma:generate
sudo -u proboxai corepack pnpm build
sudo -u proboxai corepack pnpm prisma:deploy
sudo -u proboxai corepack pnpm db:seed-admin  # first deployment only
```

Create `/etc/systemd/system/proboxai.service` to keep the API running:

```ini
[Unit]
Description=ProboxAI API
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
User=proboxai
Group=proboxai
WorkingDirectory=/opt/proboxai-api
EnvironmentFile=/etc/proboxai/proboxai.env
ExecStart=/usr/bin/node dist/main.js
Restart=on-failure
RestartSec=5
UMask=0077
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

Enable the service after its initial installation:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now proboxai
sudo systemctl status proboxai
```

Terminate TLS at Nginx and proxy the public hostname to the local API. Disable
proxy buffering so browser clients receive session events immediately:

```nginx
server {
    listen 443 ssl http2;
    server_name proboxai.example.com;

    # Configure the certificate paths supplied by your TLS provider here.
    ssl_certificate /etc/letsencrypt/live/proboxai.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/proboxai.example.com/privkey.pem;

    location = /api/v1/browser/employee/socket {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header Origin $http_origin;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 90s;
    }

    # Allow a complete Spaces article, including JSON escaping, on draft routes.
    location ~ "^/api/v1/(?:browser/api/)?projects/[0-9a-fA-F-]{36}/article-drafts(?:/[0-9a-fA-F-]{36})?/?$" {
        client_max_body_size 60m;
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 3600;
    }

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_buffering off;
        proxy_read_timeout 3600;
    }
}
```

Use `https://proboxai.example.com/api/v1/telegram/webhook` as the Telegram
webhook URL and provide the same value as `TELEGRAM_WEBHOOK_SECRET` when
registering the webhook. Check `journalctl -u proboxai -f` for service logs;
session JSONL, stderr, and final Git diffs are retained under
`/var/lib/proboxai/archive`.

## Always-on agent inbox updates

Apply the `20261217180000_employee_inbox_updates` migration before switching
API replicas to the new build. Each browser-enabled API replica needs one
session-persistent PostgreSQL connection for `LISTEN` on `DATABASE_URL`.
The existing API and worker writes advance the inbox cursor in the same
transaction. Keep the original worker wake-up channel enabled.

Allow the frontend's exact HTTPS origin in `BROWSER_SESSION_ORIGINS`. The
browser opens the socket on its own origin by default. If the frontend's
HTTP rewrite cannot forward upgrades, set `BROWSER_EMPLOYEE_SOCKET_ORIGIN`
on the API to the public WebSocket origin (for example
`wss://agent.probox.uz`, without a path). Forward the original browser
`Origin` and the upgrade headers as shown above. Allow this origin in
the frontend's `connect-src` policy if one is configured.

The first inbox GET selects `view=conversation` or `view=settings`.
The browser exchanges its session and CSRF proof for a 30-second single-use
ticket at `POST /api/v1/browser/projects/{projectId}/employee/socket-ticket`
with the same view. The ticket goes in the first socket frame. A `ready`
cursor covers changes during setup. A newer `changed` cursor prompts one
authorized GET with `after` set to the last applied cursor. Keep the same
owner, project, view and message anchor. Replace the ordered ID lists and
merge returned rows by ID, discarding rows that left the window. An expired
cursor returns a full snapshot. For a time-based lease, retry or review
deadline, `refreshRuns` rechecks just the affected run IDs.

To check a rollout, open an idle inbox and confirm a successful upgrade
and `ready` frame, then send a brief and check for a `changed` frame and
a delta GET. A healthy idle inbox has heartbeat traffic only. Closing or
hiding the view disconnects it. During an outage visible views fall back
to conditional HTTP and reconnect with backoff.

## Telegram tasks and session updates

After linking Telegram and completing account registration, open the bot in a
private chat and use `/projects` to select an existing ready project. Use
`/model` to choose the provider, model and reasoning effort, then send a task.
The bot creates a task assigned to your account and runs it in that project's
directory with `workspace-write` sandboxing. Send a message during a run to
steer the current turn. Send a message after the turn ends to resume the same
Codex thread. Use `/plan TASK` for a read-only planning turn, `/pending` for
questions and approvals, `/goal` for the goal, and `/agents` for sub-agent
progress and usage. Use `/usemodel MODEL EFFORT` to change the selected session
between turns or `/model` to set defaults for new sessions. `/new` prepares a
fresh session. `/sessions`, `/status` and `/stop` select recent sessions, report
status and request interruption.

Assistant commentary and final replies stay in the chat. Consecutive tool
events are combined into a temporary progress message: each refresh deletes
the previous tool message and sends a replacement. A permanent tool summary
is sent before the next assistant message or turn completion. Long replies
are split safely. Local Markdown links and inline-code file references produce
download buttons; clicking one rechecks the account, session and project access
and sends the referenced file as a Telegram document (up to 49 MB). External
URLs, paths outside the project, symbolic links and directories are excluded.

Telegram commands use current role permissions, project membership and the
session's assigned manager. Running a new task requires `tasks.create`,
`sessions.create`, `sessions.read`, `projects.read` and `projects.files.write`;
follow-ups and interrupts require `sessions.manage`. Download buttons require
`projects.files.read`. Read-only workspace project access alone does not allow
task execution.

Deploy the `20260927000000_telegram_sessions` migration with
`pnpm prisma:deploy`, regenerate Prisma, build, and restart the service. Register
the existing webhook with `message`, `callback_query` and `widget_query` in
`allowed_updates`, and the configured webhook secret. Apply the
`20261118000000_telegram_session_tracker` migration before starting the new
build. Keep one application
instance for the process-local runner and Telegram worker. Do not start a
second worker against the same database while the first is running.

Project/model selection, Telegram session bindings, event cursors and webhook
update IDs are persisted. A worker restart marks its interrupted runs and drains
persisted messages; it never automatically reruns a prompt. Completed messages
are not replayed during normal polling. Delivery is at least once: a crash after
Telegram accepts a message but before its cursor is saved can repeat that
message. Ambiguous command failures are not automatically retried; check
`/status` or `/sessions` before submitting another task.

In current Telegram clients, the bot posts a live tracker when a turn is
queued. `/sessions` opens recent sessions and `/status` opens the selected
session. The bot posts a completed turn's MarkdownV2 answer separately as a
reply to the tracker. It uses the last completed assistant message for that
turn. Widgets refresh while visible and show activity categories without tool
inputs or outputs. Set `TELEGRAM_WIDGETS_ENABLED=true` after registering
`widget_query` to enable widgets. The default uses text navigation.

ProboxAI stores the shared API and Telegram model catalog in PostgreSQL and
publishes it as JSON for the compatible Codex fork. Installation operators can
manage model availability, defaults and reasoning efforts for OpenAI, Anthropic
and Google DeepMind. Bedrock is disabled for new sessions. See the
[model catalog guide](Docs/MODEL_PROVIDER_SESSION_MANAGEMENT.md) for setup and API usage.

## Safety boundary

Managed coding sessions never accept a runner executable from an API request.
They validate the requested working directory against
`PROBOXAI_ALLOWED_WORKSPACE_ROOTS` and invoke the configured `proboxai` binary
with `shell: false`. Configuration-template commands are a separate,
administrator-only automation facility. Structured commands also use
`shell: false`; shell commands use the fixed server-configured Bash path. Both
run with a sanitized environment that excludes database, JWT, Telegram, and
MinIO secrets. Managed coding sessions receive only their runtime variables,
the optional runner token, the configured custom Codex binary path, and the
allowlisted OpenAI, Anthropic, Gemini and AWS credentials when configured so the
selected provider can authenticate. Do not add other provider
or plugin credentials to this allowlist without a demonstrated managed-session
requirement and a separate review.

## Projects

[Managed project folders and the Marketing library](Docs/managed-project-library.md) covers job folders, pinned inputs, private Session workspaces, draft approvals and verified archive imports.

Frontend integration: [Projects APIs](Docs/frontend/projects.md), including
permissions, request/response examples, lifecycle handling, outcome recovery, and
the current browser transport boundary.

Projects are workspace-scoped directories managed by the API and assigned to a
department. The migration creates a default IT department using the previous
projects home. Administrators can add Marketing or other departments with an
independent absolute home:

```http
POST /api/v1/departments
Content-Type: application/json

{
  "name": "Marketing",
  "homePath": "/opt/marketing"
}
```

The path may be absent. The service validates its nearest existing ancestors,
rejects symlinks and paths outside the root allowlist, creates it recursively,
and verifies read/write/execute access before saving the department. Existing
directories are accepted; regular files at the requested path are rejected. A
department home cannot move after its first project. The deprecated
`GET/PUT /api/v1/settings/projects-home` endpoints continue to address the
default department during the v1 compatibility window.

Creating a project through `POST /api/v1/projects` accepts `departmentId` and
an optional `configurationTemplateId`. Omitting `departmentId` uses the default
IT department. Empty projects are ready immediately. Templated projects return
in `INITIALIZING` status and expose their latest persisted initialization attempt.
If the target directory already exists, the first create request returns `409`
with `code: "PROJECT_DIRECTORY_EXISTS"` and the available confirmation values.
Resubmit the same request with `existingDirectoryAction: "KEEP"` to register the
existing directory without changing its contents, or `"CLEAR"` to permanently
remove all of its contents before creation while retaining the directory. `KEEP`
is intentionally unavailable with a configuration template because templates
are atomically materialized into a fresh directory; choose `CLEAR` to apply one.
A project member or administrator can manage its settings, members, folders,
uploads, moves, initialization cancellation, and clean retries.
Other workspace accounts can list and download files only when that project's
`readAccessEnabled` setting is true. To prevent accidental orphaning of project
files, the home cannot be switched to a different path after the workspace has
created a project.

Available project operations are `GET/POST /projects`, `GET/PUT /projects/:id`,
`POST/DELETE /projects/:id/members`, `GET /projects/:id/files`,
`POST /projects/:id/folders`, `POST /projects/:id/files/upload`,
`POST /projects/:id/files/move`, and `GET /projects/:id/files/download`.
All filesystem paths are project-relative. Traversal paths and symbolic links
are rejected, uploads cannot overwrite an existing file, and the upload limit
defaults to 100 MiB (configurable through `PROBOXAI_PROJECT_UPLOAD_MAX_BYTES`).

### Secure deletion

Each project can maintain a case-insensitive list of protected file extensions
through `/projects/:id/protected-file-types`. Members, the owner, and workspace
administrators may append an extension; only the immutable project owner (the
project creator) may change or remove one. Deleting an unprotected file or
folder moves it into the private project trash for 30 days. A protected file,
or a folder containing one, first creates a five-minute confirmation request;
the separate confirmation endpoint rechecks the target before moving it to
trash. Trash is intentionally hidden from normal file APIs. Authorized members
or administrators can list it and restore regular files through atomic
no-overwrite publication. Restore and expiry share a durable per-item claim;
uncertain executions never replay automatically. Directories fail safely with
`FILE_RESTORE_UNSUPPORTED`. `GET /projects/:id/trash/:trashId` provides scoped
outcome evidence, including after restoration or purge. Private hard-link aliases
remain retained; external-writer exclusion and their safe reclamation remain
FILE03 limits. See [the restore/expiry contract](Docs/file-trash-recovery-contracts.md).

Permanent project deletion is intentionally owner-controlled. A member may
create a deletion request, but the owner must approve it. The service checks
initialization and active sessions whose `cwd` is inside the project; the owner
can wait or request an interruption. Once safe, the owner receives a one-time
Telegram token valid for ten minutes and with five attempts. Submitting that
token permanently removes the project directory and its trash. Session records,
events, and artifacts are preserved as historical data because they are not
deleted with the project. Project deletion audit records remain available to
operators while the private quarantine purge is retried.

### Privileged creation of new `/opt` roots

The API normally creates department paths as the unprivileged service user. If
an exact allowlisted root such as `/opt/marketing` does not exist and `/opt` is
not writable, install the included helper as a root-owned executable and give
the service account access only to that helper:

```bash
sudo install -o root -g root -m 0755 scripts/proboxai-create-home.sh /usr/local/libexec/proboxai-create-home
printf '%s\n' /opt/apps /opt/marketing | sudo tee /etc/proboxai/allowed-workspace-roots >/dev/null
sudo chown root:root /etc/proboxai/allowed-workspace-roots
sudo chmod 0644 /etc/proboxai/allowed-workspace-roots
echo 'proboxai ALL=(root) NOPASSWD: /usr/local/libexec/proboxai-create-home *' | sudo tee /etc/sudoers.d/proboxai-home-provisioner >/dev/null
sudo chmod 0440 /etc/sudoers.d/proboxai-home-provisioner
```

Then set this server-owned environment value:

```dotenv
PROBOXAI_HOME_PROVISIONER_COMMAND='["/usr/bin/sudo","-n","/usr/local/libexec/proboxai-create-home"]'
```

The helper independently validates the requested path against its root-owned
allowlist and rejects symbolic links before creating anything.

## Configuration templates

Configuration templates belong to one department. Administrators create a
template, edit its draft manifest, upload files to exact project-relative paths,
and publish an immutable version. Published versions can only be changed by
cloning them into a new draft. Managers can list and select published templates
when creating projects but cannot modify them.

Template uploads are spooled to `PROBOXAI_UPLOAD_TEMP_DIR` and streamed into
private MinIO objects, with PostgreSQL metadata and SHA-256 verification. The
temporary upload is always removed after the request. The default limits are
100 MiB per file and 1 GiB per version, so a 16-document brand-book package is
supported without a special-case cap.
Folders must be declared explicitly; every file parent and command working
directory must match a declared folder.

Commands are organized into ordered stages. A `SEQUENTIAL` stage runs one
command at a time. A `PARALLEL` stage runs with a bounded concurrency limit and
waits for every command before the next stage begins. Commands are either a
structured executable/argument array or an administrator-authored Bash script.
Each command has a project-relative working directory and timeout.

## Project initialization lifecycle

Templated project creation queues a PostgreSQL-backed initialization job. The
worker validates the published manifest, creates folders in same-filesystem
staging, downloads and verifies MinIO objects, executes command stages, and
atomically renames staging into the final department home. File APIs return
`409` until the project is `READY`.

Job status, ordered steps, bounded stdout/stderr, exit codes, failures, and
sequenced events are persisted. REST replay and SSE streaming are available
under `/api/v1/projects/:projectId/initializations`. Cancellation terminates
active process groups. Failed, cancelled, timed-out, or restart-interrupted
attempts quarantine staging and require an explicit clean retry; queued work
continues after restart.

Session follow-up acceptance and project deletion metadata: [local contract and migration notes](Docs/session-project-deletion-contracts.md).

Session output/state durability and recovery foundations: [local contracts and rollout gates](Docs/session-durability-contracts.md).

Assistant text snapshot/replay semantics: [verified provider boundary and contracts](Docs/session-assistant-text-contracts.md).

Initialization event replay, paging and stream authorization: [local contracts](Docs/initialization-event-readback-contracts.md).

Self Telegram stored-link status: [read contract and recovery boundary](Docs/self-telegram-link-contracts.md).

Assigned-session index, filters and pagination: [local endpoint contract](Docs/session-index-contracts.md).

Project viewer membership: [read contracts and authorization boundaries](Docs/project-viewer-membership-contracts.md).

Authentication availability: [credential rejection versus infrastructure failure](Docs/authentication-availability-contracts.md).

Existing-task detail reads: [stable IDs and authorization scope](Docs/task-detail-read-contracts.md).

See [Redis setup, reusable caching and project Tasks UI bindings](Docs/redis-and-task-views.md).

Task-board/status lifecycle: [October 13 permissions, migration and audited contracts](Docs/task-board-status-contracts.md).

Task deadlines: [calendar dates, timed instants and linked-owner / unlinked-manager authorization](Docs/task-deadline-contracts.md).

Project archive and member task visibility: [retention, archived filters and human read boundaries](Docs/project-archive-human-task-contracts.md).

Human task collaboration: [assignments, checklist completion, comments, movement and durable outcomes](Docs/human-task-collaboration-contracts.md).

Checklist item deadlines: [independent calendar/timezone values and reaction prerequisite audit](Docs/checklist-item-deadline-contracts.md).

Checklist ordering: [whole-list reorder, authorization, revisions and recovery](Docs/checklist-order-contracts.md).

Human priority and active accounts: [owner-only priority, highest-first list ordering, membership eligibility and approved bio verification](Docs/task-priority-active-bio-contracts.md).

Bounded human task queries: [filters, sorting, generation-safe paging, scoped counts and API11 acceptance evidence](Docs/human-task-query-bio-evidence.md).

Exact deadline ordering: [timed instants first, date-only next and unchanged storage](Docs/exact-deadline-sort-contracts.md).

Group metadata foundations: [active human creation, creator-only readback and durable retries](Docs/chat-group-metadata-contracts.md).

Group text sending: [admitted members by default, explicit owner restrictions and durable send receipts](Docs/group-text-sending-contracts.md).

Project member discovery: [permitted active-workspace candidates, filters and bounded pages](Docs/project-member-picker-contracts.md).

Backend releases: [versioning and commit provenance](Docs/backend-release-versioning.md), [Available since by feature](Docs/backend-feature-availability.md) and [changelog](CHANGELOG.md). Dev prereleases are progress snapshots, not deployments; API compatibility remains /api/v1.

Deployment operations: [CLI configuration, commands, health verification and rollback policy](Docs/deployment-cli.md), [one-time app2 setup](Docs/deployment-app2.md), and [database migration rollout](Docs/release-0.2.0-rollout.md).

## Session detail retrieval increment

Authorized current session managers can use the separate bounded, versioned
`GET /api/v1/sessions/:id/events/:eventId/details` projection for redacted retained
commands, combined output and file changes. See
[the contract and local handoff](Docs/session-detail-retrieval-contracts.md).
Existing live/archive metadata policy and long-lived retention remain unchanged.
