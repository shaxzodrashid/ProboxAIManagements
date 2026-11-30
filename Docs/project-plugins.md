# Project plugins

A project installs a complete Codex marketplace package. Membership and `projects.read` permit browsing and connecting. Installing, removing and editing tool policies also require `projects.update`. The existing `projects.manage-all` permission grants project scope inside the user's workspace. An installation pins the selected package version and content digest. Each user's Codex login, MCP OAuth store and native thread history live in a private runtime volume for that user and project. Fixed credentials are encrypted in PostgreSQL with the project, user, installation and dependency bound to the ciphertext.

## API

Prefix the following paths with `/api/v1/projects/{projectId}/plugins`. Authenticate with the existing bearer API or use the same-origin `/api/v1/browser/api` gateway and its CSRF token.

| Method and path                                         | Result                                                                                                                               |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /catalog`                                          | Available catalog selectors, install and auth policies, project installation IDs                                                     |
| `GET /catalog/{selector}`                               | Package description, skills, apps, MCP servers, hooks, templates and scheduled task declarations                                     |
| `PUT /` with `{"selector":"name@marketplace"}`          | Idempotent installation, inventory and installation ID                                                                               |
| `GET /`                                                 | Project installs, project tool policies and the calling user's configured connections                                                |
| `GET /{installationId}/capabilities`                    | Skills, onboarding skill, hooks, hosted apps/templates, schedules, MCP tools, resources and resource templates visible to the caller |
| `POST /account/login`                                   | Actor-private ChatGPT device sign-in instructions for eligible hosted catalogs and connectors                                        |
| `POST /{installationId}/connections/{dependency}`       | Start OAuth, return hosted consent, report public access or verify and store credentials                                             |
| `GET /attempts/{id}`                                    | The initiating user's attempt status and expiry                                                                                      |
| `POST /attempts/{id}/complete` with `{"receipt":"..."}` | Finish direct OAuth after the browser redirect                                                                                       |
| `DELETE /{installationId}/connections/{dependency}`     | Disconnect the caller's local grant or return the upstream management action for a hosted app                                        |
| `PUT /{installationId}/approvals`                       | Replace the project's rules for a package                                                                                            |
| `DELETE /{installationId}`                              | Remove the project's installation and fixed credential records                                                                       |

Use the server or hosted app ID from `inventory.dependencies`. Read a dependency's `kind` before collecting credentials. Bearer and custom-header connections accept `{"credentials":{"value":"..."}}`. Basic accepts `username` and `password` under `credentials`. Environment-based plugins accept their declared variable names under `credentials`. Secret values never appear in API responses. For hosted apps, return to the connection endpoint after upstream consent to check callability. The user's native Codex account determines remote catalog entitlement and connector availability.

For direct or mixed OAuth, open the returned authorization URL in the user's browser. Codex handles client registration, PKCE, issuer validation, token exchange and refresh. The provider redirects to the exact HTTPS callback, including the server-specific suffix when present. The public callback returns a one-time receipt to that browser. Submit it to the authenticated completion endpoint as the original user. Polling the operation cannot reveal the receipt. The backend keeps the verifier-owning process alive for up to five minutes. Route start, callback, status and completion to the same service instance. Restarting the service expires pending attempts; start a new attempt. Exclude callback queries and credential request bodies from proxy and tracing logs.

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

An empty rule set restores the prompt default. A server-wide deny disables that server. Individual denies remove tools from discovery; a native server may still impose its own authorization requirements. MCP prompts use the existing live-session interaction endpoints. Project policy and connection changes apply when the next Codex process starts. A running turn keeps its policy snapshot. Use session interruption when an in-flight operation must stop.

The executing turn's requester selects the credential profile. A previously bound thread resumes only for that identity. Existing service-home threads opt in by importing their own saved rollout into the private profile. The complete package stays under Codex control, including native capability loading and hook trust. Desktop-only integrations and package-specific executables require a compatible worker. A schedule declaration in the inventory does not schedule a backend job. Codex tool names must resolve unambiguously across project packages.

## Worker setup

Apply the Prisma migration and set `PROBOXAI_PLUGIN_IMAGE` to a trusted Linux image with Node and the managed Codex CLI on PATH. Build the supplied Dockerfile with a context containing the verified static Linux binary named `codex`. Pin the resulting image by digest. Include system-level Codex configuration, approved marketplace sources and dependencies needed by your packages in that image. Use the same managed model configuration as your existing runner. The backend mounts the managed model catalog read-only on session runs. Provision a non-root image user with write access to the project's mounted working directory.

```sh
docker build -f deploy/plugin-worker.Dockerfile -t probox-plugin-worker /path/to/verified-codex-build-context
```

Set `PROBOXAI_PLUGIN_CALLBACK_URL` to the public backend URL ending in `/api/v1/plugins/oauth/callback`. Providers with pre-registered clients must accept the resulting redirect URI. Set `PROBOXAI_PLUGIN_CREDENTIAL_KEY` to a dedicated, persistent 32-byte key encoded as unpadded base64url. Back up this key and protect native Docker volumes using encrypted host storage. Docker must be available to the backend. Keep daemon access outside session workspaces. Each runtime receives only its own profile volume, its working directory and the selected read-only inputs. No host Docker socket or service home is mounted.

Run the `project-plugins` suite for API and credential binding checks. The conditional `project-plugins-real.integration` suite requires `PROBOXAI_PLUGIN_TEST_BIN` and `PROBOXAI_PLUGIN_TEST_DATABASE`. Point the latter at a disposable migrated loopback PostgreSQL database owned by `plugin_fixture`. It creates test identities and uses a local synthetic provider. Production acceptance should cover the deployed Linux image, one eligible hosted connector and a live vendor's TLS callback.
