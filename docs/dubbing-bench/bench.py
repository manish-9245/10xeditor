"""Measurements behind docs/dubbing-design.md. Not part of 10xeditor and not installed by it.

Makes a 20 s English clip (Kokoro voice, so it is free to share), then times each candidate step on this machine:
speech to text (Whisper), translation to Hindi and Punjabi (NLLB-200 distilled 600M, M2M100 418M), and text to speech
(Kokoro Hindi voices, MMS-TTS Hindi and Punjabi). NLLB is run two ways: the whole transcript at once, and sentence by sentence
with no_repeat_ngram_size=3 (the setting the design note recommends); the voices read the sentence-by-sentence version. Each
Hindi or Punjabi voice is cut at its pauses, transcribed back with Whisper and compared with the text it was given (character error rate, with
vowel signs and viramas kept), as a rough check that the speech is understandable. Every model load, download included, is timed.

  python -m venv v && v/bin/pip install -r requirements.txt && v/bin/python bench.py OUTDIR
"""
import json
import platform
import re
import urllib.request
import sys
import time
import unicodedata
from pathlib import Path

import numpy as np
import soundfile as sf
import torch

OUT = Path(sys.argv[1] if len(sys.argv) > 1 else "bench-out")
OUT.mkdir(parents=True, exist_ok=True)
DEV = "mps" if torch.backends.mps.is_available() else "cpu"
R = {"machine": f"{platform.platform()} {platform.machine()}", "torch_device": DEV, "steps": []}

SCRIPT = ("Welcome back to the channel. Today I am cooking a simple lentil curry that takes about thirty minutes. "
          "First, rinse one cup of red lentils and soak them while you chop an onion, two tomatoes and some ginger. "
          "Heat a spoon of oil, add cumin seeds, and fry the onion until it turns golden brown.")


def step(name, fn, **meta):
    t0 = time.time()
    out = fn()
    took = round(time.time() - t0, 2)
    R["steps"].append({"step": name, "seconds": took, **meta})
    print(f"{name}: {took}s {meta}", flush=True)
    return out


def cer(ref, hyp):
    # letters, marks and digits: str.isalnum() would drop Devanagari and Gurmukhi vowel signs and viramas (category M)
    norm = lambda s: "".join(c for c in unicodedata.normalize("NFC", s) if unicodedata.category(c)[0] in "LMN")  # noqa: E731
    a, b = norm(ref), norm(hyp)
    d = list(range(len(b) + 1))
    for i, x in enumerate(a, 1):
        p, d[0] = d[0], i
        for j, y in enumerate(b, 1):
            p, d[j] = d[j], min(d[j] + 1, d[j - 1] + 1, p + (x != y))
    return round(d[-1] / max(len(a), 1), 3)


# ---- source clip: English speech from Kokoro
from kokoro_onnx import Kokoro  # noqa: E402
KOK = "https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.0/"


def kokoro():
    for f in ("kokoro-v1.0.onnx", "voices-v1.0.bin"):
        if not (OUT / f).is_file():
            urllib.request.urlretrieve(KOK + f, OUT / f)
    return Kokoro(str(OUT / "kokoro-v1.0.onnx"), str(OUT / "voices-v1.0.bin"))


kok = step("load kokoro (download model files)", kokoro)
wav, sr = step("tts en kokoro af_heart (make the source clip)", lambda: kok.create(SCRIPT, voice="af_heart", speed=1.0, lang="en-us"))
sf.write(OUT / "source_en.wav", wav, sr)
R["source_seconds"] = round(len(wav) / sr, 2)

# ---- speech to text
import whisper  # noqa: E402
wm = step("load whisper large-v3-turbo", lambda: whisper.load_model("turbo", device="cpu"))
src_text = step("asr en whisper turbo", lambda: wm.transcribe(str(OUT / "source_en.wav"), language="en", fp16=False)["text"].strip())
R["asr_en_text"] = src_text
R["asr_en_cer"] = cer(SCRIPT.lower(), src_text.lower())

# ---- translation
from transformers import AutoModelForSeq2SeqLM, AutoTokenizer, M2M100ForConditionalGeneration, M2M100Tokenizer  # noqa: E402
trans = {}
nt = step("load nllb-200 tokenizer", lambda: AutoTokenizer.from_pretrained("facebook/nllb-200-distilled-600M", src_lang="eng_Latn"))
nm = step("load nllb-200-distilled-600M", lambda: AutoModelForSeq2SeqLM.from_pretrained("facebook/nllb-200-distilled-600M").to(DEV))
for code, lang in (("hin_Deva", "hi"), ("pan_Guru", "pa")):
    def go(code=code):
        x = nt(src_text, return_tensors="pt").to(DEV)
        y = nm.generate(**x, forced_bos_token_id=nt.convert_tokens_to_ids(code), max_new_tokens=400)
        return nt.batch_decode(y, skip_special_tokens=True)[0]
    trans[f"nllb_{lang}"] = step(f"mt en->{lang} nllb-600M", go)
sentences = [x for x in re.split(r"(?<=[.!?])\s+", src_text) if x.strip()]
for code, lang in (("hin_Deva", "hi"), ("pan_Guru", "pa")):
    def go_lines(code=code):
        out = []
        for line in sentences:
            x = nt(line, return_tensors="pt").to(DEV)
            y = nm.generate(**x, forced_bos_token_id=nt.convert_tokens_to_ids(code), max_new_tokens=200, no_repeat_ngram_size=3)
            out.append(nt.batch_decode(y, skip_special_tokens=True)[0])
        return " ".join(out)
    trans[f"nllb_{lang}_lines"] = step(f"mt en->{lang} nllb-600M sentence by sentence, no_repeat_ngram_size=3", go_lines, sentences=len(sentences))
mt = step("load m2m100 tokenizer", lambda: M2M100Tokenizer.from_pretrained("facebook/m2m100_418M", src_lang="en"))
# M2M100 runs on the CPU: on MPS it returned empty strings in one run of this script
mm = step("load m2m100_418M", lambda: M2M100ForConditionalGeneration.from_pretrained("facebook/m2m100_418M"))
for lang in ("hi", "pa"):
    def go(lang=lang):
        x = mt(src_text, return_tensors="pt")
        out = mt.batch_decode(mm.generate(**x, forced_bos_token_id=mt.get_lang_id(lang), max_new_tokens=400), skip_special_tokens=True)[0]
        if not out.strip():
            raise RuntimeError(f"m2m100 returned an empty {lang} translation")
        return out
    trans[f"m2m_{lang}"] = step(f"mt en->{lang} m2m100-418M", go)
R["translations"] = trans

# ---- text to speech, then Whisper back to text to check it is understandable
from transformers import VitsModel  # noqa: E402


def pieces(path, longest=8.0):
    """Cut a voice file at its pauses into pieces of at most about `longest` seconds. Whisper writes at most 224 tokens per
    30 s window, and Hindi or Punjabi text uses many tokens, so one pass over 20 s of speech dropped its last sentence."""
    import numpy as np
    a, sr = sf.read(str(path), dtype="float32")
    a = a if a.ndim == 1 else a.mean(axis=1)
    hop = int(sr * 0.02)
    rms = np.array([float(np.sqrt(np.mean(a[i:i + hop] ** 2))) for i in range(0, len(a), hop)] or [0.0])
    quiet = rms < 0.03 * (rms.max() or 1.0)
    cuts, start, run = [], 0, 0
    for k, q in enumerate(quiet):
        run = run + 1 if q else 0
        since = (k * hop - start) / sr
        if run * 0.02 >= 0.2 and since >= longest * 0.5:
            cuts.append(k * hop - run * hop // 2)
            start, run = cuts[-1], 0
        elif since >= longest:   # no pause long enough: cut at the quietest 20 ms of this piece's second half
            lo = start // hop + int(longest * 0.5 / 0.02)
            cuts.append((lo + int(np.argmin(rms[lo:k + 1]))) * hop)
            start, run = cuts[-1], 0
    out = []
    for n, (x, y) in enumerate(zip([0, *cuts], [*cuts, len(a)])):
        if float(np.abs(a[x:y]).max(initial=0.0)) < 0.03 * float(np.abs(a).max()):
            continue   # only silence: Whisper tends to invent words for it
        q = Path(path).with_name(f"{Path(path).stem}.part{n}.wav")
        sf.write(q, a[x:y], sr)
        out.append(q)
    return out


def back(path, lang, ref):
    heard = " ".join(wm.transcribe(str(q), language=lang, fp16=False)["text"].strip() for q in pieces(path))
    R.setdefault("heard_back", {})[Path(path).name] = heard
    return cer(ref, heard)


for voice in ("hf_alpha", "hm_omega"):
    w, s_ = step(f"tts hi kokoro {voice}", lambda voice=voice: kok.create(trans["nllb_hi_lines"], voice=voice, speed=1.0, lang="hi"))
    p = OUT / f"hi_kokoro_{voice}.wav"
    sf.write(p, w, s_)
    R["steps"][-1].update(audio_seconds=round(len(w) / s_, 2), whisper_back_cer=back(p, "hi", trans["nllb_hi_lines"]))
for lang, mid in (("hi", "facebook/mms-tts-hin"), ("pa", "facebook/mms-tts-pan")):
    tok, vm = step(f"load {mid}", lambda mid=mid: (AutoTokenizer.from_pretrained(mid), VitsModel.from_pretrained(mid)))
    text = trans[f"nllb_{lang}_lines"]
    if getattr(tok, "is_uroman", False):
        import uroman as ur
        text_in = ur.Uroman().romanize_string(text)
    else:
        text_in = text

    def go(vm=vm, tok=tok, text_in=text_in):
        with torch.no_grad():
            return vm(**tok(text_in, return_tensors="pt")).waveform[0].numpy()
    w = step(f"tts {lang} {mid}", go)
    p = OUT / f"{lang}_mms.wav"
    sf.write(p, w, vm.config.sampling_rate)
    R["steps"][-1].update(audio_seconds=round(len(w) / vm.config.sampling_rate, 2), whisper_back_cer=back(p, lang, text))

(OUT / "results.json").write_text(json.dumps(R, ensure_ascii=False, indent=1))
print("RESULTS " + json.dumps(R, ensure_ascii=False))
