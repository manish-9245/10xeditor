"""Score audio files with Meta's Audiobox Aesthetics model (runs in its own venv, see install.sh --judge).

Usage: python judge.py FFMPEG CHECKPOINT FILE [FILE ...]
Prints one JSON object: {"device": ..., "scores": [{"PQ": .., "PC": .., "CE": .., "CU": ..}, ...]}
Each file is decoded by ffmpeg to 16 kHz mono float32 so no torchaudio audio backend is needed.
"""
import json
import subprocess
import sys

import numpy as np
import torch
from audiobox_aesthetics.infer import AesPredictor

SR = 16000


def decode(ffmpeg: str, path: str) -> torch.Tensor:
    r = subprocess.run([ffmpeg, "-v", "error", "-i", path, "-vn", "-ac", "1", "-ar", str(SR), "-f", "f32le", "-"],
                       capture_output=True, timeout=600)
    if r.returncode or not r.stdout:
        raise RuntimeError(f"could not decode {path}: {r.stderr.decode(errors='replace')[-300:]}")
    return torch.from_numpy(np.frombuffer(r.stdout, dtype=np.float32).copy()).unsqueeze(0)


def main() -> None:
    ffmpeg, ckpt, files = sys.argv[1], sys.argv[2], sys.argv[3:]
    pred = AesPredictor(checkpoint_pth=ckpt, data_col="path")
    rows = pred.forward([{"path": decode(ffmpeg, f), "sample_rate": SR} for f in files])
    print(json.dumps({"device": str(pred.device), "scores": [{k: round(float(v), 3) for k, v in r.items()} for r in rows]}))


if __name__ == "__main__":
    main()
