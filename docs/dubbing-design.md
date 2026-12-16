# Translating and dubbing a video's speech: design note

Status: proposal for issue #14. Nothing here is built yet, and this change adds no dependency to 10xeditor.
The measurements come from `docs/dubbing-bench/bench.py`, run once on a GitHub Apple Silicon runner. The raw numbers are in
`docs/dubbing-bench/results-apple-silicon-runner.json`.

## What was measured

- **Machine:** GitHub `macos-latest` runner: Apple M1, virtualised, 3 cores, macOS 26. PyTorch used the GPU (`mps`) for
  NLLB. M2M100, Whisper and both voice engines ran on the CPU (M2M100 returned empty text on `mps` in an earlier run). A
  desk Mac with more cores should be faster; this was not measured.
- **Clip:** 18.2 s of English speech made with Kokoro (`af_heart`) from a short cooking script. It is synthetic, so it is
  free to share. It is not a real, noisy recording.
- **Pipeline:** English speech → English text → Hindi and Punjabi text → Hindi and Punjabi speech.
- **Translation settings:** NLLB was run two ways: the whole transcript at once, and sentence by sentence with
  `no_repeat_ngram_size=3` (the settings recommended below). The voices read the sentence-by-sentence text.
- **Voice check:** each Hindi or Punjabi voice was cut at its pauses into pieces of about 8 s, transcribed back with
  Whisper and compared with the text it was given (character error rate, lower is better). One Whisper pass over the
  whole voice dropped the last sentence, so the earlier run's error rates were too high. This is a rough "can a machine
  understand it" check, not a listening test. Whisper's own Punjabi is weak, so the Punjabi number mixes the voice's errors
  with Whisper's.
- **Times:** every model load is its own step, timed separately from the work, and includes the download on this fresh
  runner. The work times include each model's first-call warm-up.

## Comparison

### Speech to text (source language)

| Model | Size (download) | Licence | Login needed | Time on the 18.2 s clip | Measured quality |
|---|---|---|---|---|---|
| Whisper large-v3-turbo (`openai-whisper`) | about 1.5 GB | MIT | no | 12.4 s (CPU), load 57.8 s | 2.6% character errors against the script |
| Parakeet (already in 10xeditor) | already installed | CC-BY-4.0 | no | not run | English and European languages only, no Hindi or Punjabi |
| AI4Bharat IndicConformer 600M | not checked | not checked | **yes** (gated on Hugging Face) | not run | built for Indian languages |

For an English source, Parakeet is already enough; Whisper is needed when the *source* speech is Hindi or Punjabi.

### Translation (English to Hindi and Punjabi)

| Model | Size | Licence | Login | Hindi | Punjabi |
|---|---|---|---|---|---|
| NLLB-200 distilled 600M, whole transcript | about 2.5 GB, load 63.7 s | **CC-BY-NC-4.0 (non-commercial)** | no | 15.7 s. Readable, with errors: "lentils" became "lens", "onion" became "garlic", one phrase repeated | 6.5 s. **Fell into a loop**: "some light" repeated five times |
| NLLB-200 distilled 600M, sentence by sentence, `no_repeat_ngram_size=3` | same | same | no | 8.8 s. No repeats, other errors: "welcome back" became "welcome, but the channel came back", "chop" became "beggar" | 5.2 s. No loop, but it dropped the tomatoes, ginger and cumin, and the last sentence lost its meaning |
| M2M100 418M | about 1.9 GB, load 43.3 s | MIT | no | 31.2 s (CPU). Readable, with errors: "lentils" became "lens", "cup" became "glass", "onion" became "grain" | 13.5 s. **Unusable**: the output is an unrelated sentence about price lists |
| AI4Bharat IndicTrans2 en-indic dist-200M | not checked | MIT | **yes** (gated) | not run | not run |
| MADLAD-400 3B | 3 billion parameters, not downloaded | Apache-2.0 | no | not run | not run |

The full Hindi and Punjabi outputs are in the results file.

### Text to speech (target language)

| Model | Size | Licence | Login | Hindi | Punjabi |
|---|---|---|---|---|---|
| Kokoro 82M, voice `hf_alpha` (female) | about 0.3 GB, already installed with `--voice`; load 3.1 s | Apache-2.0 | no | 29.6 s for 22.7 s of speech (with warm-up), 5.4% errors when read back | no Punjabi voice |
| Kokoro 82M, voice `hm_omega` (male) | same | Apache-2.0 | no | 23.3 s for 22.9 s of speech, 7.1% errors | no Punjabi voice |
| MMS-TTS (`facebook/mms-tts-hin`, `-pan`) | about 0.15 GB each; load 8.6 s and 6.3 s | **CC-BY-NC-4.0** | no | 12.8 s for 27.1 s of speech, 17.4% errors | 5.0 s for 16.5 s of speech, 34% errors (Whisper reads Punjabi poorly, and the text had already lost content) |
| AI4Bharat Indic Parler-TTS | not checked | Apache-2.0 | **yes** (gated) | not run | listed as unofficial |

### What the numbers mean for a dub

- The Hindi voice runs **about 25% longer** than the English it replaces (22.7 to 22.9 s against 18.2 s). A dub has to fit
  each line back into its slot, by speeding it up a little or by letting it run into the next pause.
- On this machine, one 18 s clip took under a minute of work once the models were loaded (12 s to hear it, 9 s to
  translate, 23 to 30 s to voice it), and about 3 minutes on first use, when Whisper and NLLB load (and download) for
  about 2 minutes.
- The licences differ. NLLB and MMS-TTS are non-commercial only. Anyone making reels for a client or a paying channel
  could not use them, so they cannot be the silent default.

## Recommendation

Build **Hindi first, with Whisper (or Parakeet for English sources), NLLB-200 distilled 600M (`facebook/nllb-200-distilled-600M`), and Kokoro's Hindi voices.**

1. **Hearing the speech:** Parakeet when the source is English (already installed, gives word times). Whisper turbo when
   the source is another language.
2. **Translation:** NLLB-200 distilled 600M, run line by line (one caption line at a time, not the whole transcript), with
   `no_repeat_ngram_size=3` against loops. Measured: this stopped the Punjabi loop and the Hindi repeat, but it still makes
   word errors, so every translated line needs review. It needs a clear opt-in during installation that says it is for
   non-commercial use. M2M100 (MIT) can be the commercial fallback for Hindi only; its Hindi was close to NLLB's, but it took
   31.2 s for the Hindi against 8.8 s for NLLB line by line. M2M100 ran on the CPU and NLLB on the GPU (`mps`), so part of
   that gap is the device, not the model.
3. **Voice:** Kokoro `hf_alpha` or `hm_omega`. They were the clearest Hindi voices measured, Apache-licensed, and already
   installed with `--voice`.
4. **Fitting:** keep each translated line inside the time of the line it replaces: speed it up by at most 15%, and if it is
   still too long, let it borrow the following pause, and report the lines that could not fit.
5. **Music and room sound:** split the original into voice and the rest with `separate_audio` (issue #1), mute the
   original voice, and put the dub on its own audio track, so the music stays.
6. **Punjabi:** captions only for now, always flagged for review. No measured local option gives a usable Punjabi
   voice, and the Punjabi translation either looped (whole transcript) or dropped content (line by line). Revisit when IndicTrans2 and Indic Parler-TTS can be fetched without a login,
   or when MADLAD-400 has been measured.

Captions are the cheaper first step: translated captions need only steps 1 and 2 and are useful on their own.

## Tools it would add

```python
translate_captions(project: str, clip: str, to: str = "hi", engine: str = "nllb",
                   track: str | None = None) -> dict
    # Hears the clip, translates line by line, and places caption clips on a new track.
    # Returns the lines with their times, the engine and its licence, and a review flag for Punjabi.

dub_clip(project: str, clip: str, to: str = "hi", voice: str = "hf_alpha",
         keep_background: bool = True, max_speedup: float = 1.15) -> dict
    # translate_captions, then a Kokoro voice per line, fitted to the line's time,
    # on its own audio track; the original voice is muted (keep_background uses separate_audio).
    # Returns lines that did not fit and how much each overran.

dub_languages() -> dict
    # Which languages can be captioned and which can be voiced on this machine, with each model's licence.
```

Installation would be an opt-in `10x repair --dub` that downloads Whisper and NLLB (about 4 GB together) after showing the
licences. Nothing would download without that choice.

## Not checked

- Real recordings with noise, music, overlapping speakers or accents. The clip was clean synthetic speech.
- A listening test by Hindi or Punjabi speakers. The error rates only show that a machine can understand the voice.
- IndicConformer, IndicTrans2, Indic Parler-TTS (they need a Hugging Face login, which goes against "no key required"),
  and MADLAD-400 (3 billion parameters, not tried).
- Speed on a desk Mac. The runner is virtualised with 3 cores.
- Lip sync. It is out of scope; a dub would sound right but the mouths will not match.
