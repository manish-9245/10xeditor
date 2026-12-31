# Roadmap

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating an export" /></p>

> **Purpose:** Milestones M0–M3, their gates, and what is explicitly not now.
>
> [← Docs index](README.md) · [Project README](../README.md)


One hero workflow first, studios second, launch claims only for shipped
features. Milestones map to the foundation issue set (01–22).

## M0 Foundation
Apache-2.0 licence switch (01) → monorepo scaffold (02) → core IR (03) →
op-log/undo/diff (04) → daemon + security (05) → studio shell/design system
(06) → migration of existing work (22).
**Gate:** clean clone builds; IR round-trips; ops apply/diff/undo; daemon
serves studio locally with security tests green.

## M1 Hero MVP
Preview compositor/WebCodecs (07), timeline + transcript + diff UX (08),
three-brain providers (09), Director plan/diff/QC (10), captions/ASR (12),
reframe/variants (13), export/QC/jobs (18), MCP server (19) — converging on
the hero workflow (11): *talking-head/podcast cleanup → captions/reframe/
grade/music diff → export + shareable recipe*, with sample project, no key,
no account.
**Gate:** install → sample → first export <10 min (timed); 30s demo GIF
reproducible from shipped build; eval scorecard published.

## M2 Studios
Colour studio (14), photo studio (15), music studio (16), packs
registry/SDK (17). Studios graduate from packs inside the hero loop; packs
are the contributor flywheel.
**Gate:** third-party pack authored in <1 hour; ≥5 external packs or simplify
the template; grade-match/stem-remix evals pass.

## M3 Launch
CI/release/one-command install (20; workflow files in dedicated PRs),
docs/README demo/launch (21): alpha → Show HN → Product Hunt (weeks later,
creator framing) → weekly recipe content engine; MCP/skills registries.
**Gate:** activation (first successful export) measured; no launch claim
without a shipped, reproducible feature.

## Gap-closure pass (2026-12-31, shipped locally)
Real-media wiring, multi-track compositor + transitions, titles,
masking/keying, tracking/stabilisation, effects/speed/keyframes, audio
repair/stems, provider/whisper invocation, photo select/remove,
multicam sync/auto-cut — implemented + tested; graceful absence where a
model/binary is required (face detector, stem model, whisper, vidstab).
Remaining wiring: store-connect new panels, daemon audio-repair routes,
token-auth preview URLs, bundled whisper download.

## Later (explicitly not now)
Tauri desktop packaging, collaboration (CRDT over op-log), generative
video/voice cloning (consent + provenance first), hosted sync/render
(open-core), paid pack marketplace, panels for other NLEs, mobile.

## Migration note (existing work)
Base: `manish-9245/10xeditor` main `c6ad862`. Open PRs #24/#26/#29–#32 and
issues #33–#40 (local fixes implemented/tested, not yet pushed; #35 blocked
on GitHub App `workflows` permission) are dispositioned in issue 22 —
keep / port / close with successor link, maintainer sign-off before closing.
Prototype recipes/skills port to packs; the existing editor backend
becomes an export backend; the existing music app an optional sidecar.
Nothing is silently abandoned. (Names and per-item disposition:
`docs/migration.md`.)

## Kill / pivot criteria
Activation <15% after demo+install fixes → narrow to one recipe as a
standalone tool. No external packs by M2 gate → packs are a feature, not a
flywheel; cut marketplace ambitions. QC can't pass talking-head reliably →
delay launch; quality is the brand.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
