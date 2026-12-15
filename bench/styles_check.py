"""Mac runner check for issue #5: render every preview over the gradient, then again on a real cut (two CC0 photos)."""
import json, subprocess, sys, urllib.parse, urllib.request
from pathlib import Path
app, out = Path(sys.argv[1]), Path(sys.argv[2])
UA = {"User-Agent": "10xeditor-ci-check/1.0 (GitHub Actions)"}
real = out / "real"; real.mkdir(parents=True, exist_ok=True)
plates = []
for title in ["File:Dr Prash Ladva.jpg", "File:Cosplayer of Ai Asato giving heart hand gesture 20200823a.jpg"]:
    q = urllib.parse.urlencode({"action": "query", "titles": title, "prop": "imageinfo", "iiprop": "url|extmetadata", "iiurlwidth": 1920, "format": "json"})
    ii = next(iter(json.loads(urllib.request.urlopen(urllib.request.Request("https://commons.wikimedia.org/w/api.php?" + q, headers=UA), timeout=120).read())["query"]["pages"].values()))["imageinfo"][0]
    assert ii["extmetadata"]["LicenseShortName"]["value"].strip().upper() in ("CC0", "PUBLIC DOMAIN")
    p = out / f"plate{len(plates)}.jpg"; p.write_bytes(urllib.request.urlopen(urllib.request.Request(ii["thumburl"], headers=UA), timeout=120).read()); plates.append(str(p))
py = sys.executable
r1 = subprocess.run([py, str(app / "tools/render_previews.py"), "--out", str(out / "previews")])
r2 = subprocess.run([py, str(app / "tools/render_previews.py"), "--out", str(real), "--plates", *plates, "--size", "480x270"])
print("EXITS", r1.returncode, r2.returncode)
# 180315
# 191112
