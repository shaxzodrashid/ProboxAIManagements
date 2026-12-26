# Primary deployment rule

We use **only GitHub** for deployment. This applies to the API and the Codex CLI.

Fetch release code and rollout scripts directly from the project's GitHub repositories on the target server. Verify the pinned commits before activation. If access fails, fix GitHub access on the server. Never deploy a workstation upload, local Git pack, or manually copied build.
