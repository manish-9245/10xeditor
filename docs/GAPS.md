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
| 3 | Subject-aware reframing | `video-editing` (reframe) | Keep the person in frame when going 16:9 to 9:16 | `portrait_fit` has a manual pan; `track_points` detects faces and bodies for tracked captions but does not drive the reframe crop | H |
| 4 | Karaoke captions | `remotion-captions`, social-style captions | Highlight the word being spoken inside the visible line | `add_captions` has `pop`, `word` and `line`; no active-word highlight inside a line | H |
| 5 | Automated render QC and repair loop | `motion-graphics` (Verify, Resume) | After render, check black frames, silent gaps, clipping, loudness, resolution, caption overlap, and report or repair | We rely on a manual `storyboard` look and `set_target_loudness` | H |
| 6 | Shot ranking | `beat-sync-video-editing` (clip analysis) | Score clips for motion, sharpness and faces so the best moments land on the beats | Claude judges from a contact sheet | M |
| 7 | Cutouts and background removal | `media-use` (cutouts) | Isolate a person or object to put text behind them or swap backgrounds | `chroma_key` only; no AI matte | M |
| 8 | HTML and Remotion bridge | `hyperframes`, `remotion-*` | Charts, stat count-ups, logo stings and UI mockups rendered as transparent clips and overlaid in Kdenlive | Not wired. HyperFrames is already installed on this Mac. Whether it renders with alpha is unverified | M |
| 9 | Voice isolation and stem separation | `acestep` (extract), `rea-video` | Clean dialogue from noisy footage; pull a song apart | `audio_fx denoise` (FFmpeg `afftdn`) only. rea-video separates stems but is not exposed as a tool | M |
| 10 | Multi-camera sync | general editor need | Line up clips shot on two devices by their audio | Not built | M |
| 11 | Shot color matching | general editor need | Match the grade of consecutive shots | Not built | L |
| 12 | AI music with vocals | `acestep` | Generate songs with lyrics | Instrumental MIDI and soundfont only. ACE-Step on this Mac is unchecked | L |
| 13 | AI upscaling | general editor need | Sharpen low-res sources | Built: `upscale` (Real-ESRGAN compact, optional install); speed on Apple Silicon not measured yet | L |
| 14 | Translation and dubbing | general | Translate captions or dub | Design measured in docs/dubbing-design.md: Hindi works locally (Whisper, NLLB, Kokoro); Punjabi translation and voice are not good enough yet. Parakeet is English-oriented. | L |
| 15 | Generative video and restyle | `ai-video-generation`, `video-edit` | Text-to-video, restyle, outfit swap | **Deliberately not pursued**: cloud, paid, key-gated | n/a |

## Process gaps (not features)
- **Judging by ear.** Music quality is measured; `judge_music` (optional, Audiobox Aesthetics) adds a learned proxy score. It is not taste.
- **Unchecked effects.** Seven of the ten EffectCraft transition styles and eight of the nine masked effects have not been looked at frame by frame.
- **Resumable runs.** The top motion-graphics skill keeps a resume table so a failed run restarts from the last good step. Our chains restart from scratch.
- **Skill triggers.** Our descriptions list trigger phrases, as the top skills do. They could add more spoken variants ("sync cuts to the beat", "make a montage", "cut this podcast").

## Suggested build order
1. Karaoke captions (#4): small, visible in every reel.
2. `qc_render` (#5): FFmpeg `blackdetect`, `silencedetect`, `ebur128`; cheap and catches silent failures.
3. Style profiles (#1) and highlight cutting (#2).
4. Subject-aware reframing (#3), using the macOS Vision framework locally. Not yet tested here.
5. The HyperFrames bridge (#8), after confirming alpha output.


## Status after the build round (14 Dec 2026)

Built and tested. "Tested" means run and the output checked, on real files unless a row names a synthetic test source; where it says looked-at, a frame sheet was read by eye.

| # | Gap | Now | How it was checked |
|---|-----|-----|--------------------|
| 1 | Save and reuse a style | Built: `extract_style`, `apply_style`, `list_styles` | Extracted from the Victoris reel (36 shots, 81 cuts/min, -12.7 LUFS), applied to two new clips. Look and loudness applied; the cut rhythm is returned for `beat_montage`, not applied automatically. |
| 2 | Highlights and cut-by-transcript | Built: `find_highlights`, `highlight_reel`, `cut_by_text` | Spoken test file: three segments ranked (Apple model rating mixed in), "Um, you know" removed and clips placed with the gap closed. Not tried on a long real recording. |
| 3 | Subject-aware reframing | Built: `smart_reframe` (Apple Vision) | Subject at the right of a 1920 canvas stayed centred in the vertical crop across the clip. Pan path and group fallback exist; the pan was not exercised. |
| 4 | Karaoke captions | Built: `karaoke_captions` | Frame sheet: one line at a time, the spoken word turns yellow and pops. Fixed one bug (keyframes under one frame apart). |
| 5 | Render QC loop | Built: `qc_render` | A deliberately broken video flagged the black span, frozen picture, silent gap and loudness; the finished reel passed clean. |
| 6 | Shot ranking | Built: `rank_shots` | 12 real clips ranked in 3.3 s; the group shot with 5 faces came first. Scores are an aesthetics model, not taste. |
| 7 | Cut-outs | Built: `apple_cutout` | Clean car cut-out; text-behind-subject composite rendered through the real tools. |
| 8 | HTML bridge | Built: `hf_overlay` | A 4 s HyperFrames overlay rendered to a transparent MOV in 7.6 s and placed. Needs internet (GSAP from a CDN) and Chrome. |
| 9 | Voice isolation / stems | Built: `separate_audio` (optional install) | Demucs htdemucs in its own venv (`10x repair --stems`). Pipeline tested on Linux CPU with an untrained model of the same shape (the weights host was unreachable there): durations match and vocals + instrumental null to -115 dB. Separation quality and Apple Silicon speed still need a run with the real weights. |
| 10 | Multi-cam sync | Built: `sync_offset`, `multicam` | Known offsets of -2.0 s and +3.5 s recovered exactly; unrelated audio scored 3 sigma against 34 for real matches (confidence 0). `multicam` builds on it: three generated angles at offsets 0, 1.25 and 2.6 s lined up within 40 ms, an unrelated clip rejected, V1 cut on the beat with no shot under 1.5 s, and the render shows the right angle in every shot (tests/test_multicam.py, on Linux with melt). Switching on who is talking is not built, and it has not been tried on real camera footage. |
| 11 | Colour match | Built: `match_color` | Brightness, contrast and saturation adjusted toward a reference photo. A simple three-number match, not a full grade transfer. |
| 12 | AI music with vocals | Not built | |
| 13 | AI upscaling | Built: `upscale` | Real-ESRGAN realesr-general-x4v3 (BSD-3-Clause, 4.9 MB) in its own venv. On a synthetic `testsrc2` pattern (no real footage), a 576x1024 clip made from a 1152x2048 original came out with 1.4x the edge detail of a lanczos resize at 2x, with a PSNR against the original no more than 0.5 dB below the lanczos resize's (tests/test_upscale.py, Linux CPU, 3 to 5 minutes per second of video). Not yet tried on real phone footage or timed on Apple Silicon. |
| 14 | Translation and dubbing | Not built | Design note with measurements: docs/dubbing-design.md. |
| 15 | Generative video | Not pursued | Paid and keyed. |

Also added: free on-device analysis through Apple's own frameworks (`apple_analyze`, `apple_sound`, `apple_ask`), compiled from `mcp/kdenlive-pro/apple/main.swift` by the installer.

### HyperFrames vs EffectCraft

Same 4 s transparent 1080x1920 overlay (count-up stat, kinetic title, underline wipe, lower third), built both ways:

| | HyperFrames | EffectCraft |
|---|---|---|
| Render time | about 8 s | about 1.4 s |
| Typography | real fonts, CSS gradients and glow, easy | basic; needs per-word layers and manual layout |
| Light, glow, flares, masks, effects on footage | weak | strong |
| Needs | node, Chrome, internet for GSAP | one local binary |

Use HyperFrames for text and data graphics and EffectCraft for light and effects; they combine in one timeline.
