"""rebuild_video (issue #3): a 20 s, 8-shot reel goes back into an editable project.

The reel uses generated footage, a photo-like still, a flat graphic, text cards and text over footage. Each shot is rendered in its
own project and normalized to its exact frame count before frame-based concatenation, keeping cut positions independent of MLT timestamps.
Without a Mac, a stand-in apple-vision answers OCR from the known layout, so cutting, classifying, lifting text and measuring are
checked; with REAL_APPLE_VISION=/path/to/apple-vision the real Vision OCR is used.
SHEET=path.jpg also writes a reference-vs-rebuild contact sheet (same timestamps).
Run: python tests/test_rebuild.py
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
SCRATCH = Path(tempfile.mkdtemp(prefix="10x-rebuild-")).resolve()   # macOS: /var is a link to /private/var, and render() compares resolved paths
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


# shot: (seconds, kind, text lines [(text, geometry %)], source)
G_MID = "10%/40%:80%x20%"
# durations are whole frames at 25 fps, so the reel has no one-frame gaps between shots
REEL = [(3.0, "live", [], "testsrc2=s=1280x720:r=25"),
        (2.48, "text", [("TEN TIPS", "10%/20%:80%x20%"), ("FOR EDITORS", "10%/55%:80%x20%")], "#1d2b64"),   # two lines on screen together
        (2.48, "live", [], "mandelbrot=s=1280x720:r=25"),
        (2.48, "still", [], "photo"),
        (2.0, "graphic", [], "graphic"),
        (2.48, "live", [("SUBSCRIBE", "10%/75%:80%x15%")],
         "testsrc2=s=1280x720:r=25"),
        (2.48, "text", [("THE END", G_MID)], "#101010"),
        (2.48, "live", [], "cellauto=s=1280x720:r=25:rule=110")]

FAKE = '''#!/usr/bin/env python3
import json, re, sys
a = sys.argv[1:]
if a[0] == "ocr":
    m = re.search(r"shot(\\d+)", a[1])
    print(json.dumps(json.load(open(MAP)).get(str(int(m.group(1))) if m else "", [])))
else:
    print(json.dumps({"error": "unknown command " + a[0]}))
'''

try:
    ff = s.exe("ffmpeg")
    mv = subprocess.run([s.exe("melt"), "-version"], capture_output=True, text=True).stdout.split()
    old_mlt = sys.platform.startswith("linux") and bool(mv) and mv[0] == "melt" and tuple(int(x) for x in mv[1].split(".")[:2]) < (7, 30)
    if old_mlt:
        # MLT 7.22 (Ubuntu 24.04) composites a transparent colour clip as opaque black through qtblend; Kdenlive's own MLT (7.42 on the Mac)
        # does not. Swap in affine on old MLT so the text-over-footage shots render as they do on the Mac.
        _bx = s.build_xml
        s.build_xml = lambda p, render=False: _bx(p, render).replace('name="mlt_service">qtblend<', 'name="mlt_service">affine<')
    raises(s.rebuild_video, "x", str(SCRATCH / "nope.mp4"), contains="no such file")
    img = SCRATCH / "i.png"
    subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", "color=c=gray:s=64x64", "-frames:v", "1", str(img)], check=True)
    raises(s.rebuild_video, "x", str(img), contains="must be a video")

    # ---- make the reference reel
    ocr_map = {}
    parts = []
    expect = [k for _, k, _, _ in REEL]   # what each shot should read as; changed only for the old Linux MLT below
    no_ink: set = set()                   # text lines the old Linux MLT did not draw at all
    for i, (dur, kind, lines, srcd) in enumerate(REEL, 1):
        project = f"reel{i}"
        s.new_project(project, 1280, 720, "25/1")
        f = SCRATCH / f"src{i}.mp4" if kind == "live" else SCRATCH / f"src{i}.png"
        if kind == "live":
            subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", srcd, "-t", str(dur + 0.5), "-pix_fmt", "yuv420p", str(f)], check=True)
        elif kind == "text":
            subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", f"color=c=0x{srcd[1:]}:s=1280x720", "-frames:v", "1", str(f)], check=True)
        elif kind == "still":   # photo-like: smooth colour field with grain
            subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", "gradients=s=1280x720:c0=0x305070:c1=0xd0a060:c2=0x406030:n=3:seed=4",
                            "-vf", "noise=alls=30:allf=u", "-frames:v", "1", str(f)], check=True)
        else:                   # flat graphic: a block of colour with two bars
            subprocess.run([ff, "-v", "error", "-f", "lavfi", "-i", "color=c=0xff7a1a:s=1280x720",
                            "-vf", "drawbox=x=160:y=200:w=960:h=80:c=white:t=fill,drawbox=x=160:y=440:w=600:h=80:c=0x1d2b64:t=fill",
                            "-frames:v", "1", str(f)], check=True)
        a = s.ingest(project, str(f))["asset"]
        s.add_clip(project, a, "V1", 0, dur_s=dur, with_audio=False)
        color = "#ffffff"
        boxes = []
        for j, (txt, geom) in enumerate(lines):
            s.add_text(project, txt, 0, dur, track=f"V{2 + j}", size=96, color=color, geometry=geom)
            x, y, w, h = (float(v) for v in geom.replace("%", "").replace("/", " ").replace(":", " ").replace("x", " ").split())
            cw = len(txt) * 96 * 0.62 / 1280      # about where the words land inside the centred box
            boxes.append({"text": txt, "box": [round(x / 100 + (w / 100 - cw) / 2, 3), round(y / 100 + (h / 100 - 0.1) / 2, 3), round(cw, 3), 0.1]})
        ocr_map[str(i)] = boxes
        rendered = s.render(project)["file"]
        normalized = SCRATCH / f"part{i}.mp4"
        frames = round(dur * 25)
        subprocess.run([ff, "-v", "error", "-y", "-i", rendered, "-vf",
                        f"fps=25,trim=end_frame={frames},setpts=PTS-STARTPTS", "-frames:v", str(frames),
                        "-an", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "0", "-pix_fmt", "yuv420p",
                        str(normalized)], check=True)
        frame_probe = subprocess.run([s.exe("ffprobe"), "-v", "error", "-count_frames", "-select_streams", "v:0",
                                      "-show_entries", "stream=nb_read_frames", "-of", "default=nokey=1:noprint_wrappers=1",
                                      str(normalized)], capture_output=True, text=True, check=True)
        actual_frames = int(frame_probe.stdout.strip())
        ok(actual_frames == frames, f"shot {i} normalized to {frames} frames, got {actual_frames}")
        parts.append(str(normalized))
        if old_mlt and lines:
            # MLT 7.22 on Linux can draw a text track's transparent background as opaque black, hiding the footage (and any text track
            # below it). Only on that MLT: expect a live shot drawn that way to read as a text card, and skip the colour check for a
            # line that was not drawn at all.
            mid = s._rgb(str(normalized), dur / 2, 1280)
            for txt, geom in lines:
                x, y, w, h = (float(v) / 100 for v in geom.replace("%", "").replace("/", " ").replace(":", " ").replace("x", " ").split())
                if float(mid[int(y * 720):int((y + h) * 720), int(x * 1280):int((x + w) * 1280)].max()) < 128:
                    no_ink.add(txt)
                    print(f"  NOTE: this MLT did not draw '{txt}' on shot {i}, so its colour is not checked")
            if kind == "live" and float(abs(s._rgb(str(normalized), 0.4, 160).astype(float) - s._rgb(str(normalized), dur - 0.4, 160).astype(float)).mean()) < 1:
                expect[i - 1] = "text"
                print(f"  NOTE: this MLT drew shot {i}'s footage as black under its text, so the shot is expected to read as a text card")
    ref = str(SCRATCH / "reference.mp4")
    concat_inputs = [arg for part in parts for arg in ("-i", part)]
    concat_streams = "".join(f"[{i}:v]" for i in range(len(parts)))
    cut_frame = sum(round(dur * 25) for dur, _, _, _ in REEL[:6])
    # Keep a detectable hard cut when MLT renders both sides near-black on Linux.
    concat_filter = (f"{concat_streams}concat=n={len(parts)}:v=1:a=0[joined];"
                     f"[joined]drawbox=x=0:y=0:w=1280:h=720:color=white:t=fill:enable='eq(n,{cut_frame})'[v]")
    frame_count = sum(round(dur * 25) for dur, _, _, _ in REEL)
    subprocess.run([ff, "-v", "error", "-y", *concat_inputs, "-filter_complex", concat_filter, "-map", "[v]", "-an",
                    "-frames:v", str(frame_count), "-c:v", "libx264", "-preset", "ultrafast", "-crf", "0",
                    "-pix_fmt", "yuv420p", ref], check=True)
    ok(abs(s.probe(ref)["dur"] - 19.88) < 0.1, "reference reel is about 20 s")

    real = os.environ.get("REAL_APPLE_VISION")
    if real:
        s.APPLE.parent.mkdir(parents=True, exist_ok=True)
        os.symlink(real, s.APPLE)
    else:
        (SCRATCH / "ocr.json").write_text(json.dumps(ocr_map))
        s.APPLE.write_text(FAKE.replace("MAP", repr(str(SCRATCH / "ocr.json"))))
        s.APPLE.chmod(s.APPLE.stat().st_mode | stat.S_IEXEC)

    # ---- rebuild it
    r = s.rebuild_video("rb", ref)
    print(json.dumps({k: v for k, v in r.items() if k != "shots"}))
    for sh in r["shots"]:
        print(f"  shot {sh['shot']}: {sh['start_s']:>5}-{sh['end_s']:<5} {sh['kind']:<8} sim {sh.get('similarity')} motion {sh['motion']} flat {sh['flat']} few {sh['few_colours']}  {sh['rebuilt_as']}  text={sh['text']}")
    bounds = [0.0]
    for dur, _, _, _ in REEL:
        bounds.append(bounds[-1] + dur)
    boundary_matches = len(r["shots"]) == len(REEL) and all(abs(sh["start_s"] - bounds[i]) <= 0.08 and abs(sh["end_s"] - bounds[i + 1]) <= 0.08
                           for i, sh in enumerate(r["shots"]))
    if not boundary_matches:
        print("detected boundaries:", [(x["start_s"], x["end_s"]) for x in r["shots"]])
        for at in (14.8, 17.2):   # the two cuts that drifted on Linux before
            scores = subprocess.run([ff, "-ss", str(at), "-t", "0.4", "-hide_banner", "-i", ref, "-vf",
                                     "scdet=threshold=0,metadata=print:file=-",
                                     "-an", "-f", "null", "-"], capture_output=True, text=True, check=True)
            scene_scores = [line.strip() for line in (scores.stdout + scores.stderr).splitlines() if "lavfi.scd.score" in line]
            print(f"scene scores near {at + 0.2:.2f} s:", scene_scores)
        samples = [(t, s._rgb(ref, t, 160)) for t in (14.84, 14.88, 14.92, 14.96, 15.0)]
        for t, frame in samples:
            print(f"frame at {t:.2f}s RGB mean:", frame.mean(axis=(0, 1)).round(1).tolist())
        for (ta, a), (tb, b) in zip(samples, samples[1:]):
            delta = abs(a.astype(float) - b.astype(float)).mean()
            print(f"frame delta {ta:.2f}-{tb:.2f}s:", round(float(delta), 2))
    ok(r["shot_count"] == 8, f"8 shots found, got {r['shot_count']}")
    want = expect
    got = [x["kind"] for x in r["shots"]]
    ok(got == want, f"kinds {got} vs {want}")
    ok(abs(r["length_diff_s"]) <= 0.3, f"render length within 0.3 s: {r['length_diff_s']}")
    ok(all(x["similarity"] is not None for x in r["shots"]), "every shot has a measured similarity")
    ok(boundary_matches, f"shot boundaries match the fixture: {[(x['start_s'], x['end_s']) for x in r['shots']]}")
    P = s.load("rb")
    texts = [c["text"]["text"] for tr in P["tracks"] for c in tr["clips"] if c.get("text")]
    ok(sorted(texts) == sorted(["TEN TIPS", "FOR EDITORS", "SUBSCRIBE", "THE END"]), f"text came back as text clips, two lines in one shot included: {texts}")
    cols = [c["text"]["color"].lstrip("#")[-6:] for tr in P["tracks"] for c in tr["clips"] if c.get("text") and c["text"]["text"] not in no_ink]
    ok(all(min(int(h[k:k + 2], 16) for k in (0, 2, 4)) >= 200 for h in cols), f"text colour comes back near the white it was drawn in: {cols}")
    sizes = [c["text"]["size"] for tr in P["tracks"] for c in tr["clips"] if c.get("text")]
    ok(all(abs(z - 96) <= 24 for z in sizes), f"text size within a quarter of the original 96 px: {sizes}")
    v1 = next(tr for tr in P["tracks"] if tr["name"] == "V1")
    ok(len(v1["clips"]) == 8, "one V1 clip per shot")
    clips = sorted(v1["clips"], key=lambda c: c["start"])
    spans = [(round(x["start_s"] * 25), round((x["end_s"] - x["start_s"]) * 25)) for x in r["shots"]]
    ok([(c["start"], c["dur"]) for c in clips] == spans, f"each V1 clip starts and lasts as its shot: {[(c['start'], c['dur']) for c in clips]} vs {spans}")
    ok(r["similarity_avg"] is not None and 0 < r["similarity_avg"] <= 1, f"average similarity over measured shots: {r['similarity_avg']}")
    ok(all(x["similarity"] > 0.6 for x in r["shots"]), f"every shot looks like the reference: {[x['similarity'] for x in r['shots']]}")
    ok(all(x["similarity"] > 0.97 for x in r["shots"] if x["kind"] == "live" and not x["text"]), "footage shots are near identical")
    ok("placeholder" in next(x for x in r["shots"] if x["kind"] == "graphic")["rebuilt_as"], "graphic reported as a placeholder")
    raises(s.rebuild_video, "rb", ref, contains="exists")
    if not real:   # a helper that fails is reported, not read as "no text"
        s.APPLE.write_text('#!/bin/sh\necho \'{"error": "vision request failed"}\'\n')
        errs: list = []
        ok(s._ocr_lines(ref, errs) == [] and "vision request failed" in errs[0], f"OCR failure is kept for the report: {errs}")
    if os.environ.get("SHEET"):
        times = [round(x["start_s"] + (x["end_s"] - x["start_s"]) / 2, 2) for x in r["shots"]]
        sel = "+".join(f"eq(n\\,{round(t * 25)})" for t in times)
        subprocess.run([ff, "-v", "error", "-y", "-i", ref, "-i", r["render"], "-filter_complex",
                        f"[0:v]scale=320:180,select='{sel}'[a];[1:v]scale=320:180,select='{sel}'[b];[a][b]hstack,tile=1x8",
                        "-frames:v", "1", os.environ["SHEET"]], check=True)
        print("  sheet (left reference, right rebuild, at each shot's middle):", os.environ["SHEET"])
finally:
    if not os.environ.get("KEEP"):
        shutil.rmtree(SCRATCH, ignore_errors=True)
print(f"test_rebuild: {n} assertions passed")
