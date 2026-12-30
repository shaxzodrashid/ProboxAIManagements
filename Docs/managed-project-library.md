# Working folders inside a project

[Product and implementation contract](https://app.notion.com/p/42dc1b7a5bd181e892afcac2a9b9c747)

Open **Library** inside a project and choose **Create library** once. The same root appears in **Project Files**. Campaigns group jobs. The job holds the brief, status, owner, linked tasks, published documents, source revisions and Sessions. A job can have several Sessions. Each gets its own working directory. Legacy engineering files and path-based Sessions continue using their existing routes.

The name and icon belong to this project's one shared library. Existing Marketing roots keep their name and megaphone. New libraries use a neutral name and icon. The pencil beside the root title opens **Customize library** for a project creator or manager with file-write access. The API returns `canCustomize` for this capability and verifies it again on every write. Changes preserve job, file and folder IDs, approvals, and the connection to Project Files. Existing `/marketing` links continue to open the same entries under `/library`.

## Storage and deployment

1. Apply the additive Prisma migrations including `20261213010000_employee_and_library_identity` before starting the updated API and frontend. Regenerate the Prisma client as part of the backend build.
2. Set `MINIO_LIBRARY_BUCKET` to a private bucket using the existing MinIO endpoint and service credentials. If automatic bucket creation is disabled, provision the bucket first. Do not expose it through a public policy or enable expiry on canonical revisions.
3. Mount durable storage at `PROBOXAI_MANAGED_WORKSPACE_ROOT` for the API. Keep it outside all allowed engineering roots. The local Docker daemon must see the same host paths. Configure the existing project Image Editor plugin with its isolated worker. Managed runs fail closed if that worker is unavailable. Never mount the library, an engineering root or the MinIO bucket into the worker.
4. Ship `scripts/library-preview.cjs` with the API. A bounded child process generates raster previews from recognized image bytes. Unsupported formats remain downloadable. Monitor pending outbox events and retries. Back up PostgreSQL and private objects together, and back up retained working volumes if intermediate work must survive host loss.

Pending exports and inactive Session workspaces are retained for **seven days**. Every download, including an approved download, uses an authenticated proxy with a fresh access check. A future request after revocation is denied. Bytes already delivered cannot be recalled. An active managed runner renews its lease every ten seconds and is cancelled on loss of authority. A trashed destination permits the current turn to finish. It blocks new turns and shared saves. A selected export can be held privately for explicit recovery after restore.

## Media Session queue

The API and employee workers share two execution slots per PostgreSQL database for Sessions with a managed Project Files workspace. New jobs and follow-ups wait in the same durable queue. Eligible turns run in enqueue order, with retries rejoining at their scheduled time. A waiting turn has no runner lease. Regular project Sessions can still start while both slots are occupied.

A verified process creation failure caused by resource exhaustion, or a failed or timed-out Image Editor readiness check before prompt submission, can retry after 5 seconds and then 15 seconds. Each attempt uses the original Session, turn and request IDs and rechecks access. The scheduler requires a confirmed exit or proof that no process started, a verified empty workspace and no native turn, usage, prior turn, save or revision. An uncertain stop, lost lease after execution began, cancellation or partial output prevents automatic replay.

Work and evidence shows the queue, scheduled retry and a fixed public failure description. Follow-ups link to the original Session only while the viewer still has access. Worker stderr, private paths and command lines stay out of receipts. Historical failures retain the diagnosis available at the time.

Apply `20261230010000_media_session_dispatch` before running the new binaries. Drain old dispatchers and update every API and employee process together. Older processes do not honor the shared limit or the retry deadline. The migration leaves existing terminal Sessions untouched.

## Contract

All catalog routes sit under `/api/v1/projects/{projectId}/library`. The browser uses the same-origin browser-session gateway. It keeps its existing CSRF and cookie checks.

| Operation          | Endpoint and semantics                                                                                                                                                                                                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Discover or enable | `GET /` returns the root and current capabilities. `POST /` enables it idempotently. Reading never creates a root.                                                                                                                                                                         |
| Customize          | `PATCH /` changes the root name and icon with the last observed `expectedUpdatedAt`. Repeated identical writes return the current root. A stale conflicting write returns 409. Root moves and deletions stay forbidden.                                                                    |
| Browse             | `GET /entries` takes a view, optional parent and filters, a limit of 1–100, and a cursor tied to the current filters. Ordering uses the normalized name and ID. Search reads PostgreSQL directly and checks current Trash visibility.                                                      |
| Organize           | `POST /entries` creates a folder, campaign or job. `PATCH /entries/{id}` edits, moves, archives, trashes or restores. NFC display names use NFKC and lowercase for sibling uniqueness across kinds. A restore collision returns 409 until the caller supplies another name or destination. |
| Work in a job      | `POST /sessions/creations` on the existing Sessions API accepts `jobId`, `projectId`, the caller’s board-linked `taskId`, and up to ten exact `inputRevisionIds`. Omit `cwd`. Selecting a job does not grant task or project access.                                                       |
| Upload             | `POST /intents` binds the request key to the destination, name, SHA-256 and byte length. Send the file to `POST /intents/{id}/bytes` as multipart field `file`. The application accepts up to 64 MiB per item and never issues client credentials to final object keys.                    |
| Save               | `POST /sessions/{id}/exports` selects one relative output from a stopped workspace using the current generation. `POST /intents/{id}/save` commits it. `GET /operations/{requestId}` reconciles an uncertain response. A held result remains private.                                      |
| Approve            | `POST /jobs/{id}/approvals` takes the exact revision, slot, expected version and request key. Slot versions start at zero. A replay returns the original receipt. A competing version returns 409. Approval never publishes externally.                                                    |
| Reuse and annotate | `POST /entries` with `kind=job` and `sourceRevisionId` creates a job from an exact revision. PSD layer notes are keyed by revision and layer ID. New Sessions snapshot notes. Replacing an input for a later turn requires an explicit same-file revision change.                          |
| Inspect            | `GET /entries/{id}` returns breadcrumbs, revisions, slots and eligible linked Sessions. Revision download and preview routes resolve the exact object. An unavailable approved revision never falls back to the latest file.                                                               |

Writes lock the authorization workspace in shared mode and then the project row. Project membership and role changes take the existing exclusive workspace lock. Session metadata shares the existing task and Session fencing protocol. Blob I/O and rendering happen outside those transactions. Folder descendants carry ancestor IDs and an effective Trash depth updated atomically with each move. Labels, breadcrumbs and physical paths are never foreign keys.

Saving inserts a new immutable revision, the operation receipt, and an audit/outbox event in one transaction. Session generations fence stale exports. Follow-up turns compare a SHA-256 checkpoint of the retained working directory and stage only pinned revisions. A missing or mismatched checkpoint requires a new Session from the inputs. A full checkpoint allows up to 1 GiB per file, 4 GiB in total and 4,096 entries. The worker mounts input bytes read-only and never recursively publishes its work directory.

Successful agent assignments that specify Image Editor or Video use a single-file receipt (`schema: 2`, `scope: "media-output"`). Only the designated regular file can be selected, and its length and SHA-256 must still match. Temporary files do not enter the receipt. A later edit starts from a pinned Project Files revision. Full directory checkpoints (`schema: 1`) remain required for workspace reuse and empty-workspace startup retries. Existing checkpoints with a verified media output remain readable.

### Input access for managed media Sessions

Before model execution, the backend checks that the worker can traverse the
input directories and open each pinned file. This includes retained revisions,
approved uploads and nested PSD sidecars. On local rootless Linux, the backend
uses the mapped worker UID for read and directory traversal access to the
staged input tree. The parent stays private and both input mounts stay read-only.

A failed access check stops the turn with `INPUT_PERMISSION_DENIED` in
`recoveryReason` and the public `runner.error` event. The event omits paths
and process output. Check the worker identity and POSIX ACL support on the
managed volume before starting new work. The [app2 verification procedure](release-0.21.1-rollout.md)
uses disposable files to test Video and Image Editor.

### PSD inspection bundles

Upload the Image Editor manifest, preview PNG, and compressed pick map as immutable revisions. Open the layer notes for the PSD revision and choose **Attach verified PSD layer data**. The API verifies the PSD checksum, preview dimensions, manifest format, and compressed and decoded pick-map checksums. Repeating the same attachment is safe. Replacing it requires another PSD revision. New Sessions pin the verified bundle and mount it read-only in the portable Image Editor layout. Attaching a bundle later does not change the inputs of an existing Session.

## Verify locally

With PostgreSQL command-line tools and MinIO on PATH, run the following in the backend checkout. The launcher creates and removes disposable loopback services. The optional editor interpreter selects the installed Image Editor for deterministic rendering. Model calls and deployed worker credentials are outside this fixture.

```powershell
$env:PROBOXAI_TEST_EDITOR_PYTHON = (Resolve-Path ../ImageEditorPlugin/.venv/Scripts/python.exe).Path
$env:PROBOXAI_TEST_FRONTEND = (Resolve-Path ../ProboxAI_Frontend).Path
node scripts/test-managed-library.mjs --browser --scale
```

## Import a reviewed batch

The importer opens legacy sources read-only. Provide a manifest containing `projectId`, `sourceRoot`, `folders`, and `files`. Folder rows must appear parent-first. Each folder has `kind`, `name`, `originalPath`, and `parent`. Use an empty parent string for the library root. Each file has `name`, `source` relative to the source root, `originalPath`, `parent`, `size` and `sha256`. Only include an `approval` with `slot` and `expectedVersion` when a reviewer has explicitly identified that file as the deliverable.

```shell
node scripts/import-project-library.mjs batch.json
# After checking the dry run, set PROBOXAI_API_BASE and PROBOXAI_IMPORT_TOKEN.
node scripts/import-project-library.mjs batch.json --apply
```

Each batch validates inputs before writing, downloads saved revisions to verify the bytes, checks requested approval pointers, and returns an old-path-to-ID map. Retry the same manifest after timeouts. A conflict needs a deliberate mapping change. Keep the legacy source read-only until folder counts, byte counts, hashes and approval links reconcile.
