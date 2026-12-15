"""Speaker detection (issue #4): diarize, smart_reframe(follow="speaker") and layout(..., "speaker_grid").

Generated clips have mouths that move on hand-labelled turns and silent audio; a deterministic transcriber stub supplies word timings. Without a Mac
a stand-in apple-vision returns the known face boxes; REAL_APPLE_VISION=/path uses the real one, which has to find the drawn faces itself (it did on
macOS 15 in CI); if it finds none the test stops with that reason, not a speaker-matching error.
Run: python tests/test_diarize.py
"""
import json
import os
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parent.parent
SCRATCH = Path(tempfile.mkdtemp(prefix="10x-diarize-")).resolve()
os.environ["KDENLIVE_PRO_ROOT"] = str(SCRATCH / "projects")
os.environ["TENX_HOME"] = str(SCRATCH / "tenx")
(SCRATCH / "tenx").mkdir()
sys.path.insert(0, str(REPO / "mcp" / "kdenlive-pro"))
import server as s  # noqa: E402

n = 0
W, H, FPS, SR = 1280, 720, 25, 16000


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


def make_clip(path, n_faces, turns, dur, mouths=True, tone=False):
    """turns = [(speaker index, start, end, [(pause start, pause end), ...])]. Returns the face boxes [x, y_top, w, h] in 0..1."""
    boxes = []
    for i in range(n_faces):
        cx = (i + 0.5) / n_faces
        boxes.append([round(cx - 0.08, 3), 0.25, 0.16, 0.4])
    yy, xx = np.mgrid[0:H, 0:W]
    pcm = np.zeros(int(dur * SR), dtype=np.int16)
    if tone:   # an audible 220 Hz voice-band tone while anyone talks, for the loudness fallback
        tt = np.arange(len(pcm)) / SR
        on = np.zeros(len(pcm), bool)
        for _, t0, t1, ps in turns:
            on |= (tt >= t0) & (tt < t1) & ~np.any([(tt >= p0) & (tt < p1) for p0, p1 in ps] or [np.zeros(len(pcm), bool)], axis=0)
        pcm = (on * 8000 * np.sin(2 * np.pi * 220 * tt)).astype(np.int16)
    Path(str(path) + ".pcm").write_bytes(pcm.tobytes())
    ff = subprocess.Popen([s.exe("ffmpeg"), "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
                           "-f", "s16le", "-ar", str(SR), "-ac", "1", "-i", str(path) + ".pcm", "-c:v", "libx264", "-crf", "20", "-pix_fmt", "yuv420p",
                           "-c:a", "aac", "-shortest", str(path)], stdin=subprocess.PIPE)
    bg = np.zeros((H, W, 3), np.uint8)
    bg[:] = (70, 80, 95)
    for f in range(int(dur * FPS)):
        t = f / FPS
        img = bg.copy()
        for i, (x, y, w, h) in enumerate(boxes):
            bob = int(round(4 * np.sin(2 * np.pi * 0.7 * t + i * 1.3)))
            cx, cy, rx, ry = (x + w / 2) * W, (y + h / 2) * H + bob, w / 2 * W, h / 2 * H
            face = ((xx - cx) / rx) ** 2 + ((yy - cy) / ry) ** 2 <= 1
            img[face] = (205, 160, 130)
            for ex in (-0.35, 0.35):   # eyes
                img[((xx - (cx + ex * rx)) / (0.12 * rx)) ** 2 + ((yy - (cy - 0.25 * ry)) / (0.08 * ry)) ** 2 <= 1] = (40, 30, 30)
            talking = any(wh == i and t0 <= t < t1 and not any(p0 <= t < p1 for p0, p1 in ps) for wh, t0, t1, ps in turns)
            open_ = 0.03 + (0.16 * abs(np.sin(2 * np.pi * 4.2 * t + i)) if talking and mouths else 0)
            img[((xx - cx) / (0.35 * rx)) ** 2 + ((yy - (cy + 0.5 * ry)) / (open_ * ry + 1e-3)) ** 2 <= 1] = (90, 20, 30)
        ff.stdin.write(img.tobytes())
    ff.stdin.close()
    assert ff.wait() == 0, f"ffmpeg could not make the test clip {path}"
    os.unlink(str(path) + ".pcm")
    return boxes


FAKE = '''#!/usr/bin/env python3
import json, sys
a = sys.argv[1:]
if a[0] == "analyze":
    print(json.dumps([{"file": f, "faces": json.load(open(BOXES))} for f in a[1:]]))
else:
    print(json.dumps({"error": "unknown command " + a[0]}))
'''


def use_boxes(boxes):
    if os.environ.get("REAL_APPLE_VISION"):
        return
    (SCRATCH / "boxes.json").write_text(json.dumps(boxes))


TRANSCRIPT_TURNS = {}


def stub_transcribe(path, script=None, start_s=0, dur_s=None):
    clip_end = start_s + dur_s if dur_s is not None else float("inf")
    words = []
    for _, t0, t1, pauses in TRANSCRIPT_TURNS.get(Path(path).name, []):
        spans = []
        cursor = t0
        for p0, p1 in sorted(pauses):
            if cursor < p0:
                spans.append((cursor, p0))
            cursor = max(cursor, p1)
        if cursor < t1:
            spans.append((cursor, t1))
        for a, b in spans:
            a, b = max(a, start_s), min(b, clip_end)
            if b > a:
                words.append({"w": "speech", "s": round(a - start_s, 2), "e": round(b - start_s, 2)})
    return {"text": " ".join(w["w"] for w in words), "words": words}


s.transcribe = stub_transcribe


def per_second(turns, dur):
    """Hand-labelled sheet: who talks most in each second that has speech."""
    lab = []
    for k in range(int(dur)):
        talk = {}
        for who, t0, t1, ps in turns:
            sec = max(0.0, min(k + 1, t1) - max(k, t0)) - sum(max(0.0, min(k + 1, p1) - max(k, p0)) for p0, p1 in ps)
            if sec > 0:
                talk[who] = talk.get(who, 0) + sec
        lab.append(max(talk, key=talk.get) if talk and max(talk.values()) >= 0.5 else None)
    return lab


def accuracy(d, turns, dur):
    ids = [x["id"] for x in d["speakers"]]
    lab = per_second(turns, dur)
    hit = tot = 0
    for k, who in enumerate(lab):
        if who is None:
            continue
        mid = k + 0.5
        seg = next(g for g in d["segments"] if g["start_s"] <= mid < g["end_s"] + 1e-6)
        tot += 1
        hit += ids.index(seg["speaker"]) == who
    return hit / tot


try:
    if os.environ.get("REAL_APPLE_VISION"):
        s.APPLE.parent.mkdir(parents=True, exist_ok=True)
        os.symlink(os.environ["REAL_APPLE_VISION"], s.APPLE)
    else:
        s.APPLE.parent.mkdir(parents=True, exist_ok=True)
        s.APPLE.write_text(FAKE.replace("BOXES", repr(str(SCRATCH / "boxes.json"))))
        s.APPLE.chmod(s.APPLE.stat().st_mode | stat.S_IEXEC)

    # ---- two people, short pauses inside turns
    T2 = [(0, 0.5, 4.0, [(2.0, 2.3)]), (1, 4.6, 8.0, [(6.1, 6.45)]), (0, 8.8, 11.5, [(10.0, 10.35)]), (1, 11.9, 15.5, []), (0, 16.0, 19.5, [(17.5, 17.8)])]
    two = SCRATCH / "two.mp4"
    use_boxes(make_clip(two, 2, T2, 20))
    TRANSCRIPT_TURNS[two.name] = T2
    s.new_project("dz", 1080, 1920, "25/1")
    a2 = s.ingest("dz", str(two))["asset"]
    d = s.diarize("dz", a2)
    if os.environ.get("REAL_APPLE_VISION") and not d["speakers"]:
        raise SystemExit("the real apple-vision helper found no faces in the drawn test faces; this run cannot check speaker matching")
    print("two:", d["confidence"], [(g["speaker"], g["start_s"], g["end_s"]) for g in d["segments"]])
    ok(len(d["speakers"]) == 2, f"two faces found: {d['speakers']}")
    acc = accuracy(d, T2, 20)
    print("  per-second agreement with the sheet:", round(acc, 3))
    ok(acc >= 0.85, f"active speaker matches the sheet in at least 85% of seconds: {acc}")
    ok(d["confidence"] >= 0.6, f"confident on a clear clip: {d['confidence']}")
    ok(abs(d["speech_s"] - 15.4) < 0.2, f"silent audio uses Parakeet word timings for speech duration: {d['speech_s']}")
    cuts = [g["start_s"] for g in d["segments"][1:]]
    starts = [t0 for _, t0, _, _ in T2[1:]]
    ok(all(min(abs(c - t) for t in starts) <= 0.6 for c in cuts), f"every cut is at a change of speaker: {cuts}")
    short = [(p0, p1) for _, _, _, ps in T2 for p0, p1 in ps]
    ok(not any(p0 - 0.05 <= c <= p1 + 0.05 for c in cuts for p0, p1 in short), "no cut inside a pause shorter than 0.5 s")
    ok(abs(d["segments"][0]["start_s"]) < 0.01 and abs(d["segments"][-1]["end_s"] - 20) < 0.15, "segments cover the clip")

    # ---- reframe that follows the speaker, and the grid
    r = s.smart_reframe(two, in_s=0, dur_s=20, follow="speaker")
    ok(r["reframe"]["follow"] == "speaker" and abs(s.probe(r["file"])["dur"] - 20) < 0.2, f"speaker reframe made: {r['reframe'].get('follow')}")
    fr = np.frombuffer(subprocess.run([s.exe("ffmpeg"), "-v", "error", "-ss", "2.5", "-i", r["file"], "-frames:v", "1", "-vf", "scale=108:192",
                                       "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], capture_output=True).stdout, np.uint8).reshape(192, 108, 3)
    ok(abs(int(fr[96, 54, 0]) - 205) < 40, "at 2.5 s the vertical crop is on the left person's face (skin in the middle)")
    g = s.layout("dz", [a2], "speaker_grid", 0, 20)
    ok(len(g["slots"]) == 2 and "note" not in g, f"one tile per person, highlighted: {g.get('note')}")
    tile0 = s.load("dz")["assets"][s.find_clip(s.load("dz"), g["slots"][0]["clip"])[1]["asset"]]["path"]
    def edge(path, t):  # noqa: E306
        px = np.frombuffer(subprocess.run([s.exe("ffmpeg"), "-v", "error", "-ss", str(t), "-i", path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                                          capture_output=True).stdout, np.uint8)
        return px[:3]
    ok(edge(tile0, 2.5)[0] > 200 and edge(tile0, 2.5)[2] < 60, "left tile has the yellow border while the left person talks")
    ok(not (edge(tile0, 6.5)[0] > 200 and edge(tile0, 6.5)[2] < 60), "and not while the right person talks")

    # ---- a source with an apostrophe in its path, an output the same shape as the source, a range that is not a whole tenth
    odd = SCRATCH / "it's two.mp4"
    shutil.copy(two, odd)
    TRANSCRIPT_TURNS[odd.name] = T2
    ro = s.smart_reframe(str(odd), output=str(SCRATCH / "out's" / "v.mp4"), in_s=0, dur_s=20, follow="speaker")
    ok(Path(ro["file"]).exists() and ro["reframe"]["follow"] == "speaker", "an apostrophe in the paths does not break the speaker reframe")
    ok(abs(ro["dur_s"] - s.probe(ro["file"])["dur"]) < 0.01, "dur_s is the length of the file made")
    rl = s.smart_reframe(str(two), in_s=0, dur_s=20, width=1280, height=720, follow="speaker")
    ok(Path(rl["file"]).exists(), "an output the same shape as the source does not divide by zero")
    seen_times: list = []
    _fa = s._frames_at
    s._frames_at = lambda src, times, *k, **kw: (seen_times.extend(times), _fa(src, times, *k, **kw))[1]
    dn = s.diarize("dz", a2, start_s=1, dur_s=7.37)
    s._frames_at = _fa
    ok(len(seen_times) >= 7 and max(seen_times) > 7, f"faces are sampled across the whole range, not bunched at its middle: {seen_times}")
    ok(dn["segments"], "a 7.37 s range with two people talking gives segments")
    try:
        s._speech_levels(str(SCRATCH / "no-such-file.mp4"), 0, 2)
        ok(False, "an unreadable file raises instead of reading as silence")
    except RuntimeError as e:
        ok("could not read the sound" in str(e), f"an unreadable file raises instead of reading as silence: {e}")
    ok(all(1 - 1e-6 <= g["start_s"] <= g["end_s"] <= 8.37 + 1e-6 for g in dn["segments"]), f"segments stay inside the range asked for: {dn['segments']}")
    TRANSCRIPT_TURNS["tiny.mp4"] = [(0, 0, 0.3, [])]
    tiny = SCRATCH / "tiny.mp4"
    use_boxes(make_clip(tiny, 2, [(0, 0, 0.3, [])], 0.4))
    dt = s.diarize("dz", s.ingest("dz", str(tiny))["asset"])
    ok(dt["segments"] and dt["segments"][-1]["end_s"] <= 0.41, f"a clip under half a second does not crash: {dt['segments']}")
    use_boxes(make_clip(two, 2, T2, 20))   # the two-person boxes again

    # ---- one person: nothing to switch
    one = SCRATCH / "one.mp4"
    T1 = [(0, 0.5, 5.5, [(2.0, 2.3)])]
    use_boxes(make_clip(one, 1, T1, 6))
    TRANSCRIPT_TURNS[one.name] = T1
    a1 = s.ingest("dz", str(one))["asset"]
    d1 = s.diarize("dz", a1)
    ok(len(d1["speakers"]) == 1 and len(d1["segments"]) == 1 and d1["confidence"] == 1.0, f"one speaker is a no-op: {d1}")
    r1 = s.smart_reframe(one, in_s=0, dur_s=6, follow="speaker")
    ok(r1["reframe"]["follow"] == "subject" and "face" in r1["reframe"]["why"], "one face: falls back to the subject crop and says why")

    # ---- three people
    T3 = [(0, 0.4, 3.6, [(1.8, 2.1)]), (2, 4.2, 7.5, []), (1, 8.1, 11.4, [(9.5, 9.8)]), (0, 12.0, 14.6, []), (2, 15.2, 17.8, []), (1, 18.3, 21.5, [])]
    three = SCRATCH / "three.mp4"
    use_boxes(make_clip(three, 3, T3, 22))
    TRANSCRIPT_TURNS[three.name] = T3
    a3 = s.ingest("dz", str(three))["asset"]
    d3 = s.diarize("dz", a3)
    acc3 = accuracy(d3, T3, 22)
    print("three:", d3["confidence"], round(acc3, 3), [(g["speaker"], g["start_s"]) for g in d3["segments"]])
    ok(len(d3["speakers"]) == 3 and acc3 >= 0.85, f"three speakers, at least 85% of seconds right: {acc3}")

    # ---- sound but no mouth moves: low confidence, falls back and says so
    still = SCRATCH / "still.mp4"
    use_boxes(make_clip(still, 2, T2[:3], 12, mouths=False))
    TRANSCRIPT_TURNS[still.name] = T2[:3]
    rs = s.smart_reframe(still, in_s=0, dur_s=12, follow="speaker")
    ok(rs["reframe"]["follow"] == "subject" and "under 0.6" in rs["reframe"]["why"], f"low confidence falls back: {rs['reframe']}")
    ag = s.ingest("dz", str(still))["asset"]
    gl = s.layout("dz", [ag], "speaker_grid", 30, 12)
    ok("under 0.6" in gl.get("note", ""), "the grid says nobody is highlighted")

    # ---- the recognizer returns no words: audible speech still counts, from loudness
    loud = SCRATCH / "loud.mp4"
    use_boxes(make_clip(loud, 2, T2[:3], 12, tone=True))
    dl = s.diarize("dz", s.ingest("dz", str(loud))["asset"])
    ok(dl["speech_from"].startswith("loudness") and dl["speech_s"] > 6, f"no words, so speech comes from loudness: {dl['speech_from']}, {dl['speech_s']} s")
    ok(len({g["speaker"] for g in dl["segments"]}) == 2, "and both speakers are still found")

    # ---- a grid asked to run past the end of the clip
    gp = s.layout("dz", [a2], "speaker_grid", 60, 25)
    cl = s.find_clip(s.load("dz"), gp["slots"][0]["clip"])[1]
    ok(abs(s.secs(s.load("dz"), cl["dur"]) - 20) < 0.1, f"tiles are as long as the clip, not the 25 s asked for: {s.secs(s.load('dz'), cl['dur'])}")

    # ---- bad input
    raises(s.diarize, "dz", "nope", contains="unknown asset")
    raises(s.layout, "dz", [a1, a2], "speaker_grid", contains="one asset")
    raises(s.smart_reframe, str(two), follow="mouth", contains="follow must be")
    raises(s.diarize, "dz", a2, min_pause_s=0.3, contains="at least 0.5 seconds")
    img = SCRATCH / "i.png"
    subprocess.run([s.exe("ffmpeg"), "-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=64x64", "-frames:v", "1", str(img)], check=True)
    ai = s.ingest("dz", str(img))["asset"]
    raises(s.diarize, "dz", ai, contains="video with sound")
finally:
    if not os.environ.get("KEEP"):
        shutil.rmtree(SCRATCH, ignore_errors=True)
print(f"test_diarize: {n} assertions passed")
