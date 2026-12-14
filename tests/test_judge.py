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
