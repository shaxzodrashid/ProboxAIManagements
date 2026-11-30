# Backend 0.4.3 rollout

Upgrade from 0.4.2 using the existing [app2 deployment procedure](deployment-app2.md).
The HTTP API remains under `/api/v1`.

## Before activation

1. Back up PostgreSQL and apply the release's Prisma migrations with
   `pnpm exec prisma migrate deploy` from the verified release source.
   The deployment wrapper checks migration status before switching versions.
2. Verify all five entries in the migration ledger.

   | Migration                                    | Effect                                                                                               |
   | -------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
   | `20261129000000_project_plugins`             | Stores installations, per-user credentials, worker state and the session's optional profile binding. |
   | `20261129010000_profile_presence_audience`   | Adds the presence privacy field. Missing policies default to private.                                |
   | `20261130000000_session_permission_mode`     | Adds a nullable preset. Existing sessions retain their saved sandbox.                                |
   | `20261130000100_session_model_history_index` | Builds the event history index concurrently. Allow time for the build on large journals.             |
   | `20261130000200_article_permission_catalog`  | Inserts missing article permission definitions. Existing grants and catalog entries are preserved.   |

3. If enabling project plugins, provision the worker image, credential key,
   persistent volumes and public HTTPS callback described in the
   [plugin contract](project-plugins.md). Route each OAuth attempt to the
   process that started it. Keep the credential key available across restarts.
4. Drain active turns, activate the verified release, and confirm readiness
   and OpenAPI `info.version` of `0.4.3`. Deploy the matching web client to
   expose the profile and session controls.

## Acceptance

- In a test project, connect two members to the same installation and check
  that each sees their own tools and credentials. Complete one hosted consent
  flow with an eligible account and one direct OAuth flow through the public
  callback. Verify a denied tool and a prompted tool.
- In a managed session, change models on a follow-up and retry the same
  request ID. Check that the receipt and model history identify one turn.
  On a shared runner, check that an isolated-only preset returns 409.
- In the browser profile editor, save the presence audience and an avatar,
  then reopen the profile. Verify contact search and the saved selection.

## Rollback

Preserve the database, worker volumes and credential key. Before restoring
0.4.2, drain active turns and suspend access to plugin-bound sessions. The
older runner cannot enforce their stored profile bindings or permission presets.
Resume those sessions with a compatible backend.
