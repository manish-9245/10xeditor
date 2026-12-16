"""Project edit: new project, ingest, add / trim / split / move / remove clips, undo, and the .kdenlive export."""
import xml.dom.minidom
from pathlib import Path

from _common import done, ok, project, raises, s, tone, image, video

P = project("edit", width=640, height=360, fps="30/1")
v = video("a.mp4", dur=4)
ok(s.project_info(P)["size"] == "640x360", "project size is kept")

a = s.ingest(P, v)
ok(a["asset"] == "a1" and a["kind"] == "video" and a["has_audio"], "ingest probes a video with audio")
ok(abs(a["dur"] - 4) < 0.1, "probed duration is about 4 s")
ok(s.ingest(P, v)["asset"] == "a1", "ingesting the same file twice reuses the asset")
img = s.ingest(P, image())["asset"]
ok(s.load(P)["assets"][img]["kind"] == "image", "a PNG is an image asset")
aud = s.ingest(P, tone())["asset"]
ok(s.load(P)["assets"][aud]["kind"] == "audio", "a WAV is an audio asset")
raises(s.ingest, P, "/nonexistent/file.mp4", contains="not a file")

r = s.add_clip(P, "a1", dur_s=2)
ok(len(r["clips"]) == 2, "a video with audio is placed with its linked audio clip")
ok(r["start_s"] == 0 and r["dur_s"] == 2, "first clip starts at 0 for 2 s")
r2 = s.add_clip(P, "a1", in_s=1, dur_s=1.5)
ok(r2["start_s"] == 2, "add_clip without start_s appends at the end of the track")
raises(s.add_clip, P, "a1", start_s=1, dur_s=1, contains="overlaps")
raises(s.add_clip, P, aud, track="V2", contains="can't go on")
raises(s.add_clip, P, "a1", track="X9", contains="track must look like")
still = s.add_clip(P, img, track="V2", start_s=0)["clips"][0]
ok(s.secs(s.load(P), s.find_clip(s.load(P), still)[1]["dur"]) == 5, "an image defaults to 5 s")

c1 = r["clips"][0]
s.trim_clip(P, c1, dur_s=1, ripple=True)
p = s.load(P)
ok(s.find_clip(p, c1)[1]["dur"] == 30, "trim_clip shortens the clip to 1 s (30 frames)")
ok(s.find_clip(p, r2["clips"][0])[1]["start"] == 30, "ripple trim pulls the next clip earlier")

sp = s.split_clip(P, r2["clips"][0], at_s=1.5)
ok(len(sp["new_clips"]) == 2, "split cuts the video and its linked audio")
raises(s.split_clip, P, c1, at_s=50, contains="not inside")

s.move_clip(P, sp["new_clips"][0], start_s=6)
ok(s.find_clip(s.load(P), sp["new_clips"][0])[1]["start"] == 180, "move_clip moves to 6 s")

before = len([c for t in s.load(P)["tracks"] for c in t["clips"]])
s.remove_clip(P, c1, ripple=False)
after = len([c for t in s.load(P)["tracks"] for c in t["clips"]])
ok(before - after == 2, "remove_clip also removes the linked audio")

u = s.undo(P)
ok(u["undone"] == 1 and len([c for t in s.load(P)["tracks"] for c in t["clips"]]) == before, "undo restores the removed clips")

s.fade(P, r2["clips"][0], in_s=0.5)
ok(any(f["kid"] == "fade_from_black" for f in s.find_clip(s.load(P), r2["clips"][0])[1]["filters"]), "fade adds a fade-in filter")
s.add_text(P, "Hello", start_s=0, dur_s=1, track="V3")
ok(any(c.get("text", {}).get("text") == "Hello" for t in s.load(P)["tracks"] for c in t["clips"]), "add_text places a text clip")
t = s.add_title(P, "Title", 0, 2, style="card", subtitle="sub", track="V4")
ok(len(t["clips"]) == 2, "add_title card with a subtitle makes two clips")
raises(s.add_title, P, "x", 0, 1, style="nope", contains="style")
# EffectCraft title styles: bad input is refused before anything renders; the clip keeps the caller's length and honours track
raises(s.add_title, P, "  ", 0, 1, style="typewriter", contains="text is empty")
raises(s.add_title, P, "Hi", 0, 0, style="typewriter", contains="dur_s must be > 0")
raises(s.add_title, P, "Hi", 0, 1, style="typewriter", track="A1", contains="video track")
raises(s.add_title, P, "Hi", 0, 1, style="typewriter", track="V0", contains="video track")
raises(s.add_title, P, "Hi", 0, 1, style="typewriter", track="V100", contains="video track")
_real_render = s._ec_render
s._ec_render = lambda project, body, params, du, name="gfx": (img, Path(s.load(project)["assets"][img]["path"]))   # stand-in: EffectCraft is macOS only
try:
    et = s.add_title(P, "Hi", 10, 0.5, style="typewriter", track="V7")
    _, ec = s.find_clip(s.load(P), et["clips"][0])
    ok(abs(ec["dur"] - s.frames(s.load(P), 0.5)) <= 1, f"an EffectCraft title keeps a 0.5 s length, got {ec['dur']} frames")
    ok(any(c["id"] == et["clips"][0] for t in s.load(P)["tracks"] if t["name"] == "V7" for c in t["clips"]), "an EffectCraft title goes on the track asked for")
    s.remove_clip(P, et["clips"][0], ripple=False)
finally:
    s._ec_render = _real_render

k = s.export_kdenlive(P)
doc = xml.dom.minidom.parse(k["file"])
ok(doc.documentElement.tagName == "mlt", "the .kdenlive export is well-formed MLT XML")
ok(len(doc.getElementsByTagName("playlist")) >= 2 * len(s.load(P)["tracks"]), "every track has its playlists")
raises(s.load, "no_such_project", contains="new_project first")
raises(s.new_project, P, contains="exists")

done(__file__)
