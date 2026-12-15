"""Shared helpers for the smoke tests: an isolated workspace, generated media, and a tiny assert counter.

Every test file imports this first. It points KDENLIVE_PRO_ROOT and TENX_HOME at a throwaway folder so a test can never
touch real projects, then imports the kdenlive-pro server module as `s`.
"""
import os
import atexit
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
SCRATCH = Path(tempfile.mkdtemp(prefix="10x-tests-"))
atexit.register(shutil.rmtree, SCRATCH, ignore_errors=True)   # cleaned up even when a test fails early
os.environ["KDENLIVE_PRO_ROOT"] = str(SCRATCH / "projects")
os.environ["TENX_HOME"] = str(SCRATCH / "tenx")
os.environ.setdefault("ANIM_KIT", str(SCRATCH / "no-kit"))   # voice/animation kit absent: tools must fail cleanly
sys.path.insert(0, str(REPO / "mcp" / "kdenlive-pro"))

import server as s  # noqa: E402

MEDIA = SCRATCH / "media"
MEDIA.mkdir(parents=True, exist_ok=True)
_count = 0
_skipped = []


def ok(cond, msg: str) -> None:
    """One counted assertion."""
    global _count
    assert cond, msg
    _count += 1


def raises(fn, *args, contains: str = "", **kw) -> str:
    """Assert that fn(*args) raises; return the message. Counts as one assertion."""
    try:
        fn(*args, **kw)
    except Exception as e:  # noqa: BLE001 - any error type is fine, the message is what users see
        ok(contains.lower() in str(e).lower(), f"{fn.__name__}: expected an error mentioning {contains!r}, got {e!r}")
        return str(e)
    ok(False, f"{fn.__name__}{args}: expected an error, got none")


def skip(reason: str) -> None:
    _skipped.append(reason)
    print(f"  SKIP: {reason}")


def have(tool: str) -> bool:
    """True when the server can find the tool: on PATH or in the Kdenlive app bundle (where macOS installs keep melt)."""
    try:
        s.exe(tool)
        return True
    except RuntimeError:
        return False


def ffmpeg(*args: str) -> None:
    r = subprocess.run(["ffmpeg", "-y", "-v", "error", *args], capture_output=True, text=True)
    if r.returncode:
        raise RuntimeError(r.stderr[-400:])


def video(name: str = "clip.mp4", dur: float = 3, size: str = "320x240", rate: int = 30, audio: bool = True, freq: int = 440) -> str:
    """A generated test clip (testsrc picture, sine tone). Nothing is committed to the repo."""
    out = MEDIA / name
    if not out.exists():
        args = ["-f", "lavfi", "-i", f"testsrc=size={size}:rate={rate}:duration={dur}"]
        if audio:
            args += ["-f", "lavfi", "-i", f"sine=frequency={freq}:duration={dur}", "-c:a", "aac", "-shortest"]
        ffmpeg(*args, "-c:v", "libx264", "-pix_fmt", "yuv420p", str(out))
    return str(out)


def tone(name: str = "tone.wav", dur: float = 3, freq: int = 330) -> str:
    out = MEDIA / name
    if not out.exists():
        ffmpeg("-f", "lavfi", "-i", f"sine=frequency={freq}:duration={dur}", str(out))
    return str(out)


def image(name: str = "still.png", size: str = "320x240") -> str:
    out = MEDIA / name
    if not out.exists():
        ffmpeg("-f", "lavfi", "-i", f"color=c=red:size={size}:duration=1", "-frames:v", "1", str(out))
    return str(out)


def project(name: str, **kw) -> str:
    s.new_project(name, **kw)
    return name


def done(name: str) -> None:
    shutil.rmtree(SCRATCH, ignore_errors=True)
    print(f"{Path(name).name}: {_count} assertions passed" + (f", {len(_skipped)} skipped" if _skipped else ""))
    print(f"ASSERTIONS {_count}")
