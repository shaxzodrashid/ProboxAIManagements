# PSD layer annotations API

Image Editor exports publish a versioned companion directory alongside the
PSD. See the Image Editor plugin's `docs/PSD_LAYER_INSPECTION.md` and
`schemas/layer-inspection.schema.json` for the producer contract. ProboxAI
reads those same artifacts under the existing project Files permission.
There is no separate upload endpoint or database migration.

## Read an export

Use the same bearer authentication as other project routes. A browser using
ProboxAI's session proxy can make the same GET calls through
`/api/v1/browser/api/`.

| Method and path                                             | Query                            | Response                                                                               |
| ----------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------- |
| `GET /api/v1/projects/{id}/files/layer-inspection`          | `path` and optional `revisionId` | `ready` with `revisionId`, `fileName` and `manifest`, or `unsupported` / `unavailable` |
| `GET /api/v1/projects/{id}/files/layer-inspection/preview`  | `path` and `revisionId`          | Verified PNG                                                                           |
| `GET /api/v1/projects/{id}/files/layer-inspection/pick-map` | `path` and `revisionId`          | Row-major uint16 little-endian pixels via HTTP gzip content encoding                   |

`path` is the project-relative PSD path, with its original case. For the
current lookup, omit `revisionId`. The service checks the PSD signature and
digest before returning the current manifest. Supply the exact returned revision
for both assets or when reopening a draft. The selected file path must still
be accessible. Keep the PSD and its `.layers` directory together when copying
an export. Older exports and PSDs without a recognized bundle remain regular
project files. The current lookup accepts PSDs up to 1 GiB.

## Attach to a session request

`POST /api/v1/sessions/creations`, `POST /api/v1/sessions`,
`POST /api/v1/sessions/{id}/turns` and
`POST /api/v1/sessions/{id}/turns/{turnId}/steer` accept an optional
`layerAnnotations` field in the existing JSON body. When uploading regular
files in the same request, put this field in the multipart `input` JSON.

```json
{
  "layerAnnotations": [
    {
      "type": "psd_layer_ref",
      "projectId": "11111111-1111-4111-8111-111111111110",
      "filePath": "designs/poster.psd",
      "revisionId": "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "layerId": "lyr_11111111-1111-4111-8111-111111111111",
      "note": "Add more space between letters."
    }
  ]
}
```

Use the session's selected project and the original manifest's stable layer ID.
A note can contain up to 500 characters. The combined limit for files and
annotations is ten attachments. Creation and follow-up annotations work with
regular and planning turns. The server returns
`409 PSD_LAYER_ANNOTATION_UNAVAILABLE` for a missing layer, unknown revision,
cross-project reference or revoked access. Keep the draft so the sender can
remove or replace the attachment.

Keyed sends include the annotations in the existing input fingerprint. Accepted
creation and follow-up annotations use the existing protected session input
keys. Finish upgrading backend workers before serving annotated turns to ensure
all workers can read the extended protected input. The worker resolves the
original bundle again before execution. It forwards the authorized note and
source identity as context and keeps the user prompt projection separate.
Edits still use Image Editor's regular permissions and expected-revision checks.

An external harness that runs Image Editor directly can consume
`export_psd.outputs.layer_inspection.resources` over MCP and keep its own
drafts and session types. It can use the workspace-relative artifacts when it
shares the plugin's filesystem.
