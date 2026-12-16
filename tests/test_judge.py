"""judge_music and score_for_video variants (issue #12).

Without the judge installed it checks the clean failure paths and that score_for_video falls back to one version.
With JUDGE_TENX_HOME pointing at a folder that holds judge-venv/ and models/audiobox-aesthetics.pt (what
`install.sh --judge` makes), it also checks that a clipped and a muddy copy of a track score lower than the clean one,
and that score_for_video keeps the best of three. Needs fluidsynth and a General MIDI soundfont (GBPRO_SOUNDFONT).
Run: python tests/test_judge.py
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRATCH = Path(tempfile.mkdtemp(prefix="10x-judge-"))
os.environ["GBPRO_ROOT"] = str(SCRATCH / "songs")
REAL = os.environ.get("JUDGE_TENX_HOME")
os.environ["TENX_HOME"] = REAL or str(SCRATCH / "tenx")
sys.path.insert(0, str(REPO / "mcp" / "garageband-pro"))
import server as g  # noqa: E402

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


try:
    raises(g.judge_music, str(SCRATCH / "nope.wav"), contains="no such file")
    raises(g.score_for_video, "bad", 10, variants=0, contains="variants must be 1-6")
    raises(g.score_for_video, "bad", 10, variants=7, contains="variants must be 1-6")
    can_render = shutil.which("fluidsynth") and g.SF2.exists()
    if not REAL:
        silent = SCRATCH / "s.wav"
        subprocess.run([g.tool("ffmpeg"), "-v", "error", "-f", "lavfi", "-i", "anullsrc=d=1", str(silent)], check=True)
        raises(g.judge_music, str(silent), contains="10x repair --judge")
        if can_render:
            r = g.score_for_video("nojudge", 12, variants=3)
            ok("variants" not in r and "10x repair --judge" in r.get("judge", ""), f"fallback to one version: {r}")
            ok(Path(r["file"]).exists() and not (g.ROOT / "nojudge_v2").exists(), "only one song rendered")
        else:
            print("  SKIP: fluidsynth or soundfont missing, score_for_video not rendered")
        # names stay within the 64-character limit when a suffix is added
        long = "x" * 64
        ok(g._suffixed(long, "_v2") == "x" * 61 + "_v2", "suffix replaces the end of a 64-character name")
        ok(g._suffixed("short", "_v2") == "short_v2", "short names keep their full text")
        # a judge venv whose packages do not import counts as not installed
        jv = Path(os.environ["TENX_HOME"]) / "judge-venv" / "bin"
        jv.mkdir(parents=True)
        (jv / "python").write_text("#!/bin/sh\nexit 1\n")
        (jv / "python").chmod(0o755)
        g._JUDGE_IMPORTS.clear()
        ok("partly installed" in (g._judge_ready() or ""), f"broken judge venv: {g._judge_ready()}")
        # a judge that imports but fails while scoring: score_for_video keeps the first version instead of failing
        (jv / "python").write_text('#!/bin/sh\n[ "$1" = -c ] && exit 0\necho "scorer crashed" >&2\nexit 1\n')
        g.JUDGE_MODEL.parent.mkdir(parents=True, exist_ok=True)
        g.JUDGE_MODEL.write_bytes(b"x")
        g._JUDGE_IMPORTS.clear()
        ok(g._judge_ready() is None, f"stand-in judge counts as installed: {g._judge_ready()}")
        # output that is not the scores, or scores for too few files, is a RuntimeError like any other judge failure
        (jv / "python").write_text('#!/bin/sh\n[ "$1" = -c ] && exit 0\necho "Traceback: not json"\n')
        raises(g._judge, [silent], contains="could not read")
        (jv / "python").write_text('#!/bin/sh\n[ "$1" = -c ] && exit 0\necho \'{"device": "cpu", "scores": [{"PQ": 5, "CE": 5}]}\'\n')
        raises(g._judge, [silent, silent], contains="scored 1 of 2")
        (jv / "python").write_text('#!/bin/sh\n[ "$1" = -c ] && exit 0\necho \'{"device": "cpu", "scores": [{"PQ": 5, "PC": 4, "CE": 5}]}\'\n')
        raises(g._judge, [silent], contains="left out an axis")
        (jv / "python").write_text('#!/bin/sh\n[ "$1" = -c ] && exit 0\necho "scorer crashed" >&2\nexit 1\n')
        if can_render:
            r = g.score_for_video(long, 12, variants=2)
            ok("kept the first of 2 versions" in r.get("judge", "") and "scorer crashed" in r["judge"], f"judge failure falls back: {r}")
            ok(Path(r["file"]).exists() and r["song"] == long, "the first version is kept")
            ok((g.ROOT / ("x" * 61 + "_v2") / "song.json").exists(), "the second version used a shortened name")
    else:
        ok(g._judge_ready() is None, f"judge installed under {REAL}: {g._judge_ready()}")
        ok(can_render, "fluidsynth and a soundfont are needed for the judged run")
        song = g.score_for_video("clean", 20, mood="chill", variants=1)
        clean = Path(song["file"])
        ff = g.tool("ffmpeg")
        clipped, muddy = SCRATCH / "clipped.wav", SCRATCH / "muddy.wav"
        subprocess.run([ff, "-v", "error", "-y", "-i", str(clean), "-af", "volume=24dB,alimiter=limit=1:level=false,aformat=sample_fmts=s16", str(clipped)], check=True)
        subprocess.run([ff, "-v", "error", "-y", "-i", str(clean), "-af", "lowpass=f=350,bass=g=14:f=120,volume=-4dB", str(muddy)], check=True)
        sc = {k: g.judge_music(str(p)) for k, p in (("clean", clean), ("clipped", clipped), ("muddy", muddy))}
        print("  scores:", json.dumps({k: {a: v[a] for a in g.JUDGE_AXES.values()} for k, v in sc.items()}))
        for k in ("production_quality", "production_complexity", "content_enjoyment", "content_usefulness"):
            ok(all(1 <= sc[x][k] <= 10 for x in sc), f"{k} on the 1-10 scale")
        ok(sc["clipped"]["production_quality"] < sc["clean"]["production_quality"], "clipped copy has lower production quality")
        ok(sc["muddy"]["production_quality"] < sc["clean"]["production_quality"], "muddy copy has lower production quality")
        r = g.score_for_video("judged", 20, mood="upbeat", variants=3)
        v = r["variants"]
        ok(len(v) == 3 and sum(x["kept"] for x in v) == 1, f"three variants, one kept: {v}")
        best = max(v, key=lambda x: x["production_quality"] + x["content_enjoyment"])
        ok(best["kept"] and r["file"] == best["file"] and r["song"] == best["song"], "kept the best-scoring variant")
        ok(len({x["song"] for x in v}) == 3 and all(Path(x["file"]).exists() for x in v), "variants are separate files")
        print("  variants:", json.dumps([{k: x[k] for k in ("song", "production_quality", "content_enjoyment", "kept")} for x in v]))
finally:
    shutil.rmtree(SCRATCH, ignore_errors=True)
print(f"test_judge: {n} assertions passed" + ("" if REAL else " (judge not installed: judged checks skipped)"))
