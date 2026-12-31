<p align="center">
  <img src="assets/dex-icon.webp" alt="Dex, the 10xeditor mascot — a lime and violet aperture creature with headphones and a film-strip scarf" width="180" />
</p>

# 10xeditor — the open-source, local-first AI media studio

**Your footage never leaves your machine. Your agent does the edit. You approve every diff.**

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
no credits, no API key required.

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
> same entry point. Requires Node ≥22.6 and ffmpeg for rendering.

```bash
git clone https://github.com/manish-9245/10xeditor
cd 10xeditor
npm install
node bin/10xeditor.mjs        # daemon on 127.0.0.1:4317 + studio, opens browser
node scripts/demo-hero.mjs    # hero workflow end to end (needs ffmpeg), no key
npm test                      # full test suite
```

## Choose your AI brain — no key required

| Brain | What you need | Best for |
|---|---|---|
| **Your coding tool** | Claude Code / Codex / Cursor via MCP | Directing with the agent you already pay for |
| **API key (optional)** | Your own key, stored locally, cost shown upfront | Frontier-model judgment + vision QC |
| **Local models** | Nothing — whisper.cpp captions/cuts run offline | Privacy, zero cost, aeroplane mode |

The same recipes run on all three and degrade gracefully. Local mode completes
the hero workflow with no network at all.

## What it does

- **Hero workflow:** talking-head/podcast cleanup (silence, fillers, retakes) →
  word-level captions → speaker-tracked 9:16/16:9 reframe → grade → music bed
  ducked under speech → export + **shareable recipe** anyone can remix.
- **Editable everything:** agent output is clips/captions/keyframes on a
  multi-track timeline, not a baked MP4. Plan → diff → approve → undo.
- **Studios:** video, photo (cull + batch grade), colour (LUTs, grade-match,
  scopes), music (create/remix/edit, stems, score-to-video) — one project
  format, one op-log.
- **Packs:** caption styles, grades, titles, transitions, music and full recipes
  as shareable folders with licence + provenance. Author one in under an hour —
  see [CONTRIBUTING](CONTRIBUTING.md).
- **No lock-in:** export MP4/WebM/GIF, SRT/VTT, stems, LUTs — and OTIO /
  FCPXML / Premiere XML / EDL timelines for DaVinci Resolve / Premiere / Kdenlive.
- **Local-first:** media, transcripts and projects stay on your machine.
  Telemetry is opt-in only and never includes media, transcripts or prompts.

## Architecture in 30 seconds

A typed, versioned **timeline IR** + append-only **op-log** is the source of
truth (git-diffable JSON, rational time, provenance on every element). A
**TypeScript daemon** (single-command install; Tauri packaging later) owns
files, SQLite state, jobs and engine adapters (ffmpeg, libvips, OpenColorIO,
fluidsynth, whisper.cpp, Demucs, ONNX). The **studio** is React 19 + TypeScript
+ Vite with a WebGPU/canvas compositor and WebCodecs/Mediabunny preview that
must match export (golden-frame tested). The **Director** and external coding
agents share ~12–20 semantic tools over the same op-log via MCP.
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

Packs are the fastest way in (<1 hour, no core code): caption style, grade,
recipe, title, music. Core contributions welcome too — start with
[CONTRIBUTING.md](CONTRIBUTING.md) and the good-first-issues. Be kind:
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Licence

[Apache-2.0](LICENSE) — commercial use allowed, patent grant included.
No watermark, no credits, no export limits, ever, in the open-source core.
Third-party engines/models keep their own licences; anything non-permissive is
an optional, clearly-labelled, user-installed adapter — never bundled silently.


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
- **Packs** validate/install/list/new CLI + templates. **Studio** Liquid Glass UI
  with wired colour/photo/music/transcript/render panels and Dex (SVG fallback).
- **Daemon** projects/ops/undo/providers/packs + `/render /jobs /probe /qc
  /variants /director/plan|approve|qc` on 127.0.0.1 only.

Needs your machine/models: real face/speaker tracking, whisper.cpp binary+model
for ASR, provider invocation, HDR/colour-managed pipeline, Mac/Windows packaging.
CI workflow is paste-ready in [docs/ci/](docs/ci/) (workflows permission).
