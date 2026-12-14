"""multicam: three camera angles of one event, started at different times, are lined up by their sound and cut on the beat.

Run: python3 tests/test_multicam.py   (needs ffmpeg and numpy)
The event's sound is generated: a 120 BPM click plus random noise bursts, so the audio match has exactly one right answer.
Each angle hears its own slice of it, starting at a known offset, and shows a different test picture.
"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parent.parent
SCRATCH = Path(tempfile.mkdtemp(prefix="10x-multicam-"))
os.environ["KDENLIVE_PRO_ROOT"] = str(SCRATCH / "projects")
os.environ["TENX_HOME"] = str(SCRATCH / "tenx")
sys.path.insert(0, str(REPO / "mcp" / "kdenlive-pro"))
import server as s  # noqa: E402

N = 0


def ok(cond, msg):
    global N
    assert cond, msg
    N += 1


def raises(fn, *a, contains="", **kw):
    try:
        fn(*a, **kw)
    except ValueError as e:
        ok(contains.lower() in str(e).lower(), f"expected {contains!r} in {e}")
        return
    ok(False, f"expected an error mentioning {contains!r}")


SR = 48000
rng = np.random.default_rng(7)
EVENT = 14.0
x = np.zeros(int(EVENT * SR), np.float32)
click = (np.sin(2 * np.pi * 1000 * np.arange(int(0.03 * SR)) / SR) * np.exp(-np.arange(int(0.03 * SR)) / (0.006 * SR))).astype(np.float32)
for t in np.arange(0.25, EVENT - 0.1, 0.5):            # 120 BPM, beats at 0.25 + k*0.5 s of event time
    i = int(t * SR)
    x[i:i + len(click)] += 0.8 * click
for _ in range(60):                                     # random bursts make the match unique (a pure click track repeats every beat)
    i, n = int(rng.uniform(0, EVENT - 0.2) * SR), int(rng.uniform(0.02, 0.12) * SR)
    x[i:i + n] += rng.normal(0, rng.uniform(0.05, 0.3), n).astype(np.float32)
x = np.clip(x, -1, 1)


def angle(name, picture, off, dur, audio=None):
    wav = SCRATCH / f"{name}.f32"
    (audio if audio is not None else x[int(off * SR):int((off + dur) * SR)]).astype(np.float32).tofile(wav)
    out = SCRATCH / f"{name}.mp4"
    subprocess.run(["ffmpeg", "-y", "-v", "error", "-f", "lavfi", "-i", f"{picture}=size=320x180:rate=30:duration={dur}",
                    "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", str(wav), "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    "-b:a", "192k", "-shortest", str(out)], check=True)
    return str(out)


OFF = {"cam_a": 0.0, "cam_b": 1.25, "cam_c": 2.6}
files = {"cam_a": angle("cam_a", "testsrc", 0, 12), "cam_b": angle("cam_b", "testsrc2", 1.25, 10), "cam_c": angle("cam_c", "smptebars", 2.6, 10)}
files["stray"] = angle("stray", "rgbtestsrc", 0, 8, rng.normal(0, 0.2, 8 * SR))   # filmed something else: must be rejected

P = "mc"
s.new_project(P, width=320, height=180, fps="30/1")
A = {k: s.ingest(P, f)["asset"] for k, f in files.items()}

# ---- input checks
raises(s.multicam, P, [A["cam_a"]], contains="at least two")
raises(s.multicam, P, [A["cam_a"], A["cam_b"]], switch="speaker", contains="speaker detection")
raises(s.multicam, P, [A["cam_a"], A["cam_b"]], switch="zoom", contains="switch")
raises(s.multicam, P, [A["cam_a"], "a999"], contains="unknown asset")

# ---- beats
r = s.multicam(P, [A["cam_a"], A["cam_b"], A["cam_c"], A["stray"]], switch="beats")
got = {x["asset"]: x["offset_s"] for x in r["angles"]}
for k in ("cam_b", "cam_c"):
    ok(abs(got[A[k]] - OFF[k]) <= 0.04, f"{k} synced within 40 ms: {got[A[k]]} vs {OFF[k]}")
ok([x["asset"] for x in r["rejected"]] == [A["stray"]], f"the unrelated clip is rejected and named: {r['rejected']}")
ok(r["rejected"][0]["confidence"] < 0.5, "rejected for low confidence")
ok(abs(r["event_window_s"][0] - 2.6) <= 0.04 and abs(r["event_window_s"][1] - 11.25) <= 0.05, f"shared window {r['event_window_s']}")
cuts = [c["at_s"] for c in r["cuts"]]
end = r["range_s"][1]
ok(len(cuts) >= 3, f"several cuts in 8.6 s: {cuts}")
ok(all(b - a >= 1.5 - 1e-6 for a, b in zip(cuts, cuts[1:] + [end])), f"no shot under 1.5 s: {cuts} end {end}")
ok(all(abs(((c + 2.6 - 0.25) / 0.5) - round((c + 2.6 - 0.25) / 0.5)) * 0.5 <= 0.05 for c in cuts[1:]), f"cuts land on beats: {cuts}")
ok(all(r["cuts"][i]["angle"] != r["cuts"][i + 1]["angle"] for i in range(len(cuts) - 1)), "each cut changes angle")

p = s.load(P)
v1 = sorted(next(t for t in p["tracks"] if t["name"] == "V1")["clips"], key=lambda c: c["start"])
ok([c["id"] for c in v1] == r["v1_clips"], "V1 holds exactly the cut clips")
ok(v1[0]["start"] == 0 and all(a["start"] + a["dur"] == b["start"] for a, b in zip(v1, v1[1:])), "V1 cuts butt together with no gaps")
ok(abs(s.secs(p, v1[-1]["start"] + v1[-1]["dur"]) - end) < 0.05, "V1 ends where the range ends")
# every V1 frame shows the event moment it sits at: source in = event time - angle offset
for c in v1:
    e = 2.6 + s.secs(p, c["start"])
    ok(abs(s.secs(p, c["in"]) - (e - got[c["asset"]])) <= 1 / 30 + 1e-6, f"{c['id']} source in matches its event time")
hidden = [t for t in p["tracks"] if t.get("hidden")]
ok(len(hidden) == 3 and all(t["kind"] == "video" and len(t["clips"]) == 1 for t in hidden), "each synced angle is on its own hidden track")
ok([t["name"] for t in hidden] == r["hidden_tracks"]["tracks"], "the reply names the hidden tracks")
for t in hidden:
    h = t["clips"][0]
    ok(h["start"] == 0 and h["dur"] == v1[-1]["start"] + v1[-1]["dur"] and abs(s.secs(p, h["in"]) - (2.6 - got[h["asset"]])) <= 1 / 30 + 1e-6,
       f"{t['name']} covers the whole shared window from the right source point")
ok(r["audio"]["track"] == "A1" and r["audio"]["from"] == A["cam_a"], "the reference sound is the audio bed")
bed = s.find_clip(p, r["audio"]["clip"])[1]
ok(abs(s.secs(p, bed["in"]) - 2.6) <= 1 / 30 + 1e-6 and bed["start"] == 0, "audio bed starts at the shared window")

xml = s.build_xml(p)
ok(xml.count('hide="both"') == 6, "hidden tracks are written as hidden (no picture, no sound)")
info = s.project_info(P)
ok(sum(1 for t in info["tracks"] if t.get("hidden")) == 3, "project_info shows which tracks are hidden")
issues = [i for i in s.verify_timeline(P).get("issues", []) if i.get("severity") == "high"]
ok(not issues, f"verify_timeline finds no serious problem: {issues}")

# ---- rendered picture: each shot shows its own angle, not the hidden full-length angles above V1
import shutil  # noqa: E402
if shutil.which("melt"):
    out = s.render(P)["file"]

    def frame(path, t):
        raw = subprocess.run(["ffmpeg", "-v", "error", "-ss", f"{t:.3f}", "-i", path, "-frames:v", "1", "-s", "64x36", "-f", "rawvideo", "-pix_fmt", "gray", "-"],
                             capture_output=True, check=True).stdout
        return np.frombuffer(raw, np.uint8).astype(float)
    for c in v1:
        mid = s.secs(p, c["start"] + c["dur"] // 2)
        shot = frame(out, mid)
        diffs = {k: np.abs(shot - frame(files[k], 2.6 + mid - OFF[k])).mean() for k in ("cam_a", "cam_b", "cam_c")}
        best = min(diffs, key=diffs.get)
        ok(A[best] == c["asset"], f"render at {mid:.2f}s shows {best}, expected the {c['asset']} angle: {diffs}")
else:
    print("  SKIP: melt not installed, render check not run")

# ---- V1 already used there
raises(s.multicam, P, [A["cam_a"], A["cam_b"]], contains="V1 already has clips")

# ---- manual cuts in a second project
P2 = "mc2"
s.new_project(P2, width=320, height=180, fps="30/1")
B = {k: s.ingest(P2, files[k])["asset"] for k in ("cam_a", "cam_b", "cam_c")}
r2 = s.multicam(P2, [B["cam_a"], B["cam_b"], B["cam_c"]], switch="manual",
                cuts=[{"at_s": 0, "angle": 2}, {"at_s": 2.0, "angle": 0}, {"at_s": 2.5, "angle": 1}, {"at_s": 5.0, "angle": 1}, {"at_s": 5.5, "angle": 0}, {"at_s": 6.6, "angle": B["cam_c"]}, {"at_s": 30, "angle": 0}])
ok([(c["at_s"], c["angle"]) for c in r2["cuts"]] == [(0.0, 2), (2.0, 0), (5.0, 1), (6.6, 2)], f"manual cuts kept: {r2['cuts']}")
why = {d["at_s"]: d["why"] for d in r2["dropped_cuts"]}
ok("min_shot_s" in why.get(2.5, "") and "min_shot_s" in why.get(5.5, "") and "outside" in why.get(30, ""), f"too-close and out-of-range cuts are dropped with a reason: {r2['dropped_cuts']}")
p2 = s.load(P2)
v1b = sorted(next(t for t in p2["tracks"] if t["name"] == "V1")["clips"], key=lambda c: c["start"])
ok([(round(s.secs(p2, c["start"]), 2), c["asset"]) for c in v1b] == [(c["at_s"], c["asset"]) for c in r2["cuts"]], "the saved V1 matches the manual cuts")
raises(s.multicam, "mc2", [B["cam_a"], B["cam_b"]], switch="manual", start_s=60, contains="cuts=")
raises(s.multicam, "mc2", [B["cam_a"], B["cam_b"]], start_s=-1, contains="start_s")
raises(s.multicam, "mc2", [B["cam_a"], B["cam_b"]], start_s=60, dur_s=0, contains="dur_s")

# ---- a rejected angle before the others, a negative first cut, and a short event
P3 = "mc3"
s.new_project(P3, width=320, height=180, fps="30/1")
C = {k: s.ingest(P3, files[k])["asset"] for k in ("cam_a", "stray", "cam_b", "cam_c")}
order = [C["cam_a"], C["stray"], C["cam_b"], C["cam_c"]]
r3 = s.multicam(P3, order, switch="manual", dur_s=6, cuts=[{"at_s": -1, "angle": 2}, {"at_s": 3, "angle": 3}])
ok([(c["at_s"], c["angle"], c["asset"]) for c in r3["cuts"]] == [(0.0, 2, C["cam_b"]), (3.0, 3, C["cam_c"])],
   f"cut angles index the assets list even with a rejected angle before them, and V1 starts at 0: {r3['cuts']}")
ok(any(d["at_s"] == -1 for d in r3["dropped_cuts"]), "the negative cut is dropped with a reason")
r4 = s.multicam(P3, order, switch="beats", start_s=20, dur_s=2)
ok(len(r4["cuts"]) == 1 and r4["cuts"][0]["angle"] == 0, f"a 2 s event is one shot, no beat analysis: {r4['cuts']}")
raises(s.multicam, "mc2", [B["cam_a"], B["cam_b"]], switch="manual", start_s=60, cuts=[{"at_s": 0, "angle": 5}], contains="not one of the synced angles")

print(f"multicam OK ({N} assertions)")
print(f"ASSERTIONS {N}")
