---
name: kdenlive-pro
description: Edit video with Kdenlive through the kdenlive-pro MCP. Use when the user wants to edit, cut, assemble, color-grade, caption or render a video, wants a video edited "like this sample/reference video", or wants free stock footage, music, sound effects or images added. Also: karaoke captions, shorts from a long video, cut by transcript, remove background / text behind subject, reframe landscape to vertical, check a render, sync two cameras, motion graphics and light effects. Triggers - kdenlive, edit this video, make a reel/short/montage, copy this style, add music/sfx, stock footage.
---

> **Requires the `kdenlive-pro` MCP server** (plus Kdenlive / FluidSynth). One command sets up everything: `curl -fsSL https://10xeditor.buildwithmanish.com/install.sh | bash`. Check with `10x doctor`.

# kdenlive-pro workflow

Tools come from the `kdenlive-pro` MCP server (mcp__kdenlive-pro__*). Times are seconds. Projects live in `~/KdenliveProjects/<name>/`.
If the tools are missing, tell the user to run `10x doctor` (or re-run the 10xeditor installer) and restart the Claude session.

## 0. Always first
`doctor` once per session. If melt/ffmpeg show MISSING, stop and report. Note which API keys are unset (providers needing keys are skipped, not fatal).

## Start here: Autopilot or Directed (every edit)
1. `survey_media([files/folders], reference=<sample or "">)` reads the inputs and returns facts, `notes` (low-res, mixed orientation), `autopilot` defaults and `questions`. Speech is confirmed with the local transcriber, so crowd noise is not mistaken for a vlog.
2. Ask the user ONE line: **Autopilot** (you decide) or **Directed** (you ask first). If they already said "just do it" / "you decide" use Autopilot; if they gave a detailed brief, skip the questions you can answer from it. Default to Autopilot when unsure.
3. **Autopilot**: use `autopilot` as is, say the assumptions in one line ("9:16 beat-cut reel, ~15 s, light moment on the hero shot, you'll pick the song"), build, render, show the result, offer changes. Do not interrogate.
4. **Directed**: ask the `questions` with AskUserQuestion, at most 4 per call, recommended option first, skipping any the brief already answers. Add the one question the analysis raised (see notes). Then build strictly from the answers.
5. Never ask what the survey already knows (orientation, length of footage, whether there is speech).

### Answers to edit
- **goal** beat-cut reel: section F. talking-head: `remove_silence`, `transcribe`, `add_captions`, `duck_music`, light grade, no hit-cuts. recap: `voiceover` + `add_captions` over the footage. explainer: voice + animation skills.
- **format** 9:16 / 16:9 / 1:1: `new_project` size, then `portrait_fit` for every clip (`fit` for groups of people, `cover` for single subjects).
- **length**: choose the shot count from it: beats * cut density. Fewer, longer shots for cinematic, 1 to 2 beats for punchy.
- **music** own song: find the full track (section F), `detect_beats`. pick for me: `search_media` (YouTube/free), then same. compose: `generate_song`/`score_for_video`. none: no beat grid, cut on action; room tone only.
- **text** none: no `add_text`, `add_title`, `kinetic_title`, captions. captions: `transcribe` + `add_captions`. titles: `add_title` (once or twice, never wallpaper).
- **look** cinematic + lights: `grade` contrast 1.06 / saturation 0.92 and EffectCraft hero moments (section G). clean: no grade beyond loudness. punchy: more `cut_fx` moves, `effect` glitch/rgb_split on drops.
- **clone** (reference given): rhythm + grade + loudness = `recreate_edit`; rhythm only = `detect_beats`/cut times only; inspiration = use it for mood, ignore its cuts.
- Always: show every person at least once when groups appear in the footage, say so if a clip was unusable, mention soft upscaling when `notes` flagged it.

## A. "Edit my footage like this sample video"  (main path)
1. `analyze_video(sample)` - read it back to the user in one line: length, shots, cuts/min, brightness/saturation, loudness, fades.
2. `recreate_edit(project, sample, footage=[...], music=optional)` - clones frame size/fps, cut rhythm (every sample shot -> same-length shot), grade, fades, loudness target.
3. Add what the sample has that analysis can't see: titles (`add_text`), whoosh/hit on cuts (`sfx_on_cuts(project, sfx=<asset id or file path>)`), music (find with `search_media`).
   Look at 2-3 frames of the **sample** (`extract_frame`, then Read the PNG) to judge text, color look, framing; mirror what you see with `add_text`, `grade`, `add_filter`.
3b. If the sample has light/motion-graphic moments, recreate them with EffectCraft (section G) after studying the sample frame; do not substitute a generic preset.
4. `render` -> `analyze_video(render)` and compare with the sample numbers (shot count, cuts/min, LUFS must be close). Look at frames of the render. Fix, re-render.
5. `export_kdenlive(open_app=true)` so the user can fine-tune in the Kdenlive GUI. Give the .mp4 and .kdenlive paths.
Tune: if cut count is off, rerun with `scene_threshold` 0.2 (softer cuts) or 0.4 (fewer). Footage shorter than the sample is reused (looped), say so.

## B. Build from scratch
`new_project` (vertical = 1080x1920) -> `ingest` -> `add_clip` (V1 append; audio is linked automatically) -> `split_clip` / `remove_clip` (ripple) -> `grade`, `fade`, `add_text`, `add_filter(service=...)` (service names are validated against melt) -> `set_target_loudness(-14)` for social -> `render`.
Tracks: V1,V2.. video; A1,A2.. audio (A1 = clip audio, A2 = music, A3 = sfx). A clip can't overlap another on the same track.

## C. Media: stock, music, sfx, memes, YouTube
`search_media(query, kind=video|music|sfx|image|meme)` -> show the user title + license -> `download_media(project, result)` (also ingests it) -> `add_clip`. Overlay memes/GIFs on V2 with `add_clip(track="V2", start_s, dur_s)`; they fit the frame.
- The user makes **personal, non-monetized videos for friends and family**: do NOT pass `commercial_ok`, do not lecture about meme/GIF licenses. Still keep `credits.json`; mention only if they say they will upload publicly (copyrighted music/memes can get muted or flagged).
- Sources by kind (first = tried first; if one fails it appears under `skipped` in the result):
  - video: youtube, nasa, wikimedia, internetarchive
  - music: youtube, ccmixter, openverse, internetarchive, wikimedia (or compose it with garageband-pro)
  - sfx: soundza (20 CC0 samples downloadable keyless), openverse, wikimedia
  - meme: imgflip (blank templates -> add the joke with `add_text`), klipy (GIF/meme/clip mp4; needs its saved key), memeapi (Reddit, query = ONE subreddit name, no spaces)
  - image: nasa, openverse, wikimedia
  - Only klipy and youtube use keys, both already saved. Other keyed services were removed on purpose; don't suggest or re-add them unless the user supplies a key.
- YouTube: search works with or without the API key (falls back to yt-dlp search); download uses yt-dlp (mp4 <=1080p for video, mp3 for music/sfx). Long mixes are huge: pass the chosen `in_s`/`dur_s` to `add_clip` to use only a slice. Prefer an exact short result over a 2-hour mix.
- Keys live in `~/.kdenlive-pro/keys.env` (persistent). Never ask for keys in chat; if one is missing tell the user to run `10x key NAME=value` in a terminal and restart the session.
- Don't use copyrighted music from the user's samples without telling them it may trigger claims on upload.

### Google Drive (public links only)
`drive_download(project, url)` pulls a file or whole folder from a PUBLIC `drive.google.com` link ("Anyone with the link") into the project and adds every video/audio/image to the media bin; then edit as usual (`recreate_edit`, `add_clip`, ...). There is no sign-in: if it fails, tell the user to set sharing to "Anyone with the link: Viewer" or download the files themselves. Drive's own daily quota can also block very popular files. Never ask for credentials.

## D. Effects and animations
Read `~/.claude/skills/kdenlive-pro/effects.md` for verified MLT effects (glitch, RGB split, shake, vignette, chroma key, speed, transitions...) and how to use them.
Animated B-roll/inserts: the animation skills (/graph, /ps2, /sims, /roblox, /vox, /kurzgesagt, /minecraft, /low-poly, /map-route, /breakdown, /dan-koe, /minimalistic-graphics; voiced explainers: /stick-figure, /zach-3d-films) each output a silent 1080x1920 mp4. `ingest` it, then `add_clip` it as a V1 shot or V2 overlay and add music/voice/sfx in this editor.

## Rules
- Never overwrite the user's source files; outputs stay in the project folder.
- Verify before claiming done: render, probe, and look at frames.
- Raw MLT filters via `add_filter` need a valid service name (`melt -query filters` from `/Applications/kdenlive.app/Contents/MacOS`); a typo renders silently as a no-op.

## E. Power tools (all tested)
- **Draft first**: `render(project, draft=True)` = 3-4 s half-size preview; `storyboard(video)` -> contact sheet PNG, Read it. Final render without draft. `undo(project, steps)` reverts edits.
- **Framing**: `fill_frame` (crop-to-fill, do it BEFORE animate/transform/overlay), `transform` (x/y/w/h/opacity), `overlay(asset, start_s, dur_s, position, size_pct)` for PiP / meme stickers.
- **Motion**: `animate(clip, kind=zoom_in|zoom_out|pan_*|punch|shake|drift)`, `set_speed` (also negative = reverse), `freeze_frame`, `transition(clip, dissolve|slide_*|zoom, dur_s)`, `effect(clip, preset)` (glitch, vhs, shake, glow... see effects.md).
- **Editing**: `split_clip`, `trim_clip`, `move_clip` (refuses overlaps), `duplicate_clip`, `remove_clip`, `remove_silence` (talking-head tightening), `set_volume`, `audio_fx(voice_clean|telephone|bass_boost|echo|deep_voice|chipmunk)`, `apply_lut`, `chroma_key`.
- **Audio/beat**: `detect_beats` (BPM may read half/double time, e.g. 150 -> 75: judge by feel), `beat_montage(footage, music, beats_per_cut)`, `sfx_at`, `sfx_on_cuts`, `duck_music` under speech.
- **Voice + captions**: `voiceover(text, voice, captions=True, caption_style=pop|word|line)` (Kokoro, local; Parakeet word timings drive the captions), `transcribe(path)` for existing speech, `add_captions`, `caption_timeline`.
- **Reverse-engineering**: `analyze_video` (cuts/grade/loudness), `recreate_edit`, and `reverse_engineer(path)` (rea-video: shot-by-shot breakdown + VIDEO.md) for deep sample cloning.
- **Music**: don't search for it, compose it: garageband-pro `score_for_video(duration_s=<video length>, mood=...)` then `ingest` + `add_clip` on A2 + `duck_music`.
- Known limits: melt's consumer width/height options hang (use draft=True); titles are dynamictext, not the Titler; open the exported .kdenlive in the app once to eyeball it.
- **Motion graphics from other tools**: render them as a transparent .mov (ffmpeg `-c:v qtrle`, rgba/argb) or .webm, `ingest`, `add_clip` on V2+ - alpha composites correctly over footage (verified). `chroma_key` uses frei0r.bluescreen0r (verified; melt's `chroma`/colorkey stay opaque in project renders).
- Effect presets glitch/rgb_split needed explicit params (defaults are no-ops); all 17 video presets and 6 audio presets were measured to change the output.

## F. Reels: hit-cuts, lights, motion graphics (all tested)
Recipe for "make a reel from these clips/photos, to this song":
1. `analyze_video` the reference, get the song (full track beats the 12 s snippet: find it, locate the snippet inside it by envelope cross-correlation, cut the window you need), `detect_beats`, and snap cut times to real onsets.
2. `portrait_fit(path, dur_s, in_s, mode="fit"|"cover", focus_x, pan_to)` turns any clip/photo into a 1080x1920 clip: `fit` keeps the whole frame over a blurred copy (use for groups of people), `cover` fills and can pan across a group (`focus_x` -> `pan_to`). `ingest`, `add_clip` on V1 (append so cuts touch exactly), `animate(zoom_in)`.
3. Cuts: hard cuts on the beat by default. `cut_fx(a, b, kind, dur_s)` (whip, punch, flash, ...) only where the story turns (reveal, drop, finale), 8 to 12 per reel, not on every cut. 1-beat shots dur_s=0.2, longer 0.3.
4. Lights and motion graphics: use EffectCraft (section G), never the old `lens_flare`/`light_trace`. For each hero moment: gridded frame of the exact shot, `ec_preview` until it looks hand-made, then `ec_script`/`ec_light_signature`. Typical moments: badge flare, the drop (flash + shockwave), one signature light on the hero shot. Sparse and restrained.
5. `kinetic_title` (stacked pop-in lines), `progress_bar`, only when the user wants text/graphics; "no text" means none.
6. Draft render, storyboard sheet, fix, final render. Quality tip: sources are often 576x1024, so `portrait_fit` upscales and sharpens lightly. For a visibly sharper result on the clips you actually use, `upscale(project, asset, 2, start_s=..., dur_s=...)` (AI, local, max 30 s per call, optional install `10x repair --upscale`, Apple Silicon) adds a 2x asset; `add_clip` it with `in_s=0`. It sharpens edges and text; it cannot invent detail the camera never caught.
- Opacity inside the affine filter does not fade; fade overlays with a `brightness` alpha filter (the light/flash tools do this).

## G. Motion graphics and light work with EffectCraft (bespoke, never generic)

EffectCraft is an After-Effects-style compositor (shape layers, Trim Paths, keyframes, 300+ effects, ExtendScript/JSX). Tools: `ec_preview` (design loop), `ec_script` (any JSX), and starting points `ec_light_signature`, `ec_flare`, `ec_shockwave`, `ec_sweep`, `ec_leak`. Renders come back as transparent ProRes 4444 and sit on a free track.

**The standard: it must look like a senior motion designer made it for THIS shot.** Presets are scaffolding, not the deliverable. Never ship a stock effect dropped on a shot unchanged.

Process for every hero moment:
1. **Study the real frame.** `portrait_fit` the shot exactly as it will appear in the edit, `extract_frame`, then overlay a grid (`ffmpeg ... drawgrid=w=108:h=60`) and READ coordinates off it as % of the frame. The effect must sit exactly on the actual feature (light bar, badge, headlight, wheel hub), not on guessed numbers.
2. **Design in JSX, per shot.** Choose what the subject suggests: a bar that ignites from the badge outward, rails that follow, rings where it lands. Build it with `ecLine`, `ecBloom`, `ecFlare`, `ecStreak`, `ecDisc` or raw AE calls.
3. **Preview before placing.** `ec_preview(project, jsx, dur, [times], plate=frame.png)` returns a contact sheet. `Read` it. Fix and repeat until it is right. Only then `ec_script` the same JSX (without the plate) to put it on the timeline.
4. **Restraint is the quality signal.** Layer a wide soft halo, a mid colour stroke and a thin white-hot core, all with ADD blend; ease motion (dense keys, not linear); flicker LEDs on ignition; leave a soft afterglow. Never blow out faces: keep bloom sizes and peaks modest, dim the footage under the effect (`dim` 0.2 to 0.3), and keep rings and streaks small. If a frame looks "loud", it is wrong.
5. **Edit with intent.** Hard cuts on the beat are the default. Use a whip, punch or flash only where the story turns (cover pulled off, the drop, the final hero). One signature light moment per hero shot. No random effect cycle, no leaks and flashes as wallpaper.

JSX facts (all verified): shape layers are positioned from the comp centre, so set `Position` to `[0,0]` and use absolute pixel vertices. Match names that work: `ADBE Glo2` (props `-0002` threshold, `-0003` radius, `-0004` intensity), `ADBE Gaussian Blur 2`, `ADBE Lens Flare` (center `-0001`, brightness `-0002`), `CC Light Rays`, `ADBE Fractal Noise`, `ADBE Radial Blur`, `ADBE Echo`, `ADBE Turbulent Displace`, `ADBE Tint`, `ADBE Fill`. Not available: `ADBE Directional Blur`, `ADBE Optical Flares`. Use `layer.blendingMode = BlendingMode.ADD` for light. Pre-defined in your script: `P.W/H/fps/dur`, `ecC(hex)`, `ecPx([x%,y%])`, `ecPlate(comp)` (call right after `addComp` when previewing), `ecSave()` (call last). The comp must be named `G` unless you pass `comp=`.

Also available directly: the `effectcraft` MCP server (upstream engine, 700+ commands, confined to Downloads/Movies/Pictures/KdenliveProjects) for hand-built compositions; or run `~/.10xeditor/effectcraft/effectcraft-cli script file.jsx` yourself.

### H. Pro motion (EffectCraft) — transitions, titles, expressions
- **`ec_transition(project, at_s, style, dur_s=0.4, intensity=1)` / `ec_transitions(project, cuts=[...])`**: runs the picture around a CUT through After-Effects-style motion that peaks exactly on the cut (so the cut is hidden at full blur, all real footage, no frozen frames). 24 styles, each with a one-line description, a use-when note and a preview under "Title and transition styles" below. Styles that move the picture off its frame (whips, spin, shake, roll, twirl, swing, flip_3d, pull_back) fill the edges with a blurred copy, never black; `tv_off` goes to black on purpose. Use `ec_transitions` for many cuts (renders the timeline once). Hard cuts by default; transitions only on story turns, a different style each time, durations 0.3-0.5 s.
- **Titler**: `add_text(..., titler=True)` makes a real Kdenlive Titler clip (double-click it in the Kdenlive window to edit); auto-fits its box. Default `titler=False` keeps the fast filter text.
- **Write your own with `ec_script`**: EffectCraft supports text layers + animators, JS expressions (`wiggle`, `loopOut`, `valueAtTime`), cameras + 3D layers, null-object parenting, track mattes (`trackMatteType`), motion-blur switch, time remap, adjustment layers, pre-compose, and importing mp4 footage. Verified in the CLI. Pro habits: animate with eased dense keys, parent everything to one null controller, add motion blur to anything fast, glow ADD-blended light, grain + slight blur last so graphics sit in the plate.

### I. Editor use-case playbook (all of these are tested)
| Job | Do this |
|---|---|
| Phone clips (rotated, VFR, 4K, 24/30/60 fps mixed) | `ingest` + `add_clip` as normal; rotation is honored and reported as the display size; mixed fps keep their duration |
| Photos incl. iPhone HEIC | `ingest` the file; `add_clip` with dur_s; `animate` zoom_in for Ken Burns |
| Cut / split / delete / duplicate / undo | `split_clip`, `remove_clip(ripple)`, `duplicate_clip`, `undo`. A split gives each half its own link group |
| Speed ramp / slow-mo / reverse | `split_clip` into segments, then `set_speed` per segment (ripple); negative speed = reverse |
| J-cut / L-cut | `move_clip(audio_clip, start_s, unlink=True)` moves only that clip and cuts its link |
| Picture in picture, logo watermark, split screen | `overlay` (picks a free track itself, opacity, position, scale) or `transform` |
| Part of the picture only (color_pop, spotlight, blur_bg, glow, tint, exposure, glitch, pixelate, zoom) | `ec_region_fx` with a feathered mask; give to_x/to_y to make it follow a subject. All 9 looked at on a Mac (docs/fx/region-effects.jpg) |
| Subtitles | have an .srt: `import_subtitles`. Need one: `export_srt(media)` then `import_subtitles`. Word-pop captions: `caption_timeline` |
| Titles | `add_title` (24 styles, see "Title and transition styles"), `kinetic_title`, `add_text(titler=True)` for editable Titler clips; quotes, &, <, emoji and newlines are safe |
| Audio clean-up | `audio_fx`: voice_clean, denoise, eq_voice, compress, normalize, radio, telephone, bass_boost, echo, deep_voice, chipmunk; then `duck_music`, `set_target_loudness` |
| Deliver | `export_media`: youtube_1080, youtube_4k, reels_9x16, square_1x1, whatsapp_small (small file), gif, prores (master), mp3, wav, thumbnail |
| Finish in another editor | `export_timeline(format="fcpxml")` for Final Cut Pro / DaVinci Resolve, `"edl"` (CMX3600 cuts, one file per track), `"otio"` (OpenTimelineIO, keeps every effect as metadata) or `"all"`. Files land in `<project>/exports`; read `dropped` in the reply (with `format="all"` it is keyed by format) and `missing_media` (source files that have moved), and tell the user what did not carry over (EDL: titles, fades, effects; FCPXML: reverse speed, title backgrounds and outlines, non-standard effects) |
Guards you can rely on: a failed edit leaves the project unchanged; rendering with a moved/deleted source file stops with "missing source file(s)" instead of rendering black; odd file names (spaces, quotes, accents, &) work. A 40-clip 80 s timeline draft-renders in about 30 s.
**Not covered:** Google Images search (Google serves nothing to scripts now; use Openverse/Wikimedia/NASA or a keyed source the user supplies).

### J. Free on-device analysis, smarter edits (all tested)
**Rule: when you only need facts, ask the Mac, not yourself.** Apple's own models run locally for free, so use them before looking at frames or burning tokens. Look at images yourself only for visual QA at the end.
- **`apple_analyze(path, samples)`**: faces, people, the main subject (box + `subject_x`), an aesthetics score 0..1 and labels, for a photo or sampled video frames. **`rank_shots(paths)`**: best-first list for choosing hero shots and the opening shot. **`apple_sound(path)`**: when there is speech / music / laughter / applause. **`apple_ask(prompt)`**: Apple's small on-device model, good for rating or labelling a line, weak at creative direction.
- **`smart_reframe(path, in_s, dur_s)`**: landscape to 9:16 that follows the person (falls back to blurred-fit for groups and wide shots). Use it instead of `portrait_fit` whenever the source is wider than tall.
- **`track_points(project, asset, kind='hand'|'body'|'face')`**: per-frame points from Apple Vision with a coverage figure; **`tracked_caption(project, clip, text, follow='face', side='right')`** keeps a caption beside a moving head or hand with position keyframes (editable in Kdenlive). Check `coverage`: `track_points` gives null points where nothing was found, and `tracked_caption` holds the last known point through those gaps. Assumes the clip fills the frame with no transform of its own.
- **`apple_cutout(project, path, at_s)`**: background removed from a photo or a video frame, as a transparent PNG asset. **Text behind the subject:** background photo/frame on V1, `add_text` on V2, the cut-out on V3 at the same size and position (`fill_frame`), so the subject hides part of the text.
- **`karaoke_captions(project, words, offset_s)`**: the spoken word lights up and pops inside a short line (words from `transcribe`). Use for talking videos and reels with speech. `add_captions` stays the simple option.
- **QC loop (always, before delivering):** `render` -> `qc_render(file, target_lufs, expect_w, expect_h)` -> fix each issue it names (it gives the fix) -> render again, until `ok`. Catches black or frozen spans, silent gaps, clipping, loudness off target, audio/picture length mismatch, wrong size.
- **Styles:** `extract_style(reference, name)` once; any time later `apply_style(project, name)` matches the look and loudness, and returns `cut_every_s` / `shot_pattern_s` to feed `beat_montage` so the rhythm matches too. `list_styles()` shows what is saved.
- **Long talking video to shorts:** `find_highlights(path, count)` (local transcript + voice energy + Apple rating), `highlight_reel(project, path)` lays them on the timeline. **Edit by transcript:** `cut_by_text(project, path, ["um", "you know", "sentence to drop"])`.
- **Two cameras / recorder:** `sync_offset(ref, other)` gives where `other` goes on the timeline (`start_s=offset_s`); trust it only when `confidence` >= 0.5. **`match_color(project, clip, reference)`** makes shots from different cameras match.
- **Multi-camera edit of one event:** `ingest` every angle (each needs its own sound), then `multicam(project, [ref, cam2, cam3], switch="beats")`. It syncs each angle to the first by audio, drops and names any angle below 0.5 confidence, cuts V1 on the beat (rotating angles, no shot under `min_shot_s`=1.5) and puts the first angle's sound on an audio track. Each angle also sits on its own hidden track above V1, trimmed to the same shared window, so you can re-cut by hand. Cut angles in the reply index your `assets` list. `switch="manual", cuts=[{"at_s":0,"angle":0},{"at_s":4.2,"angle":2}]` cuts where you say; too-close cuts come back in `dropped_cuts`. Switching on who is talking is not built yet.
- **HyperFrames vs EffectCraft (measured on the same 4 s overlay, 1080x1920, transparent):** EffectCraft renders in about 1.4 s, HyperFrames about 8 s. Pick by job. **HyperFrames (`hf_overlay`)**: typography with real fonts and gradients, stat count-ups, UI cards, charts, maps, lower thirds: anything a web page does well (needs internet for GSAP and Chrome). **EffectCraft (`ec_*`)**: light, glow, flares, shockwaves, masks and effects ON footage, and fast iteration with `ec_preview`. They combine: HyperFrames for the typography layer, EffectCraft for the light layer.
- **Stems:** `separate_audio(project, asset, ["vocals", "instrumental"])` splits a song or a clip's sound locally (Demucs) and adds each stem as a new audio asset; `["vocals", "drums", "bass", "other"]` for more. Example: to keep a song's music without its singer, `r = separate_audio(p, "a3", ["instrumental"])`, then `add_clip(p, r["stems"]["instrumental"]["asset"], "A2", start_s=..., dur_s=...)` and mute the original linked audio clip with `set_volume(p, clip, 0)`. To keep only speech, use `["vocals"]` the same way. Optional install: `10x repair --stems` (Apple Silicon Macs, large download); max 10 min per call.
- **Not built (say so, do not fake):** a graphic that sticks to a moving face is not built; `tracked_caption` follows a caption beside a face or hand, but not an image or EffectCraft graphic. Generative video is not built.


### K. Check, search, version, remember (all tested)
- **After every batch of edits run `verify_timeline(project)`** (missing files, clips past their source, overlaps, V1 gaps, off-frame text, phone-UI zone, slivers, repeated moments). Fix every `high`, then render, then `qc_render` and `review_edit`. Never say "done" before this loop is clean.
- **Version control**: `vc_commit` before any risky change and after each finished stage; `vc_branch` to try a different cut, grade or music; `vc_diff a b` says in words what changed; `vc_merge` brings a branch back (three-way, per clip and per field; conflicts are listed and resolved with `prefer`; overlaps are reported, not hidden). `vc_checkout` refuses to overwrite uncommitted work.
- **Find footage by describing it**: `index_media(folders)` once (free, on-device), then `search_footage("people laughing")`. It matches what Apple Vision sees, on-screen text, sound classes and spoken words. It is keyword search: say "automobile" or "car", not "the shot with the vibe".
- **Layouts**: `layout(project, [assets], "grid_2x2" | "side_by_side" | "hero_left" | "pip_bottom_right" ...)`. Cells are pre-cropped so nobody is stretched.
- **Music**: `music_map(project)` gives segments with lead (voice|music|none) and energy; give it to garageband-pro `score_for_video`. Where a voice leads, keep the music low.
- **Song lyrics**: `youtube_lyrics(link)` gets timed captions (uploaded ones first, auto-generated flagged: proofread before showing). `add_lyrics(project, link, song_in_s=<where the song clip starts>, font=...)` puts one line at a time on screen in one fixed position. Non-Latin script needs a font that has it (Punjabi "Gurmukhi MN", Hindi "Devanagari Sangam MN").
- **Brand**: `brand_from_url(url)` reads palette, fonts, logo and tagline from a public site; fix what it could not find with `set_brand`. Use scope `brand:<name>` with `remember`, and check `recall([...])` at the start of an edit: brand beats personal taste.
- **Teach it**: when the user says "whenever I do X, do Y", call `teach_skill`; when they type `/name` or name a taught skill, call `get_skill` first and follow it.
- **Memory**: `log_choice` after an accepted choice (transition, caption style, grade, music genre); `taste_profile` says what to apply silently (`use`) and what to still ask (`ask`).
- **Style references**: `decompose_style(path, name)` splits a reference into pacing, beat sync, transitions, look, audio, text and fades; borrow only what the user wants. Fonts cannot be identified.

### L. Anti-slop rules (an edit nobody decided looks AI-made)
Break one only when this video needs it, and say why.
- One effect or transition on every cut, one duration for everything, one default font: repetition without a reason. Vary the rhythm; hold hero shots longer.
- Captions appear as they are said, never three or four words at once; titles and labels arrive as a whole line on their cue.
- **Captions hold ONE position for the whole video.** Choose it once for this video (not a default) and keep it. `review_edit` flags text that jumps between positions.
- UI cards, phones and screens do not drift or bob unless the camera is moving on purpose.
- Where the video is thin, add what a good editor would: a designed caption, a motion graphic that explains, real footage of what is being said.

### M. Recipes: named edit styles (cut-outs, looks, web capture)
When the user asks for a known style ("double exposure", "thermal vision", "text behind me", "app walkthrough"), build it from these, then run the K loop (`verify_timeline`, render, `review_edit`). **Check one frame before doing a whole clip.**
- **Text behind a person or object**: `behind_subject(project, clip, "WORDS")`. Needs a clear subject; fast motion and hair edges look rough; <= 12 s per call.
- **Any other subject effect** (double exposure, subject isolation, step out of a card, copies on the beat, video inside a silhouette): `subject_matte(project, asset, start_s, dur_s)` gives a transparent clip; put it above the background layer. For a copy on the beat, place the same matte several times with offsets and `animate` moves. It is stepped at 10-15 fps (pass fps 20+ for a hero shot).
- **A looks pass** (`stylize`): thermal, sketch, neon_edges, echo, light_trails, posterize, vhs, dreamy, ghost, invert, duotone. Keep the subject sharp over a stylised background: `stylize` the clip, then lay `subject_matte` of the original on top.
- **Web or app video**: `capture_webpage(project, url, mobile=True)` for a phone-size shot, `full_page=True` for a scroll; animate the image with `animate` (slow pan down) and put it in a drawn phone frame with `ec_script`. Public https pages only.
- **Grids**: `layout(..., "grid_3x3")` for the 3x3 travel/photo-wall look, cut between grid and full frame on beats.
- **What we cannot do** (say so, offer a stand-in): AI presenters, avatars, generated stunt video or illustrations; a full hand portal effect (hand points exist via `track_points`, but no portal graphic follows them yet); photos mapped onto a tracked floor; liquid-glass refraction. Stand-ins: stock or the user's own footage, drawn motion graphics, a voiceover with captions and b-roll.

<!-- styles:start -->
### Title and transition styles

Each style has a preview image in the 10xeditor repository (not installed with this skill): `docs/previews/title_<name>.png` and `docs/previews/transition_<name>.png` (contact sheets: `docs/previews/contact_sheet_titles.jpg`, `contact_sheet_transitions.jpg`). Show the user the sheet when they want to pick by sight.

Titles: `add_title(project, text, start_s, dur_s, style=..., subtitle=..., color=..., accent=...)`. The first four stay editable text in Kdenlive; the rest are EffectCraft renders.

- **`lower_third`**: name plate with an accent subtitle bar that slides in and out. Use for a name or place under a person, kept editable in Kdenlive.
- **`card`**: centred accent-colour band with the title, fades in and out. Use for chapter and intro cards that should stay editable in Kdenlive.
- **`big`**: a huge centred statement that pops in. Use for one-line statements that should stay editable in Kdenlive.
- **`corner_tag`**: a small tag in the top-left corner. Use for a quiet label: episode number, series name, a source.
- **`typewriter`**: characters typed one by one in a monospace face, with a blinking cursor. Use for quotes, notes, code, a date or place stamp, anything that should read as written live.
- **`slide_up_mask`**: rises from behind an invisible line with an expo ease, a thin accent rule grows underneath. Use for clean modern intros, section headers, brand and product names.
- **`split_reveal`**: two lines slide in from opposite sides and lock together, split by an accent divider. Use for a name and a role, before/after, two-part statements.
- **`scale_blur_in`**: starts oversized and out of focus, then settles sharp, trailer style. Use for cinematic statements, film and trailer cards, moody openers.
- **`tracking_expand`**: letters drift apart slowly while the line fades in and out, in a serif face. Use for luxury, fashion, travel, calm or elegant intros.
- **`bounce_pop`**: pops in from nothing with an elastic overshoot and shrinks away. Use for playful social posts, kids content, upbeat announcements.
- **`drop_in`**: falls from above and bounces to rest, then drops out of frame. Use for fun reveals, game and sport moments, comedic beats.
- **`underline_draw`**: text rises a little while an accent underline draws itself from left to right. Use for tutorials, key terms, chapter names in explainers.
- **`boxed_wipe`**: an accent box wipes in from the left and leaves a label with the text on it. Use for news-style labels, locations, explainer call-outs.
- **`neon_flicker`**: glowing accent-coloured text that flickers on like a neon tube and stutters off. Use for night scenes, music, gaming, bar and club promos.
- **`glitch_title`**: red, green and blue copies jitter and slice before snapping into clean text. Use for tech, gaming, cyber themes, a reveal with an edge.
- **`stamp`**: slams down from huge with a slight tilt, an outline frame and a quick shake. Use for impact words: NEW, SOLD, DONE, a verdict or a score.
- **`side_bar`**: an accent bar grows, then name and subtitle slide out from behind it. Use for speaker names, interview lower thirds, documentary captions.
- **`word_cascade`**: words arrive one after another, each sliding up with a small overshoot. Use for punchy statements, quotes, lyrics, hooks at the start of a short.
- **`circle_badge`**: an accent ring draws itself and the text pops in at its centre. Use for a number or a short word: step 1, 2x, 90%, a rating.
- **`cinematic_bars`**: letterbox bars slide in and a wide-spaced serif title fades up slowly. Use for film openers, travel films, trailers, story chapters.
- **`flip_3d`**: flips up into place in 3D around its baseline and flips away at the end. Use for topic changes, tech reveals, chaptering in tutorials.
- **`count_up`**: the number in the text counts up from zero with an ease-out, keeping any prefix and suffix. Use for statistics, prices, follower counts, results (the text must contain a number).
- **`outline_fill`**: appears as an outline first, then a solid fill wipes across it. Use for bold headlines, sports, gym and product launches.
- **`highlight_marker`**: a marker-coloured band sweeps behind the words like a highlighter pen. Use for emphasising a phrase, study notes, explainers, reaction captions.

Transitions: `ec_transition(project, at_s, style=...)` on a cut, or `ec_transitions` for many cuts.

- **`whip_left`**: slide left with heavy motion blur. Use for fast montages, travel, moving from one place to the next.
- **`whip_right`**: slide right with heavy motion blur. Use for the same as whip_left, alternating direction between cuts.
- **`whip_up`**: slide up with vertical motion blur. Use for rising energy, a reveal from below, going up a level.
- **`whip_down`**: slide down with vertical motion blur. Use for dropping into detail, landing on a result.
- **`punch`**: zoom in with radial blur and glow. Use for beat drops, hype edits, the hit of a song.
- **`spin`**: rotation with a spin blur. Use for playful or chaotic changes, party and sport edits.
- **`glitch`**: displacement, hue flicker and jitter. Use for tech and gaming, an error or a twist.
- **`flash`**: a white-hot burn of the picture. Use for camera-flash moments, before/after, high energy.
- **`shake`**: a camera hit with blur. Use for impacts, a punchline, bass hits.
- **`blur_pull`**: defocus and refocus. Use for calm changes of scene, memories, a softer edit.
- **`pull_back`**: the picture shrinks into a blurred copy of itself and grows back. Use for stepping back to show the bigger picture, chapter changes.
- **`dip_black`**: fades to black on the cut and back. Use for time passing, endings, serious or emotional beats.
- **`dip_white`**: fades to flat white on the cut and back. Use for dreams, flashbacks, weddings, bright and airy edits.
- **`twirl`**: the picture swirls like water down a drain. Use for a trip, a dream, a surreal or comic change.
- **`ripple`**: horizontal waves run through the picture. Use for memories, under water, music with a wobble.
- **`bulge`**: the centre of the picture swells like a lens. Use for cartoonish emphasis, a zoom on an idea.
- **`pixelate`**: blocks grow until the picture is a mosaic, then resolve. Use for retro, games, a hidden reveal.
- **`roll`**: one full turn with a spin blur. Use for a complete change of topic, skate and action edits.
- **`tv_off`**: the picture squashes to a bright line like an old TV turning off. Use for retro, comedy, switching channels or ending a segment.
- **`flip_3d`**: the picture turns edge-on in 3D and turns back. Use for before/after, the other side of a story, product turns.
- **`stretch`**: a horizontal squash and stretch with motion blur. Use for cartoony energy, fast comedic changes.
- **`strobe`**: alternate frames flash bright and dark around the cut. Use for club and music edits, intense beats.
- **`stutter`**: the frame rate drops and the picture jumps. Use for hip-hop and skate edits, a broken-video feel.
- **`swing`**: the picture swings away from its bottom-left corner like a door. Use for opening a new section, a playful handover.
<!-- styles:end -->
