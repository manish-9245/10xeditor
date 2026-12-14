"""Mac runner check for issue #9: render every ec_transition style and ec_region_fx effect once on generated footage.

For each style it renders with and without the effect and measures how much the picture changed (mean absolute
difference, 0-255) inside the effect window, so a no-op shows up as ~0. Writes contact sheets and prints RESULT JSON.
Usage: python fx_check.py <repo checkout> <outdir>
"""
import json, os, subprocess, sys
from pathlib import Path

repo, out = Path(sys.argv[1]), Path(sys.argv[2])
out.mkdir(parents=True, exist_ok=True)
os.environ["KDENLIVE_PRO_ROOT"] = str(out / "projects")
sys.path.insert(0, str(repo / "mcp" / "kdenlive-pro"))
import numpy as np  # noqa: E402
import server as s  # noqa: E402

W, H = 640, 360


def gen(path, src):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", src, "-t", "3", "-r", "25", "-pix_fmt", "yuv420p", str(path)], check=True)


A, B = out / "a.mp4", out / "b.mp4"
gen(A, f"testsrc2=s={W}x{H}:r=25")
gen(B, f"mandelbrot=s={W}x{H}:r=25,hue=h=t*40")


def frame(video, t):
    raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.3f}", "-i", str(video), "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                         capture_output=True, check=True).stdout
    return np.frombuffer(raw, np.uint8).reshape(H, W, 3).astype(np.int16)


def project(name, two=True):
    s.new_project(name, W, H, "25/1")
    a = s.ingest(name, str(A))["asset"]
    s.add_clip(name, a, "V1", 0, dur_s=2 if two else 3)
    if two:
        b = s.ingest(name, str(B))["asset"]
        s.add_clip(name, b, "V1", 2, dur_s=2)


def label(path, text):
    """Write a label in the top-left corner (Homebrew's ffmpeg has no drawtext)."""
    from PIL import Image, ImageDraw, ImageFont
    im = Image.open(path).convert("RGB")
    d = ImageDraw.Draw(im)
    f = ImageFont.load_default(size=22)
    x0, y0, x1, y1 = d.textbbox((8, 8), text, font=f)
    d.rectangle((x0 - 4, y0 - 4, x1 + 4, y1 + 4), fill=(0, 0, 0))
    d.text((8, 8), text, font=f, fill=(255, 255, 0))
    im.save(path)


def sheet(rows, dst):
    # rows: [(label, video, [t...])]; one row of frames per style, label burnt in
    tiles = []
    for name_, video, ts in rows:
        row = out / f"row_{name_}.png"
        inputs, filt = [], []
        for i, t in enumerate(ts):
            inputs += ["-ss", f"{t:.3f}", "-i", str(video)]
            filt.append(f"[{i}:v]scale=256:-2,trim=end_frame=1[f{i}]")
        filt.append("".join(f"[f{i}]" for i in range(len(ts))) + f"hstack=inputs={len(ts)}[r]")
        subprocess.run(["ffmpeg", "-v", "error", "-y", *inputs, "-filter_complex", ";".join(filt), "-map", "[r]", "-frames:v", "1", str(row)], check=True)
        label(row, name_)
        tiles.append(row)
    args = sum((["-i", str(t)] for t in tiles), [])
    subprocess.run(["ffmpeg", "-v", "error", "-y", *args, "-filter_complex", "".join(f"[{i}:v]" for i in range(len(tiles))) + f"vstack=inputs={len(tiles)}", str(dst)], check=True)


res = {"transitions": {}, "region": {}}
project("plain2")
plain2 = s.render("plain2")["file"]
rows = [("none", plain2, [1.8, 1.9, 2.0, 2.1, 2.2])]
for st in s._EC_TRANS_STYLES:
    name = f"tr_{st}"
    project(name)
    try:
        s.ec_transition(name, 2.0, st, 0.6)
        f = s.render(name)["file"]
        d = float(np.mean([np.abs(frame(f, t) - frame(plain2, t)).mean() for t in (1.9, 2.0, 2.1)]))
        res["transitions"][st] = {"diff": round(d, 1)}
        rows.append((st, f, [1.8, 1.9, 2.0, 2.1, 2.2]))
    except Exception as e:  # noqa: BLE001
        res["transitions"][st] = {"error": str(e)[:300]}
    print(st, res["transitions"][st], flush=True)
sheet(rows, out / "transitions.jpg")

project("plain1", two=False)
plain1 = s.render("plain1")["file"]
rows = [("none", plain1, [0.6, 1.0, 1.4])]
yy, xx = np.mgrid[0:H, 0:W]
inside = ((xx - W / 2) / (W * 0.25)) ** 2 + ((yy - H / 2) / (H * 0.2)) ** 2 <= 1
for fx in s._EC_REGION_FX:
    name = f"rg_{fx}"
    project(name, two=False)
    try:
        s.ec_region_fx(name, 0.5, 1.0, fx, 50, 50, 50, 40)
        f = s.render(name)["file"]
        dd = np.abs(frame(f, 1.0) - frame(plain1, 1.0)).mean(axis=2)
        res["region"][fx] = {"diff_inside": round(float(dd[inside].mean()), 1), "diff_outside": round(float(dd[~inside].mean()), 1)}
        rows.append((fx, f, [0.6, 1.0, 1.4]))
    except Exception as e:  # noqa: BLE001
        res["region"][fx] = {"error": str(e)[:300]}
    print(fx, res["region"][fx], flush=True)
sheet(rows, out / "region.jpg")

try:   # a song whose uploaded (not auto-generated) English captions are public
    y = s.youtube_lyrics("dQw4w9WgXcQ", ["en"])
    res["lyrics"] = {k: y[k] for k in ("language", "auto_generated", "n_lines")} | {"first": y["lines"][:4]}
    project("lyr", two=False)
    s.add_lyrics("lyr", "dQw4w9WgXcQ", song_start_s=0, song_in_s=y["lines"][0]["start_s"], dur_s=20, languages=["en"])
    p = s.load("lyr")
    fr = p["fps"][0] / p["fps"][1]
    placed = sorted((c["start"] / fr, c["text"]["text"]) for t in p["tracks"] for c in t["clips"] if c.get("text"))
    want = [(round(l["start_s"] - y["lines"][0]["start_s"], 2), l["text"]) for l in y["lines"] if 0 <= l["start_s"] - y["lines"][0]["start_s"] < 20]
    res["lyrics"]["placed_vs_caption_s"] = [[round(a[0], 2), b[0], a[1][:30]] for a, b in zip(placed, want)]
except Exception as e:  # noqa: BLE001
    res["lyrics"] = {"error": str(e)[:300]}
print("RESULT " + json.dumps(res))
# 194413
