# Deploy ProboxAI v0.4.13 and Image Editor v0.9.3 on app2

This rollout enables native PSD layer inspection and revision-pinned session
annotations. The API uses the existing database schema. The worker upgrades
the hosted Image Editor runtime and keeps the installed Marketplace package
identity and its approval configuration.

In the app2 root Bash console, set `EDITOR_COMMIT` to the verified full
Image Editor release commit. Then fetch the backend tag and run its rollout.

```bash
runuser -u proboxai -- git -C /srv/proboxai/api fetch origin tag v0.4.13
kit=$(mktemp -d /var/tmp/proboxai-0.4.13.XXXXXXXX)
chmod 0755 "$kit"
release=$(runuser -u proboxai -- git -C /srv/proboxai/api rev-parse 'refs/tags/v0.4.13^{commit}')
runuser -u proboxai -- git -C /srv/proboxai/api archive "$release" deploy.sh deploy | tar -xf - -C "$kit"
chmod 0555 "$kit/deploy.sh"
bash "$kit/deploy/app2-release-0.4.13.sh" "$release" "$EDITOR_COMMIT"
```

The rollout builds an overlay on the active rootless worker and verifies an
actual editable PSD and its inspection bundle through MCP with the network
isolated. The backend prepares a separate release while the current API
serves requests. It checks for queued or running turns before restarting. If
that check finds active work, wait for those turns to finish and retry.

The cutover checks readiness, the release version and both inspection routes
on loopback and the public API. On failure after a configuration change, it
restores the saved environment and previous API release when it can verify
ownership of the cutover. The console reports the private evidence path.

After `APP2_PSD_ROLLOUT=passed`, a writable Image Editor session can export a
fresh PSD with inspection assets. Its annotation can be tested from an
authenticated client that includes the PSD inspector.
