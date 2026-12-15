"""The recipe tools (issue #8): subject_matte, behind_subject, stylize and capture_webpage.

Checks the failure paths (bad URL, unknown asset, missing file, wrong kind of asset, a page that blocks headless Chrome), that every stylize
look renders and changes the picture, that time-based looks refuse a still, and that a frame with no subject keeps the matte's timing.
Without a Mac a stand-in apple-vision makes the masks (it finds "no subject" on every third frame); the real Vision run is in the PR.
Run: python tests/test_recipes.py
"""
import json
import re
import os
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRATCH = Path(tempfile.mkdtemp(prefix="10x-recipes-")).resolve()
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


def raises(fn, *a, contains="", kind=Exception, **kw):
    try:
        fn(*a, **kw)
    except kind as e:
        ok(contains.lower() in str(e).lower(), f"expected {contains!r} in {e!r}")
        return
    ok(False, f"{fn.__name__} did not raise")


def ff(*a):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *map(str, a)], check=True)


def mean_diff(a, b):
    """Mean absolute difference of two files' first frames, 0..255."""
    def px(p):
        return subprocess.run(["ffmpeg", "-v", "error", "-i", str(p), "-frames:v", "1", "-vf", "scale=160:90", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                              capture_output=True, check=True).stdout
    x, y = px(a), px(b)
    return sum(abs(i - j) for i, j in zip(x, y)) / len(x)


# stand-in for the apple-vision helper: `mask in out` writes a white box (the "subject") on transparency, except on every third frame, where it
# answers {"subjects": 0} and writes nothing, as the real helper (apple/main.swift) does when Vision finds no subject
FAKE = """#!/usr/bin/env python3
import json, re, subprocess, sys
if sys.argv[1] == "mask":
    src, out = sys.argv[2], sys.argv[3]
    i = int(re.search(r"(\\d+)\\.png$", src).group(1))
    if i % 3 == 0:
        print(json.dumps({"subjects": 0})); sys.exit(0)
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", src, "-vf", "format=rgba,geq=r='255':g='255':b='255':a='if(between(X,W/3,2*W/3)*between(Y,H/4,3*H/4),255,0)'",
                    "-frames:v", "1", out], check=True)
    print(json.dumps({"subjects": 1, "file": out}))
else:
    print(json.dumps({"error": "not in the stand-in"}))
"""

try:
    s.APPLE.write_text(FAKE)
    s.APPLE.chmod(s.APPLE.stat().st_mode | stat.S_IEXEC)
    s.new_project("rc", 1280, 720, 25)
    clip, still, tone = SCRATCH / "clip.mp4", SCRATCH / "still.png", SCRATCH / "tone.wav"
    ff("-f", "lavfi", "-i", "testsrc2=s=1280x720:r=25:d=3", "-c:v", "libx264", "-pix_fmt", "yuv420p", clip)
    ff("-f", "lavfi", "-i", "testsrc2=s=1280x720", "-frames:v", "1", still)
    ff("-f", "lavfi", "-i", "sine=f=440:d=2", tone)
    v = s.ingest("rc", str(clip))["asset"]
    im = s.ingest("rc", str(still))["asset"]
    au = s.ingest("rc", str(tone))["asset"]

    # unknown asset, missing file, wrong kind
    raises(s.subject_matte, "rc", "nope", contains="unknown asset")
    raises(s.stylize, "rc", "nope", "sketch", contains="unknown asset")
    raises(s.subject_matte, "rc", im, contains="needs a video")
    raises(s.subject_matte, "rc", au, contains="needs a video")
    raises(s.stylize, "rc", au, "sketch", contains="video or image")
    raises(s.stylize, "rc", v, "sepia_dream", contains="look must be one of")
    gone = SCRATCH / "gone.mp4"
    shutil.copy(clip, gone)
    g = s.ingest("rc", str(gone))["asset"]
    gone.unlink()
    raises(s.subject_matte, "rc", g, contains="no longer exists", kind=FileNotFoundError)
    raises(s.stylize, "rc", g, "sketch", contains="no longer exists", kind=FileNotFoundError)

    # time-based looks refuse a still; every look renders and changes the picture
    for look in sorted(s._MOTION_LOOKS):
        raises(s.stylize, "rc", im, look, contains="still image")
    for look in sorted(s._LOOKS):
        r = s.stylize("rc", v, look, 0, 1.5)
        ok(Path(r["file"]).stat().st_size > 1000, f"{look}: empty file")
        d = mean_diff(clip, r["file"])
        ok(d > 0.5 or look in s._MOTION_LOOKS, f"{look} did not change the first frame (diff {d:.2f})")
    for look in ("thermal", "neon_edges"):   # both looks are colour looks: a gray result means a filter dropped the colour
        f = s.stylize("rc", im, look, 0, 1)["file"]
        sat = subprocess.run([s.exe("ffmpeg"), "-v", "error", "-i", f, "-frames:v", "1", "-vf", "format=yuv444p,signalstats,metadata=print:file=-",
                              "-f", "null", "-"], capture_output=True, text=True).stdout
        avg = float(re.search(r"SATAVG=([\d.]+)", sat).group(1))
        ok(avg > 15, f"{look} comes out in colour (saturation {avg:.1f})")
    for look in ("sketch", "duotone"):
        ok(Path(s.stylize("rc", im, look, 0, 1)["file"]).is_file(), f"{look} on a still")

    # subject_matte: 2 s at 12 fps = 24 frames, every third has no subject; the clip keeps all 24 so it stays in sync with the shot
    m = s.subject_matte("rc", v, 0, 2, 12)
    ok(m["frames"] == 24 and m["subject_frames"] == 16, f"frames {m}")
    ok(abs(s.probe(m["file"])["dur"] - 2.0) < 0.1, f"matte is {s.probe(m['file'])['dur']} s, expected 2")
    # frame 3 (no subject) is fully transparent, frame 2 has the box
    def alpha(i):
        return subprocess.run(["ffmpeg", "-v", "error", "-i", m["file"], "-vf", f"select=eq(n\\,{i}),alphaextract,scale=32:18", "-frames:v", "1",
                               "-f", "rawvideo", "-pix_fmt", "gray", "-"], capture_output=True, check=True).stdout
    ok(max(alpha(2)) < 16, "a frame with no subject should be empty")
    ok(max(alpha(1)) > 240, "a frame with a subject should have it")

    # behind_subject: text on V2 and the cut-out on V3, both at the shot's start, the cut-out taking the shot's position
    shot = s.add_clip("rc", v, "V1", start_s=1, in_s=0.5, dur_s=2, with_audio=False)["clips"][0]
    s.transform("rc", shot, 10, 5, 80, 80)
    b = s.behind_subject("rc", shot, "HELLO", fps=12)
    p = s.load("rc")
    _, sc = s.find_clip(p, shot)
    tv2 = next(t for t in p["tracks"] if t["name"] == "V2")["clips"]
    _, cc = s.find_clip(p, b["cutout_clip"])
    ok(b["cutout_track"] == "V3" and any(c["id"] == b["cutout_clip"] for c in next(t for t in p["tracks"] if t["name"] == "V3")["clips"]), "cut-out is on V3")
    ok(any(c["start"] == sc["start"] and c["dur"] == sc["dur"] and not c.get("asset") for c in tv2), f"text clip on V2 at the shot's start: {tv2}")
    ok(cc["start"] == sc["start"] and abs(b["covers_s"] - 2.0) < 0.1, f"cut-out starts with the shot and covers it: {cc['start']} vs {sc['start']}, {b}")
    ok(p["assets"][cc["asset"]]["kind"] == "video" and p["assets"][cc["asset"]]["path"].endswith("cutout.mov"), "cut-out clip plays the matte")
    ok([f["service"] for f in cc["filters"] if f["service"] == "affine"] == [f["service"] for f in sc["filters"] if f["service"] == "affine"] != [],
       "cut-out takes the shot's position")
    raises(s.behind_subject, "rc", next(c for c in tv2 if not c.get("asset"))["id"], "X", contains="video clip")

    # a clip with no subject anywhere
    s.APPLE.write_text('#!/bin/sh\necho \'{"subjects": 0}\'\n')
    raises(s.subject_matte, "rc", v, 0, 1, 12, contains="no subject found in any frame")
    # a helper failure is an error, not a frame with no subject
    s.APPLE.write_text('#!/bin/sh\necho \'{"error": "vision failed: out of memory"}\'\n')
    raises(s.subject_matte, "rc", v, 0, 1, 12, contains="vision failed")
    s.APPLE.write_text('#!/bin/sh\necho crashed >&2\nexit 1\n')
    raises(s.subject_matte, "rc", v, 0, 1, 12, contains="apple-vision failed")

    # capture_webpage: bad URLs fail before Chrome is needed
    raises(s.capture_webpage, "rc", "http://example.com", contains="only https")
    raises(s.capture_webpage, "rc", "https://127.0.0.1/", contains="non-public")
    raises(s.capture_webpage, "rc", "https://localhost/", contains="non-public")
    raises(s.capture_webpage, "rc", "not a url", contains="only https")

    # block pages, as headless Chrome received them from real sites during the Mac check (trimmed)
    blocked = {
        "cloudflare": '<html><head><title>Just a moment...</title></head><body><div id="challenge-platform"></div><script src="/cdn-cgi/challenge-platform/h/b/orchestrate"></script></body></html>',
        "datadome": '<html><head><title>g2.com</title></head><body><iframe src="https://geo.captcha-delivery.com/captcha/?initialCid=x"></iframe></body></html>',
        "akamai": "<html><head><title>Access Denied</title></head><body><h1>Access Denied</h1>You don't have permission to access this server.</body></html>",
        "indeed": "<html><head><title>Blocked - Indeed.com</title></head><body>Request blocked.</body></html>",
        "wikimedia": "<html><head><title>Wikimedia Error</title></head><body>Our servers are currently under maintenance or experiencing a technical problem.</body></html>",
    }
    for name, html in blocked.items():
        ok(s._blocked_page(html) is not None, f"{name} block page not detected")
    for html in ('<html><head><title>Example Domain</title></head><body><p>This domain is for use in documentation examples.</p></body></html>',
                 '<html><head><title>Sign in · Acme</title></head><body><form><div class="g-recaptcha"></div></form></body></html>',
                 '<html><head><title>Video - Wikipedia</title></head><body>Video is an electronic medium.</body></html>',
                 # titles that only contain a block word, and a long article that quotes a challenge page's wording
                 '<html><head><title>Why my blog got blocked by a captcha</title></head><body>A story.</body></html>',
                 '<html><head><title>Ten sites with no access denied pages</title></head><body>A list.</body></html>',
                 '<html><head><title>How bot checks work</title></head><body><p>A page that says "Verify you are human" or "Checking your browser" '
                 + "is a challenge page. " * 200 + "</p></body></html>", ""):
        ok(s._blocked_page(html) is None, f"normal page flagged: {html[:60]}")

    # the same wording on a short page is a challenge page
    ok(s._blocked_page('<html><head><title>example.com</title></head><body>Checking your browser before accessing example.com.</body></html>') is not None,
       "short challenge page not detected")
    print(f"recipes: {n} assertions passed")
    print(f"ASSERTIONS {n}")
finally:
    print("scratch", SCRATCH) if os.environ.get("KEEP") else shutil.rmtree(SCRATCH, ignore_errors=True)
