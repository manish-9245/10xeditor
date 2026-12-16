"""Render one preview image per add_title style and per ec_transition style, plus a contact sheet for each.

Titles are shown at rest after they have animated in; transitions are shown just before the cut, where the effect is half way to its peak.
The background is a neutral gradient with a faint grid (so warps and blurs are visible). --plates A B uses two pictures instead, which is how
each style was checked on a real cut. Needs melt and ffmpeg, and EffectCraft (macOS) for every style except the four MLT titles.

  python tools/render_previews.py                      # all styles into docs/previews/
  python tools/render_previews.py --kind transitions --only twirl,roll
  python tools/render_previews.py --plates a.jpg b.jpg --out /tmp/real
"""
import argparse
import json
import os
import shutil
import subprocess
import sys
import tempfile
import traceback
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
ap = argparse.ArgumentParser(description=__doc__.splitlines()[0])
ap.add_argument("--out", default=str(REPO / "docs" / "previews"))
ap.add_argument("--kind", choices=["titles", "transitions", "all"], default="all")
ap.add_argument("--only", default="", help="comma-separated style names")
ap.add_argument("--plates", nargs=2, metavar=("A", "B"), help="two pictures to use instead of the gradient")
ap.add_argument("--size", default="640x360", help="preview size WxH")
ap.add_argument("--keep", action="store_true", help="keep the scratch projects")
args = ap.parse_args()

work = Path(tempfile.mkdtemp(prefix="10x-previews-")).resolve()
os.environ["KDENLIVE_PRO_ROOT"] = str(work / "projects")
sys.path.insert(0, str(REPO / "mcp" / "kdenlive-pro"))
import server as s  # noqa: E402

out = Path(args.out).expanduser().resolve()
out.mkdir(parents=True, exist_ok=True)
PW, PH = (int(v) for v in args.size.lower().split("x"))
only = {x.strip() for x in args.only.split(",") if x.strip()}
W, H, FPS = 1920, 1080, 30


def ff(*a):
    r = subprocess.run([s.exe("ffmpeg"), "-v", "error", "-y", *map(str, a)], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(r.stderr[-400:])


def plate(i: int, dur: float) -> Path:
    """Background clip i (0 or 1) of dur seconds, made once and reused by every preview."""
    p = work / f"plate{i}_{dur:g}.mp4"
    if p.is_file():
        return p
    if args.plates:
        ff("-loop", 1, "-i", args.plates[i], "-t", dur, "-vf",
           f"scale={W}:{H}:force_original_aspect_ratio=increase,crop={W}:{H},zoompan=z='1+0.06*on/{int(dur * FPS)}':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s={W}x{H}:fps={FPS}",
           "-c:v", "libx264", "-crf", 16, "-pix_fmt", "yuv420p", p)
    else:  # neutral: cool grey-blue, then warm grey-sand, each with a faint grid
        c0, c1, g = (("0x2f3642", "0x8b95a3", 120) if i == 0 else ("0x5e5248", "0xbdb1a0", 90))
        ff("-f", "lavfi", "-i", f"gradients=s={W}x{H}:c0={c0}:c1={c1}:x0=0:y0=0:x1={W}:y1={H}:d={dur}:r={FPS}:speed=0.004",
           "-vf", f"drawgrid=w={g}:h={g}:t=2:c=white@0.22", "-t", dur, "-c:v", "libx264", "-crf", 16, "-pix_fmt", "yuv420p", p)
    return p


def grab(video: str, t: float, dst: Path):
    ff("-ss", f"{t:.3f}", "-i", video, "-frames:v", 1, "-vf", f"scale={PW}:{PH}", dst)


def sheet(files: list[Path], dst: Path, cols: int = 4):
    """Contact sheet with the style name on each tile (Pillow if present, else ffmpeg's tile filter without names)."""
    if not files:
        return
    try:
        from PIL import Image, ImageDraw, ImageFont
        tw, th = PW // 2, PH // 2
        rows = (len(files) + cols - 1) // cols
        im = Image.new("RGB", (cols * tw, rows * (th + 26)), (20, 20, 20))
        d = ImageDraw.Draw(im)
        try:
            font = ImageFont.load_default(size=16)
        except TypeError:
            font = ImageFont.load_default()
        for k, f in enumerate(files):
            x, y = (k % cols) * tw, (k // cols) * (th + 26)
            im.paste(Image.open(f).convert("RGB").resize((tw, th)), (x, y + 26))
            d.text((x + 6, y + 5), f.stem.split("_", 1)[1], fill=(255, 210, 0), font=font)
        im.save(dst, quality=88)
    except ImportError:
        lst = work / "sheet.txt"
        lst.write_text("".join(f"file '{f}'\n" for f in files))
        rows = (len(files) + cols - 1) // cols
        ff("-f", "concat", "-safe", 0, "-i", lst, "-vf", f"scale={PW // 2}:{PH // 2},tile={cols}x{rows}", "-frames:v", 1, dst)


def title_preview(style: str) -> Path:
    name = f"t_{style}"
    s.new_project(name, W, H, f"{FPS}/1")
    s.add_clip(name, s.ingest(name, str(plate(0, 4)))["asset"], "V1", 0, 0, 4)
    text = "1,250 views" if style == "count_up" else "Make it move"
    s.add_title(name, text, 0.2, 3.2, style=style, subtitle="A short subtitle", color="#ffffff", accent="#ff4d3d")
    f = s.render(name, start_s=0, end_s=4)["file"]
    dst = out / f"title_{style}.png"
    grab(f, 2.2, dst)
    return dst


def transition_preview(style: str) -> Path:
    name = f"x_{style}"
    s.new_project(name, W, H, f"{FPS}/1")
    s.add_clip(name, s.ingest(name, str(plate(0, 2)))["asset"], "V1", 0, 0, 2)
    s.add_clip(name, s.ingest(name, str(plate(1, 2)))["asset"], "V1", 2, 0, 2)
    s.ec_transition(name, 2.0, style=style, dur_s=0.6)
    f = s.render(name)["file"]
    dst = out / f"transition_{style}.png"
    grab(f, 2.0 - 0.6 * 0.17, dst)
    return dst


done, failed = {"titles": [], "transitions": []}, {}
jobs = []
if args.kind in ("titles", "all"):
    jobs += [("titles", st, title_preview) for st in s.TITLE_STYLES]
if args.kind in ("transitions", "all"):
    jobs += [("transitions", st, transition_preview) for st in s._EC_TRANS]
unknown = sorted(only - {st for _, st, _ in jobs})
if unknown:
    shutil.rmtree(work, ignore_errors=True)
    sys.exit(f"unknown style for --kind {args.kind}: {', '.join(unknown)}")
try:
    for kind, st, fn in jobs:
        if only and st not in only:
            continue
        try:
            done[kind].append(fn(st))
            print(f"ok   {kind[:-1]:10s} {st}", flush=True)
        except Exception as e:  # noqa: BLE001
            failed[f"{kind[:-1]} {st}"] = str(e)[-300:]   # flip_3d is both a title and a transition
            print(f"FAIL {kind[:-1]:10s} {st}: {str(e)[-300:]}", flush=True)
            traceback.print_exc()
    for kind, files in done.items():
        if files and not only:
            sheet(files, out / f"contact_sheet_{kind}.jpg")
finally:
    if args.keep:
        print("scratch kept in", work)
    else:
        shutil.rmtree(work, ignore_errors=True)
print("RESULT " + json.dumps({"titles": len(done["titles"]), "transitions": len(done["transitions"]), "failed": failed}))
sys.exit(1 if failed else 0)
