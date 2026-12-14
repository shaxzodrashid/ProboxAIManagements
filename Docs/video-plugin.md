# Video in ProboxAI project Sessions

The Video package uses the existing project Marketplace and tool policies. A turn with Video installed starts a separate, unprivileged provider container with the selected workspace and read-only pinned inputs. The MCP launcher communicates over a fresh Unix socket for that turn. Provider credentials and the ledger database credential belong to the provider container. Members can install Video independently of Image Editor, or use files produced by both tools in one Session.

## Build and stage

Apply the backend Prisma migrations as part of the normal release. The migration adds the project-scoped `video_records` table. Start from your verified combined Image Editor/Codex worker. Use a clean, pinned VideoPlugin checkout as the sole Docker build context. Use the same Docker daemon for the base image, build, and smoke test.

```sh
docker tag "$PROBOXAI_PLUGIN_IMAGE" probox-video-base:reviewed
docker build --build-arg BASE_IMAGE=probox-video-base:reviewed \
  -f deploy/video/Dockerfile -t probox-video-worker:reviewed ../VideoPlugin
PROBOXAI_VIDEO_TEST_IMAGE=probox-video-worker:reviewed node -r ts-node/register/transpile-only scripts/smoke-video-broker.ts
```

The smoke creates and removes its own local PostgreSQL container, Codex profile, workspace and broker. It uses a synthetic provider credential and verifies budget admission without spending. Use immutable source revisions and a tested image digest for deployment. The build provisions FFmpeg, Chromium, the Director runtime, and multilingual Whisper small weights for local alignment. A reviewed runtime image with the same lock file can accelerate packaging through the optional `VIDEO_RUNTIME_IMAGE` build argument.

For the app2 upgrade from v0.5.1, run `deploy/app2-release-0.6.1.sh` from the verified v0.6.1 tag with the full release commit as its only argument. The script stages the worker on the rootless daemon, checks the video broker and any enabled employee Image Editor, and verifies database reachability before migration. The broker uses the private PostgreSQL container address. Recheck the connection if the container address changes. General employee Session execution requires its own gateway configuration.

## Operator settings

Configure these through the API service’s secret manager.

| Setting                         | Purpose                                                                                                                                                                                                                                                                                      |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PROBOXAI_PLUGIN_IMAGE`         | Tested combined Linux worker image.                                                                                                                                                                                                                                                          |
| `PROBOXAI_VIDEO_DATABASE_URL`   | PostgreSQL DSN reachable from the broker container. Grant the broker role access only to the video ledger table. Use a dedicated role and the appropriate TLS settings.                                                                                                                      |
| `PROBOXAI_VIDEO_FAL_KEY`        | fal model inference, uploads and request price estimates.                                                                                                                                                                                                                                    |
| `PROBOXAI_VIDEO_GEMINI_KEY`     | Gemini speech, video understanding, transcription, and Lyria.                                                                                                                                                                                                                                |
| `PROBOXAI_VIDEO_ELEVENLABS_KEY` | Speech, dialogue, effects, music, voice registration and explicitly requested forced alignment.                                                                                                                                                                                              |
| `PROBOXAI_VIDEO_MODEL_MAX_USD`  | JSON map of reviewed per-request maximum USD amounts for provider models without a request-level upper-bound API. Use the provider account’s contract and maximum accepted request size. Include `forced_alignment` when enabling that paid fallback. Missing bounds block hosted paid runs. |
| `PROBOXAI_VIDEO_NETWORK`        | Optional Docker network for the broker’s database and provider connections.                                                                                                                                                                                                                  |

The standard Lyria rate card is dated December 12, 2026. fal uses the resolved endpoint and input to quote each take, including model-specific parameters. Estimated amounts and provider-reported actuals are separate fields. Pending or uncertain charges retain their reservations. When available to the key, fal billing events reconcile the charge by request ID. The ledger records whole microdollars and charges the UTC month in which the request was admitted.

## Manager setup and use

Open the project’s **Settings → Installation → Plugins → Marketplace → Video** and install it. In **Video → About**, set the Session cap, monthly project cap and confirmation threshold in USD. When a batch exceeds the threshold, review its operation, prompt, sources and maximum spend on the same tab and confirm the quote. Retry the original submission with its request key. Its resolved input digest and price must still match and both budgets must still have capacity. The default Video rule admits calls within the manager’s spend policy. Explicit prompt rules also require a confirmed quote for paid calls below the threshold. Project tool denials apply to batch children and rerolls as well as direct calls.

Use **Save to Project Files** to commit a Session output. The managed file limit is 1 GiB and the checkpoint limit is 4 GiB. Upload, verification, staging, and download use bounded streams. Set the ingress request-body limit above 1 GiB to allow multipart overhead and enable streaming on the upload route. Provider-specific media and duration limits still apply. A stopped broker can resume a submitted fal or background Gemini job in the originating Session using the stored provider handle. Synchronous remote calls interrupted before receiving a handle record an uncertain outcome.

## HTTP management

All routes use existing project membership and manager authorization, with the same browser CSRF protection as plugin settings.

| Method | Route relative to the project             | Result                                                                |
| ------ | ----------------------------------------- | --------------------------------------------------------------------- |
| GET    | `plugins/video/policy`                    | Current policy and pending spend confirmations.                       |
| PUT    | `plugins/video/policy`                    | Set integer microdollar `session_cap`, `monthly_cap` and `threshold`. |
| POST   | `plugins/video/quotes/{quote_id}/confirm` | Confirm a pending, unexpired quote for its exact request.             |

Production acceptance requires a project manager’s chosen limits and successful provider calls using the production accounts. Local fixture tests and provider model discovery do not establish paid-call acceptance.
