# What we have missed: gap analysis against the top skills

Written 2026-12-14. Method: searched skills.sh with `npx skills find` (video editing, motion graphics, music production, remotion, audio, video), then read the real `SKILL.md` of the closest competitors and compared them with `kdenlive-pro` and `garageband-pro`. Install counts are what skills.sh reported that day; I could not verify them, and several are the same skill republished under different publisher names.

## What the top skills are

| Skill (publisher) | Reported installs | What it is |
|---|---|---|
| `hyperframes`, `hyperframes-audio`, `motion-graphics` (heygen-com) | 1.9M, 665K, 515K | HTML rendered to video; ~450 ready-made blocks; kinetic type, stats, logo stings, lower thirds |
| `remotion-best-practices`, `-render`, `-captions` (remotion-dev) | 1.1M, 582K, 578K | React-code video; render pipeline; caption components |
| `ai-video-generation` (several publishers), `video-edit` (gencraft-labs) | ~1M each | Cloud generative video and generative restyle (paid model APIs) |
| `video-editing` (affaan-m/ecc) | 15K to 23K | Real-footage editing pipeline: transcript, edit decision list, FFmpeg cuts, Remotion overlays, reframing, scene detection |
| `beat-sync-video-editing` (ecliptic-ai) | 1.7K | Beat-synced montage from an "EditPlan" JSON, validated before render |
| `motion-graphics` (openmontage) | 2.4K | Plan, source, design, build, render, verify loop with a resume table |
| `acestep` (openmontage) | 2.3K | AI music with vocals, covers and stem extraction for video |

## What we have that they mostly do not
Editing a real, non-destructive Kdenlive project (open it and keep editing by hand), sample-video cloning with matching cut points and loudness, EffectCraft per-shot light work with a preview step, masked effects, local voices with word-timed captions, a music studio that scores to video length, Autopilot and Directed modes, and a one-command installer with `10x doctor`.

## What we missed

Priority: **H** = clear win for reels and explainers, **M** = useful, **L** = niche or heavy.

| # | Gap | Seen in | What it would do | Our status | Pri |
|---|---|---|---|---|---|
| 1 | Save and reuse a style | `style-sampling` (installed locally) | Store a reference reel's pacing, grade, transition set and effect recipe as a named profile, then apply it to new footage | Every clone starts from the sample again | H |
| 2 | Highlights and cut-by-transcript | `video-editing` (ecc) | From a long recording: transcript, pick the strongest segments, build an edit decision list, cut | We have `transcribe`, `remove_silence` and `analyze_video` (reads cut points); no tool picks segments or cuts from a transcript | H |
| 3 | Subject-aware reframing | `video-editing` (reframe) | Keep the person in frame when going 16:9 to 9:16 | `portrait_fit` has a manual pan only; no face or person tracking | H |
| 4 | Karaoke captions | `remotion-captions`, social-style captions | Highlight the word being spoken inside the visible line | `add_captions` has `pop`, `word` and `line`; no active-word highlight inside a line | H |
| 5 | Automated render QC and repair loop | `motion-graphics` (Verify, Resume) | After render, check black frames, silent gaps, clipping, loudness, resolution, caption overlap, and report or repair | We rely on a manual `storyboard` look and `set_target_loudness` | H |
| 6 | Shot ranking | `beat-sync-video-editing` (clip analysis) | Score clips for motion, sharpness and faces so the best moments land on the beats | Claude judges from a contact sheet | M |
| 7 | Cutouts and background removal | `media-use` (cutouts) | Isolate a person or object to put text behind them or swap backgrounds | `chroma_key` only; no AI matte | M |
| 8 | HTML and Remotion bridge | `hyperframes`, `remotion-*` | Charts, stat count-ups, logo stings and UI mockups rendered as transparent clips and overlaid in Kdenlive | Not wired. HyperFrames is already installed on this Mac. Whether it renders with alpha is unverified | M |
| 9 | Voice isolation and stem separation | `acestep` (extract), `rea-video` | Clean dialogue from noisy footage; pull a song apart | `audio_fx denoise` (FFmpeg `afftdn`) only. rea-video separates stems but is not exposed as a tool | M |
| 10 | Multi-camera sync | general editor need | Line up clips shot on two devices by their audio | Not built | M |
| 11 | Shot color matching | general editor need | Match the grade of consecutive shots | Not built | L |
| 12 | AI music with vocals | `acestep` | Generate songs with lyrics | Instrumental MIDI and soundfont only. ACE-Step on this Mac is unchecked | L |
| 13 | AI upscaling | general editor need | Sharpen low-res sources | Blocked: the Real-ESRGAN binary was downloaded but not run | L |
| 14 | Translation and dubbing | general | Translate captions or dub | Parakeet is English-oriented; not checked | L |
| 15 | Generative video and restyle | `ai-video-generation`, `video-edit` | Text-to-video, restyle, outfit swap | **Deliberately not pursued**: cloud, paid, key-gated | n/a |

## Process gaps (not features)
- **Judging by ear.** Music quality is only measured. Audiobox Aesthetics could add a proxy score; not installed.
- **Unchecked effects.** Seven of the ten EffectCraft transition styles and eight of the nine masked effects have not been looked at frame by frame.
- **Resumable runs.** The top motion-graphics skill keeps a resume table so a failed run restarts from the last good step. Our chains restart from scratch.
- **Skill triggers.** Our descriptions list trigger phrases, as the top skills do. They could add more spoken variants ("sync cuts to the beat", "make a montage", "cut this podcast").

## Suggested build order
1. Karaoke captions (#4): small, visible in every reel.
2. `qc_render` (#5): FFmpeg `blackdetect`, `silencedetect`, `ebur128`; cheap and catches silent failures.
3. Style profiles (#1) and highlight cutting (#2).
4. Subject-aware reframing (#3), using the macOS Vision framework locally. Not yet tested here.
5. The HyperFrames bridge (#8), after confirming alpha output.
