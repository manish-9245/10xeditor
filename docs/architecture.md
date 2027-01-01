# 10xeditor architecture

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-director.svg" width="48" height="45" style="max-width:100%;height:auto" alt="Dex holding a clapperboard, directing the edit" /></p>

> **Purpose:** How 10xeditor is put together: IR, op-log, daemon, studio, MCP — and why no API key is ever required.
>
> [← Docs index](README.md) · [Project README](../README.md)


10xeditor is a local-first, open-source AI media studio — video editing,
photo editing, colour grading and music creation in one local web interface.
The AI "brain" is the user's choice, and **no API key is ever required**:

1. **An existing coding tool** (Claude Code, Codex, Cursor, Gemini CLI, OpenCode)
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
- **Reach.** Node ≥ 22.18 (unflagged TypeScript type stripping; earlier
  22.x needs `--experimental-strip-types`) is far more widely installed
  than Bun. The code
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
assets, the IRs, colour grades and an **op-log**.

Nothing mutates a project directly. Humans, the studio UI and AI brains
all submit **ops** (`timeline.addClip`, `colour.applyToClip`,
`music.addNote`, …). `applyOps`:

- validates op shape (untrusted JSON from HTTP/MCP) and project
  invariants (unique ids, asset/grade references resolve, clip timing,
  no overlaps on video/caption tracks, MIDI ranges, CDL shape, …).
  Error shape, precisely: `validateProject` returns structured issues
  (`code`, `path`, `message`, `severity`), but `applyOps` throws an
  `OpError` carrying only `code`, `opIndex` and a `message` with the
  issue paths flattened into it (`path: message; path: message`), and
  the daemon serialises that. Callers who need structured paths today
  must run `validateProject` themselves;
- is **atomic** — a batch either fully applies or the original project
  is returned untouched;
- records each op with actor, timestamp, a human-readable summary and
  its **inverse ops**, so `undoLast` is exact. Undo semantics, precisely:
  `undoLast` pops the most recent record off the op-log and applies its
  inverse — the log is **not append-only** and undo erases that record
  from the audit history (the undone record is returned to the caller).
  Making undo append an explicit undo event instead is a known,
  not-yet-done improvement; do not rely on the log as a complete audit
  trail across undos.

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

Real media work runs through the engine routes (`POST /render`,
`/probe`, `/qc`, `/variants`, persistent jobs with progress/cancel/resume
via `GET /jobs`). The legacy `POST /jobs` render/preview/qc/analyse kinds
are still an honest stub (real lifecycle, stub result) — they are what
the MCP `render`/`qc`/`analyse` tools queue today.

## MCP server (`packages/mcp-server`)

A minimal stdio JSON-RPC server (newline-delimited, the MCP stdio
framing) exposing exactly 12 semantic tools — `list_projects`,
`create_project`, `get_project`, `apply_ops`, `undo`, `list_packs`,
`list_providers`, `render`, `qc`, `analyse`, `preview`, `get_job` — so a
coding tool can edit a project by submitting ops, never by touching
files. That is project list/create/read plus op-based editing, **not
full CRUD: there is no project deletion** in the MCP surface (or the
daemon API) today. `apply_ops` applies immediately after atomic
validation — no dry-run or approval gate — and returns the diff.
`render`/`qc`/`analyse` queue stub jobs; `preview` returns a structured
not-implemented error. Full MCP spec compliance (capability negotiation
details, notifications, resources/prompts) is a follow-up PR; the tool
surface and dispatch are tested now.

## What is stubbed, honestly

- MCP render/qc/analyse: stub jobs (real ffmpeg rendering/QC exists via
  the daemon engine routes, not yet wired into MCP); MCP preview:
  not implemented. Legacy daemon `POST /jobs` kinds: stub.
- Store: in-memory/JSON, SQLite later.
- Keychain: interface + placeholder; env vars work today.
- MCP: minimal transport, tested dispatch; full spec later. No project
  deletion.
- Provider *calls*: detection and routing are real, and the builtin
  rule-based Director brain is invoked; actually invoking an external
  brain for director/vision/asr/tts/music/image is the next layer.
- Op-log undo pops the undone record (not append-only audit history).

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
