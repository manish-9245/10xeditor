"""Upscale a section of a video with Real-ESRGAN's compact general model (realesr-general-x4v3, BSD-3-Clause).

Runs in the optional upscale venv (PyTorch only), started by server.upscale():
  python upscale.py FFMPEG SRC START DUR OUT SCALE WEIGHTS WIDTH HEIGHT FPS   (WIDTH x HEIGHT = the size ffmpeg decodes to, rotation applied)
Decodes the section to RGB frames, runs the model (4x), resizes to the asked scale, and encodes H.264 with the section's sound.
Prints one JSON line: {"device", "frames", "seconds", "size"}.
"""
import json
import subprocess
import sys
import time

import numpy as np
import torch
import torch.nn.functional as F
from torch import nn


class SRVGGNetCompact(nn.Module):
    """Real-ESRGAN's compact network: 33 conv + PReLU layers at input size, a pixel shuffle to 4x, plus the input upsampled (nearest)."""

    def __init__(self, feat=64, convs=32, up=4):
        super().__init__()
        layers = [nn.Conv2d(3, feat, 3, 1, 1), nn.PReLU(feat)]
        for _ in range(convs):
            layers += [nn.Conv2d(feat, feat, 3, 1, 1), nn.PReLU(feat)]
        layers.append(nn.Conv2d(feat, 3 * up * up, 3, 1, 1))
        self.body = nn.ModuleList(layers)
        self.up = up
        self.shuffle = nn.PixelShuffle(up)

    def forward(self, x):
        out = x
        for m in self.body:
            out = m(out)
        return self.shuffle(out) + F.interpolate(x, scale_factor=self.up, mode="nearest")


def main():
    ffmpeg, src, start, dur, out, scale, weights, w, h, fps = sys.argv[1:11]
    scale, w, h = float(scale), int(w), int(h)
    dev = "mps" if torch.backends.mps.is_available() else "cuda" if torch.cuda.is_available() else "cpu"
    half = dev != "cpu"
    sd = torch.load(weights, map_location="cpu", weights_only=True)
    net = SRVGGNetCompact()
    net.load_state_dict(sd.get("params_ema") or sd["params"])
    net = net.eval().to(dev)
    if half:
        net = net.half()
    # ffmpeg applies the rotation flag while decoding, so frames come out the way people see them
    dec = subprocess.Popen([ffmpeg, "-v", "error", "-ss", start, "-t", dur, "-i", src, "-an", "-vf", f"fps={fps},scale={w}:{h}", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                           stdout=subprocess.PIPE)
    W, H = int(round(w * scale / 2)) * 2, int(round(h * scale / 2)) * 2
    enc = subprocess.Popen([ffmpeg, "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", fps, "-i", "-",
                            "-ss", start, "-t", dur, "-i", src, "-map", "0:v", "-map", "1:a?", "-c:v", "libx264", "-preset", "medium", "-crf", "16",
                            "-vf", "scale=out_color_matrix=bt709:out_range=tv", "-pix_fmt", "yuv420p",
                            "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv", "-c:a", "aac", "-b:a", "192k", "-shortest", "-movflags", "+faststart", out], stdin=subprocess.PIPE)
    n, t0, fb = 0, time.time(), w * h * 3
    with torch.inference_mode():
        while True:
            buf = dec.stdout.read(fb)
            if len(buf) < fb:
                break
            x = torch.from_numpy(np.frombuffer(buf, np.uint8).reshape(h, w, 3).copy()).permute(2, 0, 1)[None].to(dev)
            x = x.half() / 255 if half else x.float() / 255
            y = net(x)
            if (H, W) != y.shape[-2:]:
                y = F.interpolate(y.float(), size=(H, W), mode="bicubic", align_corners=False, antialias=True)
            y = (y.clamp(0, 1) * 255).round().byte()[0].permute(1, 2, 0).cpu().numpy()
            enc.stdin.write(y.tobytes())
            n += 1
    enc.stdin.close()
    dec.wait()
    if enc.wait() or dec.returncode or n == 0:
        sys.exit(f"upscale failed after {n} frames (decoder {dec.returncode}, encoder {enc.returncode})")
    print(json.dumps({"device": dev, "frames": n, "seconds": round(time.time() - t0, 2), "size": [W, H]}))


if __name__ == "__main__":
    main()
