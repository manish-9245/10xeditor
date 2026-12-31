# Music theory & remixing in 10xeditor

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-music.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex DJing with headphones" /></p>

> **Purpose:** Modes, groove, harmony and remix compatibility: how the music studio composes like a human.
>
> [← Docs index](README.md) · [Project README](../README.md)


How `packages/music` composes and remixes like a human, and the research behind
it. Principle, as everywhere in 10xeditor: **restraint is the tell** — loops
that don't over-resolve, grooves that are systematic rather than random, and
compatibility scores that tell the truth instead of forcing a blend.

## Modes and scales

Seven diatonic modes ordered by brightness (each step lowers one degree):
Lydian (+3, dreamy/floating, characteristic ♯4) → major/Ionian (+2, stable) →
Mixolydian (+1, bluesy major, ♭7) → Dorian (0, hopeful minor, natural 6) →
Aeolian/minor (−1, melancholic, ♭6) → Phrygian (−2, dark/tense, ♭2) →
Locrian (−3, unstable; use as iiø7, not a tonic). Plus harmonic minor
(leading tone, dramatic), melodic minor (smooth jazz minor), major/minor
pentatonics, and a scale library (blues, Phrygian dominant, whole-tone,
half–whole diminished) for melody colour. `MODE_INFO` carries character,
characteristic note and signature vamp per mode; modal identity comes from
treating one chord as home and featuring the characteristic note, not merely
using the parent scale's notes.

## Progressions by genre

Degrees are scale degrees (0 = tonic); chords are diatonic sevenths unless a
genre wants triads. Library covers lofi (ii9–V9–Imaj9 family, royal road,
borrowed-iv nostalgia), pop (Axis I–V–vi–IV and rotations), cinematic
(i–VI–III–VII, ♭VI–♭VII–I heroic lift, Andalusian descent), house (deep
i9–iv9 vamp, piano-house Axis), hip-hop (i–VII–VI–VII loop), trap (i–VI
brooding vamp, Phrygian i–♭II menace, harmonic-minor orchestral), jazz
(ii–V–I, turnarounds, modal vamp) and folk (I–IV–V, Mixolydian drone).
Loop genres deliberately avoid decisive cadences (`cadenceClosure` ≤ ~0.55 at
the loop boundary) so the loop can repeat; endings close properly.
`chordTension` scores function (T/PD/D) for tension-curve shaping;
`BORROWED_CHORDS`, `secondaryDominant` (V/X) and `tritoneSub` provide colour
moves with placement advice.

## Voice leading

`voiceLeadProgression` enumerates candidate voicings (inversions, drop-2,
octave shifts, optional rootless for jazz/lofi) and finds the cheapest path
through the progression by dynamic programming. Transition cost rewards
common tones and contrary outer-voice motion, penalises large upper-voice
leaps, wide spacing, and parallel perfect 5ths/octaves scaled by
`strictness` (0 = house planing is idiomatic, 1 = strict chorale). Enable in
generation with `generateMusic({ voiceLeading: true })`.

## Melody: motif and contour

`generateMotif` writes a 2-bar idea in scale-degree space: chord tones on
strong beats, genre step/leap probabilities (folk 0.75 stepwise … trap bells
0.45), leap recovery by contrary step, and a contour envelope (arch with
climax ~2/3 through, ascending, descending, wave, plateau-peak).
`developMotif` develops it over a phrase — statement, varied ending,
sequence, fragmentation, inversion, extension to climax, return with
cadential ending — because one motif varied beats many unrelated melodies.

## Groove and humanisation

Swing is stored MPC-style (50 = straight, 58–62 = boom-bap/house shuffle,
66.7 = triplet) and converted with `swingDelayMs` (tempo-dependent: 62% at
90 BPM delays off-16ths ~40 ms). Jazz 8th swing is tempo-dependent
(`jazzSwingPct`: ~72% slow → ~52% fast). `GROOVE_PROFILES` gives per-lane
swing/offset/jitter for lofi (snare +13 ms laid back, hats −6 ms), hip-hop,
trap (straight, half-time, hat rolls), house (kick/bass square, hats swung),
pop, cinematic, jazz, folk, funk and a measured laid-back producer style (early snare, late
kick/bass). `humaniseNotes` applies systematic offsets first, then seeded
Gaussian jitter clamped per lane; beat-1 kicks stay anchored. Enable with
`generateMusic({ groove: true })`.

## Arrangement

`buildArrangement` returns sections in 4/8/16/32-bar blocks with energy
start/end, curve (flat/rise/riseExp/dropImpact/staircase) and layer maps:
pop (verse–pre–chorus–bridge), club (DJ intro → groove → breakdown → build →
drop → DJ outro, drums-only intro/outro for mixing), hip-hop (hook/verse
staircase), lofi loop (low-amplitude wave), trailer (acts + stop-down +
button) and radio edit. `arrangementForDuration` fits a form to a video
duration in whole bars; `applyArrangement` drops layers per section and
scales velocity with energy — contrast, not volume, makes drops feel big.
Enable with `generateMusic({ arrangement: true })`.

## Harmonic mixing and remixing

- **Camelot wheel**: `camelotCode` (C major = 8B, A minor = 8A), Open Key
  equivalent, `keyCompatibility` scoring (same 100, relative 95, ±1 fifth 90,
  +2 energy boost 70, diagonal 60, +7 semitone lift 50, distant = cut/FX/
  pitch-shift), `compatibleKeys` suggestions, `semitoneShiftToKey`.
- **BPM**: `bpmCompatibility` with half/double-time detection and practical
  tiers (≤3% transparent, ≤6% comfortable, 8–10% vocal artefacts, >16%
  re-arrange instead). Varispeed semitone maths included.
- **Mashup**: `mashupScore` combines key score, tempo stretch and pitch-shift
  penalty, with advice (shift the vocal, not the drums; align phrases to
  8-bar blocks; one source owns sub-bass).
- **Stretch/pitch plans**: `ffmpegStretchPlan` emits atempo chains (WSOLA,
  staged beyond 2×), rubberband filters (higher quality, **GPL-2.0+** —
  licence-check before distributing a build that bundles it), and
  asetrate+atempo pitch shift with the real-sample-rate warning.
- **Remix planner**: `planRemix` builds club/radio structure, stem roles,
  grid `chopPoints` with 2–5 ms click-prevention fades (snap to zero
  crossings in audio; cut drums at transients, melody at chord changes), and
  transition advice. It plans around stems — separation itself needs an
  external model. Licence caveat: HTDemucs weights are research-only/
  ambiguous despite MIT code; Mel-Band RoFormer (MIT weights) is the safer
  vocal default, download-on-demand with a licence notice. Separating a
  track grants no rights to release derivative work.
- **Sidechain/mastering**: `sidechainSettings` (transparent 2–4 dB GR vs
  pump 6–12 dB, tempo-synced release) and `MASTERING_PRESETS` (−14 LUFS /
  −1 dBTP streaming default, −10/−2 loud, −16 dynamic/podcast, −9 club).

## Caveats

Emotional labels for modes/progressions are priors, not guarantees — register,
tempo, timbre and context can overturn them. Key/tempo detection elsewhere in
the product is an estimate; show confidence and allow override. No real stem
separation, beat tracking or formant-corrected pitch shifting is bundled;
time-stretch is delegated to the user's ffmpeg (atempo, or rubberband if
their build has it and the licence fits).

## Sources

Practitioner and reference material surveyed for this package, by topic
(brand/site names genericised; the techniques, not the sources, are what
the code implements):

- Modes/scales and scale/chord references: published scales-and-modes
  manuals and music-theory reference sites.
- Progressions: sample-library and chord-tool progression libraries,
  genre progression guides (lofi, jazz changes, house, trap, film
  harmony and electronic forms).
- Voice leading: harmony/voice-leading tutorials and open music-theory
  course material. Function/cadences/borrowing/secondary dominants:
  functional-harmony guides and borrowed-chord references.
- Tension/non-chord tones: resolution, consonance/dissonance and
  non-chord-tone references.
- Motif/contour: melody and motif-development guides, melodic-contour
  references.
- Groove/swing: swing guides, drum-machine swing history, shuffle and
  hip-hop drum programming, MIDI humanisation references, human-drum
  performance studies, lofi production guides, tech-house groove
  references, trap-hat programming, published measurements of a named
  producer's laid-back swing, and swing-ratio measurements.
- Arrangement: song-structure references, DJ and electronic-dance
  structure guides, loop-to-song and intro-design references.
- Score-to-picture: hit-point/tempo-map and trailer-structure guides.
- Harmonic mixing/remix: Camelot-wheel and harmonic-mixing guides,
  mashup guides, DJ beatmatching references, electronic-dance remix
  structure guides.
- Stretch/pitch: the Rubber Band project (licence) and FFmpeg
  atempo/rubberband filter documentation with measured comparisons.
- Stems/licences: Demucs and model-licence surveys; Mel-Band RoFormer.
- Chopping: sample-chopping guides. Sidechain: sidechain technique and
  settings references. Mastering: major streaming-service loudness
  normalisation guidance and LUFS/mastering references.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
