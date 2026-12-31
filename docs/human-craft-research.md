# Human Craft Research — making AI editing look done by a skilled human

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-director.svg" width="48" height="45" style="max-width:100%;height:auto" alt="Dex holding a clapperboard, directing the edit" /></p>

> **Purpose:** The research behind human-feeling AI edits: thresholds, rationale and citations.
>
> [← Docs index](README.md) · [Project README](../README.md)


For 10xeditor Director, recipes and QC. Researched 2026-12-31.
Thresholds marked **[default]** are implementable starting points to tune with
evals on real footage — not universal laws. Standards (published streaming-service and public-broadcaster caption
guides, EBU R128, major streaming-service loudness targets) are cited
as published.

## 0. The core principle: restraint is the tell

AI edits look AI because they do *too much, too uniformly*: every silence
removed, every beat cut on, every caption animated, saturation pushed, skin
smoothed, loudness maxed. Human craft is selective, varied and motivated.
Every Director plan should therefore carry **restraint budgets** (§9) and every
operation should answer Murch's question: what does the audience feel here?

Walter Murch's Rule of Six — priority order for any cut, sacrifice from the
bottom: **Emotion 51%, Story 23%, Rhythm 10%, Eye-trace 7%, 2D screen plane
5%, 3D spatial continuity 4%**. Never sacrifice emotion for continuity.
Implement as Director scoring weights when candidate cuts conflict.
Sources: https://blogs.ischool.berkeley.edu/i290-viznarr-s12/the-rule-of-six-walter-murch ,
https://artlist.io/blog/eye-trace-and-rule-of-six-editing/

---

## 1. Editing craft

### 1.1 Pacing and rhythm are different controls
- **Pacing** = speed of information. **Rhythm** = pattern/variance of shot
  lengths (tension/release). Uniform shot length reads as slideshow/AI even if
  every cut is locally correct.
- **[default]** Shot-length variance: coefficient of variation of shot lengths
  ≥ 0.35 within a section; no run of ≥5 shots within ±10% of same length.
- Vary by section: hook fast, explanation medium, emotional beat long.
  Accelerate into a decision, decelerate into its cost.
- The most powerful decision is often **refusing to cut**: hold on a face
  through a reaction instead of cutting to B-roll.
Sources: https://spacereact.github.io/knowledge/editing-rhythm.html ,
https://wonda.au/resources/film-editing-tips-for-better-cuts ,
https://www.lmylab.com/en/guides/brand-film-editing-techniques

### 1.2 Cut points
- **Cut on action/motion**: cut mid-gesture/head-turn/stand so motion carries
  eye across cut; match action phase in incoming shot.
- **Cut on blink / thought change** in dialogue close-ups.
- Never cut mid-word; cut in pauses, check intonation contour matches
  (rising join to falling start is audible).
- Audio joins: 5–20 ms crossfade or zero-crossing snap to avoid clicks.
Source: https://www.apovedam.com/en/free-podcast-course/cutting-and-cleaning-audio.html

### 1.3 J/L cuts (sound leads/trails)
- J-cut: next scene audio starts ~0.3–1.5 s **[default 0.5–1.0 s]** before
  picture; L-cut: previous audio continues over new picture.
- Use at section changes, interview↔B-roll. Too long a J lead = "who is
  talking?" confusion; L over unrelated footage = mismatch.
- **[default]** In dialogue edits, ≥40% of picture cuts should be J or L, not
  straight cuts — straight-cut-only timelines sound mechanical.
Sources: https://www.lmylab.com/en/guides/brand-film-editing-techniques ,
https://www.cea.ng/classes/video-editing/cutting-craft

### 1.4 Continuity grammar
- 180° rule / screen direction, eyeline match (look direction consistent,
  look-room in frame), establishing→detail, eye-trace: subject of interest
  stays in same screen quadrant across cut.
- Reframe/variant QC: subject centroid jump across cut ≤ ~25% frame width
  **[default]** unless motivated (new speaker).
- Jump cut only when intentional (time compression, retention style) and
  disguised: punch-in 110–120%, B-roll cover, or framing change. Two framings
  <10% apart read as dropped frame — avoid.

### 1.5 Beat cutting
- Cut on downbeats/phrase changes, not every beat. Accents reserved for key
  shots. Cutting on every beat start-to-finish is the amateur tell.
- **[default]** ≤50% of montage cuts exactly on beat; offset some cuts
  2–6 frames early (anticipation) for energy.

### 1.6 Silence as a tool
- Keep a beat **before** an important line (weight) and **after** it (landing).
- A pause before a line is doing work; a pause after is usually dead — but
  comedy/emotion pauses after are the joke/beat. Context, not volume.
- Breaths: keep; attenuate loud breaths −6 to −10 dB instead of deleting.
  Removing all breaths = robotic, anxious speaker.
- Room tone under joins so background doesn't vanish.
Sources: https://www.sycamore.to/blog/video/jump-cuts-pacing-and-dead-air-how-to-edit-for-retention ,
https://www.apovedam.com/en/free-podcast-course/cutting-and-cleaning-audio.html

### 1.7 Talking-head / podcast conventions
- Start on first word (cut 0.5–1.5 s of settling/breath/logo). End on payoff;
  don't signal ending early.
- Shorten gaps between thoughts: pauses >~0.5 s usually shortened in shorts,
  >1–2 s in long-form; **leave a few tenths, never zero**.
- **[default]** Residual pause floor: 120–250 ms between sentences (shorts),
  250–450 ms (podcast/long-form); pre-punchline pause preserved ≥400 ms.
- Fillers: remove by density — isolated "um" is human, clusters and
  answer-initial fillers go. **[default]** keep ≥1 filler per ~45 s of natural
  speech in long-form; shorts may go near-zero.
- Tight talking-head ≈180–200 wpm; ~130 wpm signals ~1/3 dead air.
  **[default QC]** flag >210 wpm (rushed/anxious) and <140 wpm (dragging)
  for talking-head recipe.
- Punch-ins: alternate 100% / 110–120%, stronger 130%+ only for key line.
  Same zoom on every cut = nothing emphasised. Mix sizes; occasional slow
  push 100→108% over a long sentence.
- Hook: strongest line in first ~3 s for shorts — but don't reorder if it
  changes meaning; flag reordering in diff for approval.
Sources: https://www.sycamore.to/blog/video/jump-cuts-pacing-and-dead-air-how-to-edit-for-retention ,
https://growthfarhan.com/blog/2026/12/25/how-to-edit-talking-head-videos/ ,
https://cutistic.com/blog/edit-talking-head-videos/

### 1.8 B-roll motivation
- B-roll must show what is being talked about, prove a claim, or carry emotion
  (reaction). B-roll only to hide a jump cut, unrelated to topic, is a tell.
- **[default]** Every B-roll insert needs a motivation tag (illustrate /
  evidence / reaction / transition / cover) in the op; "cover" ≤30% of inserts.
- Hold B-roll long enough to read: ≥1.2 s **[default]**, data cards long
  enough to read twice.
- Don't cover the speaker's face during the emotional peak line.

### 1.9 Retention editing vs taste
- Retention tricks (hook, pattern interrupts, captions, punch-ins) raise
  ceiling; they cannot rescue weak content and overuse destroys trust/brand.
- **[default restraint]** Pattern interrupt (zoom/SFX/text pop/B-roll) at most
  every 4–7 s in shorts, 10–20 s long-form; SFX whooshes ≤2 per minute.
- No fake urgency: don't cut reaction time out of interviews to manufacture
  pace; don't reorder answers to change meaning (ethics + diff approval).

---

## 2. Captions

Published standards (adult, English):
| Rule | Streaming-service guide | Public-broadcaster guide |
|---|---|---|
| Chars/line | 42 | 37 broadcast; 68% of 16:9 width online; ~25 on 9:16 |
| Lines | ≤2 | ≤2 landscape, ≤3 vertical |
| Reading speed | ≤20 CPS (17 children) | 160–180 wpm (~16–18 CPS) |
| Duration | 5/6 s – 7 s | ~0.3 s/word min |
| Gap | ≥2 frames | ≥1 s if a gap is left (else close it) |
| Sync | — | not >1.5 s early/late, never >2 s late |
| Line breaks | after punctuation, before conjunctions/prepositions, bottom-heavy | don't split article+noun, pronoun+verb |
Sources: https://blablascribe.ai/blog/how-long-should-a-subtitle-line-be ,
https://www.captioncraft.studio/guides/subtitle-guidelines ,
https://tapflare.com/articles/caption-characters-per-line-reading-speed

Implementable defaults:
- **[default]** Target 15–17 CPS, hard flag >20 CPS; min cue 0.83 s, max 7 s;
  ≤42 chars/line landscape, ≤25 vertical; ≤2 lines (3 vertical max).
- Snap cue in/out to shot changes where possible (caption crossing a cut
  forces re-read); avoid covering mouths/on-screen text; move cue up rather
  than cover face.
- Safe areas: 9:16 captions between ~55–75% frame height, clear of bottom
  20–25% (UI/buttons/description) and right rail. Source:
  https://luminaaudio.com/tools/caption-generator/
- Typography: one family, sentence case (ALL-CAPS only for emphasis words),
  high contrast with subtle shadow/plate, consistent position. Karaoke
  word-highlight: highlight must track actual word timing ±80 ms **[default]**;
  drifting highlight is an instant AI tell. Regenerate captions after picture
  lock, never before final cut.
- Uncanny caption tells: every word bouncing/scaling, emoji per line, random
  colour changes, captions paraphrasing instead of transcribing, wrong names.
  **[default]** Animation budget: one style per video; emphasis ≤1 word/cue.

---

## 3. Colour grading

Order of operations (never skip): **normalise (correct input transform) →
balance (exposure/WB per shot) → match shots → tonal curve → palette/look →
protect skin → texture (grain/halation) last.**
Sources: https://leumos.ai/blog/cinematic-color-grading ,
https://tothecut.com/guides/color-and-look/film-emulation-in-post-recreating-the-look-of-film-stock/ ,
https://infinitecreation.io/tutorial-color-grading

- **Skin first**: skin hue sits on/near vectorscope skin-tone line (between red
  and yellow) for all complexions; angle = hue, distance = saturation.
  Left = green/cool, right = red/magenta, too far out = oversaturated orange.
  It's a guidepost, not a target to force every face onto.
- Skin brightness starting points (waveform): very fair 65–75%, light-medium
  50–65%, deep 30–50%. Match the person across shots, not just numbers.
- Most skin problems are white-balance problems. Fix WB on neutrals (parade)
  before touching skin secondaries.
- **Shot matching before look**: hero shot chosen, neighbours matched to it,
  then unified look. Mismatched colour across cuts is a top AI/cheap tell.
- **Contrast via curve**: gentle S, toe lifted slightly off black, highlight
  shoulder rolls off (no clipped walls/holes). Contrast slider drags
  saturation — avoid as primary tool.
- **Saturation restraint**: cinematic = usually *less* saturated than camera
  default, concentrated in 1–2 hue families; vectorscope trace rarely touches
  outer edge except deliberate moments. LUTs at 50–70% strength **[default
  60%]**, re-balance exposure after LUT, skin secondary after LUT.
  Global saturation boosts that push skin orange = fail QC.
- **Teal-orange cliché**: complementary palette is fine, but shadows forced
  cyan + skin forced orange on every video is the preset tell. **[default]**
  Split-tone strength cap; vary palette by content; protect skin from palette
  (qualifier/window, Hue-vs-Hue/Hue-vs-Sat small moves, red/orange sat −5–15%
  to calm blotchiness).
- **HDR/washed look**: avoid lifted blacks + clipped highlights + oversaturated
  midtones simultaneously ("plastic HDR gloss"). Tone-map HDR sources
  deliberately; tag output colour space; QC warns on missing tags.
- **Film emulation**: treat as process (negative response → print/scan →
  texture), reference a specific stock/finish, check look across timeline not
  one frame, watch saturated outliers. Grain/halation/bloom/vignette nearly
  invisible individually; grain after final resize. If you can point at it,
  it's too strong.
Sources: (skin-tone correction guide, summarised in research) ,
https://omartaherr.com/articles/skin-tones-color-grading ,
https://lutland.com/skin-tones-in-colour-grading/ ,
https://richardgrantphotography.com/how-to-do-cinematic-color-grading/ ,
https://www.markstudios.com/blog/color-grading-guide-cinematic-look-for-creators

QC metrics **[default]**:
- Skin hue deviation from skin-tone line: warn >6°, fail >12° (isolated skin
  patch, forehead/cheek, avoid makeup/blush/specular).
- Adjacent-shot skin ΔE / exposure delta warn if visible step (tune threshold
  on eval set; start ΔL >4% IRE between matched shots).
- Clipped pixels: warn >1% frame at 0 or 100 IRE excluding speculars/sky.
- Saturation: warn if >5% pixels beyond 90% vectorscope radius.

---

## 4. Photo retouching

- Professional retouching = remove the temporary (blemish, stray hair, colour
  cast), keep the permanent (pores, fine lines, light falloff, identity).
- **Frequency separation**: low layer = colour/tone, high = texture. Radius
  just large enough to erase pores (scale with resolution). Never blur high
  layer across whole face — plastic. Over-smoothing low layer while texture
  ticks underneath also reads plastic. Sample nearby clean skin, low opacity,
  judge at fit-view, compare original every few minutes.
- **Dodge & burn**: tone only, texture untouched — safer for mature/men's skin,
  close beauty crops, print. 50% grey Soft Light layers, brush 3–8% opacity,
  many passes. Don't lift under-eye so far the socket flattens.
- Preserve natural colour variation: warmer cheeks, cooler eye area, pinker
  nose. Uniform skin = doll.
- Eyes/teeth/hair restraint: catchlights stay anchored, no over-whitening,
  flyaways reduced not helmeted. Working at 100% zoom too long is the trap.
- **[default QC]** Texture retention: high-frequency energy in skin region
  after/before ≥0.7; skin hue shift ≤5°; local contrast (clarity) on skin
  not increased; before/after toggle in diff approval mandatory for portraits.
Sources: https://fotoretouching.com/blog/articles/frequency-separation-or-dodge-and-burn-choosing-for-skin-texture-82c3e4 ,
https://www.numberanalytics.com/blog/advanced-portrait-retouching-for-professionals ,
https://www.photocraftjournal.com/portrait-retouching-masterclass.html

---

## 5. Music, mixing, loudness

### 5.1 Humanisation (systematic, not random jitter)
Blind randomisers = drunk rhythm. Human timing is patterned:
- Kick/downbeats anchored 0 to +4 ms; snare backbeat laid back +4 to +12 ms;
  hats ±6–14 ms with swing; chord roll/strum spread 8–28 ms across notes;
  melody ±5–12 ms; phrase endings delay, pickups anticipate.
- Velocity phrasing: accents vs ghost notes contrast (e.g. kick 105–122,
  ghost snare 28–52, hat down 85–102 / off 48–72, melody top voice louder
  than inner harmony). Flat velocity ~100 everywhere = machine.
- CC expression: sustain pedal lifts before chord change, string bow/breath
  swells, tempo rubato around vocal. Partial quantise 50–75%, not 100%.
Sources: https://erikammann.com/articles/midi-humanization-and-groove-sculpting-expressive-performances ,
(MIDI humanisation guide, summarised in research) ,
https://beatmakingtools.com/techniques/midi-programming-guide

### 5.2 Arrangement dynamics
- Dynamics come from arrangement (parts in/out, register, density) before
  compression. Verse sparse → chorus full; leave headroom for vocal.
- Automation rides (vocal +1–2 dB chorus, filter opens into drop) make static
  mix feel performed. **[default]** Every 8 bars, something enters/leaves/
  changes; no loop identical >4 repeats without variation.
- Score-to-video: hit sync points sparingly (downbeat on reveal), duck under
  dialogue, end on picture payoff not fade-by-default.

### 5.3 Ducking / sidechain
- Music under speech: duck −6 to −12 dB **[default −9]** with slow attack
  (~50–150 ms) / release (~300–800 ms) so it breathes, not pumps. Pumping =
  compressor breathing audibly; flaw unless deliberate dance effect.
- Voice intelligibility first: carve music EQ where voice lives rather than
  only turning down. De-ess/automate sibilance, don't dull whole voice.
- **[default QC]** Speech-to-music ratio during dialogue ≥12 dB in 300 Hz–3 kHz
  band; gain-reduction pumping detector: periodic GR >3 dB at beat rate under
  speech = warn.

### 5.4 Loudness targets (integrated, BS.1770)
| Destination | LUFS | True peak |
|---|---|---|
| Social video platforms | ≈−14 (not officially published; measured) | ≤−1 dBTP |
| Music streaming (normalised) | −14 (Loud −11, Quiet −19) | ≤−1, ≤−2 if master >−14 |
| Music streaming (album-level) | −16 | ≤−1 |
| Podcast platforms | −16 stereo / −19 mono ±1 | ≤−1 |
| EBU R128 broadcast | −23 | ≤−1 |
| ATSC A/85 US TV | −24 LKFS | ≤−2 |
Louder than target gets turned down (social platforms normalise down-only; quiet not boosted) —
mastering hotter only adds limiting damage. One master −14 LUFS / −1 dBTP
serves social; podcast −16. Check current spec before contractual delivery.
Sources: https://voicefinder.io/en/blog/what-is-lufs ,
https://www.markstudios.com/tools/lufs-meter ,
https://www.soundveo.com/blog/loudness-levels-youtube-tiktok-podcasts/
- **[default QC]** Integrated within ±1 LU of destination target; true peak
  ≤−1 dBTP; loudness range (LRA) warn if <4 LU for music (squashed) or
  dialogue short-term swings >±6 LU within a scene.

---

## 6. AI-specific failure modes → guardrails

| Failure | Tell | Guardrail |
|---|---|---|
| Over-cutting | cut every 1–2 s regardless content, no holds | cut-density budget per format (§9); hold-through-reaction rule |
| Jump-cut abuse | head teleporting, same framing | punch-in/B-roll cover; framing delta ≥10% |
| Silence annihilation | no breaths, anxious pace | pause floor, breath attenuation not deletion, wpm QC |
| Uncanny captions | bounce every word, drift, paraphrase | CPS/duration/sync QC, one style, regen after lock |
| Plastic/waxy skin | pores gone, uniform highlight, sharp hair/eyes | texture-retention QC, blend processed with original, lower strength |
| Teal-orange cliché | cyan shadows, orange skin, every video | split-tone cap, skin protection, palette by content |
| Oversaturation/HDR gloss | candy midtones, clipped whites | saturation QC, LUT 60%, curve shoulder |
| Mismatched shots | cyan shot → orange shot | shot-match before look, ΔE QC |
| Uniform clip lengths | slideshow rhythm | shot-length variance QC |
| Loudness pumping | music breathing under voice | duck attack/release defaults, GR QC |
| Flat MIDI | grid timing, velocity 100 | systematic humanisation templates |
| Eye-contact correction | locked lens gaze, no blinks | only on reading sections or off; blink-rate QC |
| Auto-reframe drift | jittery crop, subject exits | keyframed/smoothed tracking, subject-in-frame ≥95% |
| Morph-cut ghosting | face melt at join | cover with B-roll/punch-in |
| Lip-sync drift | mouth off words | retime or cutaway; sync offset QC |
| Warped text/signage | melting letters | never trust generated text; composite real graphics |
| Hair flicker/halo | boiling edges | lower denoise/upscale strength, blend original |
Sources: https://www.yieveberlins.com/blogs/common-tells-ai-edited-video-fixes/ ,
https://www.lmylab.com/en/guides/ai-video-post-production-polish ,
https://www.armtema.com/article/spot-waxy-skin-artificial-surfaces-ai-commercials ,
https://socialtoprompt.com/blogs/negative-prompts-fix-guide

---

## 7. Taste defaults (Director presets)

- **Natural (default)**: pause floor 250 ms, filler density preserved,
  punch-in only on jump cuts, captions plain sentence-case, grade = balance+
  match+gentle curve, saturation −5% vs camera, LUT 50%, music duck −9 dB,
  −14 LUFS social / −16 podcast.
- **Retention (shorts, opt-in)**: pause floor 120 ms, hook reorder proposed
  (approval required), punch-ins 110–130%, karaoke captions, pattern
  interrupt budget 4–7 s, still CPS/skin/loudness QC hard.
- **Cinematic**: longer holds, J/L emphasis, film emulation chain, grain last,
  beat cuts sparse, captions minimal/none if burned-in not required.
- **Podcast**: breaths kept, filler density rule, speaker-grid/reframe follows
  active speaker with 300–600 ms switch delay **[default]** (don't cut on every
  interjection; hold listener reaction), −16 LUFS.

## 8. Confidence thresholds & human-in-loop

- Auto-apply only high-confidence, reversible, low-taste-risk ops: silence
  >2 s trim to floor, loudness normalise, caption timing within CPS,
  shot-match balance.
- Propose-in-diff (approval required): reordering/hook moves, filler removal
  in emotional sections, B-roll insertion, grade look >60% LUT, skin retouch,
  music generation/remix, any meaning-changing cut.
- Confidence **[default]**: ASR word <0.85 → caption flagged, not burned as
  emphasis; face/skin detection <0.8 → no skin secondary; speaker diarisation
  overlap → hold wide/grid instead of guessing; reframe tracking <0.8 →
  centre crop + flag.
- Diff UI shows: before/after, reason/motivation tag, restraint-budget usage,
  QC warnings. Undo per op (op-log inverses already in core).

## 9. Restraint budgets & QC gate (implementable)

Per-format budgets **[default, tune via evals]**:
| Metric | Shorts | Talking-head long | Podcast | Film/cinematic |
|---|---|---|---|---|
| Cuts/minute | 12–30 | 4–12 | 2–8 | 3–10 |
| Silence ratio after edit | 3–8% | 5–12% | 6–14% | content-led |
| Residual pause floor | 120 ms | 200 ms | 250 ms | — |
| Punch-ins/minute | ≤8 | ≤4 | ≤2 | ≤1 |
| Pattern interrupts | ≤1/4 s | ≤1/10 s | ≤1/20 s | rare |
| Caption CPS | ≤20, target 17 | ≤20 | ≤20 | ≤20 |
| SFX/minute | ≤4 | ≤2 | ≤1 | motivated only |

Hard QC gate (block export or require override):
- Caption CPS >20, cue <0.83 s or >7 s, >42/25 chars per line, caption in
  platform UI safe-area violation.
- True peak >−1 dBTP; integrated >1 LU from destination target.
- Skin hue deviation >12° from skin-tone line; texture retention <0.6.
- Subject out of frame >5% of reframed duration; caption covering face >10%
  of cue duration.
- Cut mid-word detected; audio click (join without crossfade); black frames
  >3 at joins; A/V sync offset >40 ms **[default]**.
Warn (diff badge): cut density over budget, shot-length variance low,
wpm out of range, saturation/clipping warnings, pumping, filler density zero
in long-form (suspiciously clean), breath count zero.

## 10. Evals to build

1. Golden set: 20 raw talking-head/podcast clips + human-edited references;
   score Director vs human on cut-point F1 (±250 ms), pause-floor adherence,
   wpm, caption CPS violations, skin Δ, LUFS error.
2. Seeded-defect QC tests: inject over-cut, plastic skin, teal-orange,
   pumping, caption drift; QC must catch each.
3. Blind A/B: human vs AI edit, viewers rate "done by a person?" — target
   parity before launch claims.
4. Restraint regression: every recipe change reports budget deltas; a change
   that only adds cuts/effects needs justification.

## Caveats
Several sources are practitioner guides, not primary standards; caption and
loudness figures are from published streaming-service, broadcaster and EBU guidance as
summarised by secondary sources checked Dec 2026 — re-verify before
contractual delivery. All **[default]** thresholds need tuning on Manish's
real footage/eval set.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
