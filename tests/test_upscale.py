"""upscale: input checks always; with the optional install (TENX_HOME/upscale-venv + the model), a 0.5 s section of a 576x1024 clip is
upscaled 2x and compared with a plain lanczos resize against the 1152x2048 original it was made from.

Run: python3 tests/test_upscale.py   (needs ffmpeg; the upscale part runs only where `10x repair --upscale` was done, else it is skipped)
"""
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parent.parent
SCRATCH = Path(tempfile.mkdtemp(prefix="10x-upscale-"))
os.environ["KDENLIVE_PRO_ROOT"] = str(SCRATCH / "projects")
sys.path.insert(0, str(REPO / "mcp" / "kdenlive-pro"))
import server as s  # noqa: E402

N = 0


def ok(cond, msg):
    global N
    assert cond, msg
    N += 1


def err(fn, want, *args, **kw):
    try:
        fn(*args, **kw)
    except (ValueError, RuntimeError) as e:
        ok(want in str(e), f"expected {want!r} in {e}")
        return
    ok(False, f"expected an error with {want!r}")


def ff(*args):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args], check=True)


gt = str(SCRATCH / "gt.mp4")
low = str(SCRATCH / "low.mp4")
ff("-f", "lavfi", "-i", "testsrc2=size=1152x2048:rate=30:duration=1", "-f", "lavfi", "-i", "sine=frequency=330:duration=1",
   "-c:v", "libx264", "-crf", "12", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", gt)
ff("-i", gt, "-vf", "scale=576:1024:flags=area", "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "copy", low)
tone = str(SCRATCH / "tone.wav")
ff("-f", "lavfi", "-i", "sine=frequency=440:duration=1", tone)

s.new_project("up", width=1080, height=1920, fps="30/1")
a = s.ingest("up", low)["asset"]
t = s.ingest("up", tone)["asset"]

err(s.upscale, "scale must", "up", a, 8)
err(s.upscale, "start_s", "up", a, 2, -1)
err(s.upscale, "dur_s", "up", a, 2, 0, 0)
err(s.upscale, "not a video", "up", t)
still = str(SCRATCH / "still.png")
ff("-f", "lavfi", "-i", "testsrc2=size=576x1024", "-frames:v", "1", still)
err(s.upscale, "not a video", "up", s.ingest("up", still)["asset"])   # a photo is refused too
err(s.upscale, "past the end", "up", a, 2, 5)
err(s.upscale, "4096", "up", s.ingest("up", gt)["asset"], 4)
long_ = str(SCRATCH / "long.mp4")
ff("-f", "lavfi", "-i", "testsrc=size=320x240:rate=10:duration=31", "-c:v", "libx264", "-pix_fmt", "yuv420p", long_)
err(s.upscale, "at most 30 s", "up", s.ingest("up", long_)["asset"])

py = s.UPSCALE_VENV / "bin" / "python"
installed = py.is_file() and subprocess.run([str(py), "-c", "import torch"], capture_output=True).returncode == 0 and s.UPSCALE_MODEL.is_file()
if not installed:
    err(s.upscale, "10x repair --upscale", "up", a, 2, 0, 0.5)
    print("  SKIP: AI upscaling not installed here, so the upscale itself did not run")
else:
    r = s.upscale("up", a, 2, 0, 0.5)
    ok(r["size"] == "1152x2048" and r["frames"] == 15, f"0.5 s at 30 fps -> 15 frames of 1152x2048: {r}")
    p = s.load("up")
    up = p["assets"][r["asset"]]
    ok(up["kind"] == "video" and up["has_audio"] and (up["w"], up["h"]) == (1152, 2048), "the result is a new video asset with sound")
    ok(abs(up["dur"] - 0.5) < 0.1, f"the new asset lasts the section: {up['dur']}")

    def gray(path, t_):
        raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", str(t_), "-i", path, "-frames:v", "1", "-s", "1152x2048", "-f", "rawvideo",
                              "-pix_fmt", "gray", "-"], capture_output=True, check=True).stdout
        return np.frombuffer(raw, np.uint8).reshape(2048, 1152).astype(float)
    lz = str(SCRATCH / "lanczos.mp4")
    ff("-i", low, "-t", "0.5", "-vf", "scale=1152:2048:flags=lanczos", "-c:v", "libx264", "-crf", "16", "-pix_fmt", "yuv420p", lz)

    def detail(x):  # variance of the Laplacian: higher = sharper
        return np.var(4 * x[1:-1, 1:-1] - x[:-2, 1:-1] - x[2:, 1:-1] - x[1:-1, :-2] - x[1:-1, 2:])

    def psnr(x, y):
        return 10 * np.log10(255 ** 2 / np.mean((x - y) ** 2))
    g, u, l_ = gray(gt, 0.3), gray(up["path"], 0.3), gray(lz, 0.3)
    print(f"  detail: original {detail(g):.0f}, upscaled {detail(u):.0f}, lanczos {detail(l_):.0f}; PSNR vs original: "
          f"upscaled {psnr(u, g):.2f} dB, lanczos {psnr(l_, g):.2f} dB; {r['seconds_per_second_of_video']} s per second of video on {r['device']}")
    ok(detail(u) > 1.3 * detail(l_), "the upscale is visibly sharper than a lanczos resize")
    ok(psnr(u, g) > psnr(l_, g) - 0.5, "and no further from the original than lanczos")

shutil.rmtree(SCRATCH, ignore_errors=True)
print(f"upscale OK ({N} assertions)")
print(f"ASSERTIONS {N}")
