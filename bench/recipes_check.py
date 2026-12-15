"""Mac runner check for issue #8: subject_matte, behind_subject, stylize and capture_webpage on real footage.

Finds a CC0 / public-domain video of a person on Wikimedia Commons, then runs each tool through the server and measures it.
Usage: python recipes_check.py <checkout of fix/8-verify-recipes> <apple-vision binary> <outdir>
Prints one RESULT line of JSON; contact sheets go to <outdir>/*.jpg.
"""
import json, os, subprocess, sys, time, traceback, urllib.parse, urllib.request
from pathlib import Path
import numpy as np

repo, av, out = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)
UA = {"User-Agent": "10xeditor-ci-check/1.0 (GitHub Actions)"}
R = {}


def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=120).read()


def ff(*a):
    subprocess.run(["ffmpeg", "-v", "error", "-y", *map(str, a)], check=True)


def frame(path, t, w=None, h=None):
    """RGB frame as uint8 array."""
    vf = ["-vf", f"scale={w}:{h}"] if w else []
    r = subprocess.run(["ffmpeg", "-v", "error", "-ss", str(t), "-i", str(path), "-frames:v", "1", *vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"],
                       capture_output=True, check=True)
    pr = json.loads(subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "json", str(path)],
                                   capture_output=True, text=True).stdout)["streams"][0]
    W, H = (w, h) if w else (pr["width"], pr["height"])
    return np.frombuffer(r.stdout, np.uint8).reshape(H, W, 3)


def label(path, text):
    """Write a label in the top-left corner (Homebrew's ffmpeg has no drawtext)."""
    from PIL import Image, ImageDraw, ImageFont
    im = Image.open(path).convert("RGB")
    d = ImageDraw.Draw(im)
    f = ImageFont.load_default(size=22)
    x0, y0, x1, y1 = d.textbbox((8, 8), text, font=f)
    d.rectangle((x0 - 4, y0 - 4, x1 + 4, y1 + 4), fill=(0, 0, 0))
    d.text((8, 8), text, font=f, fill=(255, 255, 0))
    im.save(path)


def videos(query):
    q = urllib.parse.urlencode({"action": "query", "generator": "search", "gsrnamespace": 6, "gsrsearch": f"{query} filetype:video",
                                "gsrlimit": 40, "prop": "imageinfo", "iiprop": "url|extmetadata|size|mime", "format": "json"})
    d = json.loads(get("https://commons.wikimedia.org/w/api.php?" + q))
    res = []
    for p in (d.get("query") or {}).get("pages", {}).values():
        ii = p["imageinfo"][0]
        lic = ii["extmetadata"].get("LicenseShortName", {}).get("value", "").strip()
        if lic.upper() in ("CC0", "PUBLIC DOMAIN") and ii.get("size", 0) < 120e6 and ii.get("width", 0) >= 640 and ii.get("duration", 99) >= 5:
            res.append({"title": p["title"], "page": ii["descriptionurl"], "url": ii["url"], "license": lic, "w": ii["width"], "h": ii["height"]})
    return res


# ---------------------------------------------------------------- footage: a CC0 photo of a person (the one the tracking check used), made into
# a 6 s slow push-in at 30 fps. Commons video search hit rate limits and returned unsuitable clips, so one known file is fetched instead.
src = None
TITLES = ["File:Cosplayer of Ai Asato giving heart hand gesture 20200823a.jpg", "File:Dr Prash Ladva.jpg"]
for title in TITLES:
    try:
        q = urllib.parse.urlencode({"action": "query", "titles": title, "prop": "imageinfo", "iiprop": "url|extmetadata|size", "iiurlwidth": 1920, "format": "json"})
        pg = next(iter(json.loads(get("https://commons.wikimedia.org/w/api.php?" + q))["query"]["pages"].values()))
        ii = pg["imageinfo"][0]
        lic = ii["extmetadata"].get("LicenseShortName", {}).get("value", "").strip()
        if lic.upper() not in ("CC0", "PUBLIC DOMAIN"):
            print("skip", title, lic)
            continue
        img = out / "photo.jpg"
        img.write_bytes(get(ii["thumburl"]))
        cand = out / "cand.mp4"
        ff("-loop", 1, "-i", img, "-t", 6, "-vf", "scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,zoompan=z='1+0.12*on/180':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=1280x720:fps=30",
           "-c:v", "libx264", "-crf", 16, "-pix_fmt", "yuv420p", cand)
        hits = 0
        for tt in (0.5, 2.5, 4.5):
            ff("-ss", tt, "-i", cand, "-frames:v", 1, out / "probe.png")
            j = json.loads(subprocess.run([av, "mask", str(out / "probe.png"), str(out / "probe_m.png")], capture_output=True, text=True).stdout or "{}")
            hits += bool(j.get("subjects"))
        print("candidate", title, lic, "subject in", hits, "of 3")
        if hits == 3:
            src = {"title": title, "page": ii["descriptionurl"], "license": lic, "w": 1280, "h": 720, "file": str(out / "source.mp4"),
                   "note": "still photo made into a 6 s push-in"}
            cand.rename(out / "source.mp4")
            break
    except Exception as e:  # noqa: BLE001
        print("skip", title, str(e)[:160])
R["source"] = src and {k: src[k] for k in ("title", "page", "license", "w", "h")}
if not src:
    print("RESULT " + json.dumps(R))
    sys.exit(1)

os.environ["KDENLIVE_PRO_ROOT"] = str(out / "projects")
os.environ["TENX_HOME"] = str(out / "tenx")
(out / "tenx").mkdir(exist_ok=True)
os.symlink(av, out / "tenx" / "apple-vision")
sys.path.insert(0, str(repo / "mcp" / "kdenlive-pro"))
import server as s  # noqa: E402

# ---------------------------------------------------------------- subject_matte: edges, empty frames, stepping
s.new_project("m", 1280, 720, "30/1")
a = s.ingest("m", src["file"])["asset"]
t0 = time.time()
m = s.subject_matte("m", a, 0.5, 4, 12)
R["matte"] = {**{k: m[k] for k in ("frames", "fps", "dur_s")}, "secs": round(time.time() - t0, 1)}
cut = m["file"]
alpha = []
rows = []
for t in (0.25, 1.5, 3.0):
    rgba = subprocess.run(["ffmpeg", "-v", "error", "-ss", str(t), "-i", cut, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], capture_output=True).stdout
    pr = json.loads(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "stream=width,height", "-of", "json", cut], capture_output=True, text=True).stdout)["streams"][0]
    A = np.frombuffer(rgba, np.uint8).reshape(pr["height"], pr["width"], 4)[..., 3]
    alpha.append({"t": t, "opaque": round(float((A > 200).mean()), 3), "partial": round(float(((A > 20) & (A <= 200)).mean()), 4)})
R["matte"]["alpha"] = alpha
R["matte"]["cutout_size"] = f'{pr["width"]}x{pr["height"]}'
# sheet: source | cut-out over magenta, 3 moments, and a 2x zoom on the top of the subject (hair)
ff("-i", src["file"], "-i", cut, "-filter_complex",
   "[0:v]trim=start=0.5:duration=4,setpts=PTS-STARTPTS,scale=640:-2,fps=12[a];[1:v]scale=640:-2,fps=12[c];color=c=magenta:s=640x360:r=12[bg];"
   "[bg][c]overlay=shortest=1[b];[a][b]hstack,select='eq(n\\,3)+eq(n\\,18)+eq(n\\,36)',tile=1x3",
   "-frames:v", 1, out / "matte.jpg")

# ---------------------------------------------------------------- behind_subject: does the cut-out land exactly on the person?
def align_case(name, W, H, geom):
    s.new_project(name, W, H, "30/1")
    aa = s.ingest(name, src["file"])["asset"]
    c = s.add_clip(name, aa, "V1", 0, in_s=0.5, dur_s=3, with_audio=False)["clips"][0]
    if geom == "transform":
        s.transform(name, c, 10, 12, 60, 60)
    elif geom == "fill":
        s.fill_frame(name, c)
    base = s.render(name)["file"]
    res = {}
    for fps in (30, 12):
        pj = f"{name}{fps}"
        (out / "projects" / pj).mkdir(parents=True, exist_ok=True)
        import shutil
        shutil.rmtree(out / "projects" / pj)
        shutil.copytree(out / "projects" / name, out / "projects" / pj)
        P = s.load(pj); P["name"] = pj; s.save(P)
        b = s.behind_subject(pj, c, "BEHIND", size=160, fps=fps)
        P = s.load(pj)
        txt = [cl["id"] for t in P["tracks"] if t["name"] == b["text_clip_track"] for cl in t["clips"]]
        for tid in txt:                       # drop the words: base + cut-out alone must equal base wherever the cut-out is
            s.remove_clip(pj, tid, ripple=False)
        alone = s.render(pj)["file"]
        for tid in []:
            pass
        diffs = []
        for t in (0.5, 1.5, 2.5):
            d = np.abs(frame(base, t).astype(int) - frame(alone, t).astype(int)).max(axis=2)
            diffs.append({"t": t, "mean": round(float(d.mean()), 2), "over30": round(float((d > 30).mean()), 4)})
        res[f"fps{fps}"] = diffs
        # with the words, for the sheet
        s2 = f"{pj}w"
        shutil.copytree(out / "projects" / name, out / "projects" / s2)
        P = s.load(s2); P["name"] = s2; s.save(P)
        s.behind_subject(s2, c, "BEHIND", size=160, fps=fps)
        withw = s.render(s2)["file"]
        if fps == 12:
            ff("-i", base, "-i", alone, "-i", withw, "-filter_complex",
               "[0:v]scale=480:-2[a];[1:v]scale=480:-2[b];[a][b]blend=all_expr='abs(A-B)*4'[d];[2:v]scale=480:-2[w];[w][d]hstack,select='eq(n\\,45)',tile=1x1",
               "-frames:v", 1, out / f"behind-{name}.jpg")
    return res


R["behind"] = {}
for name, W, H, geom in (("plain", 1280, 720, None), ("moved", 1280, 720, "transform"), ("vert", 1080, 1920, "fill")):
    try:
        R["behind"][name] = align_case(name, W, H, geom)
    except Exception as e:  # noqa: BLE001
        R["behind"][name] = {"error": repr(e)[:300]}
        traceback.print_exc()

# ---------------------------------------------------------------- stylize: every look on video and on a still
s.new_project("st", 1280, 720, "30/1")
va = s.ingest("st", src["file"])["asset"]
ff("-ss", 2, "-i", src["file"], "-frames:v", 1, out / "still.png")
ia = s.ingest("st", str(out / "still.png"))["asset"]
R["stylize"] = {}
tiles = []
for look in sorted(s._LOOKS):
    row = {}
    for kind, asset in (("video", va), ("image", ia)):
        try:
            t0 = time.time()
            o = s.stylize("st", asset, look, 0.5, 3)
            f1 = frame(o["file"], 1.5, 640, 360).astype(int)
            ref = frame(src["file"] if kind == "video" else str(out / "still.png"), 2.0 if kind == "video" else 0, 640, 360).astype(int)
            f0 = frame(o["file"], 0.1, 640, 360).astype(int)
            row[kind] = {"secs": round(time.time() - t0, 1), "diff_vs_source": round(float(np.abs(f1 - ref).mean()), 1),
                         "change_over_time": round(float(np.abs(f1 - f0).mean()), 1), "mean_level": round(float(f1.mean()), 1)}
            if kind == "video":
                tiles.append((look, o["file"]))
        except Exception as e:  # noqa: BLE001
            row[kind] = {"error": repr(e)[:300]}
    R["stylize"][look] = row
# contact sheet with labels
lab = []
for i, (look, f) in enumerate(tiles):
    p = out / f"look_{i:02d}.png"
    ff("-ss", 1.5, "-i", f, "-frames:v", 1, "-vf", f"scale=400:-2", p)
    label(p, look)
    lab.append(p)
ff("-ss", 2.0, "-i", src["file"], "-frames:v", 1, "-vf", "scale=400:-2", out / "look_src.png")
label(out / "look_src.png", "source")
lab.insert(0, out / "look_src.png")
ins = sum((["-i", str(p)] for p in lab), [])
n = len(lab)
ff(*ins, "-filter_complex", "".join(f"[{i}:v]" for i in range(n)) + f"xstack=inputs={n}:layout=" +
   "|".join(f"{(i % 4) * 400}_{(i // 4) * 225}" for i in range(n)) + ":fill=black", "-frames:v", 1, out / "looks.jpg")

# ---------------------------------------------------------------- capture_webpage: a normal page, a phone page, pages that fight headless Chrome, bad input
s.new_project("web", 1280, 720, "30/1")
R["web"] = {}
chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
for key, url, kw in (("example", "https://example.com", {}), ("example_mobile", "https://example.com", {"mobile": True}),
                     ("wikipedia_full", "https://en.wikipedia.org/wiki/Video_editing", {"full_page": True}),
                     ("bot_test_1", "https://nowsecure.nl", {}), ("bot_test_2", "https://www.g2.com", {}),
                     ("bot_test_3", "https://www.zillow.com", {}), ("bot_test_4", "https://www.indeed.com", {}),
                     ("dead_host", "https://does-not-exist.10xeditor.invalid", {}), ("http", "http://example.com", {}), ("private", "https://127.0.0.1", {})):
    t0 = time.time()
    try:
        o = s.capture_webpage("web", url, **kw)
        img = frame(o["file"], 0, 320, 200)
        R["web"][key] = {"ok": True, "secs": round(time.time() - t0, 1), "size": o["size"], "std": round(float(img.std()), 1)}
        ff("-i", o["file"], "-vf", "scale=640:-2", "-frames:v", 1, out / f"web-{key}.jpg")
    except Exception as e:  # noqa: BLE001
        R["web"][key] = {"ok": False, "secs": round(time.time() - t0, 1), "error": repr(e)[:300]}
    try:  # what the page said to headless Chrome (title and a few words), for writing the block detector
        dom = subprocess.run([chrome, "--headless=new", "--disable-gpu", "--virtual-time-budget=6000", "--dump-dom", url], capture_output=True, text=True, timeout=60).stdout
        import re
        tt = re.search(r"<title[^>]*>(.*?)</title>", dom, re.S | re.I)
        R["web"][key]["title"] = (tt.group(1).strip()[:120] if tt else None)
        R["web"][key]["dom_len"] = len(dom)
        R["web"][key]["markers"] = [m for m in ("cf-chl", "challenge-platform", "Just a moment", "captcha", "Access Denied", "px-captcha", "Pardon Our Interruption", "unusual traffic", "are you a human", "verify you are human", "Request blocked")
                                    if m.lower() in dom.lower()]
    except Exception as e:  # noqa: BLE001
        R["web"][key]["dom_error"] = repr(e)[:120]
print("RESULT " + json.dumps(R))
# 1930
# 193157
# 194916
# 190857
