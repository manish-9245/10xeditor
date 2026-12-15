---
name: garageband-pro
description: Produce music with the garageband-pro MCP and GarageBand on this Mac - compose songs/loops/beats in any genre, write melodies, chords, drums and basslines, render to audio, master, analyse, open/import in GarageBand, and score background music to the exact length of a video. Use when the user wants music, a beat, a soundtrack, a jingle, a remix idea, "make a song", GarageBand, MIDI, BPM/key analysis, or music for a Kdenlive video.
---

> **Requires the `garageband-pro` MCP server** (plus Kdenlive / FluidSynth). One command sets up everything: `curl -fsSL https://10xeditor.buildwithmanish.com/install.sh | bash`. Check with `10x doctor`.

# garageband-pro workflow

MCP tools: `mcp__garageband-pro__*`. Songs live in `~/GarageBandProjects/<song>/` (song.json, .mid, renders, stems). Everything is local and free (FluidSynth + GeneralUser GS soundfont; ffmpeg for mastering).

## 0. First
`doctor` once. Compose/render/import work always. Menu/keyboard control of the GarageBand window (`gb_key`, `gb_menu`, `gb_transport`, `gb_ui*`, `gb_export`) needs macOS Accessibility permission for the app running Claude; if `accessibility_granted` is false tell the user to enable it in System Settings > Privacy & Security > Accessibility, don't loop.

## Fast paths
- **Music for a video** (most common): `score_for_video(name, duration_s=<video length>, mood=...)` -> mp3 of exactly that length with a clean ending. With the optional music judge installed it renders 3 versions (`variants=`) and keeps the best-scoring one; all scores come back. Then kdenlive-pro: `ingest(project, file)` -> `add_clip(track="A2")`, `duck_music` under speech.
- **Whole song from a brief**: `generate_song(name, genre, key, bpm?, structure=song|short|loop|edm, duration_s?)` -> `render_audio` -> listen via `analyze_audio` (+`spectrogram`) -> revise.
- **From scratch**: `new_song` -> `add_track` (+`list_instruments`) -> `add_chords` (roman numerals or names) -> `add_drums` -> `add_bassline` -> `add_melody` (try other `seed`s) -> `copy_bars` for repeats -> `mark` sections -> `humanize` -> `render_audio`.
- **Hand-written parts**: `add_notes` with pitches like 'C4' / chords as lists, bar/beat/dur/vel.
- **Reference**: `analyze_audio(reference.mp3)` gives BPM, key, loudness, brightness: reproduce with `new_song(bpm, key)`; `reverse_engineer`-style talk with the user about feel.

## Checking your work (you cannot hear; measure)
After every render: `analyze_audio` -> tempo/key must equal what you composed (trap/dnb may read at half/double time = fine), LUFS near target, true peak < -1 dB. `spectrogram` + Read the PNG: kick/bass at the bottom, hats at the top, no wall of noise. If the mix is muddy lower the pad/chords `volume` or `reverb` with `set_track`; if thin raise the bass; use `master(eq=...)` for final polish. If the music judge is installed (`10x repair --judge`), `judge_music(file)` gives production quality, complexity, enjoyment and usefulness on 1-10 (Meta's Audiobox Aesthetics). The scores are a learned proxy for taste, not taste: use them to compare versions of the same piece and to catch a clipped or muddy mix, then listen.

## GarageBand
`gb_import(song)` opens the generated MIDI in GarageBand as editable software-instrument tracks (user can swap sounds from the Library, record over it, add loops, Share > Export). `gb_open(path)` opens a .band/.mid/audio. `gb_band_info` reads a .band's tempo/key/media. `find_loops` searches Apple Loops if installed. `gb_export` bounces the open project (UI automation, best effort; `render_audio` is the reliable bounce).

## Music craft defaults
- Keys: minor for moody/lofi/trap/cinematic, major for pop/acoustic/happy. Progressions that always work: `i bVI bIII bVII`, `I V vi IV`, `i7 iv7 bVII7 bIIImaj7` (lofi), `ii7 V7 Imaj7 vi7` (jazz).
- Tempo: lofi 70-85, hip-hop 85-95, pop 100-120, house 120-128, techno 128-135, trap 130-150 (half-time feel), dnb 170-175, cinematic 60-80.
- Arrangement: sparse intro -> verse (no lead) -> full chorus/drop -> outro; add `fill_every=4` drum fills; `humanize` everything except electronic grids; keep bass+kick not both loud.
- Mix levels (CC volume): drums 100-110, bass ~100, chords 80-90, pad 55-65, lead 90. Reverb send: pad high (70), lead 40, bass low (10).
- Loudness: -14 LUFS social/YouTube, -16 podcast/background-under-voice (video music), -9 club.
- Don't claim it "sounds good": say what you measured and what you changed.

## Verified in the real GarageBand window
MIDI import was checked visually: all tracks arrive with distinct instruments (SoCal drums, fingerstyle bass, electric piano, analog pad, vibraphone), the key (A minor) is read from the file, notes show in Piano Roll and Score. **Tempo is not adopted**: GarageBand keeps the open project's tempo (78 shown for a 100 BPM file). After `gb_import`, tell the user to set the tempo display to the song's bpm, or use `render_audio`/`render_stems` (fluidsynth, exact tempo) for anything that must match a video. Menu control works through the computer-use `app_menu` tool without extra Accessibility setup; the AppleScript `gb_menu`/`gb_key` tools still need Accessibility.
