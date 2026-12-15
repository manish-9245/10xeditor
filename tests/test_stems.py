"""separate_audio: input checks always run; the separation itself runs only when the optional stems install is there (10x repair --stems).

Run: python3 tests/test_stems.py   (needs ffmpeg; the null test also needs ~/.10xeditor/stems-venv with the htdemucs model)
"""
import os
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np

REPO = Path(__file__).resolve().parent.parent
SCRATCH = Path(tempfile.mkdtemp(prefix="10x-stems-"))
os.environ["KDENLIVE_PRO_ROOT"] = str(SCRATCH / "projects")
REAL_HOME = Path(os.environ.get("TENX_HOME", Path.home() / ".10xeditor"))
sys.path.insert(0, str(REPO / "mcp" / "kdenlive-pro"))
import server as s  # noqa: E402

N = 0


def ok(cond, msg):
    global N
    assert cond, msg
    N += 1


def ff(*a):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *a], check=True)


song = str(SCRATCH / "song.wav")      # a tone "voice" over a noise-and-click "band", 30 s
ff("-f", "lavfi", "-i", "sine=frequency=330:duration=30", "-f", "lavfi", "-i", "anoisesrc=d=30:a=0.05:c=pink",
   "-f", "lavfi", "-i", "aevalsrc=if(lt(mod(t\\,0.5)\\,0.01)\\,0.6\\,0):d=30", "-filter_complex", "amix=inputs=3:normalize=0", "-ac", "2", "-ar", "44100", song)
silent = str(SCRATCH / "silent.mp4")
ff("-f", "lavfi", "-i", "testsrc=duration=2", "-an", "-c:v", "libx264", silent)
s.new_project("st")
a = s.ingest("st", song)["asset"]
v = s.ingest("st", silent)["asset"]


def err(fn, want, *args):
    try:
        fn(*args)
    except (ValueError, RuntimeError) as e:
        ok(want in str(e), f"expected {want!r} in {e}")
        return
    ok(False, f"expected an error with {want!r}")


err(s.separate_audio, "stems:", "st", a, ["piano"])
err(s.separate_audio, "model must", "st", a, None, "../evil")
_py = s.STEMS_VENV / "bin" / "python"
installed = _py.is_file() and subprocess.run([str(_py), "-c", "import demucs, torch"], capture_output=True).returncode == 0  # same check as separate_audio
if not installed:
    err(s.separate_audio, "run: 10x repair --stems", "st", a)
    print("  SKIP: stems not installed here, so the separation and the null test did not run")
else:
    err(s.separate_audio, "no sound", "st", v)
    r = s.separate_audio("st", a)
    ok(set(r["stems"]) == {"vocals", "instrumental"}, "vocals and instrumental assets")
    for k, x in r["stems"].items():
        ok(abs(x["dur"] - r["source_dur"]) <= 0.1, f"{k} lasts as long as the source")
    p = s.load("st")

    def pcm(path):
        raw = subprocess.run(["ffmpeg", "-v", "error", "-i", path, "-ac", "2", "-ar", "44100", "-f", "f32le", "-"], capture_output=True, check=True).stdout
        return np.frombuffer(raw, np.float32)
    x = pcm(song)
    y = pcm(p["assets"][r["stems"]["vocals"]["asset"]]["path"]) + pcm(p["assets"][r["stems"]["instrumental"]["asset"]]["path"])
    voc = pcm(p["assets"][r["stems"]["vocals"]["asset"]]["path"])
    voc_db = 10 * np.log10(np.mean(voc ** 2) / np.mean(x ** 2) + 1e-12)
    ok(voc_db > -40, f"the vocal stem is not silent ({voc_db:.1f} dB against the source), so the instrumental is not just the source")
    ok(not list((s.pdir("st") / "stems").rglob("*.f32")), "no raw PCM left in the project")
    n = min(len(x), len(y))
    null_db = 10 * np.log10(np.mean((x[:n] - y[:n]) ** 2) / np.mean(x[:n] ** 2) + 1e-12)
    print(f"  null test: vocals + instrumental vs source = {null_db:.1f} dB; {r['seconds_per_minute_of_audio']} s per minute on {r['device']}")
    ok(null_db <= -30, f"stems sum back to the source within -30 dB (got {null_db:.1f})")

print(f"stems OK ({N} assertions)")
print(f"ASSERTIONS {N}")
