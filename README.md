<p align="center">
  <img src="assets/logo.svg" alt="10xeditor logo — a rounded play triangle extending into an x, lime to violet on a dark squircle" width="96" height="96" style="max-width:100%;height:auto" />
</p>

<p align="center">
  <img src="assets/dex-hero.svg" alt="Animated Dex, a lime-and-violet aperture and play-button mascot wearing headphones and a film-strip scarf, bobbing, blinking and waving on a transparent background" width="720" height="203" style="max-width:100%;height:auto" />
</p>

<h1 align="center">10xeditor — the open-source, local-first AI media studio</h1>

<p align="center">
  <strong>Video · Photo · Colour · Music — one studio, on your machine.</strong><br />
  In local mode your footage never leaves your machine. Your agent does the
  edit. You approve every diff.
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/licence-Apache--2.0-d4ff3a?style=flat-square&amp;labelColor=08080f" alt="Licence: Apache-2.0" height="20" style="max-width:100%;height:20px" /></a>
  <img src="https://img.shields.io/badge/local--first-no%20account%2C%20no%20key-7c3aed?style=flat-square&amp;labelColor=08080f" alt="Local-first: no account, no key required" height="20" style="max-width:100%;height:20px" />
  <img src="https://img.shields.io/badge/MCP-coding--agent%20ready-22d3ee?style=flat-square&amp;labelColor=08080f" alt="MCP: coding-agent ready" height="20" style="max-width:100%;height:20px" />
  <img src="https://img.shields.io/badge/node-%E2%89%A522.18-ec4899?style=flat-square&amp;labelColor=08080f" alt="Node 22.18 or newer" height="20" style="max-width:100%;height:20px" />
  <a href="CONTRIBUTING.md"><img src="https://img.shields.io/badge/packs-welcome-f59e0b?style=flat-square&amp;labelColor=08080f" alt="Pack contributions welcome" height="20" style="max-width:100%;height:20px" /></a>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#meet-dex">Meet Dex</a> ·
  <a href="#the-four-studios">Studios</a> ·
  <a href="#choose-your-ai-brain--no-key-required">Choose your brain</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="#honest-status-shipped-vs-planned">Honest status</a> ·
  <a href="docs/README.md">Docs</a>
</p>

Drop a talking-head or podcast file, describe the result, and 10xeditor
proposes an editable first cut — cuts, captions, reframe, grade, music — as a
visible diff on a real timeline. Approve it, tweak anything by hand, export.
No account, no watermark, no in-app credit requirement, no API key required.

> **Privacy, precisely:** 10xeditor itself sends nothing anywhere. In
> builtin/local mode, media, transcripts and projects stay on your machine
> and no network calls are made. If you choose an API-key or coding-tool
> brain, that provider receives whatever you (or your agent) send it —
> prompts, transcript excerpts, frames for vision QC — under that provider's
> terms. Third-party media and components keep their own licence and notice
> terms; see [docs/licensing.md](docs/licensing.md).

<!-- DEMO: replace with a 20–30s GIF (raw → prompt → diff → export, captions
     burned in, readable muted). Every claim in the GIF must reproduce from
     the quickstart below. Do not ship launch copy before this exists. -->
> **Dex in motion:** [assets/dex-loop.mp4](assets/dex-loop.mp4) /
> [assets/dex-loop.webm](assets/dex-loop.webm) (8s loop, muted, poster:
> `assets/dex-loop-poster.webp`). GitHub only plays video inline when it is
> drag-dropped into an issue/PR/comment or uploaded via the web editor —
> a repo-relative link opens the file page instead, so drag `dex-loop.mp4`
> into the launch PR description for an inline player.
>
> **Demo GIF coming with the hero MVP** — raw talking head → prompt → diff →
> vertical export in ~30s. Until then, the honest, test-verified list of what
> works today is [below](#honest-status-shipped-vs-planned).

## Quickstart

> **Status:** foundation + hero-workflow pieces run from source today
> (engine, Director, captions, colour, photo, music, craft QC). The published
> `npx 10xeditor` package is **not on npm yet** — `bin/10xeditor.mjs` below
> is the same entry point. Requires **Node ≥ 22.18** (the scripts run
> TypeScript directly via Node's unflagged type stripping) and **ffmpeg**
> for rendering.

```bash
git clone https://github.com/manish-9245/10xeditor
cd 10xeditor
npm install                              # root workspace: daemon + packages
cd apps/studio && npm install && cd ../..  # studio deps (own lockfile; Vite)
node bin/10xeditor.mjs                   # daemon on 127.0.0.1:4317 + studio, opens browser
```

Then, **in a separate terminal** (the first command keeps the daemon and
studio running; use `--no-open` / `--no-studio` if you prefer to wire them up
yourself):

```bash
node scripts/demo-hero.mjs   # hero workflow end to end (needs ffmpeg), no key
npm test                     # full unit test suite
npm run test:integration     # integration suite
npm run typecheck            # tsc --noEmit
```

Daemon only: `npm run daemon`. Studio dev server only:
`cd apps/studio && npm run dev` (there is no root `dev` script). Everything
binds `127.0.0.1` only.

## Meet Dex

**Dex** is the face of 10xeditor: a lime-and-violet aperture/play-button
creature with headphones, a film-strip scarf, a colour-wheel cheek sticker
and a glowing playhead tail. One pose per studio, always on your side of the
diff. Brand guidelines, palette and provenance: [docs/brand.md](docs/brand.md).

| Wave | Director (Video) | Colour | Photo | Music | Celebrate |
|:---:|:---:|:---:|:---:|:---:|:---:|
| <img src="assets/dex-wave.webp" width="120" height="109" style="width:120px;height:120px;object-fit:contain;max-width:100%" alt="Dex waving hello" /> | <img src="assets/dex-director.webp" width="120" height="112" style="width:120px;height:120px;object-fit:contain;max-width:100%" alt="Dex holding a clapperboard, directing the edit" /> | <img src="assets/dex-colour.webp" width="120" height="114" style="width:120px;height:120px;object-fit:contain;max-width:100%" alt="Dex holding colour wheels" /> | <img src="assets/dex-photo.webp" width="120" height="122" style="width:120px;height:120px;object-fit:contain;max-width:100%" alt="Dex taking a photo" /> | <img src="assets/dex-music.webp" width="120" height="120" style="width:120px;height:120px;object-fit:contain;max-width:100%" alt="Dex DJing with headphones" /> | <img src="assets/dex-celebrate.webp" width="120" height="120" style="width:120px;height:120px;object-fit:contain;max-width:100%" alt="Dex celebrating an export" /> |
| Onboarding, empty states | Video studio, planning | Colour studio, grades | Photo studio, cull/batch | Music studio, remix | Export success, milestones |

<p align="center">
  <img src="assets/logo.svg" alt="10xeditor logo — a rounded play triangle extending into an x, lime to violet on a dark squircle" width="96" height="96" style="max-width:100%;height:auto" />
</p>

<p align="center">
  <img src="assets/dex-hero.svg" alt="Animated Dex bobbing, blinking and waving, with a spinning colour-wheel cheek" width="720" height="203" style="max-width:100%;height:auto" /><br />
  <img src="assets/dex-character-sheet.webp" alt="Dex character sheet: waving, directing with a clapperboard, holding colour wheels, taking a photo, DJing, and celebrating" width="720" height="900" style="max-width:100%;height:auto" />
</p>

The six poses above are **animated transparent cutouts**
(`assets/dex-animated-<pose>.svg`, embedding the alpha WebP poses
`assets/dex-<pose>.webp` + `.png` — tight-cropped, de-fringed, no backdrop,
mirrored in the studio at `apps/studio/public/dex/`). Dex moves everywhere:
idle bob/breathe, a signature move per pose, hover tips and click confetti
in the studio, all paused off-screen and stilled by `prefers-reduced-motion`.
The full-bleed character sheet and filled app icon stay as originals
(`assets/dex-character-sheet.webp`, `assets/dex-icon.webp`; transparent icon:
`assets/dex-icon-transparent.webp`). If a WebP
ever fails to load, the studio falls back to a hand-drawn inline SVG Dex —
same character, bob/blink/spin included — so Dex is never a broken image.
The banner, social card and animated Dex on this page
([`assets/dex-hero.svg`](assets/dex-hero.svg),
[`assets/dex-social.svg`](assets/dex-social.svg),
[`assets/dex-hero.svg`](assets/dex-hero.svg)) are that same SVG Dex,
self-contained on the dark `#08080f` canvas so they read correctly on both
GitHub light and dark themes.

## The four studios

One project format, one op-log, four crafts — with a human-craft QC layer
(restraint budgets, caption reading-speed limits, skin-tone checks, loudness
targets) so AI edits look done by a person, not by a template. Details:
[docs/human-craft.md](docs/human-craft.md).

| Video | Photo |
|---|---|
| Talking-head/podcast cleanup (silence, fillers, retakes) → word-level captions → 9:16 / 1:1 / 16:9 / 4:5 reframe → grade → music bed ducked under speech → export + shareable recipe. Agent output is clips, captions and keyframes on a multi-track timeline — plan → diff → approve → undo, never a baked MP4. | Pure pixel pipeline with 8 presets, cull + batch grade, PhotoIR flattening and ffmpeg file IO. Batch the boring 200 frames; hand-tune the hero shot. |

| 🎨 Colour | 🎵 Music |
|---|---|
| Grade nodes, curves, HSL qualifiers, `.cube` LUTs, grade-match from a reference picture or link (skin-safe, ~60% LUT by default), scopes and an OCIO-ready config. Matte, neutral judgement surfaces — glass chrome never sits behind the grade. | Seeded generation, score-to-video, pure-JS synth to WAV, stems, ducking, MIDI export/import and remix — built on real music theory (modes, groove, compatibility scoring) so loops don't over-resolve. See [docs/music-theory.md](docs/music-theory.md). |

Plus, across every studio:

- **Reference ingest** — paste a reference link to download video/audio
  (via a user-installed `yt-dlp`, detected, never bundled), analyse a reel's
  pacing/captions/grade/tempo and match its feel on *your* footage, or grade
  from a reference picture. Rights confirmation and provenance on everything;
  personal-reference media is blocked from export.
  [docs/ingest.md](docs/ingest.md)
- **Captions & lyrics craft** — phrase-boundary captions with reading-speed
  budgets, karaoke presets, SRT/VTT round-trip, cut-by-transcript, and
  hook-first lyric writing. [docs/captions-lyrics.md](docs/captions-lyrics.md)
- **Editable everything** — every agent action is an op on a typed,
  versioned IR with provenance; undo applies the logged inverse.
- **No lock-in** — export MP4, SRT/VTT, stems and LUTs today. Timeline
  interchange (OTIO / FCPXML / EDL) is planned, not shipped.

## Choose your AI brain — no key required

| Brain | What you need | Best for |
|---|---|---|
| **Your coding tool** | Claude Code / Codex / Cursor / Gemini CLI / OpenCode, connected over MCP (or invoked by the daemon) | Directing with the agent you already use |
| **API key (optional)** | Your own key; detection/routing today, invocation via daemon | Frontier-model judgment + vision QC (planned) |
| **Local / builtin** | Nothing — rule-based Director; local transcription adapter when installed | Privacy, zero cost, aeroplane mode |

Honest status: the **builtin rule-based brain is the only brain the Director
invokes today**. Coding tools direct 10xeditor through its MCP tools;
API-key and local-model providers are detected and routed but not yet
invoked from the Director (`invoked: false`, said out loud). See
[docs/providers.md](docs/providers.md).

## How it works

A typed, versioned **timeline IR** + **op-log** is the source of truth
(git-diffable JSON, provenance on every element). A **TypeScript daemon** on
`127.0.0.1` owns files, state, jobs and the ffmpeg engine; the **studio** is
React 19 + TypeScript + Vite with a Liquid Glass control layer over matte
judgement surfaces ([docs/design-system.md](docs/design-system.md)). External
coding agents get semantic MCP tools over the same op-log. Nothing mutates a
project directly — humans, UI and agents all submit ops, and every op can be
diffed, approved and undone.

```mermaid
flowchart LR
    you["🧑 You<br/>describe the result"]
    dex["Dex 🟢🟣<br/>your guide in the studio"]
    subgraph brains["Choose your brain — no key required"]
        builtin["Builtin / local<br/>rule-based Director"]
        coding["Your coding tool<br/>via MCP"]
        apikey["API key (optional)<br/>detected today"]
    end
    subgraph core["10xeditor core (127.0.0.1 only)"]
        director["Director<br/>plan → diff → approve → QC"]
        ir["Timeline / Photo / Colour / Music IR<br/>+ op-log (source of truth)"]
        daemon["Daemon<br/>projects · jobs · providers · packs"]
        engine["Engine<br/>ffmpeg render · variants · export QC"]
    end
    studio["Studio UI<br/>Video · Photo · Colour · Music"]
    out["Export<br/>MP4 · SRT/VTT · stems · LUTs<br/>+ shareable recipe"]

    you --> studio
    dex --- studio
    studio <--> daemon
    builtin --> director
    coding -->|MCP tools| director
    apikey -.->|invocation via daemon| director
    director -->|ops| ir
    daemon --- ir
    ir --> engine
    engine --> out
    out -.->|recipe remix| you
```

Details: [docs/architecture.md](docs/architecture.md) ·
[providers](docs/providers.md) · [packs](docs/packs.md) ·
[prompts](docs/prompts.md) · [all docs](docs/README.md)

## Why 10xeditor? (generic comparison)

No names, no cherry-picked benchmarks — just the shape of the trade-off.
Check any row against the shipped-vs-planned list below.

| | **10xeditor** | Typical cloud AI editors | Traditional desktop editors | Browser template editors |
|---|---|---|---|---|
| Where media lives | Your machine (local mode) | Uploaded to a vendor cloud | Your machine | Vendor cloud |
| Account / API key | Neither required | Account, often credits | Licence/account varies | Account required |
| AI edits | Editable diff on a real timeline | Often baked or template-bound | Manual, or plugin AI | Template slots |
| Video + photo + colour + music | One project, one op-log | Usually one medium | Separate apps | One medium |
| Extensibility | Open packs (data, never code) + MCP | Vendor roadmap | Plugins, varying openness | Vendor templates |
| Source / licence | Open source, Apache-2.0 | Closed | Mostly closed | Closed |
| Maturity today | Early: pieces work, hero MVP in progress | Polished | Very mature | Polished |

That last row matters: 10xeditor is young. If you need a flawless,
battle-tested editor today, use one — and come back for the diff-based,
local-first workflow as it lands.

## Honest status: shipped vs planned

**Works today (verified by the test suite):**

- **Engine** (`packages/engine`): ffmpeg probe/proxy/thumbnail/waveform,
  timeline render to MP4 (cuts, caption burn-in, grade/LUT, audio mix +
  music ducking), aspect variants, persistent jobs with
  progress/cancel/resume, export QC (loudness/true-peak, black/silence,
  caption safe areas), saliency reframe fallback.
- **Director** (`packages/director`): plan → diff → approve → QC with the
  builtin brain, confidence flagging, seeded-defect evals.
- **Human craft** (`packages/craft`): taste presets (Natural default),
  restraint budgets, cut scoring, J/L cuts, caption CPS limits, skin-tone
  QC, texture-retention QC, music humanisation, QC hard blocks.
- **Captions** SRT/VTT round-trip, karaoke presets, filler/silence cleanup,
  cut-by-transcript, local transcription adapter (graceful when absent).
- **Colour** nodes/curves/HSL qualifiers, `.cube` LUTs, grade-match, scopes.
  **Photo** pixel pipeline, presets, batch. **Music** generation,
  score-to-video, synth, stems, MIDI, remix.
- **Reference ingest** (`packages/ingest`): link download/analysis,
  grade-from-reference, provenance + rights gates.
- **Packs** validate/install/list/new CLI + templates and worked examples.
  **Studio** Liquid Glass UI with wired panels and Dex (SVG fallback).
  **Daemon** projects/ops/undo/providers/packs + render/jobs/probe/QC/
  variants/Director/ingest endpoints on `127.0.0.1` only.

- **Gap-closure pass (2026-12-31):** real-media studio wiring (daemon
  asset upload/Range serve, import → real preview → render by assetId,
  AgentChat via daemon Director), multi-track compositor (PiP/blend/
  adjustment layers) + 5 transitions, titles/lower-thirds (ASS burn-in),
  shape masks + chroma/luma key with QC warnings, tracking + vidstab
  stabilisation (graceful absence), 10-effect pack + speed ramps +
  keyframe editor, audio repair (denoise/dehum/declick/EQ/comp/loudnorm)
  + stems (model tools graceful, centre-channel fallback), provider +
  whisper invocation (sandboxed, fake-binary tested), photo
  select-subject/background-replace/remove-inpaint, multicam sync
  (cross-correlation) + speaker auto-cut. Panels mounted in studio;
  some are props/sample-driven until store wiring lands — see roadmap.

**Planned, not shipped yet:** the polished M1 hero MVP end to end (real
real face/object detector model, sample project), published
`npx 10xeditor`, real-media WebGPU/WebCodecs preview compositor with
golden-frame export parity, timeline interchange (OTIO/FCPXML/EDL),
pack registry/
gallery, HDR/colour-managed pipeline, desktop packaging, and the CI
workflow landing in `.github/workflows/` (paste-ready in
[docs/ci/](docs/ci/README.md) — it needs the maintainer's own account).

Needs your machine/models: local transcription binary + model for ASR,
`yt-dlp` for reference downloads, ffmpeg for rendering.

## Packs — remix everything

A pack is a shareable, declarative folder: **data, never code**, so
installing one can never execute anything. Four kinds validate today —
`recipe`, `grade`, `caption-style`, `genre` — with shipped templates and
worked examples. Author one in under an hour, validate it, open a PR:
publishing today *is* the PR (registry/gallery planned). Schema, lifecycle
and safety rules: [docs/packs.md](docs/packs.md).

## Roadmap

- **M0 Foundation** — Apache-2.0, monorepo, IR, op-log, daemon, studio shell,
  migration of prior work.
- **M1 Hero MVP** — talking-head/podcast cleanup → captions/reframe/grade/
  music diff → export + shareable recipe, flawless, with a sample project.
- **M2 Studios** — colour, photo and music graduate; packs registry/SDK.
- **M3 Launch** — one-command install, demo, public launch. No launch claim
  without a shipped, reproducible feature.

Full plan and gates: [docs/roadmap.md](docs/roadmap.md). Existing prior work
is being migrated/salvaged, not discarded — see
[docs/migration.md](docs/migration.md).

## Contributing

Packs are the fastest way in (<1 hour, no core code). Core contributions are
welcome too — start with [CONTRIBUTING.md](CONTRIBUTING.md), the
[docs index](docs/README.md) and the good-first-issues. Contributions are
inbound = outbound under Apache-2.0 with DCO sign-off (`git commit -s`).
Be kind: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## FAQ

**Do I need an API key or an account?**
No. The builtin/local path needs neither. A coding tool over MCP or your own
API key are optional upgrades (invocation ships; detection too
today).

**Does my footage leave my machine?**
Not in builtin/local mode — 10xeditor itself sends nothing anywhere. If you
pick an external brain, that provider receives what you send it, under its
terms.

**Is the AI output editable, or a baked video?**
Editable. Agent output lands as clips/captions/keyframes on a timeline via
the op-log: review the diff, approve, tweak by hand, undo.

**Can I use it commercially? Is there a watermark or credit requirement?**
Yes to commercial use; no watermark, no in-app credit requirement, no export
limits in the open-source core — subject to the licence qualification below
and third-party terms for media/components you bring.

**Why does Dex live on a dark background?**
Lime on `#08080f` is the signature pairing, and grading judgement needs a
matte neutral surround. Dex is never put on white. See
[docs/brand.md](docs/brand.md).

**What runs where?**
Daemon + packages are plain Node (≥22.18) with zero runtime dependencies;
the studio is a local Vite app. Everything binds `127.0.0.1`.

## Licence

[Apache-2.0](LICENSE) — commercial use allowed, patent grant included. No
watermark, no in-app credit requirement, no export limits, ever, in the
open-source core.

That does not waive other people's terms: when you redistribute 10xeditor
or derivative works, Apache-2.0 requires preserving the copyright and licence
notices, and the contents of any `NOTICE` file if/when one is present in the
distribution. Third-party engines, models and media keep their own licences
and attribution requirements. Anything non-permissive is an optional,
clearly-labelled, user-installed adapter or external tool — never bundled
silently. Details: [docs/licensing.md](docs/licensing.md).

---

<p align="center">
  <img src="assets/dex-celebrate.webp" alt="Dex celebrating" width="64" height="64" style="max-width:100%;height:auto" /><br />
  <sub>Built in the open. Your agent does the edit — you approve every diff.</sub>
</p>
