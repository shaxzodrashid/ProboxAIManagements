# Sessions and Spaces performance review

## Results

The largest measured improvement was a history page with 100 MiB of retained diffs. Its median fell from 522 ms to 6.2 ms, and peak Node process memory fell from 1,918 to 243 MiB. The response was 32,479 bytes in both runs. The full private draft collection remains a bottleneck.

All figures below are from local synthetic HTTP requests. Each arrow runs from the original backend to this patch. The speed column divides the original median by the new one. Response sizes matched for all eleven workloads.

| Workload                                      |      Median ms |  Speed |         p95 ms |    Peak RSS MiB | Response bytes |
| --------------------------------------------- | -------------: | -----: | -------------: | --------------: | -------------: |
| Sessions list, first 20 of 50,000             |   15.00 → 4.83 |  3.11× |   15.70 → 6.45 |   239.6 → 234.8 |          4,903 |
| Project sessions, first 20 of 50,000          |   18.64 → 5.52 |  3.38× |   22.84 → 6.25 |   240.5 → 235.2 |          7,623 |
| History, 100 retained 500 KB diffs            |  260.73 → 6.32 | 41.25× |  269.26 → 7.00 | 1,580.9 → 236.9 |         32,479 |
| History, 100 retained 1 MiB diffs             |  521.91 → 6.20 | 84.18× |  587.94 → 8.09 | 1,917.9 → 242.5 |         32,479 |
| History, 100 commands with 500 KB outputs     | 470.99 → 86.45 |  5.45× | 477.27 → 98.39 | 1,587.0 → 494.9 |      7,930,979 |
| File detail, first 100 of 10,000 paths        | 910.85 → 19.58 | 46.52× | 965.32 → 36.64 |   358.0 → 355.3 |          4,886 |
| Review list, 20 summaries with 1 MB bodies    |   77.99 → 9.09 |  8.58× |  80.33 → 13.97 |   609.9 → 233.6 |          3,308 |
| Published tree, ten 500 KB articles           |   82.85 → 6.16 | 13.45× |   86.37 → 9.67 |   728.6 → 337.6 |          1,752 |
| One publication from the same size tree       |   88.82 → 8.09 | 10.98× |  94.16 → 10.61 |   751.0 → 339.1 |        500,287 |
| Read one 2 MB draft in the full collection    |  17.99 → 22.85 |  0.79× |  21.82 → 34.96 |   325.7 → 305.7 |      2,000,183 |
| Save one 2 MB draft and return the collection |  76.64 → 37.91 |  2.02× |  80.37 → 43.30 |   454.1 → 449.8 |      2,000,184 |

**Draft reads need follow-up.** The primary run showed a 27% slowdown for the full 2 MB collection. Three more alternating runs per build gave median times of 17.78–20.50 ms before and 16.86–20.63 ms after. The full response still includes all draft text. The repeat measurements show no reliable improvement.

**Targets.** No measured request reached 100× speed or 10× lower total process memory. The best ratios were 84.18× and 7.91× on the larger history page. Production TypeScript under `src/sessions`, `src/articles` and `src/browser-sessions` went from 20,590 to 20,459 lines, including new helpers. That is a net decrease of 131 lines (0.64%). A 50% cut remains open. These counts exclude tests, migrations and documentation.

## Changes and compatibility

- **Sessions** now use indexed cursor pagination, read grants and task titles in the same database snapshot, and share one history reader. Public replay skips retained bodies unless a legacy tool row needs archive verification. The authorized archive and event detail routes still load their payloads. The inspector now runs one query. Stream channels are released when the last subscriber leaves.
- **Spaces** keeps the project and grant checks on each request. Readers use shared workspace locks and writers retain exclusive locks. List queries avoid transferring large article bodies to Node. Draft saves write the current forest and its immutable revision in one SQL statement.
- **Published articles** reuse validation for up to 60 seconds across reads in one process, with at most 64 projects and a 32,768-character limit per evidence signature. Each read fetches the current forest and checks the head and review row versions. A mismatch forces full validation. Only row identities and document order are retained. A cold read still validates every published head. Keep the SQL evidence query in sync with any new validation inputs.
- **Browser gateway** keeps the existing route allowlist, session locks, refresh checks, and revocation checks. Reads with unchanged credentials avoid rewriting the encrypted bundle. A retained key still migrates on the next read.
- No request DTO, documented response schema, page limit or route was changed. Matching response size alone cannot prove equivalence. Contract and persistence tests cover shapes, permissions, cursor boundaries, streaming, approval changes, key rotation and revision conflicts.

## How to interpret the measurements

The baseline used the pre-change source at `2755bf1`. Both builds ran as compiled JavaScript on the same macOS machine with Node 24.20.0, PostgreSQL 17.6 and the repository's Nest test harness. Data was synthetic and the runner was controlled. Requests used loopback HTTP through the authenticated browser gateway, except for the file detail route, which uses bearer authentication directly. The file detail and 1 MiB diff workloads were added after the index migrations, so both builds used those indexes for these two cases. The two list tests used 50,000 sessions on one assigned task. Real workspace membership and data distributions can affect query plans.

Each workload started a fresh process. After login, seeding and three small session list requests, the benchmark requested garbage collection, recorded idle RSS, ran one untimed workload request and timed nine serial requests (25 for each session list). Timings include consuming the response. The tree and publication medians reflect warm reads. RSS includes the cold request and was sampled every 2 ms and after each request. It covers the combined API and HTTP client process and excludes PostgreSQL. Sampling can miss short allocations. The nine-request p95 is the slowest sample. These figures do not establish production tail latency or concurrent throughput.

## Verification and rollout

All 752 tests in the 41 focused suites passed. The full run initially had two file restoration suites fail and one task-board worker crash. The task-board suite passed on rerun. The same 14 restoration failures reproduced on the original source on macOS, where the backend disables regular-file restore. Nine suites were skipped by their environment guards. Type checking, production compilation, scoped ESLint, Prisma validation and whitespace checks passed.

Apply the three new migrations with `pnpm prisma:deploy` through the existing release process. Each migration creates one index concurrently and must run outside an explicit transaction. Both isolated databases reported all three indexes ready and valid. The indexes add storage and write work. Production rollout and measurement are still pending. Monitor cold publication reads, concurrent opens, database write latency, full draft reads and process RSS separately.
