# Redis read cache and project Tasks

## Running it

On app2 use the [v0.19.0 rollout](release-0.19.0-rollout.md). It provisions a dedicated Redis container, configures the API and verifies a cache hit. The Compose service below is for local development.

1. Install from the updated pnpm lockfile and generate the Prisma client. Apply both migrations with `pnpm exec prisma migrate deploy` before starting the API. They add transactional board revisions and project creation receipts. Existing boards start at revision 0 until first changed. No backfill or cache prewarming is needed.
2. For local development run `docker compose up -d redis` and set `REDIS_URL=redis://127.0.0.1:6379/0` and `REDIS_PREFIX=proboxai-local` in the backend environment. The Compose cache is disposable, binds to loopback and uses 256 MiB with allkeys-lru eviction.
3. In production supply a private Redis endpoint to each API replica through secret configuration. Use `rediss://` for TLS connections and credentials with access restricted to the application's key prefix. Keep this cache separate from queues and durable state. Use the same prefix on all replicas within one environment and distinct prefixes for separate databases, test runs and restored snapshots. Rotate the prefix after restoring a database to an earlier revision. Never expose these settings to the SPA.
4. Roll out the API before the frontend. Verify a repeated authorized read using `RedisCache.stats()` in the process or the benchmark harness. On a write, the next read must see the new revision. An empty `REDIS_URL` disables Redis. A disconnect, a full cache, or a command timeout falls back to PostgreSQL. Request errors from PostgreSQL still propagate. Old clients can keep using `tasks/query` and individual writes.

The API opens one additional PostgreSQL session per process when a board stream is used. `LISTEN` needs a session-capable connection. With a transaction-pooling proxy or lost notifications the one-second authorization and revision check still provides convergence. Leave streaming unbuffered at the reverse proxy.

## Adding an independent feature

`CacheModule` registers one shared `RedisCache` through Nest. Inject it into any feature and own the feature's query, scope, validator and revision. The following example assumes a fresh membership check and a transaction snapshot. The producer returns a JSON value.

```ts
const access = await authorizeAndReadRevision(tx, actor, projectId);
return this.cache.remember(
  {
    namespace: "projects.summary.v1",
    key: [
      actor.workspaceId,
      actor.id,
      projectId,
      String(access.revision),
      locale,
    ],
    ttlSeconds: 60,
    accept: isProjectSummary,
  },
  () => readProjectSummary(tx, projectId, locale),
);
```

- Check access on every read, including hits. Use ordered scalar key parts and include all tenant, identity, visibility, filter, order and page inputs that can alter the result. Convert bigint revisions to decimal strings. Redis keys contain the prefix, the versioned namespace and a SHA-256 digest. The value itself is plain JSON and requires private storage.
- Advance the durable source revision in the same transaction as every relevant mutation. A late write under the old revision cannot replace the current value. TTL reclaims unused entries. Change the namespace version for incompatible schema changes. Avoid key scans, global flushes and maintaining sets of query variants.
- Cache only permitted fields, keep credentials and mutation receipts out, and compute visibility-sensitive data after lookup. Validate the cached shape and scope. Return immutable data from the producer. Do not mutate shared results.
- Entries are limited to 1 MiB and TTLs to 1–86,400 seconds. Up to 512 concurrent fills are tracked per process. Duplicate readers join one fill per key. Other replicas can fill independently. Redis commands time out after 100 ms, offline queueing is disabled, and reconnects back off with jitter. Bad JSON or a rejected shape is replaced on a successful load.
- `stats()` returns process-local `ready`, `hits`, `misses`, `stored`, `joined`, `errors` and `bypass`. Warnings are rate-limited and contain no query text or connection strings. Monitor hit rate, error rate, evictions and latency separately.

## Endpoint and UI bindings

Paths below are relative to `/api/v1/projects/:projectId`. The cookie gateway adds `/browser/api` after `/api/v1`.

| UI                                              | Method and path                                                                                             | Bound fields and behavior                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| LiveTaskBoard, LiveTaskCard and table rows      | GET `task-view`                                                                                             | `items[].id`, `title`, `ownerId`, optional `author`, `statusId`, `workflowStatus`, `priority`, `position`, `revision`, `shared`, `completed`, `lifecycle.state`, `assigneeIds`, `assigneeIdentities`, `deadline` and `checklistProgress.{completed,total}`                                                                                                              |
| Board groups, totals and pagination             | GET `task-view?scope=all&lifecycle=ACTIVE&groupBy=status&limit=20`                                          | `total`, `statusCounts`, `priorityCounts`, `columns[].{key,nextCursor}`. Use `priority` for priority columns, `ARCHIVED` for archives. Omit `groupBy` for the table's `nextCursor` and `hasMore`. A 409 means restart at the first page.                                                                                                                                |
| Workflow configuration and empty status columns | GET `task-board`                                                                                            | `statuses` and `revision`, under separate board-read authority. `task-view.workflowRevision` detects changed configuration.                                                                                                                                                                                                                                             |
| LiveTaskDetail                                  | GET `tasks/:taskId` or `tasks/:taskId/shared-content`                                                       | Full task body and checklist sections on demand. Existing dedicated activity, history, edit and sharing routes retain their authority.                                                                                                                                                                                                                                  |
| NewProjectTask                                  | POST `task-creations`                                                                                       | One UUID `requestId`, title, description, statusId, priority, assigneeIds, deadline and checklist with stable item IDs and optional parent IDs. The receipt has `projectId`, `taskId`, `revision` and `requestId`. The browser requests `includeTask: true` to also receive the authorized `task` and `boardRevision` on initial success. Only the receipt is replayed. |
| Uncertain save                                  | GET `task-creations/:requestId`                                                                             | Read the original receipt. If absent, only retry the identical submission and key. Changing the draft under the same ID yields 409. No second creation path is attempted.                                                                                                                                                                                               |
| Drag and keyboard movement                      | PUT `tasks/:taskId/workflow-status` or `shared-workflow-status`, PATCH `tasks/:taskId/details` for priority | Show a temporary local placement, retain the server revision and send `If-Match`. Discard the preview on rejection and reconcile the authoritative state.                                                                                                                                                                                                               |
| Board subscription                              | GET `tasks/events/stream`                                                                                   | Compare decimal `boardRevision` with the loaded view. `generation` remains available to existing clients. No task payload is sent.                                                                                                                                                                                                                                      |

The view uses a repeatable-read snapshot. Its scoped generation includes the viewer, workspace, filters, sort, lifecycle, page size, board ID and revisions. A continuation loads one column with consistent counts. First pages return at most 100 cards in total. Redis holds filtered counts and compact cards for 90 seconds. Names and audience-filtered avatar metadata are resolved live from PostgreSQL. Changes to linked content, local workflow, shares and source archive state advance the affected boards' counters once per writing transaction. The event channel carries only a project ID internally. Rollbacks publish nothing.

The SPA keeps bounded in-memory caches keyed by account, workspace, login, permission set and project. Cards stay fresh for 15 seconds and retained for 90 seconds, detail for 15 and 60 seconds, and workflow for 60 and 300 seconds. A return to the board can render from memory and reconcile via the stream. Successful mutations, newer revisions, access denial and logout trigger refresh or eviction. A page reload starts with an empty cache.

## Local comparison

These are medians of five Chrome trials with 120 ms of added delay per browser API request, a production SPA build, local Nest and PostgreSQL, and Redis on the updated backend. The default grouped view now takes up to 20 cards per column. The previous view loaded 50 globally. Browser return means navigating away and back within the same tab.

| Interaction                                       |   Before |  After |
| ------------------------------------------------- | -------: | -----: |
| Open a 600-card board in a fresh browser context  |   653 ms | 508 ms |
| Return to that board                              |   331 ms |  47 ms |
| Show a moved card in its destination              |   310 ms |  31 ms |
| Receive the move response headers                 |   139 ms | 141 ms |
| See the committed move in a second browser        |   984 ms | 380 ms |
| Save eight checklist items and see the saved task | 1,832 ms | 182 ms |
| Writes for that save                              |       11 |      1 |

The initial success includes the saved task, so the browser no longer needs a follow-up detail request. The move preview appears before persistence. The test verified saved data in PostgreSQL. Four idle streams over 11.2 seconds went from 1,306 Prisma statements and 44 full-board digests to 117 statements and zero digests. No-stream controls were 24 and 29 statements.

For an equal-size API comparison, the first 50 table rows from 600 tasks took a median 18.26 ms originally, 10.26 ms with the new query and Redis disabled, and 6.44 ms with Redis warm. That test discarded two warm-ups and measured 15 serial requests per variant without added latency. All 15 repeated reads in the warm Redis case were hits. These synthetic workloads measure local behavior. Production traffic, network distance and cache reuse will affect the result.

## Verification

Use isolated test services. `TEST_REDIS_URL=redis://127.0.0.1:56381/6` enables cross-client Redis tests. Set `PROFILE_TEST_DATABASE_URL=postgresql://profile_test@127.0.0.1:55439/profile_test` and point `DATABASE_URL` to that same disposable migrated database. The fixture role needs table ownership for tests that install and remove failure triggers. Set `REDIS_URL` to a separate disposable Redis database and run `pnpm exec jest --runInBand test/*task*.spec.ts test/redis-cache*.spec.ts`. The frontend's `output/tasks-performance` directory contains the browser comparison, raw timing runs and reproduction scripts.
