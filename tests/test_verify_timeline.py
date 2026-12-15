"""verify_timeline: a clean timeline passes; gaps, overruns, slivers, out-of-frame text and missing files are flagged."""
import os

from _common import done, ok, project, s, video

P = project("lint", width=1080, height=1920)
src = video("lint.mp4", dur=3, audio=False)
s.ingest(P, src)
s.add_clip(P, "a1", dur_s=1)
s.add_clip(P, "a1", in_s=1, dur_s=1)
v = s.verify_timeline(P)
ok(v["ok"] and v["length_s"] == 2, "back-to-back clips are clean")

s.add_clip(P, "a1", start_s=3, in_s=2, dur_s=0.9)
v = s.verify_timeline(P)
ok(any("gap" in i["what"] for i in v["issues"]), "a gap on V1 is flagged")

p = s.load(P)
_, c = s.find_clip(p, "c1")
c["dur"] = 200          # past the 3 s source
s.save(p)
v = s.verify_timeline(P)
ok(not v["ok"] and any("past the end" in i["what"] for i in v["issues"]), "a clip running past its source is high severity")
s.undo(P)

s.add_clip(P, "a1", track="V2", start_s=0, dur_s=0.03)
ok(any("sliver" in i["what"] for i in s.verify_timeline(P)["issues"]), "a one-frame clip is flagged as a sliver")

s.add_text(P, "off frame", 0, 1, track="V3", geometry="80%/10%:40%x10%")
ok(any("outside the frame" in i["what"] for i in s.verify_timeline(P)["issues"]), "text outside the frame is flagged")
s.add_text(P, "low", 0, 1, track="V4", geometry="5%/88%:90%x8%")
ok(any("phone UI" in i["what"] for i in s.verify_timeline(P)["issues"]), "text in the phone-UI zone is flagged on a portrait project")

os.rename(src, src + ".moved")
v = s.verify_timeline(P)
ok(any("source file missing" in i["what"] for i in v["issues"]), "a moved source file is flagged")
os.rename(src + ".moved", src)

done(__file__)
