"""Kokoro TTS (local, free). usage: tts.py <out.wav> <voice> <speed> < text   (run with the kit venv python)"""
import os, re, shutil, sys, tempfile
import numpy as np, soundfile as sf
import espeakng_loader
from kokoro_onnx import Kokoro, EspeakConfig

KIT = os.environ.get("ANIM_KIT", os.path.expanduser("~/claude-animation-skills/kit"))
data = espeakng_loader.get_data_path()
if len(data) > 100:  # espeak-ng fails on very long data paths
    short = os.path.join(tempfile.gettempdir(), "kokoro-espeak-ng-data")
    if not os.path.exists(os.path.join(short, "phontab")):
        shutil.rmtree(short, ignore_errors=True); shutil.copytree(data, short)
    data = short
out, voice, speed = sys.argv[1], sys.argv[2], float(sys.argv[3])
k = Kokoro(os.path.join(KIT, "models/kokoro-v1.0.onnx"), os.path.join(KIT, "models/voices-v1.0.bin"),
           espeak_config=EspeakConfig(lib_path=espeakng_loader.get_library_path(), data_path=data))
text = sys.stdin.read().strip()
lang = "en-gb" if voice.startswith("b") else "en-us"
parts = [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", text) if s.strip()]
chunks, sr = [], 24000
for i, s in enumerate(parts):
    smp, sr = k.create(s, voice=voice, speed=speed, lang=lang)
    idx = np.where(np.abs(smp) > 0.01)[0]
    if len(idx):
        smp = smp[max(0, idx[0] - int(0.02 * sr)): idx[-1] + int(0.06 * sr)]
    chunks.append(smp)
    chunks.append(np.zeros(int(sr * (0.28 if s.endswith(("?", "!")) else 0.18)), dtype=smp.dtype))
sf.write(out, np.concatenate(chunks[:-1] if chunks else chunks), sr)
print(f"{voice} {sum(len(c) for c in chunks) / sr:.2f}s")
