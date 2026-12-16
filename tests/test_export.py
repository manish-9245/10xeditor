"""export_timeline: a 3-track project (video with sound, an overlay, music) with a title and a fade exports to OTIO, FCPXML and EDL.

Run: python3 tests/test_export.py   (needs ffmpeg; `pip install -r tests/requirements.txt` for the OpenTimelineIO read-back)
"""
import os
import re
import shutil
import subprocess
import sys
import tempfile
import xml.dom.minidom
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRATCH = Path(tempfile.mkdtemp(prefix="10x-export-"))
os.environ["KDENLIVE_PRO_ROOT"] = str(SCRATCH / "projects")
os.environ["TENX_HOME"] = str(SCRATCH / "tenx")
sys.path.insert(0, str(REPO / "mcp" / "kdenlive-pro"))
import server as s  # noqa: E402

N = 0


def ok(cond, msg):
    global N
    assert cond, msg
    N += 1


def s_fr(v):
    """FCPXML time "a/bs" or "as" -> seconds."""
    v = v.rstrip("s")
    a, _, b = v.partition("/")
    return float(a) / float(b or 1)


def gen(name, *args):
    out = SCRATCH / name
    subprocess.run(["ffmpeg", "-y", "-v", "error", *args, str(out)], check=True)
    return str(out)


cam = gen("cam.mp4", "-f", "lavfi", "-i", "testsrc=size=640x360:rate=30:duration=6", "-f", "lavfi", "-i", "sine=frequency=440:duration=6",
          "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest")
logo = gen("logo.mp4", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=4", "-c:v", "libx264", "-pix_fmt", "yuv420p")
song = gen("song.wav", "-f", "lavfi", "-i", "sine=frequency=220:duration=8")

P = "exp"
s.new_project(P, width=640, height=360, fps="30/1")
a_cam, a_logo, a_song = (s.ingest(P, f)["asset"] for f in (cam, logo, song))
v = s.add_clip(P, a_cam, "V1", start_s=0, in_s=1, dur_s=2)          # c1 + linked audio c2
s.add_clip(P, a_cam, "V1", start_s=2.5, in_s=3, dur_s=2)             # gap of 0.5 s on V1, c3 + c4
o = s.add_clip(P, a_logo, "V2", start_s=1, dur_s=2)["clips"][0]
s.transform(P, o, x_pct=60, y_pct=60, w_pct=35, h_pct=35, opacity=0.8)
m = s.add_clip(P, a_song, "A2", start_s=0, dur_s=4.5)["clips"][0]
s.fade(P, m, out_s=1)
s.fade(P, v["clips"][0], in_s=0.5)
s.add_title(P, "Hello & welcome", 0.5, 1.5, style="corner_tag", track="V3", animate_in=False)
s.effect(P, v["clips"][0], "glitch")

p = s.load(P)
clips = {t["name"]: sorted(t["clips"], key=lambda c: c["start"]) for t in p["tracks"] if t["clips"]}
n_clips = sum(len(v) for v in clips.values())

# ---- OTIO
r = s.export_timeline(P, "otio")
ok(len(r["files"]) == 1 and r["files"][0].endswith(".otio"), "one .otio file")
ok(r["dropped"] == [], "OTIO drops nothing")
try:
    import opentimelineio as otio
except ImportError:
    otio = None
    print("  SKIP: opentimelineio not installed (pip install -r tests/requirements.txt)")
if otio:
    tl = otio.adapters.read_from_file(r["files"][0])
    got = list(tl.find_clips())
    ok(len(got) == n_clips, f"OTIO clip count {len(got)} == project clip count {n_clips}")
    names = [t.name for t in tl.tracks]
    ok(names == ["V1", "V2", "V3", "A1", "A2"], f"track order {names}")
    for t in tl.tracks:
        src = clips[t.name]
        oc = list(t.find_clips())
        ok([round(c.duration().value) for c in oc] == [c["dur"] for c in src], f"{t.name}: clip durations match")
        ok([round(t.range_of_child(c).start_time.value) for c in oc] == [c["start"] for c in src], f"{t.name}: clip start times match")
    v1 = list(tl.tracks[0].find_clips())
    ok(round(v1[0].source_range.start_time.value) == 30, "V1 first clip keeps its 1 s in-point")
    ok(v1[0].media_reference.target_url == Path(cam).as_uri(), "media path is an absolute file URL")
    ok({e.effect_name for e in v1[0].effects} >= {"fade_from_black", "frei0r.glitch0r"}, "fade and glitch travel as effects")
    title = list(tl.tracks[2].find_clips())[0]
    ok(isinstance(title.media_reference, otio.schema.GeneratorReference) and title.media_reference.parameters["text"] == "Hello & welcome",
       "the title is a generator with its text")
    ok(abs(tl.duration().to_seconds() - 4.5) < 0.01, "timeline length 4.5 s")

# ---- FCPXML
r = s.export_timeline(P, "fcpxml")
f = r["files"][0]
lint = shutil.which("xmllint")
if lint:
    x = subprocess.run([lint, "--noout", f], capture_output=True, text=True)
    ok(x.returncode == 0, "xmllint --noout accepts the FCPXML: " + x.stderr[:300])
doc = xml.dom.minidom.parse(f)
ok(doc.documentElement.getAttribute("version") == "1.10", "FCPXML version 1.10")
ac = doc.getElementsByTagName("asset-clip")
ok(len(ac) == n_clips - 1, f"{len(ac)} asset-clips (every media clip; the title is a <title>)")
ok(len(doc.getElementsByTagName("title")) == 1, "one title")
ok(sum(1 for c in ac if c.getAttribute("srcEnable") == "audio") == len(clips["A1"]) + len(clips["A2"]), "audio-track clips carry the sound")
ok(len(doc.getElementsByTagName("gap")) >= 1, "the V1 gap is a <gap>")
ok({c.getAttribute("lane") for c in ac if c.getAttribute("lane")} == {"1", "-1", "-2"}, "V2 on lane 1, A1 on -1, A2 on -2")
ok(len(doc.getElementsByTagName("fadeIn")) == 1 and len(doc.getElementsByTagName("fadeOut")) == 1, "video fade-in and music fade-out kept")
tr = [e for e in doc.getElementsByTagName("adjust-transform") if e.getAttribute("scale")]
ok(len(tr) == 1 and tr[0].getAttribute("scale") == "0.35 0.35", "the overlay keeps its 35% scale")
ok(any(b.getAttribute("amount") == "0.8" for b in doc.getElementsByTagName("adjust-blend")), "the overlay keeps 80% opacity")
srcs = [m.getAttribute("src") for m in doc.getElementsByTagName("media-rep")]
ok(len(srcs) == 3 and all(u.startswith("file:///") for u in srcs), "three assets with absolute file URLs")
seq = doc.getElementsByTagName("sequence")[0]
ok(seq.getAttribute("duration") == "9/2s", "sequence duration 4.5 s")
ok(any("glitch0r" in d for d in r["dropped"]), "the glitch effect is listed as dropped, not silently skipped")

# FCPXML edge cases: a quote in a name, a 2x clip, an off-centre title
P2 = "exp2"
s.new_project(P2, width=640, height=360, fps="30/1")
q = SCRATCH / 'say "hi".mp4'
shutil.copy(cam, q)
a_q = s.ingest(P2, str(q))["asset"]
fast = s.add_clip(P2, a_q, "V1", start_s=0, in_s=0, dur_s=4)["clips"][0]
s.set_speed(P2, fast, 2.0)
s.add_title(P2, "Tag", 0, 1, style="corner_tag", track="V3", animate_in=False)
f2 = s.export_timeline(P2, "fcpxml")["files"][0]
if lint:
    x = subprocess.run([lint, "--noout", f2], capture_output=True, text=True)
    ok(x.returncode == 0, "xmllint accepts a name with a double quote: " + x.stderr[:300])
d2 = xml.dom.minidom.parse(f2)
ok(any(a.getAttribute("name").startswith('say "hi"') for a in d2.getElementsByTagName("asset")), "the quote survives escaping in the asset name")
tms = d2.getElementsByTagName("timeMap")
ok(len(tms) == 2, "the 2x clip and its linked audio each get a timeMap")
for tm in tms:
    tp = tm.getElementsByTagName("timept")
    t0, v0, t1, v1_ = (s_fr(e.getAttribute(k)) for e in tp for k in ("time", "value"))
    ok(len(tp) == 2 and abs((v1_ - v0) / (t1 - t0) - 2.0) < 0.01, f"timeMap rate is 2x ({t0},{v0})->({t1},{v1_})")
tt = [e for e in d2.getElementsByTagName("title")][0]
pos = [e.getAttribute("position") for e in tt.getElementsByTagName("adjust-transform")]
ok(len(pos) == 1 and float(pos[0].split()[0]) < 0 and float(pos[0].split()[1]) > 0, f"the corner tag sits up and to the left: {pos}")

# a reversed video clip is noted in the FCPXML export; a reversed still image has no direction, so it is not
P3 = "exp3"
s.new_project(P3, width=640, height=360, fps="30/1")
still = gen("still.png", "-f", "lavfi", "-i", "testsrc=size=640x360:duration=1", "-frames:v", "1")
a_vid, a_img = (s.ingest(P3, f)["asset"] for f in (cam, still))
rv = s.add_clip(P3, a_vid, "V1", start_s=0, in_s=0, dur_s=2)["clips"][0]
ri = s.add_clip(P3, a_img, "V1", start_s=2, dur_s=2)["clips"][0]
s.set_speed(P3, rv, -1)
s.set_speed(P3, ri, -1)
d3 = s.export_timeline(P3, "fcpxml")["dropped"]
rev = [d for d in d3 if "reverse speed" in d]
ok(len(rev) >= 1 and all(not d.startswith(ri + ":") for d in rev) and any(d.startswith(rv + ":") for d in rev),
   f"reverse noted for the video clip only: {d3}")

# ---- EDL
r = s.export_timeline(P, "edl")
names = sorted(Path(f).name for f in r["files"])
ok(names == ["exp_A1.edl", "exp_A2.edl", "exp_V1.edl", "exp_V2.edl"], f"one EDL per track with media: {names}")
v1 = Path([f for f in r["files"] if f.endswith("_V1.edl")][0]).read_text()
ev = re.findall(r"^\d{3}  \S+\s+V\s+C\s+(\S+) (\S+) (\S+) (\S+)$", v1, re.M)
ok(ev == [("00:00:01:00", "00:00:03:00", "00:00:00:00", "00:00:02:00"), ("00:00:03:00", "00:00:05:00", "00:00:02:15", "00:00:04:15")],
   f"V1 events and timecodes: {ev}")
ok("* SOURCE FILE: " + cam in v1, "source path in a comment for relinking")
ok(any("text" in d for d in r["dropped"]) and any("fade" in d for d in r["dropped"]), "EDL lists the title and fades as dropped")

# ---- all + errors
r = s.export_timeline(P, "all")
ok(set(r["dropped"]) == {"otio", "fcpxml", "edl"} and len(r["files"]) == 6, "format=all writes every format")
try:
    s.export_timeline(P, "aaf")
    ok(False, "unknown format must fail")
except ValueError as e:
    ok("format" in str(e), "unknown format is refused")

shutil.rmtree(SCRATCH, ignore_errors=True)
print(f"test_export.py: {N} assertions passed")
print(f"ASSERTIONS {N}")
