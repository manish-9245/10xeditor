# Kdenlive/MLT toolbox (installed melt, verified)
Use with `add_filter(project, clip, service, params)`. Names below all rendered without error on this machine
(effect strength not visually verified; extract_frame to check). List everything: `melt -query filters|transitions|producers`.

## Look / mood
sepia, frei0r.vignette, frei0r.glow, frei0r.cartoon, frei0r.colorhalftone, frei0r.letterb0xed (cinema bars), grain / frei0r.filmgrain / oldfilm (retro film),
boxblur / frei0r.squareblur, frei0r.pixeliz0r, mirror, wave, frei0r.distort0r. Color: `grade` tool, avfilter.eq, avfilter.hue, lift_gamma_gain, frei0r.curves, frei0r.coloradj_RGB.
## Energy / meme edits
strobe, frei0r.glitch0r (glitch), frei0r.rgbsplit0r (RGB split), frei0r.camerashake, frei0r.nervous, frei0r.vertigo. Pair with an sfx hit (`sfx_on_cuts`) for punch.
## Fix
deshake (quick stabilise), vidstab (needs 2-pass analysis; use ffmpeg vidstabdetect/transform on the file first), frei0r.denoise_hqdn3d, frei0r.sharpness, dynamic_loudness / loudness (audio).
## Keying / overlays
chroma / frei0r.bluescreen0r + frei0r.spillsupress (green screen), lumakey, qtcrop, qtblend (PiP position/opacity), frei0r.alphaspot, rotoscoping, opencv.tracker (tracking).
## Text / captions
qtext, dynamictext, typewriter, text; `add_text` tool for ordinary titles. subtitle / subtitle_feed filters take an SRT.
## Producers (generated clips)
kdenlivetitle (real Titler XML), color, noise, count, blipflash, glaxnimate (Lottie / animated vector), timewarp (speed: resource="2:clip.mp4" = 2x; negative = reverse), freeze/hold.
## Transitions between tracks
luma (wipes), mix (audio/video crossfade), qtblend, composite, affine, frei0r.sleid0r_* (slide/push/wipe rect/circle/barn door), frei0r.xfade0r.

## Tips that matter
- Social: vertical 1080x1920, loudness -14 LUFS, text inside the safe area (keep ~10% margin top/bottom), cuts every 1-3 s, music ducked under voice.
- Keep source files untouched; proxies/long files: trim with in_s/dur_s instead of editing the file.
- Animated graphics: the claude-animation-skills (graph, ps2, vox, kurzgesagt...) render mp4 (no sound); ingest them and overlay/use as B-roll.
- Check a frame after any new effect; a filter with wrong params can silently do nothing.
