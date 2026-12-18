# Deploy backend v0.9.0 on app2

Use this procedure for the existing v0.8.2 installation with embedded employee consumers, a direct PostgreSQL connection and a loopback API on port 3000. Keep the exact frontend HTTPS origin in `BROWSER_SESSION_ORIGINS`. Each API replica needs one persistent PostgreSQL connection for `LISTEN`. Coordinate a quiet window for writers. Installing triggers briefly locks tables used by the running API.

## Check WebSocket forwarding

In the app2 root shell, identify the active HTTPS server for `agent.probox.uz`.

```bash
nginx -T 2>&1 | awk '/^# configuration file / {file=$0} /server_name.*agent[.]probox[.]uz/ {print file, $0}'
```

If the current proxy already forwards HTTP/1.1 upgrades and the browser Origin, retain it. Otherwise back up the site file outside the Nginx include directories and add this location inside its existing TLS server block. Preserve any access restrictions and rate limits set on the existing API location. Do not add a second location for the same path.

```nginx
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
```

```bash
nginx -t && systemctl reload nginx
```

If TLS terminates elsewhere, configure the same forwarding there. Allow `wss://agent.probox.uz` in the browser application's `connect-src` policy if restricted.

## Upgrade

Use the full commit from the publication record for `RELEASE`. Run as root in Bash. The [rollout script](../deploy/app2-release-0.9.0.sh) checks the annotated tag, parent, selected release, migration history, employee leases and active turns. It adds `BROWSER_EMPLOYEE_SOCKET_ORIGIN=wss://agent.probox.uz` to the backed-up service environment if unset and leaves existing browser permissions intact.

```bash
(
  set -euo pipefail
  : "${RELEASE:?Set RELEASE to the verified v0.9.0 commit}"
  [[ $RELEASE =~ ^[0-9a-f]{40}$ ]]
  repo() { runuser -u proboxai -- git -C /srv/proboxai/api "$@"; }
  repo fetch origin refs/heads/main:refs/remotes/origin/main refs/tags/v0.9.0:refs/tags/v0.9.0
  [[ $(repo rev-parse 'refs/tags/v0.9.0^{commit}') == "$RELEASE" ]]
  script=$(repo show "$RELEASE:deploy/app2-release-0.9.0.sh")
  bash -c "$script" app2 "$RELEASE"
)
```

Before applying `20261217180000_employee_inbox_updates`, the script creates a private PostgreSQL dump and checks its contents with pg_restore. The migration creates ticket and revision tables and installs transactional notification triggers. The pinned deployment CLI builds and tests the release, checks idle status again before and after stopping the service, then switches the runtime. An active lease or turn means wait for it to finish and rerun the block. Do not clear leases manually.

## Verify and recover

Expect `APP2_090=passed WEBSOCKET=passed` with the pinned commit. The script checks PostgreSQL and MinIO readiness, OpenAPI version and ticket route, and the rejection of an invalid first frame after a successful local and public upgrade. It does not create a real session or contact an AI provider for the probe. After the new frontend is available, [check authenticated inbox updates](../README.md#always-on-agent-inbox-updates).

If the public upgrade fails after the switch, check proxy forwarding and the allowed browser origins. Rerunning the same pin on v0.9.0 performs verification only. If preparation stops after a successful migration, the previous runtime can still serve requests. Rerun the block once the cause is resolved. A failed migration needs database inspection before retrying. A failed local activation triggers the CLI's runtime recovery. Runtime recovery leaves the database migration and socket environment setting in place. Keep the printed private backup paths for recovery.
