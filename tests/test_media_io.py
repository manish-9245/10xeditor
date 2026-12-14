"""Render, export presets, subtitles import, and survey_media on generated clips."""
import json
import subprocess

from _common import MEDIA, done, have, ok, project, raises, s, skip, tone, video

# ---- subtitles import (no renderer needed)
P = project("subs", width=640, height=360)
srt = MEDIA / "cues.srt"
srt.write_text("1\n00:00:00,500 --> 00:00:01,500\nHello <i>there</i>\n\n2\n00:00:01,500 --> 00:00:02,250\nSecond line\nand more\n\n"
               "3\n00:00:03,000 --> 00:00:03,010\ntoo short\n", encoding="utf-8")
r = s.import_subtitles(P, str(srt))
ok(r["cues"] == 2, "two usable cues are imported, the 10 ms one is dropped")
texts = sorted(c["text"]["text"] for t in s.load(P)["tracks"] for c in t["clips"] if c.get("text"))
ok(texts == ["Hello there", "Second line\nand more"], "tags are stripped and multi-line cues kept")
ok(r["track"] == "V3", "cues go on a track above the video")
ok(abs(s._srt_time("01:02:03,450") - 3723.45) < 1e-6, "SRT time parsing")
(MEDIA / "empty.srt").write_text("nothing here")
raises(s.import_subtitles, P, str(MEDIA / "empty.srt"), contains="no cues")

# ---- survey_media
src = video("s1.mp4", dur=2, size="1080x1920")
sv = s.survey_media([src, tone("s2.wav", dur=2)])
ok(sv["counts"]["video"] == 1 and sv["counts"]["audio"] == 1, "survey counts one video and one audio file")
ok(sv["files"][0]["orient"] == "portrait" and sv["autopilot"]["format"] == "9:16", "a portrait clip suggests 9:16")
ok(any(q["id"] == "format" for q in sv["questions"]), "survey returns the format question")
(MEDIA / "empty_dir").mkdir()
raises(s.survey_media, [str(MEDIA / "empty_dir")], contains="no media files")
bad = s.survey_media([str(MEDIA / "missing.mp4")])
ok(bad["files"][0]["kind"] == "unreadable", "a missing file is reported as unreadable, not a crash")

# ---- render + export presets (need melt)
if not have("melt"):
    skip("render/export_media need melt (install MLT / Kdenlive)")
else:
    R = project("rend", width=320, height=240)
    s.ingest(R, video("r.mp4", dur=2))
    s.add_clip(R, "a1", dur_s=1.5)
    out = s.render(R)
    ok(abs(out["dur"] - 1.5) < 0.2 and out["w"] == 320 and out["has_audio"], "render gives a 1.5 s 320x240 file with audio")
    raises(s.render, R, output="/tmp/outside.mp4", contains="inside the workspace")
    fr = s.extract_frame(out["file"], 0.5)
    ok(fr["file"].endswith(".png"), "extract_frame writes a PNG")
    for preset, ext, w in (("square_1x1", "mp4", 1080), ("whatsapp_small", "mp4", 320), ("wav", "wav", 0), ("gif", "gif", 480)):
        e = s.export_media(R, preset)
        ok(e["file"].endswith("." + ext), f"{preset} writes a .{ext}")
        if w:
            j = json.loads(subprocess.run(["ffprobe", "-v", "error", "-print_format", "json", "-show_streams", e["file"]], capture_output=True, text=True).stdout)
            ok(j["streams"][0]["width"] == w, f"{preset} is {w} px wide")
    th = s.export_media(R, "thumbnail")
    ok(th["file"].endswith("_thumb.jpg"), "thumbnail writes a jpg")
    raises(s.export_media, R, "nope", contains="preset:")

done(__file__)
