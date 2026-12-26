# Spaces rollout for proboxai-frontend.vercel.app

Upgrade the API from v0.14.1 to v0.15.0 before releasing the Spaces editor.

## What has to change

- The [production frontend](https://proboxai-frontend.vercel.app) was serving GitHub `shaxzodrashid/ProboxAI_Frontend` main at `4cdc44dcb9549640224a0be990c2440625121c8d`. The project is [shaxzodrashids-projects/proboxai-frontend](https://vercel.com/shaxzodrashids-projects/proboxai-frontend).
- The frontend's `vercel.json` [external rewrite](https://vercel.com/docs/routing/rewrites) proxies `/api/v1/browser/:path*` to `https://agent.probox.uz/api/v1/browser/:path*`. Its [public API schema](https://agent.probox.uz/api/v1/docs-json) reported version 0.14.1 and `EditArticleDraftDto.text.maxLength = 10000`. These are observations before rollout. Verify the active commits again before making changes.
- Upgrade the ingress and API before the frontend. There is no new database migration, seed, CLI, worker image, environment variable or Vercel rewrite for this change. Keep browser authentication, Origin validation and CSRF in place.

## Prepare the release after approval

1. Record the approved backend and frontend GitHub commit IDs separately.
2. In [ProboxAIManagements](https://github.com/shaxzodrashid/ProboxAIManagements) check the package version, changelog and feature entries for `0.15.0`. Run `pnpm release:check`, `pnpm deploy:check`, `pnpm deploy:test`, `pnpm typecheck`, `pnpm lint`, `pnpm test --runInBand` and `pnpm build` in the Linux release environment. Verify the final diff has no Prisma, dependency lock or deployer changes.
3. After approval to publish, merge the tested API commit into GitHub main and push an annotated `v0.15.0` tag pointing to that same commit.
4. On app2, check the effective TLS proxy configuration for `agent.probox.uz` and any other upstream limit. Allow at least **60,004,096 bytes** for worst-case JSON escaping. For Nginx, use the [draft location example](../README.md) with `client_max_body_size 60m` on both `/api/v1/browser/api/projects/<uuid>/article-drafts[/<uuid>]` and `/api/v1/projects/<uuid>/article-drafts[/<uuid>]`. Preserve existing proxy settings and keep unrelated limits unchanged. If changed, run `nginx -t && systemctl reload nginx`.

## Activate the API on app2

Use the existing [deployment CLI](deployment-cli.md). Let active turns and employee leases finish and confirm both employee lanes run in the API. Coordinate any separate worker upgrade before proceeding. In a root Bash shell on app2 set `RELEASE` to the **independently verified 40-character API commit** from GitHub. Confirm the origin is the project GitHub repository. This block checks the previous release and fetches the deployer directly from the pinned GitHub revision. Stop if the checks disagree or a deployment is already in progress.

```bash
(
  set -euo pipefail
  cd /
  umask 077
  [[ ${RELEASE:?Set the verified backend commit} =~ ^[0-9a-f]{40}$ ]]
  api_git() { runuser -u proboxai -- env GIT_TERMINAL_PROMPT=0 git -C /srv/proboxai/api "$@"; }
  api_git fetch --quiet --no-tags origin refs/tags/v0.15.0
  [[ $(api_git rev-parse 'FETCH_HEAD^{commit}') == "$RELEASE" ]]
  job=$(mktemp /run/proboxai-0150.XXXXXXXX)
  api_git show "$RELEASE:deploy/app2-release-0.15.0.sh" > "$job"
  echo "cdbeed45afa26af261dcdf037807c8c823b0edc50b4839415b689966a9377327  $job" | sha256sum -c -
  systemd-run --unit=proboxai-release-0150 --collect --wait --pipe /bin/bash "$job" "$RELEASE"
)
```

Keep the terminal open until the [rollout script](../deploy/app2-release-0.15.0.sh) reports `APP2 OK: API 0.15.0`. Repeating the command at the selected commit only runs verification. The deployer checks migration status and prepares and tests the new release before switching. If preparation fails, inspect the private deployment log. Check the selected release after any failure. A failed activation triggers an attempted runtime restoration.

## Release and verify the frontend

1. In [ProboxAI_Frontend](https://github.com/shaxzodrashid/ProboxAI_Frontend) use Node 24.20.0 and pnpm 10.13.1. Run `pnpm install --frozen-lockfile`, `pnpm check`, `pnpm audit:dependencies` and `pnpm test:spaces:browser`. Run `SPACES_MAX_TEXT_TEST=1 pnpm test:spaces:workflow` with `PROFILE_TEST_DATABASE_URL` set to the disposable, migrated local profile fixture against the matching backend. This also exercises a maximum-length paste and edit through Chrome.
2. Once the API checks pass and publication is approved, merge the tested frontend changes to GitHub `main`. The [Vercel Git integration](https://vercel.com/docs/git) should create a Production deployment. Keep the configured `vercel.json` install and build commands and static output `build/client`. Confirm the production deployment is Ready, its Git SHA matches the approved frontend commit and the target alias points to that deployment.
3. Reload the production site in a fresh tab. With an authorized test project, verify a new private draft at 10,001 characters, then a multi-megabyte edit, save and reload. Confirm the exact length and final text. Test 10,000,000 UTF-16 units and an oversize paste in a disposable draft. Inspect the browser response for 413 or timeout before claiming full capacity. Vercel documents a [120-second timeout for external rewrites](https://vercel.com/docs/limits#proxied-request-timeout). The production proxy path has not been load-tested.
4. Test creating a group, adding and moving a child, submitting for review and cancelling deletion. Confirm deletion promotes children, private deletion leaves publication intact and only an authorized project owner can remove a published article. Keep the target user's actual article untouched.

After new-format writes, old builds may reject large bodies or new placement fields. Preserve the data and prioritize a compatible fix. Do not truncate content or restore an incompatible build over new data.
