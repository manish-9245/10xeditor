# 10xeditor architecture

10xeditor is a local-first, open-source AI media studio — video editing,
photo editing, colour grading and music creation in one local web interface.
The AI "brain" is the user's choice, and **no API key is ever required**:

1. **An existing coding tool** (Claude Code, Codex, Cursor, Gemini CLI)
   drives the editor through the MCP server in `packages/mcp-server`.
   The user already pays for / is signed into that tool; 10xeditor adds
   no account of its own.
2. **An optional API key** (Anthropic, OpenAI, Google, ElevenLabs, …)
   read from the environment today and the OS keychain next. Keys are
   never written into the repo, project files, or logs.
3. **A local model** (Ollama, LM Studio, llama.cpp, MLX) detected on
   localhost. Fully private, free, works offline.

## Runtime decision: plain Node, zero runtime dependencies

Bun (1.4.4) and Node (24) were both available in the build environment,
so Bun + Hono was a real option. We picked **plain Node standard library**
for the daemon and every package, for three reasons:

- **Single-command install.** There is nothing to install: no
  `node_modules` needed at runtime, no build step. `node
  apps/daemon/src/index.ts` just runs. That is the fastest credible
  first-run story for a repo people clone from a viral post.
- **Reach.** Node ≥ 22.6 is far more widely installed than Bun. The code
  also runs unchanged under Bun (`bun apps/daemon/src/index.ts`), so
  Bun users lose nothing.
- **Surface area.** The daemon is a handful of JSON endpoints. Hono is
  good, but it would be our only runtime dependency in exchange for
  routing we can write in ~50 lines. If routing/middleware needs grow,
  handlers are framework-thin and Hono can slot in behind the same
  endpoint contract.

TypeScript is **erasable-syntax only** (no enums, namespaces or parameter
properties) and imports carry explicit `.ts` extensions, so Node's native
type stripping runs the source directly. `tsc` is a dev-only typecheck
gate (`npm run typecheck`), not a build step. Tests use the built-in
`node:test` runner — no test framework dependency either.

## Layout

```
packages/core-ir/     Typed intermediate representations + op-log (no deps)
packages/providers/   Brain detection + capability routing (no deps)
packages/packs/       Pack manifest schema, validation, loader, examples
packages/mcp-server/  MCP stdio server exposing semantic editing tools
apps/daemon/          Local HTTP daemon on 127.0.0.1:4317
apps/studio/          Local web UI (separate workstream)
```

npm workspaces name the packages (`@10xeditor/core-ir`, …) for editors
and future publishing, but cross-package runtime imports are relative
paths on purpose: a fresh clone runs the daemon and tests with **no
install step at all**. Contributors run `npm install` once to get dev
tooling (TypeScript + Node types) for `npm run typecheck`.

## Core IR and the op-log (`packages/core-ir`)

Every medium has a typed IR: `TimelineIR` (tracks, clips, captions with
word timings, keyframes), `PhotoIR` (layers + node graph), `MusicIR`
(MIDI/audio/stem tracks, notes), `ColourIR` (ASC CDL slope/offset/power/
saturation, lift/gamma/gain wheels, LUT reference). A `Project` bundles
assets, the IRs, colour grades and an **append-only op-log**.

Nothing mutates a project directly. Humans, the studio UI and AI brains
all submit **ops** (`timeline.addClip`, `colour.applyToClip`,
`music.addNote`, …). `applyOps`:

- validates op shape (untrusted JSON from HTTP/MCP) and project
  invariants (unique ids, asset/grade references resolve, clip timing,
  no overlaps on video/caption tracks, MIDI ranges, CDL shape, …) with
  structured errors (`code`, `path`, message);
- is **atomic** — a batch either fully applies or the original project
  is returned untouched;
- records each op with actor, timestamp, a human-readable summary and
  its **inverse ops**, so `undoLast` is exact and the log doubles as an
  audit trail of what the AI did. This is what makes an AI-driven editor
  trustworthy: every change is inspectable and reversible.

## Providers (`packages/providers`)

`listProviders()` merges three families into one registry:

- **Coding tools** — `claude`, `codex`, `cursor`/`cursor-agent`,
  `gemini` found by scanning `PATH` (no shell spawned).
- **Local models** — Ollama (`:11434`), LM Studio (`:1234`), llama.cpp
  (`:8080`) probed on localhost with a short timeout; MLX via
  `TENX_MLX_URL` (its default port collides with llama.cpp). Endpoints
  are overridable (`TENX_OLLAMA_URL`, …). Model names are reported.
- **API keys** — presence of `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
  `GEMINI_API_KEY`/`GOOGLE_API_KEY`, `ELEVENLABS_API_KEY`,
  `STABILITY_API_KEY` is detected; **values are never read into provider
  objects, returned, or logged**. A `SecretStore` interface with an env
  implementation and an honest keychain placeholder marks where OS
  keychain storage (macOS `security`, Linux Secret Service, Windows
  DPAPI) lands next.

Unavailable providers are still listed with a setup hint, so the studio
can show "connect a brain" options instead of a dead end.

`routeCapability(providers, "director" | "vision" | "asr" | "tts" |
"music" | "image", prefs)` ranks available providers with
privacy/cost/latency badges and human-readable reasons. Default policy
is privacy-first: local models, then the user's own coding tool, then
metered APIs. `allowCloud: false` hard-filters to local only.

## Packs (`packages/packs`)

Packs are shareable JSON manifests: editing **recipes** (ordered steps),
**grades** (a `ColourIR`), **caption styles**, and music **genres**
(tempo, instruments, chord progression). Manifests are schema-validated
with the same structured issues as the IR, and a directory loader
reports per-file errors without failing the whole set. Four example
packs ship in `packages/packs/examples/`. Packs are data, not code —
installing one can never execute anything.

## Daemon (`apps/daemon`)

Plain Node `http`, bound to **127.0.0.1 only** (never `0.0.0.0`), port
4317 (`PORT` overrides). Endpoints: `GET /health`, `GET /providers`
(with `?capability=` routing), `GET/POST /projects`,
`GET /projects/:id`, `POST /projects/:id/ops` (atomic apply, returns
diff), `POST /projects/:id/undo`, `GET /packs`, `POST /jobs` +
`GET /jobs/:id`.

Security posture: CORS reflects only `localhost`/`127.0.0.1` origins,
security headers on every response, 1 MB body cap, and optional bearer
auth via `TENX_TOKEN` (required for everything except `/health` when
set). Storage is in-memory by default, or a JSON file when
`TENX_DATA_FILE` is set (atomic tmp+rename writes). **SQLite is the
planned store** once projects need querying/history; the store sits
behind a small interface so that swap touches one file.

Render/preview/qc/analyse jobs are currently an honest stub: the job
lifecycle (queued → running → done, progress) is real, the result says
no renderer is wired yet. FFmpeg-backed rendering is the next major PR.

## MCP server (`packages/mcp-server`)

A minimal stdio JSON-RPC server (newline-delimited, the MCP stdio
framing) exposing semantic tools — `apply_ops`, `preview`, `render`,
`qc`, `analyse`, `list_packs`, `list_providers`, project CRUD, `undo` —
so Claude Code / Codex / Cursor can edit a project by submitting ops,
never by touching files. Implemented tools proxy to the daemon;
`preview` returns a structured not-implemented error until the renderer
exists. Full MCP spec compliance (capability negotiation details,
notifications, resources/prompts) is a follow-up PR; the tool surface
and dispatch are tested now.

## What is stubbed, honestly

- Renderer: job lifecycle only, no FFmpeg yet.
- Store: in-memory/JSON, SQLite later.
- Keychain: interface + placeholder; env vars work today.
- MCP: minimal transport, tested dispatch; full spec later.
- Provider *calls*: detection and routing are real; actually invoking a
  brain for director/vision/asr/tts/music/image is the next layer.
