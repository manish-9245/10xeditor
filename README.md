<p align="center">
  <img src="assets/dex-icon.webp" alt="Dex, the 10xeditor mascot — a lime and violet aperture creature with headphones and a film-strip scarf" width="180" />
</p>

# 10xeditor — the open-source, local-first AI media studio

**In local mode your footage never leaves your machine. Your agent does the edit. You approve every diff.**

10xeditor itself sends nothing anywhere. If you choose an API-key or
coding-tool brain, that provider receives whatever you (or your agent)
send it — prompts, transcript excerpts, and frames for vision QC — under
that provider's terms. The builtin/local path (rule-based Director,
local transcription when installed) makes no network calls at all.

Meet **Dex** 👋 — the lime-and-violet mascot who greets you in the studio,
directs the video edit, grades colour, shoots photo, DJs the music and
celebrates every export. One pose per studio, always on your side of the
diff. Brand guidelines: [docs/brand.md](docs/brand.md).

<p align="center">
  <img src="assets/dex-character-sheet.webp" alt="Dex character sheet: waving, directing with a clapperboard, holding colour wheels, taking a photo, DJing, and celebrating" width="640" />
</p>

Drop a talking-head or podcast file, describe the result, and 10xeditor proposes an
editable first cut — cuts, captions, reframe, grade, music — as a visible diff on a
real timeline. Approve it, tweak anything by hand, export. No account, no watermark,
no in-app credit requirement, no API key required. (Third-party media/components
keep their own licence and notice terms — see [docs/licensing.md](docs/licensing.md).)

<!-- DEMO: replace with 20–30s GIF (raw → prompt → diff → export, captions burned
     in, readable muted). Every claim in the GIF must reproduce from the install
     command below. Do not ship launch copy before this exists. -->
> 🎬 **Demo GIF coming with the hero MVP** — raw talking head → prompt → diff → vertical export in ~30s.

[![Licence: Apache-2.0](https://img.shields.io/badge/licence-Apache--2.0-blue.svg)](LICENSE)
![Local-first](https://img.shields.io/badge/local--first-no%20account%2C%20no%20key-green.svg)
![MCP](https://img.shields.io/badge/MCP-coding--agent%20ready-purple.svg)

## Install

> **Status:** foundation + hero workflow work from source today (engine,
> Director, captions, colour, photo, music, craft QC — see below). The
> published `npx 10xeditor` package is not on npm yet; the bin above is the
> same entry point. Requires Node ≥22.18 (the scripts run TypeScript
> directly, which needs Node's unflagged type stripping) and ffmpeg for rendering.

```bash
git clone https://github.com/manish-9245/10xeditor
cd 10xeditor
npm install                   # root workspace: daemon + packages
cd apps/studio && npm install && cd ../..   # studio deps (own lockfile; Vite)
node bin/10xeditor.mjs        # daemon on 127.0.0.1:4317 + studio, opens browser
node scripts/demo-hero.mjs    # hero workflow end to end (needs ffmpeg), no key
npm test                      # full test suite
npm run typecheck             # tsc --noEmit
```

Daemon only: `npm run daemon`. Studio dev server only: `cd apps/studio && npm run dev`
(there is no root `dev` script).

## Choose your AI brain — no key required

| Brain | What you need | Best for |
|---|---|---|
| **Your coding tool** | Claude Code / Codex / Cursor via MCP | Directing with the agent you already pay for |
| **API key (optional)** | Your own key; detection only today, invocation planned | Frontier-model judgment + vision QC (planned) |
| **Local models** | Nothing — builtin rule-based Director; whisper.cpp adapter when installed | Privacy, zero cost, aeroplane mode |

Honest status: the **builtin rule-based brain is the only invoked brain
today** — coding tools direct 10xeditor through its MCP tools, and API-key /
local-model providers are detected and routed but not yet invoked from the
Director (see [docs/providers.md](docs/providers.md)). The hero workflow
pieces below run from source today (see "What works today"); the polished,
flawless M1 hero MVP — real face/speaker tracking, provider invocation,
sample project — is still planned, so treat local/offline completion as
"the demo path works", not "M1 has shipped".

## What it does

- **Hero workflow (M1 target; pieces working today, see below):**
  talking-head/podcast cleanup (silence, fillers, retakes) →
  word-level captions → 9:16/16:9 reframe (saliency fallback today;
  face/speaker tracking planned) → grade → music bed
  ducked under speech → export + **shareable recipe** anyone can remix.
- **Editable everything:** agent output is clips/captions/keyframes on a
  multi-track timeline, not a baked MP4. Plan → diff → approve → undo.
- **Studios:** video, photo (cull + batch grade), colour (LUTs, grade-match,
  scopes), music (create/remix/edit, stems, score-to-video) — one project
  format, one op-log.
- **Packs:** recipes, grades, caption styles and music genres as shareable
  folders (title/transition packs are planned; the validator rejects them
  today). Author one from the shipped templates — see
  [CONTRIBUTING](CONTRIBUTING.md) and [docs/packs.md](docs/packs.md).
- **No lock-in:** export MP4, SRT/VTT, stems and LUTs today. Timeline
  interchange (OTIO / FCPXML / EDL for other editors) is planned, not shipped.
- **Local-first:** in local/builtin mode media, transcripts and projects
  stay on your machine; external brains receive only what you send them
  (see the note at the top). No telemetry is sent by default.

## Architecture in 30 seconds

A typed, versioned **timeline IR** + **op-log** is the source of
truth (git-diffable JSON, provenance on every element; undo applies the
logged inverse — see [docs/architecture.md](docs/architecture.md) for the
exact semantics). A **TypeScript daemon** (single-command install; desktop
packaging later) owns files, in-memory/JSON state (SQLite is the planned
store), jobs and the ffmpeg engine; other adapters (image, colour-managed,
synth, stem-separation, ONNX) are planned, and whisper.cpp is an optional
detected adapter. The **studio** is React 19 + TypeScript + Vite; its
preview today is a synthetic canvas demo scene — a real-media
WebGPU/WebCodecs compositor with golden-frame export parity is planned,
not shipped. External coding agents get 12 semantic MCP tools over the
same op-log (render/qc/analyse/preview are stubs there today).
Details: [docs/architecture.md](docs/architecture.md) ·
[providers](docs/providers.md) · [packs](docs/packs.md) · [prompts](docs/prompts.md)

## Roadmap

- **M0 Foundation** — Apache-2.0, monorepo, IR, op-log, daemon, studio shell,
  migration of prior PRs/issues.
- **M1 Hero MVP** — the workflow above, flawless, with sample project.
- **M2 Studios** — colour, photo, music graduate; packs registry/SDK.
- **M3 Launch** — one-command install, demo, Show HN → Product Hunt.

Full plan: [docs/roadmap.md](docs/roadmap.md). Existing work (PRs #24/#26/#29–#32,
issues #33–#40, the Kdenlive/GarageBand prototype) is being migrated/salvaged,
not discarded — see the roadmap's migration note.

## Contributing

Packs are the fastest way in (<1 hour, no core code): caption-style, grade,
recipe, genre. Core contributions welcome too — start with
[CONTRIBUTING.md](CONTRIBUTING.md) and the good-first-issues. Be kind:
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Licence

[Apache-2.0](LICENSE) — commercial use allowed, patent grant included.
No watermark, no in-app credit requirement, no export limits, ever, in the
open-source core. That does not waive other people's terms: Apache-2.0
notices must be preserved on redistribution, and third-party engines,
models and media keep their own licences/attribution requirements.
Anything non-permissive is an optional, clearly-labelled, user-installed
adapter or external tool — never bundled silently. Details:
[docs/licensing.md](docs/licensing.md).


## What works today (verified by tests)

- **Engine** (`packages/engine`): ffmpeg probe/proxy/thumbnail/waveform, timeline
  render to MP4 (cuts, caption burn-in, grade/LUT, audio mix + music ducking),
  aspect variants 9:16/1:1/16:9/4:5, persistent jobs with progress/cancel/resume,
  export QC (LUFS/true-peak, black/silence, caption safe areas), saliency reframe fallback.
- **Director** (`packages/director`): plan → diff → approve → QC with a builtin
  brain (talking-head cleanup, captions, punch-ins, grade, music, loudness target),
  confidence flagging, seeded-defect evals. Coding-tool/API/local brains are
  detected; invocation adapters are the next step (honest `invoked:false`).
- **Human craft** (`packages/craft`, [docs/human-craft.md](docs/human-craft.md)):
  taste presets (Natural default), restraint budgets, Murch cut scoring, J/L cuts,
  residual pause floors, caption CPS limits, skin-tone QC, LUT ~60% default,
  texture-retention QC, music humanisation, LUFS targets, QC hard blocks.
- **Captions** SRT/VTT round-trip, karaoke presets, filler/silence cleanup,
  cut-by-transcript, whisper.cpp adapter (graceful when absent).
- **Colour** grade nodes/curves/HSL qualifiers, .cube LUTs, grade-match, scopes,
  OCIO-ready config, ffmpeg filter export. **Photo** pure pixel pipeline, 8 presets,
  batch, PhotoIR flatten, ffmpeg file IO. **Music** seeded generation, score-to-video,
  pure-JS synth to WAV, stems, ducking, MIDI export/import, remix.
- **Reference ingest** (`packages/ingest`, [docs/ingest.md](docs/ingest.md)):
  paste a YouTube/reference link to download video/audio (yt-dlp, detected not
  bundled), clone-a-reel analysis (pacing/captions/grade/tempo matched on your
  footage), grade-from-reference-picture (image or link, skin-safe, ~60% LUT),
  link references for any studio — all behind rights confirmation + provenance,
  with personal-reference media blocked from export.
- **Packs** validate/install/list/new CLI + templates. **Studio** Liquid Glass UI
  with wired colour/photo/music/transcript/render panels and Dex (SVG fallback).
- **Daemon** projects/ops/undo/providers/packs + `/render /jobs /probe /qc
  /variants /director/plan|approve|qc /ingest/*` on 127.0.0.1 only.

Needs your machine/models: real face/speaker tracking, whisper.cpp binary+model
for ASR, provider invocation, HDR/colour-managed pipeline, Mac/Windows packaging.
CI workflow is paste-ready in [docs/ci/](docs/ci/) (workflows permission).
