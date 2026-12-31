# Human craft — making AI edits look done by a skilled human

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-director.svg" width="48" height="45" style="max-width:100%;height:auto" alt="Dex holding a clapperboard, directing the edit" /></p>

> **Purpose:** What the craft package implements so AI edits look done by a skilled human.
>
> [← Docs index](README.md) · [Project README](../README.md)


`@10xeditor/craft` (`packages/craft/`) encodes the craft rules from
**[human-craft-research.md](human-craft-research.md)** (researched
2026-12-31; the source of truth for rationale and citations) as typed,
pure, zero-dependency code. This page is a
summary of what is implemented and how the Director should enforce it — it is
not a copy of the research. Thresholds the research marks **[default]** are
starting points to tune with evals on real footage, not universal laws.
Caption and loudness figures follow published Netflix/BBC/EBU/Spotify/Apple
guidance as summarised there; re-verify before contractual delivery.

## The principle: restraint is the tell

AI edits look AI because they do *too much, too uniformly*: every silence
removed, every beat cut on, saturation pushed, skin smoothed, loudness maxed.
Human craft is selective, varied and motivated. So every preset and budget in
this package is a **cap, not a target**, and every cut answers Murch's
question: what does the audience feel here?

**Murch's Rule of Six** (`scoreCut`, `validateCutPlan`) weights candidate cuts
Emotion 51% · Story 23% · Rhythm 10% · Eye-trace 7% · 2D plane 5% · 3D space
4%. Sacrifice from the bottom; never sacrifice emotion for continuity. Cuts
below 0.6 are flagged with their weakest dimension; below 0.45 ("reject") is a
hard QC block.

## Taste presets (`TASTE_PRESETS`)

| | Natural (default) | Punchy | Cinematic | Retention (opt-in) |
|---|---|---|---|---|
| Pause floor | 250 ms | 180 ms | 350 ms | 120 ms |
| Cut density | 4–12/min | 8–20/min | 3–10/min | 12–30/min |
| Min shot | 1.5 s | 1.0 s | 2.5 s | 0.7 s |
| Captions | plain, sentence case | plain + emphasis | minimal | karaoke |
| LUT default / cap | 60% / 70% | 65% / 80% | 60% / 75% | 70% / 85% |
| Saturation delta / cap | −5% / ×1.10 | +5% / ×1.20 | −10% / ×1.05 | +8% / ×1.25 |
| Music duck | −9 dB | −8 dB | −12 dB | −9 dB |
| Zoom punches | ≤4/min, ≤×1.3 | ≤6/min, ≤×1.4 | ≤1/min, ≤×1.2 | ≤8/min, ≤×1.4 |
| Pattern interrupts | ≥10 s apart | ≥6 s | ≥20 s | ≥4 s |
| Filler removal cap | 70% (keep ≥1/45 s) | 85% | 50% | 95% |

All presets: **loud** breaths attenuated −6…−10 dB, never deleted
(gentle or zero attenuation is allowed — `clampBreathGainDb` only caps
how deep a cut may go); punch-ins 110–130%
(<110% reads as a dropped frame); caption hard limit 20 CPS (target 17,
except Cinematic, whose target is 15 CPS and is enforced as such);
loudness −14 LUFS social / −16 podcast, true peak ≤ −1 dBTP. Retention raises
the ceiling with hook/punch-ins/karaoke but **CPS, skin and loudness QC stay
hard** — it cannot rescue weak content, and overuse destroys trust.

## Restraint budgets (`RESTRAINT_BUDGETS`, per format)

| Metric | Short-form | Talking-head | Podcast | Montage | Photo / Music |
|---|---|---|---|---|---|
| Cuts/min | ≤30 | ≤12 | ≤8 | ≤30 | n/a |
| Min shot | 0.7 s | 1.5 s | 2.5 s | 0.6 s | n/a |
| Residual pause floor | 120 ms | 200 ms | 250 ms | 120 ms | — |
| Zoom punches/min | ≤8 | ≤4 | ≤2 | ≤4 | n/a |
| Pattern interrupt (min interval) | ≥4 s | ≥10 s | ≥20 s | ≥4 s | n/a |
| SFX/min | ≤4 | ≤2 | ≤1 | ≤4 | n/a |
| Caption CPS | ≤20 (target 17) | ≤20 | ≤20 | ≤20 | ≤20 |

Shared rules: pre-punchline pause ≥400 ms preserved (emotional beat ≥600 ms);
shot-length CV ≥0.35 (≥0.3 short-form; uniform lengths = slideshow);
≤50% of montage cuts exactly on beat; B-roll needs a motivation tag and
"cover" (hiding a jump cut) ≤30% of inserts. Format-specific limits —
do not read these as shared: B-roll minimum hold is ≥1.2 s except montage
(≥0.8 s); J/L dialogue-cut share is ≥40% for talking-head/podcast, ≥30%
for short-form, and montage has **no J/L minimum** (0%)
(`planJlCuts`: J lead 0.3–1.5 s, default 0.5–1.0 s; same-speaker jump cuts
stay straight and get a punch-in/B-roll disguise instead); talking-head
speech 140–210 wpm (short-form 140–230).

## QC gate (`evaluateCraft`)

Pure checks over a decoupled `CraftInput` (shots, pauses, captions, colour,
photo, music, loudness…), so seeded defects are unit-testable without media.
`craftInputFromProject` / `evaluateProject` adapt a core-ir `Project`.
Returns `{ pass, hardBlocks, warnings, violations, metrics }` where metrics
include cut density, caption CPS max, silence-floor violations, skin
deviation, LUT intensity, texture retention and LUFS.

**Hard blocks** (block export or require explicit override): caption >20 CPS,
cue <0.83 s or >7 s, >42/25 chars per line, caption in platform UI safe area
(9:16 centre-Y 55–75%, clear of right rail); pause cut below half its floor
(zero-silence included); all breaths deleted; mid-word cut; audio join
with an explicitly zero crossfade (`audioCrossfadeMs ≤ 0` — note an
*omitted* `audioCrossfadeMs` is not currently checked by
`validateCutPlan`, so plans must set 5–20 ms explicitly); skin hue >12°
off the skin-tone line (HSV hue 25° /
vectorscope 123°); LUT ≥95% strength; saturation far over cap; >15% pixels
beyond 90% vectorscope radius; texture retention <0.6 (plastic skin);
halo proxy >0.3; integrated loudness >1 LU from platform target
(`LUFS_TARGETS`: social/Spotify −14, Apple Music/podcasts −16, EBU R128 −23,
ATSC −24) or true peak over ceiling; quantised robot drums in a music
project; subject out of frame >5%; captions covering face >10%; A/V sync
>40 ms; >3 black frames at joins; cut density >1.5× budget; Murch "reject".

**Warnings** (diff badges): over-budget cut/zoom/SFX density, uniform rhythm,
pause under floor, filler/breath annihilation, wpm out of band, CPS over
target, skin >6° off line, LUT/saturation/contrast/split-tone over cap
(`clampGradeRestraint` pulls a grade back into budget and reports each
adjustment), texture retention <0.7, skin hue shift >5°, squashed LRA,
flat-velocity/grid-timing MIDI, shallow ducking, buried speech.

**Music humanisation** (`humaniseNotes`) is systematic, not random jitter:
kick anchored 0…+4 ms, snare laid back +4…+12 ms, hat swing on offbeats,
chord strum spread 8–28 ms low→high, melody microtiming by phrase position
(pickups anticipate, phrase ends delay), accent/ghost velocity contrast —
amounts from the preset, deterministic per seed, with an offsets report.
`assessHumanisation` flags the flat-MIDI tell (grid timing + flat velocity).

## How the Director enforces it

1. **Plan under a preset + format.** Every recipe/Director plan names a taste
   preset (Natural unless the user opts into Retention) and carries the
   format's restraint budget; plan ops report budget usage in the diff.
2. **Score cuts, don't just place them.** Candidate cuts carry Murch scores;
   conflicts resolve by weight, and `validateCutPlan` flags weak cuts before
   they reach the timeline. Prefer refusing to cut (hold the reaction).
3. **Route by confidence × impact** (`routeDecision`, research §8):
   auto-apply only high-confidence, reversible, low-taste-risk ops (silence
   >2 s trimmed *to the floor*, loudness normalise, caption timing inside
   CPS, shot-match balance). Reordering/hook moves, B-roll insertion, grade
   look over the LUT cap, skin retouch, music generation and any
   meaning-changing cut go to **diff-approve** and never auto-apply; low
   confidence **asks**, and guessing at high impact **blocks**. Detection
   floors (`CONFIDENCE_FLOORS`): ASR word <0.85 flag don't emphasise; skin
   detection <0.8 no skin secondary; reframe tracking <0.8 centre-crop+flag.
4. **Gate export on QC.** Run `evaluateCraft` (enriching the Project adapter
   with probe data: skin samples, pauses, LUFS) before render. Hard blocks
   stop export unless the user explicitly overrides; warnings ride along as
   diff badges with before/after and the reason/motivation tag.
5. **Regress on restraint.** Every recipe change reports budget deltas; a
   change that only adds cuts/effects needs justification. Seeded-defect
   tests (`packages/craft/test/craft.test.ts`) must keep catching zero-
   silence cuts, 30 CPS captions, 100% LUT + oversaturation, off-line skin,
   over-smoothed photos, robot drums and −8 LUFS masters.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
