# Translating and dubbing a video's speech: design note

Status: proposal for issue #14. Nothing here is built yet, and this change adds no dependency to 10xeditor.
The measurements come from `docs/dubbing-bench/bench.py`, run once on a GitHub Apple Silicon runner. The raw numbers are in
`docs/dubbing-bench/results-apple-silicon-runner.json`.

## What was measured

- **Machine:** GitHub `macos-latest` runner: Apple M1, virtualised, 3 cores, macOS 26. PyTorch used the GPU (`mps`) for
  translation. Whisper and both voice engines ran on the CPU. A desk Mac with more cores should be faster; this was not measured.
- **Clip:** 18.2 s of English speech made with Kokoro (`af_heart`) from a short cooking script. It is synthetic, so it is
  free to share. It is not a real, noisy recording.
- **Pipeline:** English speech → English text → Hindi and Punjabi text → Hindi and Punjabi speech.
- **Voice check:** each Hindi or Punjabi voice was transcribed back with Whisper and compared with the text it was given
  (character error rate, lower is better). This is a rough "can a machine understand it" check, not a listening test.
  Whisper's own Punjabi is weak, so the Punjabi number mixes the voice's errors with Whisper's.
- **Times:** every model was downloaded during the run, so "load" includes the download. The first translation and the first
  voice include warm-up; the second of each is closer to the steady speed.

## Comparison

### Speech to text (source language)

| Model | Size (download) | Licence | Login needed | Time on the 18.2 s clip | Measured quality |
|---|---|---|---|---|---|
| Whisper large-v3-turbo (`openai-whisper`) | about 1.5 GB | MIT | no | 18.1 s (CPU), load and download 53 s | 2.6% character errors against the script |
| Parakeet (already in 10xeditor) | already installed | CC-BY-4.0 | no | not run | English and European languages only, no Hindi or Punjabi |
| AI4Bharat IndicConformer 600M | not checked | not checked | **yes** (gated on Hugging Face) | not run | built for Indian languages |

For an English source, Parakeet is already enough; Whisper is needed when the *source* speech is Hindi or Punjabi.

### Translation (English to Hindi and Punjabi)

| Model | Size | Licence | Login | Hindi | Punjabi |
|---|---|---|---|---|---|
| NLLB-200 distilled 600M | about 2.5 GB | **CC-BY-NC-4.0 (non-commercial)** | no | 27.3 s with warm-up. Readable, with errors: "lentils" became "lens", "onion" became "garlic", one phrase repeated | 10.6 s. **Fell into a loop**: "some light" repeated five times |
| M2M100 418M | about 1.9 GB | MIT | no | 100.5 s. Readable, with errors: "lentils" became "lens", "cup" became "glass" | 103 s. **Unusable**: the output is an unrelated sentence about price lists |
| AI4Bharat IndicTrans2 en-indic dist-200M | not checked | MIT | **yes** (gated) | not run | not run |
| MADLAD-400 3B | 3 billion parameters, not downloaded | Apache-2.0 | no | not run | not run |

The full Hindi and Punjabi outputs are in the results file.

### Text to speech (target language)

| Model | Size | Licence | Login | Hindi | Punjabi |
|---|---|---|---|---|---|
| Kokoro 82M, voice `hf_alpha` (female) | about 0.3 GB, already installed with `--voice` | Apache-2.0 | no | 59.1 s for 21.1 s of speech (with warm-up), 1.9% errors when read back | no Punjabi voice |
| Kokoro 82M, voice `hm_omega` (male) | same | Apache-2.0 | no | 38.7 s for 21.5 s of speech, 3.2% errors | no Punjabi voice |
| MMS-TTS (`facebook/mms-tts-hin`, `-pan`) | about 0.15 GB each | **CC-BY-NC-4.0** | no | 14.6 s for 24.9 s of speech, 9.6% errors | 27.1 s for 30.6 s of speech, 69.7% errors (from the looping translation, and Whisper reads Punjabi poorly) |
| AI4Bharat Indic Parler-TTS | not checked | Apache-2.0 | **yes** (gated) | not run | listed as unofficial |

### What the numbers mean for a dub

- The Hindi voice runs **16 to 18% longer** than the English it replaces (21.1 to 21.5 s against 18.2 s). A dub has to fit
  each line back into its slot, by speeding it up a little or by letting it run into the next pause.
- On this machine, one 18 s clip took about 2 minutes once the models were downloaded, and about 6 minutes on first use.
- The licences differ. NLLB and MMS-TTS are non-commercial only. Anyone making reels for a client or a paying channel
  could not use them, so they cannot be the silent default.

## Recommendation

Build **Hindi first, with Whisper (or Parakeet for English sources), NLLB-200 600M, and Kokoro's Hindi voices.**

1. **Hearing the speech:** Parakeet when the source is English (already installed, gives word times). Whisper turbo when
   the source is another language.
2. **Translation:** NLLB-200 600M, run line by line (one caption line at a time, not the whole transcript), with
   `no_repeat_ngram_size=3` against loops. It needs a clear opt-in during installation that says it is for
   non-commercial use. M2M100 (MIT) can be the commercial fallback for Hindi only; its Hindi was close to NLLB's but four
   times slower here.
3. **Voice:** Kokoro `hf_alpha` or `hm_omega`. They were the clearest Hindi voices measured, Apache-licensed, and already
   installed with `--voice`.
4. **Fitting:** keep each translated line inside the time of the line it replaces: speed it up by at most 15%, and if it is
   still too long, let it borrow the following pause, and report the lines that could not fit.
5. **Music and room sound:** split the original into voice and the rest with `separate_audio` (issue #1), mute the
   original voice, and put the dub on its own audio track, so the music stays.
6. **Punjabi:** captions only for now, always flagged for review. No measured local option gives a usable Punjabi
   voice, and the Punjabi translation looped. Revisit when IndicTrans2 and Indic Parler-TTS can be fetched without a login,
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
