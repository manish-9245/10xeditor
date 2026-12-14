"""track_points and tracked_caption (issue #10).

On Linux (or a Mac without the helper) a stand-in apple-vision prints a known face path, so the Python side, the keyframes and the
melt render are checked: the caption must follow the point, and a second call reuses the saved track. The real helper (hand, body
and face on real photos) is checked on a Mac by bench/tracking_check.py, outside this test.
Run: python tests/test_tracking.py
"""
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRATCH = Path(tempfile.mkdtemp(prefix="10x-track-"))
os.environ["KDENLIVE_PRO_ROOT"] = str(SCRATCH / "projects")
os.environ["TENX_HOME"] = str(SCRATCH / "tenx")
(SCRATCH / "tenx").mkdir()
sys.path.insert(0, str(REPO / "mcp" / "kdenlive-pro"))
import server as s  # noqa: E402

n = 0


def ok(cond, msg):
    global n
    assert cond, msg
    n += 1


def raises(fn, *a, contains="", **kw):
    try:
        fn(*a, **kw)
    except Exception as e:  # noqa: BLE001
        ok(contains.lower() in str(e).lower(), f"expected {contains!r} in {e!r}")
        return
    ok(False, f"{fn.__name__} did not raise")


FAKE = '''#!/usr/bin/env python3
import json, sys
a = sys.argv[1:]
if a[0] != "track":
    print(json.dumps({"error": "unknown command " + a[0]})); sys.exit(1)
if MODE == "old":
    print(json.dumps({"error": "unknown command track"})); sys.exit(1)
fps, st, du = float(a[3]), float(a[4]), float(a[5]) or 4.0
fr = []
for i in range(round(du * fps)):
    t = round(st + i / fps, 3)
    x = 0.3 + 0.4 * (t / 4.0)          # the face moves from 30% to 70% across the 4 s clip
    pts = {} if 0.999 <= t < 1.299 else {"center": [round(x, 3), 0.4, 0.99], "box": [x - 0.05, 0.33, 0.1, 0.14]}
    fr.append({"t": t, "n": 1 if pts else 0, "points": pts})
print(json.dumps({"kind": a[2], "fps": fps, "frames": len(fr), "found": sum(1 for f in fr if f["points"]), "track": fr}))
'''


def fake(mode):
    s.APPLE.write_text(FAKE.replace("MODE ==", repr(mode) + " =="))
    s.APPLE.chmod(s.APPLE.stat().st_mode | stat.S_IEXEC)


try:
    ff = s.exe("ffmpeg")
    vid, img = SCRATCH / "dark.mp4", SCRATCH / "still.png"
    subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", "color=c=0x101418:s=640x360:r=25:d=4", "-pix_fmt", "yuv420p", str(vid)], check=True)
    subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=64x64", "-frames:v", "1", str(img)], check=True)
    s.new_project("trk", 640, 360, "25/1")
    va = s.ingest("trk", str(vid))["asset"]
    ia = s.ingest("trk", str(img))["asset"]
    vc = s.add_clip("trk", va, "V1", 0)["clips"][0]

    raises(s.track_points, "trk", va, kind="foot", contains="hand, body or face")
    raises(s.track_points, "trk", va, fps=0, contains="fps must be 1-30")
    raises(s.track_points, "trk", va, start_s=-1, contains="start_s")
    raises(s.track_points, "trk", va, start_s=9, contains="past the end")
    raises(s.track_points, "trk", ia, contains="video asset")
    raises(s.track_points, "trk", "a99", contains="no asset")
    raises(s.track_points, "trk", va, contains="10x repair")            # no helper at all
    fake("old")
    raises(s.track_points, "trk", va, contains="predates tracking")
    fake("new")
    tp = s.track_points("trk", va, "face", fps=10)
    ok(tp["frames"] == 40 and tp["found"] == 37 and tp["coverage"] == 0.925, f"coverage counted: {tp['frames']} {tp['found']} {tp['coverage']}")
    ok(tp["anchor"][0][1] == 0.3 and tp["anchor"][10][1] is None, "anchor is the face centre, null where nothing was found")
    ok(Path(tp["file"]).exists() and "track" not in tp, "full track saved to a file, not returned by default")
    fake("old")   # a second call with the same settings reuses the saved track and does not run the helper
    ok(s.track_points("trk", va, "face", fps=10)["anchor"] == tp["anchor"], "saved track reused")
    os.utime(vid, (1, 1))   # the source changed: the helper runs again
    raises(s.track_points, "trk", va, "face", fps=10, contains="predates tracking")
    fake("new")
    # a hand half out of frame: thumb and index tips hidden, other joints found -> the middle of the joints found
    ok(s._anchor("hand", {"thumb_tip": [0.5, 0.1, 0.7], "index_tip": [0.6, 0.2, 0.8]}) == [0.55, 0.15], "hand anchor between the two tips")
    ok(s._anchor("hand", {"thumb_ip": [0.58, 0.06, 0.4], "index_mcp": [0.6, 0.0, 0.3]}) == [0.59, 0.03], "partial hand falls back to the middle")
    ok(s._anchor("body", {"left_shoulder": [0.4, 0.5, 0.9], "right_shoulder": [0.6, 0.5, 0.9]}) == [0.5, 0.5], "body seen without a nose")
    ok(s._anchor("hand", {}) is None, "nothing found stays empty")
    raises(s.tracked_caption, "trk", vc, "x", side="up", contains="side must be")
    cap = s.tracked_caption("trk", vc, "HELLO", follow="face", side="below", size=40, color="#ffffff")
    ok(cap["track"] == "V2" and cap["keyframes"] >= 30, f"caption placed with keyframes: {cap}")
    p = s.load("trk")
    _, cc = s.find_clip(p, cap["clip"])
    ok(any(f["service"] == "affine" for f in cc["filters"]), "caption carries a position-keyframe filter")
    out = s.render("trk")["file"]
    import numpy as np

    def text_x(t):
        raw = subprocess.run([ff, "-v", "error", "-ss", str(t), "-i", out, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                             capture_output=True, check=True).stdout
        a = np.frombuffer(raw, np.uint8).reshape(360, 640)
        ys, xs = np.nonzero(a > 200)
        return (xs.mean() / 640, ys.mean() / 360) if len(xs) > 50 else (None, None)

    xs = {t: text_x(t) for t in (0.2, 1.15, 2.0, 3.7)}
    print("  caption centre (x, y) by time:", {k: (round(v[0], 3), round(v[1], 3)) if v[0] else None for k, v in xs.items()})
    for t, (x, y) in xs.items():
        want = 0.3 + 0.4 * (min(t, 0.95) if 1.0 <= t < 1.3 else t) / 4.0
        ok(x is not None and abs(x - want) < 0.04, f"caption follows the face at {t}s: {x} vs {want:.3f}")
        ok(y is not None and y > 0.48, f"caption sits below the face at {t}s: y={y}")
finally:
    shutil.rmtree(SCRATCH, ignore_errors=True)
print(f"test_tracking: {n} assertions passed")
