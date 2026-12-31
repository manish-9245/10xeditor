# Launch & growth strategy (summary)

Full research: viral OSS strategy + architecture reports (2026-12-31).
This page is the operating summary; numbers are snapshots, re-check before
publishing comparisons.

## The bet
> **10xeditor — the open-source, local-first AI media studio. Your footage
> never leaves your machine. Your agent does the edit. You approve every diff.**
> Bring Claude Code/Codex/Cursor over MCP, bring an API key, or run local
> models. No key, no account, no watermark, no credits.

Named enemies: Cardboard credits ($29–$175/mo tiers), CapCut price/terms,
Descript/OpusClip per-seat + watermarks, Adobe rent, Suno/Udio rights
hostage-taking. Wedge we own: privacy/NDA work, commercial use free,
editable diff/op-log, git-portable projects, NLE export, packs you own.
We do **not** claim: frontier generative video, template-library scale,
mobile capture, real-time collaboration.

## Non-negotiables before public launch
1. Apache-2.0 merged (issue 01) — licence clarity is trust.
2. One hero workflow flawless in a 30s demo; every GIF claim reproducible
   from the install command. No breadth demo (video+photo+music+colour in
   one clip reads as vapourware).
3. Shareable project/recipe file + <1hr pack authoring.

## Channels & sequence
Alpha (10–50 creators, real footage) → **Show HN** (Tue–Thu 8–11am ET, repo/
live demo link, honest-limits first comment, reply to every technical comment
within the hour; median Show HN is 2 points — front page ≈500–2,000 stars/24h,
plan for 200–2,000 and let content/packs compound) → X/Reddit/YouTube native
before/after clips with runnable project files (value-first, disclose
authorship, respect sub rules) → MCP Registry + skills.sh + `llms.txt` →
**Product Hunt weeks later** (creator framing, warmed audience). Discord only
once users exist; GitHub Discussions + recipes gallery first.

## Demo scripts
- **30s:** messy talking head ("3 hours in Premiere") → drag in, prompt
  "tighten, caption, Reel, warm grade, music under" → diff animates (transcript
  strike-throughs, captions, 9:16 face-track) → approve → phone plays export →
  end card with real install command.
- **2min:** + podcast→shorts, grade-match before/after, recipe remixed by a
  second person, Resolve XML opened, aeroplane-mode privacy shot, licence line.

## Metrics that matter
Activation (% installs reaching first successful export; target >40% by v1),
time-to-first-export (<10 min), W4 retention of activated, recipes run/user,
packs published + remix rate, contributors/month, eval score per release.
Stars are top-of-funnel diagnostics only. Telemetry opt-in, schema published,
never media/transcripts/prompts.

## Content engine
Weekly recipe (input→output + project file), pack spotlights, before/after
grade/caption packs, build-in-public metrics, honest agent-vs-human tests.
Every post ends with a runnable artefact, not a newsletter plea. Weekly
visible releases; changelog = user outcomes first.

## Monetisation that preserves trust (later)
Hosted sync/collab/render (open-core), team/agency shared packs+review,
premium first-party packs, support, sponsorships. Never paywall export or
watermark removal; never retroactively restrict the OSS core.

## Risks
Licence traps (models/assets/ffmpeg builds) → audit + provenance. Scope
explosion → hero gate. Maintainer burnout → pack-shaped contributions,
release train, governance/succession doc. Rights (music/voice/face/fonts/
LUTs) → provenance + takedown + "style, not assets". MCP/skills supply chain
→ sandboxed packs, signed releases, minimal permissions.

## Mascot — Dex

Dex (lime `#d4ff3a` + violet aperture/play-button creature; guidelines in
[brand.md](brand.md)) is the recognisable face across README, studio UI,
favicon and social cards — one pose per studio (director/video, photo,
colour, music) plus wave for onboarding and celebrate for export wins.
Use Dex in launch assets as the guide character (demo GIF end card, Show HN
/ Product Hunt thumbnails, pack spotlights), always on dark, always next to
a runnable artefact — Dex earns attention, the reproducible demo earns
stars. Don't let mascot posts outrun shipped features: no pose implies a
capability the hero workflow doesn't have yet.
