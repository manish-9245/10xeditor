"""Mac runner check for issue #10: real Apple Vision tracking on CC0 photos turned into moving clips.

Finds CC0 photos of a hand and of a face on Wikimedia Commons, pans/zooms each into a clip, runs the real helper's `track`,
then runs tracked_caption through the server with melt and writes a 6-frame strip. Prints one RESULT line of JSON.
Usage: python track_check.py <repo checkout of fix/10-tracking> <apple-vision binary> <outdir>
"""
import json, os, subprocess, sys, urllib.parse, urllib.request
from pathlib import Path

repo, av, out = Path(sys.argv[1]), sys.argv[2], Path(sys.argv[3])
out.mkdir(parents=True, exist_ok=True)
UA = {"User-Agent": "10xeditor-ci-check/1.0 (GitHub Actions)"}


def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60).read()


def cc0(query, n=12):
    q = urllib.parse.urlencode({"action": "query", "generator": "search", "gsrnamespace": 6, "gsrsearch": f"{query} filetype:bitmap",
                                "gsrlimit": 40, "prop": "imageinfo", "iiprop": "url|extmetadata|size", "iiurlwidth": 1280, "format": "json"})
    d = json.loads(get("https://commons.wikimedia.org/w/api.php?" + q))
    res = []
    for p in (d.get("query") or {}).get("pages", {}).values():
        ii = p["imageinfo"][0]
        lic = ii["extmetadata"].get("LicenseShortName", {}).get("value", "")
        if lic.strip().upper() == "CC0" and ii["width"] >= 800:
            res.append({"title": p["title"], "page": ii["descriptionurl"], "thumb": ii["thumburl"], "license": lic})
    return res[:n]


PINNED = {"hand": ["File:Cosplayer of Ai Asato giving heart hand gesture 20200823a.jpg",
                   "File:Alia Han as Tokai Teio standing and giving heart hand gesture, right side 20220716c.jpg"],
          "face": ["File:Dr Prash Ladva.jpg", "File:Cosplayer of Ai Asato giving heart hand gesture 20200823a.jpg"]}


def by_title(title):
    q = urllib.parse.urlencode({"action": "query", "titles": title, "prop": "imageinfo", "iiprop": "url|extmetadata|size", "iiurlwidth": 1280, "format": "json"})
    try:
        pg = next(iter(json.loads(get("https://commons.wikimedia.org/w/api.php?" + q))["query"]["pages"].values()))
        ii = pg["imageinfo"][0]
    except Exception as e:  # noqa: BLE001
        print("lookup failed", title, str(e)[:120])
        return []
    lic = ii["extmetadata"].get("LicenseShortName", {}).get("value", "").strip()
    return [{"title": title, "page": ii["descriptionurl"], "thumb": ii["thumburl"], "license": lic}] if lic.upper() in ("CC0", "PUBLIC DOMAIN") else []


def clip(img, dst, motion):
    vf = {"pan": "scale=1600:-2,crop=1280:720:x='(in_w-1280)*t/4':y='(in_h-720)/2'",
          "zoom": "scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720,zoompan=z='1+0.15*on/100':d=1:s=1280x720:fps=25"}[motion]
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-loop", "1", "-i", str(img), "-t", "4", "-r", "25", "-vf", vf, "-pix_fmt", "yuv420p", str(dst)], check=True)


def track(video, kind):
    r = subprocess.run([av, "track", str(video), kind, "10"], capture_output=True, text=True, timeout=600)
    j = json.loads(r.stdout)
    return j


result = {}
for kind, queries in (("hand", ["open hand palm", "hand gesture", "waving hand", "raised hand"]), ("face", ["portrait face", "headshot portrait"])):
    seen, best = set(), None
    for q in [None] + queries:      # known CC0 files first: Commons search is sometimes empty or rate-limited on CI
        try:
            cands = [x for t in PINNED[kind] for x in by_title(t)] if q is None else cc0(q)
        except Exception as e:  # noqa: BLE001
            print(kind, "search failed", q, str(e)[:120])
            continue
        for c in cands:
            if c["title"] in seen:
                continue
            seen.add(c["title"])
            img = out / f"{kind}-{len(seen)}.jpg"
            try:
                img.write_bytes(get(c["thumb"]))
                vid = out / f"{kind}-{len(seen)}.mp4"
                clip(img, vid, "pan" if kind == "face" else "zoom")
                j = track(vid, kind)
            except Exception as e:  # noqa: BLE001
                print(kind, c["title"], "skipped:", str(e)[:120])
                continue
            cov = j["found"] / max(1, j["frames"])
            print(kind, c["title"], "coverage", round(cov, 3))
            if not best or cov > best["coverage"]:
                best = {**c, "coverage": round(cov, 3), "frames": j["frames"], "found": j["found"], "video": str(vid),
                        "sample": j["track"][len(j["track"]) // 2]}
            if cov >= 0.95:
                break
        if best and best["coverage"] >= 0.95:
            break
    result[kind] = best

# body on the face clip (a head-and-shoulders portrait usually gives nose/neck)
if result.get("face"):
    j = track(result["face"]["video"], "body")
    result["body_on_face_clip"] = {"frames": j["frames"], "found": j["found"]}

# the two decode paths agree: 10 fps asks for single frames, 25 fps (the clip's own rate) reads every frame
if result.get("face"):
    import time as _tm
    t0 = _tm.time(); lo = track(result["face"]["video"], "face"); tl = _tm.time() - t0
    t0 = _tm.time(); hi = subprocess.run([av, "track", result["face"]["video"], "face", "25"], capture_output=True, text=True, timeout=600); th = _tm.time() - t0
    hi = json.loads(hi.stdout)
    by_t = {round(f["t"], 2): f for f in hi["track"]}
    diffs = []
    for f in lo["track"]:
        g = by_t.get(round(f["t"], 2))
        if g and f["points"].get("center") and g["points"].get("center"):
            diffs.append(max(abs(f["points"]["center"][0] - g["points"]["center"][0]), abs(f["points"]["center"][1] - g["points"]["center"][1])))
    result["decode_paths"] = {"fps10_frames": lo["frames"], "fps10_s": round(tl, 2), "fps25_frames": hi["frames"], "fps25_s": round(th, 2),
                              "matched": len(diffs), "max_center_diff": round(max(diffs), 4) if diffs else None,
                              "fps10_times": [f["t"] for f in lo["track"][:6]]}
    print("decode paths", result["decode_paths"])

# end-to-end effect: tracked_caption on the face clip, rendered with melt, 6-frame strip
os.environ["KDENLIVE_PRO_ROOT"] = str(out / "projects")
os.environ["TENX_HOME"] = str(out / "tenx")
(out / "tenx").mkdir(exist_ok=True)
os.symlink(av, out / "tenx" / "apple-vision")
sys.path.insert(0, str(repo / "mcp" / "kdenlive-pro"))
import server as s  # noqa: E402

for kind in ("face", "hand"):
    if not result.get(kind) or result[kind]["coverage"] < 0.5:
        print("no usable", kind, "clip, caption not run")
        continue
    name = f"cap_{kind}"
    s.new_project(name, 1280, 720, "25/1")
    a = s.ingest(name, result[kind]["video"])["asset"]
    c = s.add_clip(name, a, "V1", 0)["clips"][0]
    cap = s.tracked_caption(name, c, "HELLO" if kind == "face" else "PORTAL", follow=kind, side="right" if kind == "face" else "above", size=56)
    rend = s.render(name)["file"]
    strip = out / f"strip-{kind}.jpg"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", rend, "-vf", "fps=6/4,scale=426:-2,tile=6x1", "-frames:v", "1", str(strip)], check=True)
    result[kind]["caption"] = cap
    result[kind]["strip"] = str(strip)
print("RESULT " + json.dumps(result))
# 184501
# 183227
# 174420
