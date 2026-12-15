"""Stem separation worker for kdenlive-pro's separate_audio tool. Runs inside the optional stems venv (~/.10xeditor/stems-venv), never the main one.

usage: python stems.py IN.f32 CHANNELS RATE OUT_DIR MODEL STEM[,STEM...]
IN.f32 is raw interleaved float32 PCM (the MCP server decodes the media with ffmpeg first, so no audio backend is needed here).
Writes OUT_DIR/<stem>.f32 in the same layout and prints one JSON line: {"model", "device", "stems": {name: file}, "seconds"}.
"""
import json
import sys
import time

import numpy as np
import torch
from demucs.apply import apply_model
from demucs.pretrained import get_model


def main() -> None:
    src, ch, rate, out, model_name, want = sys.argv[1], int(sys.argv[2]), int(sys.argv[3]), sys.argv[4], sys.argv[5], sys.argv[6].split(",")
    t0 = time.time()
    model = get_model(model_name)
    if rate != model.samplerate or ch != model.audio_channels:
        raise SystemExit(f"expected {model.audio_channels} channels at {model.samplerate} Hz, got {ch} at {rate}")
    device = "mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu"
    x = torch.from_numpy(np.fromfile(src, dtype=np.float32).reshape(-1, ch).T.copy())
    ref = x.mean(0)
    mean, std = ref.mean(), ref.std() + 1e-8
    with torch.no_grad():
        y = apply_model(model, ((x - mean) / std)[None], device=device, split=True, overlap=0.25, progress=False)[0] * std + mean
    parts = dict(zip(model.sources, y))           # htdemucs: drums, bass, other, vocals
    if "instrumental" in want:   # the mix minus the vocals, so vocals + instrumental always add back to the source exactly
        parts["instrumental"] = x.to(y.device) - parts["vocals"]
    files = {}
    for name in want:
        if name not in parts:
            raise SystemExit(f"model {model_name} has no stem {name!r}; it has {', '.join(model.sources)} and instrumental")
        f = f"{out}/{name}.f32"
        parts[name].T.contiguous().cpu().numpy().astype(np.float32).tofile(f)
        files[name] = f
    print(json.dumps({"model": model_name, "device": device, "stems": files, "seconds": round(time.time() - t0, 2)}))


if __name__ == "__main__":
    main()
