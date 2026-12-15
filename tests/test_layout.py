"""layout: presets place one clip per track with the right cell transform; bad input is rejected."""
from _common import done, have, ok, project, raises, s, skip, video

P = project("lay", width=640, height=360)
a = s.ingest(P, video("l1.mp4", dur=2))["asset"]
b = s.ingest(P, video("l2.mp4", dur=2, freq=660))["asset"]
raises(s.layout, P, [a, b], preset="nope", contains="preset must be one of")
raises(s.layout, P, [a, b, a], preset="side_by_side", contains="2 slots")
if not have("ffmpeg"):
    skip("layout render path needs ffmpeg")
else:
    r = s.layout(P, [a, b], preset="side_by_side", dur_s=1)
    ok([x["slot"] for x in r["slots"]] == [1, 2], "two slots filled")
    p = s.load(P)
    tracks = {t["name"] for t in p["tracks"] if t["kind"] == "video" and t["clips"]}
    ok({"V1", "V2"} <= tracks, "each slot gets its own video track")
    _, c2 = s.find_clip(p, r["slots"][1]["clip"])
    rect = c2["filters"][-1]["params"]
    ok(any("320 0 320 360" in str(v) for v in rect.values()), "slot 2 sits in the right half (320 0 320 360)")
    _, c1 = s.find_clip(p, r["slots"][0]["clip"])
    aud = [c for t in p["tracks"] if t["kind"] == "audio" for c in t["clips"] if c["start"] < 30]
    ok(len(aud) == 1 and aud[0]["asset"] == c1["asset"], "only slot 1 keeps audio, on any audio track")
    r = s.layout(P, [a, b], preset="pip_bottom_right", start_s=2, dur_s=1, fit="contain")
    ok(r["fit"] == "contain" and len(r["slots"]) == 2, "contain fit fills the big slot and the picture-in-picture slot")
    _, pip = s.find_clip(s.load(P), r["slots"][1]["clip"])
    ok(pip["filters"] and pip["asset"] == b, "the picture-in-picture clip gets its own cell transform")

done(__file__)
