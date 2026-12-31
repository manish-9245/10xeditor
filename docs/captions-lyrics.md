# Captions & lyrics craft

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-director.svg" width="48" height="45" style="max-width:100%;height:auto" alt="Dex holding a clapperboard, directing the edit" /></p>

> **Purpose:** How captions and lyrics are written like a professional: restraint, phrase boundaries, reading-speed budgets.
>
> [← Docs index](README.md) · [Project README](../README.md)


How 10xeditor writes captions and lyrics like a professional: restraint,
phrase boundaries, reading-speed budgets, hook-first structure, prosody
(stress on strong beats), specific imagery over cliché. Implemented in
`packages/captions/src/craft.ts` and `packages/music/src/lyrics.ts`;
Director caption generation and the studio Lyrics panel use the same code.

## Captions

### Profiles (one house style per project)

| Profile | Chars/line | Lines | CPS target / hard | Cue duration | Placement |
|---|---|---|---|---|---|
| broadcast | 42 | 2 | 17 / 20 | 0.83–7s | bottom, sentence case |
| social-vertical | 25 | 2 | 17 / 20 | 0.83–4s | centre band ~60% down, clear of platform UI |
| karaoke | 32 | 2 | 20 / 24 | 0.7–3.5s | word highlight within ±80ms |
| accessible | 37 | 2 | 15 / 17 | 1–7s | solid backing, speaker + sound cues kept |
| lyrics | 42 | 2 | 20 / 25 | 1–6s | one sung line per cue |

Broadcast SDH and social karaoke optimise different things; mixing them
produces unreadable SDH and weak social captions. Pick one per export.
Always offer a sidecar SRT/VTT + transcript alongside burned-in captions —
burned-in alone fails user customisation (size/contrast/position).

### Line breaking and segmentation

- Segment by meaning first: one cue = one clause/thought; split long
  sentences at clause boundaries.
- Break after punctuation, before conjunctions/prepositional phrases.
  Never break article–noun, adjective–noun, first–last name,
  number–unit, phrasal verb–particle.
- Bottom-heavy pyramid (line 2 ≥ line 1), never strand 1–2 words on line 1.
- `breakCaptionLines` is a DP optimiser over these penalties;
  `segmentWordsIntoCues` adds sentence/gap/shot-change splits, extends cue
  ends to the reading-time floor, and merges cues that would flash below
  the 0.83s minimum (never across a shot change).
- Timing priority: speaker change > shot change > speech sync > minimum
  duration > CPS extension > gap tidiness. Gaps should be ~2 frames or
  ≥500ms; in-between gaps flicker.

### Verbatim vs edited

SDH/accessible captions are verbatim-first: do not paraphrase, simplify or
normalise dialect. Editing ladder, stop as soon as CPS passes: extend
out-time → re-segment → delete fillers/repeats/false starts → delete
redundant adjuncts → condense → paraphrase (social only, flagged).
Never edit away negations, numbers, names or modality.
`editedCaptionText` implements the safe rungs; keep the verbatim transcript
as a separate layer from display captions.

### Speaker ID, sound cues, punctuation

- Netflix style: `[Maya] I told you.` `[door slams]` — brackets, lowercase
  sound cues, label only when the speaker is not visually identifiable.
  Unknown speaker is `[speaker 1]`, never an invented name.
- Sound cues only when meaning-bearing and not inferable from picture;
  describe the sound, not the action (`[floorboards creak]`).
- Ellipsis for pauses ≥2s/trailing off; `--` for abrupt interruption;
  italics for narration/thoughts/lyrics/foreign words, never for labels.

### Hook captions and pattern interrupts

- First caption chunk visible at frame 1; trim pre-speech silence.
- Hook title (≤8 words, payoff/contradiction/specific number) is a separate
  layer from the verbatim caption chunk; hold ~1.5–2.5s.
- `generateHookCaptions` derives candidates from the transcript's own
  phrases — it does not invent claims — and penalises clickbait phrasing,
  overload and shouting. Topic framings are flagged "verify the video
  delivers this promise".
- Restraint: one caption accent per sentence, effect cooldown ≥2.5s,
  interrupts at clause boundaries only, never bounce/emoji on every word.

### AI failure modes and guardrails

ASR hallucinates on silence/music, loops in pauses, and makes
plausible-word errors on names/numbers/negations. Guardrails: VAD gate
before ASR, repetition detection, glossary biasing, a review queue of every
name/number/negation, low-confidence words underlined in the editor (never
burned in), and a review state machine
(draft → checked → SDH-complete → exportable-as-accessible). Unreviewed
auto-captions are labelled draft, never "accessible ✓".
`validateCaptionCues` runs the CPS/duration/line/overlap/gap checks on
every export.

## Lyrics

### Structure

Templates in `LYRIC_STRUCTURES`: pop (verse/pre/chorus/bridge), hip-hop
(hook + 16-bar verse), lo-fi, EDM (sparse verse, chant drop-hook),
Bollywood (mukhda refrain + antara), Hinglish. Verse tells with specific
imagery at higher syllable density; chorus feels — fewer syllables, open
vowels, title/hook repeated on a downbeat.

### Rhyme, metre, prosody

- `rhymeKey`/`rhymeScore`: phonetic-ending rhyme, slant rhyme, identical
  word counts as weak; `internalRhymes` for hip-hop flow;
  `rhymeScheme` labels sections (ABAB/AABB…).
- `countSyllables` (silent-e, exceptions, romanised Hindi),
  `stressPattern`, `analyseMetre`, `syllablesPerBar`.
- `checkProsody(line, notes)`: stressed syllables on strong beats/long
  notes, weak words kept off strong notes, open vowels on long/high notes,
  consonant-cluster traps at tempo, breath room, cliché penalty.
  Syllable/note mismatch is an error, not a suggestion.

### Writing rules the generator follows

1. Hook = title, repeated with variation; 3–7 syllables sings best.
2. Specific images first (creator-supplied), stock imagery only as
   placeholder with a warning. Show, don't tell: "two cups cooling by the
   sink" beats "I miss you so much".
3. Cliché filter (`CLICHE_PHRASES`): heart-on-fire / tears-in-the-rain
   class phrases are penalised in generation and prosody scoring.
4. Code-switch (Hinglish) at phrase boundaries, one language per hook
   line; Bollywood mukhda/antara with qafia+radif discipline.
5. Generated lyrics are a draft for a human topline writer. The engine
   guarantees structure/metre/rhyme hygiene, not taste.

## Sources

Caption standards and practice (accessed 2026-12-31):

- Netflix English (USA) Timed Text Style Guide —
  https://partnerhelp.netflixstudios.com/hc/en-us/articles/217350977-English-USA-Timed-Text-Style-Guide
- Netflix Subtitle Timing Guidelines —
  https://partnerhelp.netflixstudios.com/hc/en-us/articles/360051554394-Timed-Text-Style-Guide-Subtitle-Timing-Guidelines
- Netflix Timed Text General Requirements —
  https://partnerhelp.netflixstudios.com/hc/en-us/articles/215758617-Timed-Text-Style-Guide-General-Requirements
- BBC/Netflix/DCMP guideline comparison —
  https://www.captioncraft.studio/guides/subtitle-guidelines
- DCMP caption presentation rate — https://dcmp.org/learn/601
- W3C Understanding WCAG 1.2.2 Captions —
  https://www.w3.org/WAI/GL/WCAG20/WD-UNDERSTANDING-WCAG20/media-equiv-captions.html
- Vertical safe zones (practitioner, no official organic standard) —
  https://capsubs.com/blog/caption-safe-zones-tiktok-reels-shorts
- Karaoke word timing practice —
  https://www.videotto.com/blog/how-to-make-word-by-word-karaoke-captions


Lyrics craft (accessed 2026-12-31):

- Pat Pattison (Berklee), prosody and rhyme types (perfect/family/assonance;
  stable vs unstable) —
  http://online.berklee.edu/takenote/prosody-in-music-and-songwriting/?campaign_id=7010Z000001ZkQgQAK&pid=&utm_source=takenote&utm_medium=blog&utm_campaign=bol-gen-takenote-article-link-modulation-101
- Sound on Sound, Pat Pattison: Writing Better Lyrics —
  https://www.soundonsound.com/techniques/pat-pattison-writing-better-lyrics?amp
- Chorus craft: one idea, hook first/last line, repetition, open vowels —
  https://tubissime.com/en/blog/how-to-write-a-chorus
- Form in Indian Popular Music (Music Theory Online; mukhra/antara corpus) —
  https://mtosmt.org/issues/mto.26.32.4/mto.26.32.4.kulothparan_temperley.html
- Bollywood structure practice (mukhda/antara, Hinglish) —
  https://www.mysoniq.com/blog/how-to-write-a-bollywood-song.html
- ACL PhonologyBench (LLM rhyme/syllable gaps vs humans) —
  https://aclanthology.org/2024.knowllm-1.1/
- Singability metrics: consonant clusters + vowel openness (CCVO) —
  https://aclanthology.org/2025.nlp4dh-1.11.pdf
- Melodic math / topline craft —
  https://americansongwriter.com/all-those-pop-songs-you-love-thats-not-magic-thats-melodic-math-and-this-is-how-it-works/
- Indian English phonetics (syllable timing, retroflexion) —
  https://pmc.ncbi.nlm.nih.gov/articles/PMC4028080/

Whole-song validation (`validateLyrics`) enforces the brief→validate→repair
loop: title in hook (first/last line, repeated ≥2×), zero clichés in the
hook, verse/hook density contrast. Ghazal/qawwali forms are treated as
inspired-by only, with cultural-review flags — sacred forms are never a
style preset.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
