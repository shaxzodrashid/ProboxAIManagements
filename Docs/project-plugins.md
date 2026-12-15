# Project plugins

A project installs a complete Codex marketplace package. Membership and `projects.read` permit browsing and connecting. Installing, removing and editing tool policies also require `projects.update`. The existing `projects.manage-all` permission grants project scope inside the user's workspace. An installation pins the selected package version and content digest. Each user's Codex login, MCP OAuth store and native thread history live in a private runtime volume for that user and project. Fixed credentials are encrypted in PostgreSQL with the project, user, installation and dependency bound to the ciphertext.

## Install Image Editor in a project

For managed Google Fonts, see the [worker and font service rollout](../deploy/google-fonts/README.md).
With the service enabled, Image Editor can use the same font files across sessions and
employee image jobs. The worker keeps its network policy and receives only read access
to the socket directory. Only the font service has access to the persistent cache.

Open **Settings → Installation → Plugins**, select the project, open **Marketplace → Image Editor** and confirm **Install plugin**. The shared catalog lists `image-editor@image-editor-local` for each project. Installing or removing it changes only the selected project. Members can open **Installed → Image Editor → Check capabilities** and use it on their next turn.

The hosted package includes the editor skills and the managed editing runtime. A writable session can register `/workspace`, edit layers and export PNG, JPEG and PSD files at the project root or inside an existing writable subdirectory. Installing the local Image Editor approves its tools by default. Project managers can still require a prompt or deny a server or tool. This also applies to existing installations with no explicit rule. Read-only and Plan sessions keep the project mounted read-only. The hosted edition supports deterministic editing. When migrating an existing pilot to project installations, retire the previous `PROBOXAI_IMAGE_EDITOR_PILOT_ENABLED` setting so selecting and removing packages in Settings controls access.

Project managers can open **Installed → Image Editor → About → Update** when the worker publishes a newer Marketplace package. An update preserves the installation ID, approvals, and connection records. The new package must declare the same connections. Members' worker profiles adopt the verified package the next time they use it. A runtime-only rollout does not advertise an update.

Select Image Editor from the `$` menu in the prompt, or explicitly ask the session to use Image Editor. The session checks tool readiness in its own Codex thread before starting that turn. If the editor fails to start, the turn shows an Image Editor error. Other turns can continue while that server is unavailable.

## API

Prefix the following paths with `/api/v1/projects/{projectId}/plugins`. Authenticate with the existing bearer API or use the same-origin `/api/v1/browser/api` gateway and its CSRF token.

| Method and path                                                             | Result                                                                                                                               |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /catalog`                                                              | Available catalog selectors, install and auth policies, project installation IDs                                                     |
| `GET /catalog/{selector}`                                                   | Package description, skills, apps, MCP servers, hooks, templates and scheduled task declarations                                     |
| `PUT /` with `{"selector":"name@marketplace"}`                              | Idempotent installation, inventory and installation ID                                                                               |
| `GET /`                                                                     | Project installs, project tool policies and the calling user's configured connections                                                |
| `GET /{installationId}/capabilities`                                        | Skills, onboarding skill, hooks, hosted apps/templates, schedules, MCP tools, resources and resource templates visible to the caller |
| `POST /account/login`                                                       | Actor-private ChatGPT device sign-in instructions for eligible hosted catalogs and connectors                                        |
| `POST /{installationId}/connections/{dependency}`                           | Start OAuth, return hosted consent, report public access or verify and store credentials                                             |
| `GET /attempts/{id}`                                                        | The initiating user's attempt status and expiry                                                                                      |
| `POST /attempts/{id}/complete` with `{"receipt":"..."}`                     | Finish direct OAuth after the browser redirect                                                                                       |
| `DELETE /{installationId}/connections/{dependency}`                         | Disconnect the caller's local grant or return the upstream management action for a hosted app                                        |
| `PUT /{installationId}/approvals`                                           | Replace the project's rules for a package                                                                                            |
| `PUT /{installationId}/version` with `{"expectedVersion":"0.9.3+probox.1"}` | Update the installed managed Image Editor package in place and return `{ "version": "0.9.3+probox.1" }`                              |
| `DELETE /{installationId}`                                                  | Remove the project's installation and fixed credential records                                                                       |

Use the server or hosted app ID from `inventory.dependencies`. Read a dependency's `kind` before collecting credentials. Bearer and custom-header connections accept `{"credentials":{"value":"..."}}`. Basic accepts `username` and `password` under `credentials`. Environment-based plugins accept their declared variable names under `credentials`. Secret values never appear in API responses. For hosted apps, return to the connection endpoint after upstream consent to check callability. The user's native Codex account determines remote catalog entitlement and connector availability.

Use `updateVersion` from the installed Image Editor's catalog entry as the update request's `expectedVersion`. A `null` value means there is no newer release. An omitted field means update availability is unknown or unsupported. An obsolete target or an incompatible set of connections returns `409`. Retrying a successful update returns the same version.

For direct or mixed OAuth, open the returned authorization URL in the user's browser. Codex handles client registration, PKCE, issuer validation, token exchange and refresh. The provider redirects to the exact HTTPS callback, including the server-specific suffix when present. The public callback returns a one-time receipt to that browser. Submit it to the authenticated completion endpoint as the original user. Polling the operation cannot reveal the receipt. The backend keeps the verifier-owning process alive for up to five minutes. Route start, callback, status and completion to the same service instance. Restarting the service expires pending attempts; start a new attempt. Exclude callback queries and credential request bodies from proxy and tracing logs.

The browser sends its exact `browserOrigin` when starting a connection. A native OAuth attempt accepts only origins configured for browser sessions. On an HTML callback the API redirects to that origin at `/settings/installation/plugins/callback`. Its URL fragment carries the project, attempt, status and one-time receipt. The app clears the fragment before completing the attempt. JSON clients can continue consuming the original callback response. Hosted consent returns to the provider; the member checks capabilities again in ProboxAI. The capability response joins hosted tool metadata to the current member's `enabled` and `callable` runtime flags.

## Approvals and activation

The installation list includes `dependencyStatus` for the calling member. It
reads the project policy, worker configuration and saved grants without launching
a worker. Each dependency gives its name, reason, next action and policy. The
policy includes the default mode and named tool overrides, with the package
selector and rule scope that determined each mode. A server-wide deny takes
precedence. Shared hosted connectors use the strictest project rule, including
rules from packages outside the member's catalog.

Use `connect` to supply credentials or start OAuth. Use `check_connection` to
inspect hosted consent or discover a server's authentication through the
connection endpoint. Use `check_capabilities` to verify a saved grant or
public server at runtime. That read also reports package eligibility for the
member. The list can show `configure_worker`, `review_project_policy` or
`review_package` when an operator or project manager needs to act. Hooks and
scheduled tasks in the inventory are package declarations.

```json
{
  "rules": [
    { "server": "docs", "mode": "prompt" },
    { "server": "docs", "tool": "search", "mode": "approve" },
    { "server": "docs", "tool": "delete", "mode": "deny" }
  ]
}
```

An empty rule set restores the package default. The bundled local Image Editor server uses `approve`. Other dependencies use `prompt`. A server-wide deny disables that server. Individual denies remove tools from discovery. A native server may still impose its own authorization requirements. MCP prompts use the existing live-session interaction endpoints. Project policy and connection changes apply when the next Codex process starts. A running turn keeps its policy snapshot. Use session interruption when an in-flight operation must stop.

Interactive editors submit the rules they originally read as `expectedRules` alongside the replacement `rules`. The API compares them under the project lock and returns HTTP 409 with `PLUGIN_POLICY_CHANGED` if another manager saved first. Install confirmation can similarly send `expectedVersion` with its selector. A changed package returns HTTP 409 with `PLUGIN_PACKAGE_CHANGED`.

The executing turn's requester selects the credential profile. A previously bound thread resumes only for that identity. Existing service-home threads opt in by importing their own saved rollout into the private profile. The complete package stays under Codex control, including native capability loading and hook trust. Desktop-only integrations and package-specific executables require a compatible worker. A schedule declaration in the inventory does not schedule a backend job. Codex tool names must resolve unambiguously across project packages.

Session detail and history expose `pluginProfileMismatch` to the authorized viewer. A new assigned manager can read the retained history. A new turn against another member's existing profile returns HTTP 403 with `PLUGIN_PROFILE_MISMATCH` before a turn is created. The manager can start a new session with their own connections.

## Worker setup

Apply the project plugin migration. Build the worker from a context containing the verified static Linux binary named `codex` and the pinned Image Editor source archive. The build verifies the archive checksum, installs the locked Python runtime and registers the read-only marketplace in the worker's system Codex configuration. Each fresh or existing member profile can discover the package. The backend mounts the managed model catalog read-only on session runs. [Pinned Image Editor source](https://github.com/shaxzodrashid/ImageEditorPlugin/tree/24d401800be0060d913349cfcc85e9cab101106e)

On app2, the API service and the local rootless Docker daemon run under the account that owns managed project directories. On a turn with Image Editor installed, the API derives the worker's host UID from the actual container mapping and an API-owned staged file. It grants access to service-owned files and directories in the selected workspace and sets inheritable permissions for normal new files and editor exports. This requires Python 3 and Linux POSIX ACL support on the project filesystem. Existing projects are prepared on their next turn. Checking existing files can add startup time on large working trees. No per-project ACL command, reinstall, or special output folder is required. The service leaves links to external files and nested mounts alone. Files owned by other accounts keep their existing access controls. Docker Desktop and rootful installations use the permissions already supplied by their mount. [Rootless Docker UID mapping](https://docs.docker.com/engine/security/rootless/uid-gid-mapping/)

Plugin sessions use the API release's `deploy/plugin-session-seccomp.json` to run the native Codex shell inside Bubblewrap. It extends the [Moby 26.1.5 default profile](https://github.com/moby/moby/blob/v26.1.5/profiles/seccomp/default.json) for Bubblewrap's user namespace and filesystem setup. The outer worker retains its read-only root, dropped capabilities, process limit and no-new-privileges setting. Plugin management keeps Docker's default profile. The existing editor worker image can be used with this backend change.

Starting in v0.4.11, sessions on the service account's local `unix:///run/user/<uid>/docker.sock` mount a read-only launcher from the backend release. It uses the image's `/usr/bin/bwrap` and `/usr/local/bin/python3`. Before a shell command requests a new procfs mount, the launcher checks the kernel with `/bin/true`. If that mount is denied, the command gets an empty, read-only `/proc` inside its private PID namespace. Process inspection through `/proc` is unavailable in that case. A different probe error stops the command. Other Docker endpoints keep their image's launcher by default. For a compatible custom worker, set `PROBOXAI_PLUGIN_PROCFS_COMPAT=true` to opt in or `false` to opt out. [App2 rollout and checks](release-0.4.11-rollout.md)

To verify a deployment, run the following from the backend release as the service account, with its plugin Docker endpoint in the environment. The test uses disposable profiles and projects, needs no model credentials or database, and checks a 100×100 PNG, native shell reads and writes, and read-only denials.

```sh
PROBOXAI_PLUGIN_TEST_IMAGE="$PROBOXAI_PLUGIN_IMAGE" pnpm exec jest --runInBand --runTestsByPath test/plugin-session-worker.integration.spec.ts
```

```sh
context=/path/to/verified-codex-build-context
git -c core.autocrlf=false -c tar.umask=0002 -C /srv/proboxai/image-editor-src archive \
  --format=tar --output="$context/image-editor.tar" 24d401800be0060d913349cfcc85e9cab101106e
docker build -f deploy/plugin-worker.Dockerfile -t probox-plugin-worker "$context"
```

On app2, `deploy/app2-stage-plugin-worker.sh` assembles this context from the service binary and the operator's Image Editor checkout. To stage before an API rollout, set `PROBOXAI_PLUGIN_WORKER_REVISION` to the full, locally fetched backend release commit containing the editor recipe. Otherwise the script uses the active release. Run `bash deploy/app2-stage-plugin-worker.sh --system-docker-smoke`. Check for `IMAGE_EDITOR_MARKETPLACE=passed`, which requires a fresh profile to discover the editor, install it, load its tools and skills, and export a PNG.

Use that run's `TESTED_IMAGE` as the base for the app2 curated catalog steps below. Activate the resulting image and rootless socket with the matching API release. Verify `GET /api/v1/projects/{projectId}/plugins/catalog` as a signed-in member. A fresh project should list the selector with `installationId: null`.

Set `PROBOXAI_PLUGIN_CALLBACK_URL` to the public backend URL ending in `/api/v1/plugins/oauth/callback`. Providers with pre-registered clients must accept the resulting redirect URI. Set `PROBOXAI_PLUGIN_CREDENTIAL_KEY` to a dedicated, persistent 32-byte key encoded as unpadded base64url. Back up this key and protect native Docker volumes using encrypted host storage. Docker must be available to the backend. Keep daemon access outside session workspaces. Each runtime receives only its own profile volume, its working directory and the selected read-only inputs. No host Docker socket or service home is mounted.

Run `image-editor-marketplace.integration` with `PROBOXAI_PLUGIN_TEST_IMAGE` set to the built worker and `PROBOXAI_PLUGIN_TEST_DATABASE` pointing to a disposable migrated loopback PostgreSQL database owned by `plugin_fixture`. The test installs Image Editor in two projects, verifies callable tools and removes it from one project. The `project-plugins` suite covers API and credential binding. The separate `project-plugins-real.integration` suite uses `PROBOXAI_PLUGIN_TEST_BIN`, the test database and a synthetic provider. Production acceptance should cover the deployed Linux image, one eligible hosted connector and a live vendor's TLS callback.

### Stage the curated marketplace on app2

Start with the immutable base image ID printed by the operator worker smoke test. The following commands run in the app2 root console from a trusted copy of the release. Staging imports that single image into the service user's rootless daemon, builds the catalog layer, and tests listing and installing Notion in a disposable profile. It also requires a native workspace shell write and a read-only denial before printing `PLUGIN_SESSION_SHELL=passed`.

```sh
bash deploy/app2-stage-plugin-worker.sh --stage-catalog "$tested_base_image"
bash deploy/curated-catalog/configure-app2.sh "$staged_catalog_image"
```

Use the `PROBOXAI_PLUGIN_IMAGE` value printed after `WORKER_STAGE=passed` for the second command. It prepares the existing private environment file and retains the credential key. Activate it through the normal deployment of backend 0.4.5 or later. `PROBOXAI_PLUGIN_DOCKER_HOST` selects the daemon for plugin processes and cleanup. On cgroup v1, staging applies a shared kernel ceiling of 512 tasks to the service user's systemd user manager, including its rootless daemon and containers. The API runs in a separate system unit. Staging verifies the actual kernel ceiling from the container before reporting success. On cgroup v2 the worker uses the container PID controller.

The image contains both official catalog manifests at a pinned revision. Codex selects the eligible catalog for each private profile. Fresh profiles can install direct MCP packages before linking a hosted account. Existing native catalog checkouts are preserved. The ChatGPT device sign-in unlocks eligible hosted connectors. [Pinned OpenAI plugin catalog](https://github.com/openai/plugins/tree/981b02c0c44058b595f3b4180002c3ae3c806d40)

For live acceptance, open the project Marketplace, install Notion, select its direct MCP connection and open the provider. After consent, the callback tab completes the one-time receipt as the same ProboxAI user. Check that the original tab shows callable Notion tools and that another project member is still prompted for their own connection.
