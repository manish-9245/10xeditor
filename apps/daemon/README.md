# @10xeditor/daemon

The local 10xeditor daemon. Plain Node standard library, zero runtime
dependencies, bound to **127.0.0.1 only**.

## Run

From the repo root (no install step needed):

```sh
node apps/daemon/src/index.ts
# or: npm run daemon
```

Environment:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `4317` | Port to listen on (127.0.0.1 only) |
| `TENX_TOKEN` | unset | If set, every endpoint except `GET /health` requires `Authorization: Bearer <token>` (or `x-tenx-token`) |
| `TENX_DATA_FILE` | unset | JSON file to persist projects in. Unset = in-memory (projects vanish on restart). SQLite is the planned store. |

Also runs under Bun: `bun apps/daemon/src/index.ts`.

## Endpoints

| Method & path | Body / query | Returns |
| --- | --- | --- |
| `GET /health` | — | `{ ok, version, uptimeMs, store }` |
| `GET /providers` | `?capability=director&allowCloud=0&refresh=1` | Detected brains (coding tools, local models, API-key presence) + optional ranked routing |
| `GET /projects` | — | Project summaries |
| `POST /projects` | `{ name?, width?, height?, fps? }` | `201 { project }` |
| `GET /projects/:id` | — | `{ project }` (full IR + op-log) |
| `POST /projects/:id/ops` | `{ ops: [...], actor? }` | `{ project, diff }` — atomic; invalid batch = `400`, project unchanged |
| `POST /projects/:id/undo` | — | `{ project, undone }` |
| `GET /packs` | — | Builtin example packs |
| `POST /jobs` | `{ kind: render\|preview\|qc\|analyse, projectId? }` | `202 { job }` |
| `GET /jobs/:id` | — | `{ job }` with status/progress |

Errors are `{ error: { code, message, opIndex? } }`.

CORS reflects only `localhost` / `127.0.0.1` origins (the studio), and
every response carries security headers. Request bodies are capped at
1 MB.

## Honest stub: jobs

The job lifecycle (queued → running → done, progress) is real, but no
renderer is wired yet — a finished job's result says so. FFmpeg-backed
render/preview/qc/analyse is the next major PR.

## Example

```sh
curl -s localhost:4317/health
ID=$(curl -s -X POST localhost:4317/projects -H 'content-type: application/json' \
  -d '{"name":"My cut"}' | node -pe 'JSON.parse(require("fs").readFileSync(0)).project.id')
curl -s -X POST localhost:4317/projects/$ID/ops -H 'content-type: application/json' -d '{
  "actor": "claude-code",
  "ops": [{ "type": "timeline.addClip", "trackId": "track_captions",
            "clip": { "id": "cap_1", "startMs": 0, "durationMs": 2000,
                      "caption": { "text": "Hello world" } } }]
}'
```
