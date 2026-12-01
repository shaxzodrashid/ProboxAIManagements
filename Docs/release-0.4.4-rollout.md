# Backend 0.4.4 rollout

Upgrade from 0.4.3 using the [app2 deployment procedure](deployment-app2.md).
This release uses the existing schema and dependencies. For an older
installation, apply the intervening migrations, including the five listed in
the [0.4.3 rollout](release-0.4.3-rollout.md).

Drain active turns, activate the backend and verify readiness and OpenAPI
`info.version` of `0.4.4`. Deploy the matching web client to expose the
inspector and runner-specific permission controls in the session UI.

## Acceptance

- As the assigned manager, start a test session and refresh the inspector
  after updating the checklist or goal. Complete a turn that edits a tracked
  file under the session directory and verify the captured file and line counts.
- During an active turn with a background command, verify that a compatible
  runner returns a redacted command label. After the turn ends, the same
  terminal request should return HTTP 409.
- Check which permission presets the project advertises on its configured
  runner. On a shared runner, verify that a full-access request is refused.
  Submit a follow-up with a stale `expectedSandbox` and check for HTTP 409.
  Retry an accepted request with the same ID and payload and verify that it
  returns the original turn.

If rolling back, drain active turns and restore the 0.4.3 backend and matching
web client using the app2 procedure. Both releases use the same database schema.
