# @10xeditor/music

Deterministic music generation + pure-JS synth. No external runtime
dependencies (only the workspace `@10xeditor/core-ir` types), erasable TS.
Note velocities are MIDI velocities (0-127); legacy 0-1 fractional
velocities are normalised by the synth/MIDI paths.

```ts
import { generateMusic, scoreToVideo, renderToWav, renderStems, exportMidi } from "@10xeditor/music";

const score = generateMusic({ genre: "lofi", mood: "nostalgic", seed: "vlog-1", bars: 8 });
const wav = renderToWav(score);                 // stereo 44.1kHz WAV bytes
const stems = renderStems(score);               // per-track WAVs
const midi = exportMidi(score);                 // SMF format 1

const fitted = scoreToVideo({ durationMs: 30000, cutsMs: [7500, 15000], genre: "cinematic", seed: 3 });
// fitted.bpm / fitted.bars fit 30s exactly; fitted.hitPoints snap cuts to beats
```

Genres: `lofi | pop | cinematic | house`, each with mood progressions
(`PROGRESSIONS`), default bpm/key/swing/instruments (`GENRE_DEFAULTS`).
Same seed + options always produce the identical `MusicIR`; all pitched
notes are diatonic to the key.

Also: `importMidi`, `transposeMusic`, `changeTempo`, `reharmonise`,
`computeDuckingEnvelope` / `applyDucking` (music under speech),
`encodeWav` / `decodeWav`, theory helpers (`parseKey`, `isInKey`, `chordPitches`).

Test: `node --test test/*.test.ts`

## Theory, groove, arrangement, remixing

Genres now also include `hiphop | trap | jazz | folk`; modes include lydian,
phrygian, locrian, harmonic/melodic minor (`MODE_INFO`, `SCALE_LIBRARY`).
Opt-in generation upgrades: `generateMusic({ voiceLeading: true, groove: true,
arrangement: true })` — DP voice-led chords, per-lane swing/humanisation
(`GROOVE_PROFILES`, `humaniseNotes`), section/energy arrangement
(`buildArrangement`, `applyArrangement`). Motif melody: `generateMotif` +
`developMotif`. Harmonic mixing/remix: `camelotCode`, `keyCompatibility`,
`compatibleKeys`, `bpmCompatibility`, `mashupScore`, `ffmpegStretchPlan`,
`planRemix`, `chopPoints`, `MASTERING_PRESETS`, `sidechainSettings`.
Research and caveats: `docs/music-theory.md`.
