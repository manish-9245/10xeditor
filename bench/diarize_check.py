"""Mac runner check for issue #4: diarize, smart_reframe(follow="speaker") and speaker_grid with the real apple-vision helper.

Two CC0 portraits from Wikimedia Commons sit side by side. The person whose turn it is has their mouth region stretched in time with a
`say` voice (macOS text to speech), so the faces are real (Vision has to find them) and the script of who talks when is known.
Usage: python diarize_check.py <checkout of fix/4-diarize> <apple-vision binary> <outdir>
"""
import json, os, shutil, subprocess, sys, tempfile, traceback, urllib.parse, urllib.request, wave
from pathlib import Path
import numpy as np
from PIL import Image, ImageDraw, ImageFont

repo, av, out = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)
work = Path(tempfile.mkdtemp(prefix="dz-")).resolve()
os.environ["KDENLIVE_PRO_ROOT"] = str(work / "projects")
os.environ["TENX_HOME"] = str(work / "tenx")
(work / "tenx").mkdir()
shutil.copy(av, work / "tenx" / "apple-vision")
sys.path.insert(0, str(repo / "mcp" / "kdenlive-pro"))
import server as s  # noqa: E402

UA = {"User-Agent": "10xeditor-ci-check/1.0 (GitHub Actions)"}
W, H, FPS, SR = 1280, 720, 25, 16000
R = {}


def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120).read()


def photo(title):
    q = urllib.parse.urlencode({"action": "query", "titles": title, "prop": "imageinfo", "iiprop": "url|extmetadata", "iiurlwidth": 1280, "format": "json"})
    ii = next(iter(json.loads(get("https://commons.wikimedia.org/w/api.php?" + q))["query"]["pages"].values()))["imageinfo"][0]
    lic = ii["extmetadata"].get("LicenseShortName", {}).get("value", "").strip()
    assert lic.upper() in ("CC0", "PUBLIC DOMAIN"), (title, lic)
    p = work / (title.split(":")[1].replace(" ", "_"))
    p.write_bytes(get(ii["thumburl"]))
    return p


def cover(img, w, h, top_bias=0.3):
    im = Image.open(img).convert("RGB")
    sc = max(w / im.width, h / im.height)
    im = im.resize((round(im.width * sc), round(im.height * sc)))
    x = (im.width - w) // 2
    y = int((im.height - h) * top_bias)
    return np.asarray(im.crop((x, y, x + w, y + h)))


def label(path, text):
    im = Image.open(path).convert("RGB"); d = ImageDraw.Draw(im); f = ImageFont.load_default(size=22)
    x0, y0, x1, y1 = d.textbbox((8, 8), text, font=f); d.rectangle((x0 - 4, y0 - 4, x1 + 4, y1 + 4), fill=(0, 0, 0))
    d.text((8, 8), text, font=f, fill=(255, 255, 0)); im.save(path)


try:
    # ---- the still: two portraits side by side, faces found by the real helper
    a = photo("File:Dr Prash Ladva.jpg")
    b = photo("File:Cosplayer of Ai Asato giving heart hand gesture 20200823a.jpg")
    comp = np.concatenate([cover(a, W // 2, H), cover(b, W // 2, H)], axis=1)
    Image.fromarray(comp).save(work / "comp.png")
    faces = s._apple("analyze", work / "comp.png")[0].get("faces") or []
    faces = sorted(faces, key=lambda f: f[0])
    R["faces_on_still"] = len(faces)
    assert len(faces) == 2, f"expected 2 faces on the still, Vision found {len(faces)}"

    # ---- the script and the voices (say), 20 s
    turns = [(0, 0.3, 5.0), (1, 5.2, 9.8), (0, 10.0, 14.0), (1, 14.2, 19.5)]
    lines = ["Thanks for having me on the show today, it is really good to be here and talk about all of this.",
             "Of course, we have wanted to do this episode for a long time, so tell me how it all started.",
             "It started with a small idea on a train, and then it simply grew from there, week after week.",
             "That is a great story, and I think a lot of people listening will recognise that feeling right away."]
    voices = subprocess.run(["say", "-v", "?"], capture_output=True, text=True).stdout
    vv = [v for v in ("Samantha", "Daniel", "Alex", "Fred") if v in voices][:2] or [None, None]
    R["voices"] = vv
    dur = 20.0
    audio = np.zeros(int(dur * SR), np.float32)
    for (who, t0, t1), line in zip(turns, lines):
        f = work / f"t{t0}.wav"
        cmd = ["say", "-o", str(f), "--data-format=LEI16@16000", "--file-format=WAVE", "-r", "190"]
        if vv[who % len(vv)]:
            cmd += ["-v", vv[who % len(vv)]]
        subprocess.run(cmd + [line], check=True)
        with wave.open(str(f)) as w:
            x = np.frombuffer(w.readframes(w.getnframes()), np.int16).astype(np.float32) / 32768
        x = x[: int((t1 - t0) * SR)]
        audio[int(t0 * SR): int(t0 * SR) + len(x)] = x
    with wave.open(str(work / "a.wav"), "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(SR); w.writeframes((audio * 32767).astype(np.int16).tobytes())

    # ---- frames: the talking face's mouth band opens with the loudness of the voice
    env = np.array([np.sqrt(np.mean(audio[int(i / FPS * SR): int((i + 1) / FPS * SR)] ** 2)) for i in range(int(dur * FPS))])
    env = np.clip(env / (env.max() + 1e-9) * 1.6, 0, 1)
    clip = work / "talk.mp4"
    ff = subprocess.Popen([s.exe("ffmpeg"), "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-",
                           "-i", str(work / "a.wav"), "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", str(clip)],
                          stdin=subprocess.PIPE)
    rng = np.random.default_rng(3)
    for i in range(int(dur * FPS)):
        t = i / FPS
        fr = comp.copy()
        who = next((w for w, t0, t1 in turns if t0 <= t < t1), None)
        if who is not None:
            x, y, fw, fh = faces[who]
            x0, x1 = int((x + 0.2 * fw) * W), int((x + 0.8 * fw) * W)
            m0, m1 = int((y + 0.62 * fh) * H), int((y + 0.98 * fh) * H)
            mc = (m0 + m1) / 2
            k = 1 + 0.35 * env[i]
            rows = np.clip(np.round(mc + (np.arange(m0, m1) - mc) / k).astype(int), 0, H - 1)
            fr[m0:m1, x0:x1] = comp[rows, x0:x1]
        # everyone moves a little (a nod is not talking): shift the whole frame by up to 2 px
        dy = int(round(2 * np.sin(2 * np.pi * 0.4 * t)))
        fr = np.roll(fr, dy, axis=0)
        fr = np.clip(fr.astype(np.int16) + rng.integers(-3, 4, fr.shape), 0, 255).astype(np.uint8)
        ff.stdin.write(fr.tobytes())
    ff.stdin.close(); ff.wait()

    # ---- the tools
    s.new_project("dz", 1080, 1920, "25/1")
    asset = s.ingest("dz", str(clip))["asset"]
    d = s.diarize("dz", asset)
    R["diarize"] = {"confidence": d["confidence"], "speakers": len(d["speakers"]),
                    "segments": [(g["speaker"], round(g["start_s"], 1), round(g["end_s"], 1)) for g in d["segments"]]}
    truth = lambda t: next((f"S{w + 1}" for w, t0, t1 in turns if t0 <= t < t1 + 0.2), None)  # noqa: E731
    said = lambda t: next((g["speaker"] for g in d["segments"] if g["start_s"] <= t < g["end_s"]), None)  # noqa: E731
    probes = [t + 0.5 for t in range(20) if truth(t + 0.5)]
    R["agreement"] = round(sum(truth(t) == said(t) for t in probes) / len(probes), 3)
    r = s.smart_reframe(str(clip), output=str(work / "v.mp4"), in_s=0, dur_s=20, follow="speaker")
    R["reframe"] = r.get("reframe")
    g = s.layout("dz", [asset], "speaker_grid", 0, 20)
    R["grid"] = {"tiles": len(g["slots"]), "note": g.get("note")}
    rend = s.render("dz")["file"]
    # contact sheet: the vertical reframe and the grid at four moments
    tiles = []
    for t in (2.5, 7.5, 12.0, 17.0):
        for src in (r["file"], rend):
            p = work / f"f{t}_{Path(src).stem}.png"
            subprocess.run([s.exe("ffmpeg"), "-v", "error", "-y", "-ss", str(t), "-i", src, "-frames:v", "1", "-vf", "scale=270:480", str(p)], check=True)
            label(p, f"{t}s {truth(t)}")
            tiles.append(np.asarray(Image.open(p).convert("RGB")))
    sheet = np.concatenate([np.concatenate(tiles[i:i + 2], axis=1) for i in range(0, 8, 2)], axis=1)
    Image.fromarray(sheet).save(out / "diarize_sheet.jpg", quality=85)
    Image.fromarray(comp).resize((640, 360)).save(out / "diarize_still.jpg", quality=85)
    R["ok"] = True
except Exception as e:  # noqa: BLE001
    traceback.print_exc()
    R["error"] = repr(e)[:400]
print("RESULT " + json.dumps(R))
