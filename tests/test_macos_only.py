"""Pieces that only exist on macOS (Apple Vision helper, EffectCraft, the Kdenlive window). Skipped elsewhere with the reason printed."""
import sys

from _common import done, ok, raises, s, skip

ok(isinstance(s.doctor(), dict) and "melt" in s.doctor(), "doctor() reports on melt/ffmpeg on any OS")
if sys.platform != "darwin":
    skip("Apple Vision helper (apple_analyze, smart_reframe) is macOS-only")
    skip("EffectCraft (ec_* tools) is a macOS binary")
    skip("the open Kdenlive window is macOS-only here")
    s.new_project("syncx", 640, 360, "25/1")
    raises(s.sync_to_kdenlive, "syncx", contains="export_kdenlive")
else:
    try:
        d = s.ec_doctor()
    except RuntimeError as e:   # EffectCraft is optional: `10x` lets you skip it
        skip(f"EffectCraft not installed: {e}")
    else:
        ok(isinstance(d, dict), "ec_doctor answers on macOS")
    if not s.APPLE.exists():
        skip("Apple Vision helper not built: run `10x repair`")
    else:
        raises(s.apple_analyze, "/nonexistent.mp4", contains="")

done(__file__)
