#!/usr/bin/env python3
"""kdenlive-mcp-pro: edit video with Kdenlive/MLT over MCP.

Idea borrowed from felixkarevo/kdenlive-mcp (JSON project -> Kdenlive doc + melt render),
rebuilt small in Python, plus two things it lacks: cloning the edit style of a sample
video, and fetching free stock video/music/SFX/images.
"""
import html as html_, hashlib, ipaddress, json, os, re, shutil, socket, subprocess, sys, urllib.parse, urllib.request, uuid
from pathlib import Path
from xml.sax.saxutils import escape

from mcp.server.fastmcp import FastMCP

ROOT = Path(os.environ.get("KDENLIVE_PRO_ROOT", "~/KdenliveProjects")).expanduser()
APP_BIN = Path(os.environ.get("KDENLIVE_BIN", "/Applications/kdenlive.app/Contents/MacOS"))
UA = "kdenlive-mcp-pro/0.1"
MAX_DOWNLOAD = 500 * 1024 * 1024
KEYS_FILE = Path.home() / ".kdenlive-pro" / "keys.env"  # persistent keys: NAME=value per line; real env vars win
if KEYS_FILE.exists():
    for _l in KEYS_FILE.read_text().splitlines():
        if "=" in _l and not _l.lstrip().startswith("#"):
            _k, _v = _l.split("=", 1)
            os.environ.setdefault(_k.strip(), _v.strip())

mcp = FastMCP("kdenlive-pro")


# ---------------------------------------------------------------- helpers
def exe(name: str) -> str:
    for c in (APP_BIN / name, shutil.which(name)):
        if c and Path(c).exists():
            return str(c)
    raise RuntimeError(f"{name} not found; install Kdenlive/MLT/ffmpeg or set KDENLIVE_BIN")


def run(cmd: list[str], timeout: int = 3600) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)  # no shell


def safe(name: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", name) or name.startswith("."):
        raise ValueError("project name must match [A-Za-z0-9_.-], max 64 chars")
    return name


def pdir(name: str) -> Path:
    return ROOT / safe(name)


def load(name: str) -> dict:
    f = pdir(name) / "project.json"
    if not f.exists():
        raise ValueError(f"no project '{name}'; call new_project first")
    return json.loads(f.read_text())


def save(p: dict) -> None:
    f = pdir(p["name"]) / "project.json"
    if f.exists():  # keep the last 40 versions for undo
        h = f.parent / "_history"
        h.mkdir(exist_ok=True)
        (h / f"{p['rev']:06d}.json").write_text(f.read_text())
        for old in sorted(h.glob("*.json"))[:-40]:
            old.unlink()
    p["rev"] += 1
    f.write_text(json.dumps(p, indent=1))


def frames(p: dict, secs: float) -> int:
    return max(0, round(secs * p["fps"][0] / p["fps"][1]))


def secs(p: dict, fr: int) -> float:
    return round(fr * p["fps"][1] / p["fps"][0], 3)


def rate(s: str) -> list[int]:
    n, _, d = s.partition("/")
    return [int(n), int(d or 1)] if int(d or 1) else [30, 1]


def _check_media(p: dict) -> None:
    """Fail loudly if a clip on the timeline points at a file that was moved or deleted (melt would silently render black)."""
    used = {c["asset"] for t in p["tracks"] for c in t["clips"] if c.get("asset")}
    gone = [f'{p["assets"][a]["name"]} ({p["assets"][a]["path"]})' for a in sorted(used) if a in p["assets"] and not Path(p["assets"][a]["path"]).exists()]
    if gone:
        raise ValueError("missing source file(s), re-ingest or restore them: " + "; ".join(gone))


def probe(path: str) -> dict:
    r = run([exe("ffprobe"), "-v", "error", "-print_format", "json", "-show_format", "-show_streams", path], 60)
    if r.returncode:
        raise ValueError(f"ffprobe failed: {r.stderr.strip()[:300]}")
    j = json.loads(r.stdout)
    v = next((s for s in j["streams"] if s["codec_type"] == "video"), None)
    a = next((s for s in j["streams"] if s["codec_type"] == "audio"), None)
    fmt = j["format"]
    img = bool(v) and ("image2" in fmt.get("format_name", "") or fmt.get("format_name", "").endswith("_pipe")
                       or float(fmt.get("duration", 0) or 0) == 0)
    kind = "image" if img else "video" if v else "audio"
    w, h = (v["width"], v["height"]) if v else (0, 0)
    rot = 0
    if v:   # phone videos store sideways pixels + a rotation flag; report the size people actually see
        rot = int(float((v.get("tags") or {}).get("rotate", 0) or 0))
        for sd in v.get("side_data_list", []) or []:
            if "rotation" in sd:
                rot = int(float(sd["rotation"]))
        if abs(rot) % 180 == 90:
            w, h = h, w
    return {"kind": kind, "dur": float(fmt.get("duration") or 0), "has_audio": bool(a),
            "w": w, "h": h, "rotation": rot,
            "fps": rate(v.get("avg_frame_rate", "0/1") if v and v.get("avg_frame_rate") != "0/0" else "30/1") if v else None}


def ensure_track(p: dict, name: str) -> dict:
    t = next((t for t in p["tracks"] if t["name"] == name), None)
    if t:
        return t
    if not re.fullmatch(r"[AV][1-9]\d?", name):
        raise ValueError("track must look like V1, V2, A1, A2")
    t = {"name": name, "kind": "audio" if name[0] == "A" else "video", "clips": []}
    p["tracks"].append(t)
    p["tracks"].sort(key=lambda t: (t["kind"] != "audio", int(t["name"][1:])))  # audio first, like Kdenlive
    return t


def end_of(p: dict, t: dict) -> int:
    return max((c["start"] + c["dur"] for c in t["clips"]), default=0)


def place(p: dict, t: dict, clip: dict) -> dict:
    for c in t["clips"]:
        if clip["start"] < c["start"] + c["dur"] and c["start"] < clip["start"] + clip["dur"]:
            raise ValueError(f"overlaps {c['id']} on {t['name']} ({secs(p, c['start'])}s-{secs(p, c['start'] + c['dur'])}s); use another track")
    clip["id"] = f"c{p['next']}"
    p["next"] += 1
    t["clips"].append(clip)
    return clip


def find_clip(p: dict, cid: str):
    for t in p["tracks"]:
        for c in t["clips"]:
            if c["id"] == cid:
                return t, c
    raise ValueError(f"no clip {cid}")


def fnum(x) -> str:
    return f"{x:.4g}"


# ---------------------------------------------------------------- MLT / Kdenlive document
def _gain_to_db(g) -> str:
    """'0=0;30=1' or '1.4' (linear) -> '0=-70;30=0' or '2.92' (dB) for melt's volume `level`"""
    def one(x):
        x = float(x)
        return f"{20 * __import__('math').log10(x):.2f}" if x > 0.0003 else "-70"
    return ";".join(k + "=" + one(v) for k, v in (kv.split("=", 1) for kv in str(g).split(";"))) if "=" in str(g) else one(g)


def filt_xml(f: dict, i: int, ind: str, a: int, b: int) -> str:
    prm = dict(f["params"])
    if f["service"] == "volume" and "gain" in prm:  # melt's `gain` is deprecated and not animated; `level` (dB) is
        prm["level"] = _gain_to_db(prm.pop("gain"))
    props = {"mlt_service": f["service"], "kdenlive_id": f.get("kid") or f["service"], "kdenlive:collapsed": 0, **prm}
    body = "".join(f'{ind}  <property name="{escape(k)}">{escape(str(v))}</property>\n' for k, v in props.items())
    return f'{ind}<filter id="f{i}" in="{a}" out="{b}">\n{body}{ind}</filter>\n'


def build_xml(p: dict, render: bool = False) -> str:
    fps = p["fps"]
    dur = max([1] + [c["start"] + c["dur"] for t in p["tracks"] for c in t["clips"]])
    seq = f"{{{p['uuid']}}}"
    tracks = p["tracks"] or [{"name": "V1", "kind": "video", "clips": []}]
    out, tl = [], []
    used = {c["asset"] for t in tracks for c in t["clips"] if c.get("asset")}
    for aid, a in p["assets"].items():
        if aid not in used and not render:
            pass
        n = max(1, round(a["dur"] * fps[0] / fps[1])) if a["kind"] != "image" else 99999
        out.append(f'  <producer id="p_{aid}" in="0" out="{n - 1}">\n'
                   f'    <property name="mlt_service">avformat-novalidate</property>\n'
                   f'    <property name="resource">{escape(a["path"])}</property>\n'
                   f'    <property name="length">{n}</property>\n'
                   f'    <property name="kdenlive:clipname">{escape(a["name"])}</property>\n'
                   f'    <property name="kdenlive:id">{a["bin"]}</property>\n'
                   + ('    <property name="ttl">1</property>\n    <property name="eof">pause</property>\n' if a["kind"] == "image" else "")
                   + '  </producer>\n')
    fid = 0
    for ti, t in enumerate(tracks):
        aud = t["kind"] == "audio"
        tl.append(f'  <playlist id="pl{ti}a">\n' + ('    <property name="kdenlive:audio_track">1</property>\n' if aud else ""))
        cur = 0
        for c in sorted(t["clips"], key=lambda c: c["start"]):
            if c["start"] > cur:
                tl.append(f'    <blank length="{c["start"] - cur}"/>\n')
            if c.get("text") and c["text"].get("titler"):
                pid = f"txt_{c['id']}"
                out.append(f'  <producer id="{pid}" in="0" out="{c["dur"] - 1}">\n'
                           f'    <property name="mlt_service">kdenlivetitle</property>\n    <property name="xmldata">{escape(_titler_xml(p, c["text"], c["dur"]))}</property>\n'
                           f'    <property name="length">{c["dur"]}</property>\n    <property name="kdenlive:clipname">{escape(c["text"]["text"][:40])}</property>\n'
                           f'    <property name="kdenlive:id">{900 + int(c["id"][1:])}</property>\n    <property name="kdenlive:clip_type">2</property>\n  </producer>\n')
                src_in = 0
            elif c.get("text"):
                pid = f"txt_{c['id']}"
                out.append(f'  <producer id="{pid}" in="0" out="{c["dur"] - 1}">\n'
                           f'    <property name="mlt_service">color</property>\n    <property name="resource">0x00000000</property>\n'
                           f'    <property name="length">{c["dur"]}</property>\n    <property name="kdenlive:clipname">{escape(c["text"]["text"][:40])}</property>\n'
                           f'    <property name="kdenlive:id">{900 + int(c["id"][1:])}</property>\n  </producer>\n')
                src_in = 0
            else:
                pid, src_in = f"p_{c['asset']}", c["in"]
                sp = c.get("speed") or 1
                if sp != 1:  # timewarp producer; entry in/out are in warped (output) frames
                    a = p["assets"][c["asset"]]
                    n = max(1, round(a["dur"] * fps[0] / fps[1]))
                    wl = max(1, round(n / abs(sp)))
                    pid = f"w_{c['id']}"
                    src_in = round(c["in"] / abs(sp)) if sp > 0 else max(0, round((n - c["in"] - c["dur"] * abs(sp)) / abs(sp)))
                    out.append(f'  <producer id="{pid}" in="0" out="{wl - 1}">\n    <property name="mlt_service">timewarp</property>\n'
                               f'    <property name="resource">{sp:g}:{escape(a["path"])}</property>\n    <property name="warp_speed">{abs(sp):g}</property>\n'
                               f'    <property name="warp_resource">{escape(a["path"])}</property>\n    <property name="length">{wl}</property>\n'
                               f'    <property name="kdenlive:clipname">{escape(a["name"])}</property>\n  </producer>\n')
            tl.append(f'    <entry producer="{pid}" in="{src_in}" out="{src_in + c["dur"] - 1}">\n')
            if c.get("text") and not c["text"].get("titler"):
                x = c["text"]
                tl.append(filt_xml({"service": "dynamictext", "kid": "dynamictext", "params": {
                    "argument": x["text"], "family": x.get("family", "Sans"), "size": x["size"], "fgcolour": x["color"], "bgcolour": x.get("bg", "0x00000000"),
                    "halign": "center", "valign": "middle", "geometry": x["geometry"], "weight": x.get("weight", 400), "outline": x.get("outline", 0),
                    "olcolour": x.get("olcolour", "#000000")}}, fid, "      ", 0, c["dur"] - 1))
                fid += 1
            for f in c["filters"]:
                tl.append(filt_xml(f, fid, "      ", src_in, src_in + c["dur"] - 1))
                fid += 1
            tl.append("    </entry>\n")
            cur = c["start"] + c["dur"]
        tl.append("  </playlist>\n")
        tl.append(f'  <playlist id="pl{ti}b">' + ('<property name="kdenlive:audio_track">1</property></playlist>\n' if aud else "</playlist>\n"))
        hide = "both" if t.get("hidden") else "video" if aud else "audio"   # hidden: kept on the timeline but not shown or heard
        tl.append(f'  <tractor id="tr{ti}" in="0" out="{dur - 1}">\n    <property name="kdenlive:track_name">{t["name"]}</property>\n'
                  + ('    <property name="kdenlive:audio_track">1</property>\n' if aud else "")
                  + '    <property name="kdenlive:trackheight">67</property>\n    <property name="kdenlive:timeline_active">1</property>\n'
                  f'    <track hide="{hide}" producer="pl{ti}a"/>\n    <track hide="{hide}" producer="pl{ti}b"/>\n  </tractor>\n')
    seqx = [f'  <tractor id="{seq}" in="0" out="{dur - 1}">\n    <property name="kdenlive:uuid">{seq}</property>\n'
            f'    <property name="kdenlive:clipname">{escape(p["name"])}</property>\n'
            f'    <property name="kdenlive:sequenceproperties.hasAudio">{int(any(t["kind"] == "audio" for t in tracks))}</property>\n'
            f'    <property name="kdenlive:sequenceproperties.hasVideo">1</property>\n'
            f'    <property name="kdenlive:sequenceproperties.activeTrack">0</property>\n'
            f'    <property name="kdenlive:sequenceproperties.tracksCount">{len(tracks)}</property>\n'
            f'    <property name="kdenlive:sequenceproperties.documentuuid">{seq}</property>\n'
            f'    <property name="kdenlive:duration">{dur}</property>\n    <property name="kdenlive:maxduration">{dur}</property>\n'
            f'    <property name="kdenlive:producer_type">17</property>\n    <property name="kdenlive:id">1</property>\n'
            f'    <property name="kdenlive:clip_type">0</property>\n'
            f'    <property name="kdenlive:file_hash">{hashlib.md5(p["uuid"].encode()).hexdigest()}</property>\n'
            f'    <property name="kdenlive:folderid">1</property>\n    <property name="kdenlive:sequenceproperties.groups">[]</property>\n'
            '    <track producer="black_track"/>\n']
    seqx += [f'    <track producer="tr{i}"/>\n' for i in range(len(tracks))]
    for i, t in enumerate(tracks):
        aud = t["kind"] == "audio"
        seqx.append(f'    <transition id="tt{i}">\n      <property name="a_track">0</property>\n      <property name="b_track">{i + 1}</property>\n'
                    f'      <property name="mlt_service">{"mix" if aud else "qtblend"}</property>\n'
                    + ('      <property name="sum">1</property>\n      <property name="accepts_blanks">1</property>\n' if aud else "")
                    + '      <property name="internal_added">237</property>\n      <property name="always_active">1</property>\n    </transition>\n')
    seqx.append("  </tractor>\n")
    W, H = p["width"], p["height"]
    head = ('<?xml version="1.0" encoding="utf-8"?>\n'
            f'<mlt LC_NUMERIC="C" version="7.40.0" producer="{"project_tractor" if render else "main_bin"}">\n'
            f'  <profile description="{escape(p["name"])}" width="{W}" height="{H}" progressive="1" sample_aspect_num="1" sample_aspect_den="1" '
            f'display_aspect_num="{W}" display_aspect_den="{H}" frame_rate_num="{fps[0]}" frame_rate_den="{fps[1]}" colorspace="709"/>\n')
    black = (f'  <producer id="black_track" in="0" out="{dur - 1}">\n    <property name="length">2147483647</property>\n'
             '    <property name="eof">continue</property>\n    <property name="resource">black</property>\n'
             '    <property name="mlt_service">color</property>\n    <property name="mlt_image_format">rgba</property>\n  </producer>\n')
    binx = ['  <playlist id="main_bin">\n    <property name="kdenlive:folder.-1.1">Sequences</property>\n    <property name="kdenlive:sequenceFolder">1</property>\n'
            '    <property name="kdenlive:docproperties.audioChannels">2</property>\n    <property name="kdenlive:docproperties.compositing">1</property>\n'
            f'    <property name="kdenlive:docproperties.documentid">{int(hashlib.md5(p["uuid"].encode()).hexdigest()[:13], 16)}</property>\n'
            '    <property name="kdenlive:docproperties.enableTimelineZone">0</property>\n    <property name="kdenlive:docproperties.enableproxy">0</property>\n'
            '    <property name="kdenlive:docproperties.generateproxy">0</property>\n    <property name="kdenlive:docproperties.kdenliveversion">26.04.2</property>\n'
            f'    <property name="kdenlive:docproperties.uuid">{seq}</property>\n    <property name="kdenlive:docproperties.version">1.1</property>\n'
            '    <property name="kdenlive:docproperties.patchversion">1</property>\n'
            f'    <property name="kdenlive:docproperties.opensequences">{seq}</property>\n    <property name="kdenlive:docproperties.activetimeline">{seq}</property>\n'
            '    <property name="xml_retain">1</property>\n']
    for aid, a in p["assets"].items():
        n = max(1, round(a["dur"] * fps[0] / fps[1])) if a["kind"] != "image" else 99999
        binx.append(f'    <entry producer="p_{aid}" in="0" out="{n - 1}"/>\n')
    binx.append(f'    <entry producer="{seq}" in="0" out="{dur - 1}"/>\n  </playlist>\n')
    tail = (f'  <tractor id="project_tractor" in="0" out="{dur - 1}">\n    <property name="kdenlive:projectTractor">1</property>\n'
            f'    <track producer="{seq}" in="0" out="{dur - 1}"/>\n  </tractor>\n</mlt>\n')
    return head + "".join(out) + black + "".join(tl) + "".join(seqx) + "".join(binx) + tail


# ---------------------------------------------------------------- project tools
@mcp.tool()
def doctor() -> dict:
    """Check that Kdenlive's melt, ffmpeg, ffprobe are found and which stock-media API keys are set."""
    res = {}
    for n in ("melt", "ffmpeg", "ffprobe"):
        try:
            res[n] = exe(n)
        except RuntimeError as e:
            res[n] = f"MISSING: {e}"
    res["workspace"] = str(ROOT)
    res["api_keys"] = {k: bool(os.environ.get(k)) for k in ("KLIPY_API_KEY", "YOUTUBE_API_KEY")}
    res["no_key_providers"] = ["openverse", "wikimedia", "internetarchive", "nasa", "ccmixter", "imgflip", "memeapi"]
    return res


@mcp.tool()
def new_project(name: str, width: int = 1920, height: int = 1080, fps: str | float = "30/1") -> dict:
    """Create an empty project. fps like '30/1' or '30000/1001'. Vertical shorts: width=1080,height=1920."""
    d = pdir(name)
    if (d / "project.json").exists():
        raise ValueError(f"project '{name}' exists")
    for s in ("assets", "renders"):
        (d / s).mkdir(parents=True, exist_ok=True)
    p = {"name": name, "uuid": str(uuid.uuid4()), "rev": 0, "next": 1, "width": width, "height": height, "fps": rate(str(fps) if "/" in str(fps) else f"{round(float(fps) * 1001)}/1001" if abs(float(fps) - round(float(fps))) > 0.001 else f"{round(float(fps))}/1"),
         "assets": {}, "tracks": [], "target_lufs": None}
    save(p)
    return {"project": name, "dir": str(d)}


@mcp.tool()
def project_info(project: str) -> dict:
    """Show assets, tracks and clips (times in seconds)."""
    p = load(project)
    return {"size": f"{p['width']}x{p['height']}", "fps": p["fps"], "target_lufs": p["target_lufs"], "assets": p["assets"],
            "tracks": [{"track": t["name"], **({"hidden": True} if t.get("hidden") else {}), "clips": [{"id": c["id"], "asset": c.get("asset") or "text", "start_s": secs(p, c["start"]),
                        "dur_s": secs(p, c["dur"]), "in_s": secs(p, c.get("in", 0)), "filters": [f["service"] for f in c["filters"]]}
                        for c in sorted(t["clips"], key=lambda c: c["start"])]} for t in p["tracks"]]}


def _ingest(p: dict, path: str, name: str | None = None) -> str:
    path = str(Path(path).expanduser().resolve())
    if not Path(path).is_file():
        raise ValueError(f"not a file: {path}")
    for aid, a in p["assets"].items():
        if a["path"] == path:
            return aid
    pr = probe(path)
    aid = f"a{len(p['assets']) + 1}"
    p["assets"][aid] = {"path": path, "name": name or Path(path).name, "bin": len(p["assets"]) + 2, **pr}
    return aid


@mcp.tool()
def ingest(project: str, path: str, name: str | None = None) -> dict:
    """Register a media file (video/audio/image) in the project bin. Returns asset id + probe info."""
    p = load(project)
    aid = _ingest(p, path, name)
    save(p)
    return {"asset": aid, **p["assets"][aid]}


@mcp.tool()
def add_clip(project: str, asset: str, track: str = "V1", start_s: float | None = None, in_s: float = 0, dur_s: float | None = None,
             with_audio: bool = True, audio_track: str = "A1") -> dict:
    """Place a clip. start_s defaults to end of the track (append). Video clips get linked audio on audio_track
    when the file has audio. Images need dur_s (default 5)."""
    p = load(project)
    a = p["assets"].get(asset) or (_ for _ in ()).throw(ValueError(f"unknown asset {asset}"))
    t = ensure_track(p, track)
    if (a["kind"] == "audio") != (t["kind"] == "audio"):
        raise ValueError(f"{a['kind']} asset can't go on {t['kind']} track {track}")
    d = frames(p, dur_s if dur_s is not None else (5 if a["kind"] == "image" else a["dur"] - in_s))
    if d < 1:
        raise ValueError("clip would be empty")
    st = end_of(p, t) if start_s is None else frames(p, start_s)
    base = {"asset": asset, "in": frames(p, in_s), "dur": d, "start": st, "filters": []}
    grp = f"g{p['next']}"
    ids = [place(p, t, {**base, "group": grp})["id"]]
    if a["kind"] == "video" and a["has_audio"] and with_audio:
        ids.append(place(p, ensure_track(p, audio_track), {**base, "group": grp, "filters": []})["id"])
    save(p)
    return {"clips": ids, "start_s": secs(p, st), "dur_s": secs(p, d)}


def _titler_xml(p: dict, x: dict, dur: int) -> str:
    """Kdenlive Titler document (editable in the Kdenlive window). Geometry '5%/62%:90%x16%' -> pixels; the text is auto-sized to fit its box width."""
    W, H = p["width"], p["height"]
    m = re.match(r"([\d.]+)%/([\d.]+)%:([\d.]+)%x([\d.]+)%", x["geometry"])
    gx, gy, gw, gh = (float(v) for v in m.groups()) if m else (5, 62, 90, 16)
    bw, bx, by = W * gw / 100, W * gx / 100, H * gy / 100
    size = x["size"]
    longest = max((len(l) for l in x["text"].split("\n")), default=1)
    size = int(min(size, bw / max(1, longest) / 0.66))   # bold sans is ~0.66 em wide per character
    col = lambda h: ",".join(str(int(h.lstrip("#")[i:i + 2], 16)) for i in (0, 2, 4)) + ",255"
    return (f'<kdenlivetitle width="{W}" height="{H}" out="{dur - 1}"><item type="QGraphicsTextItem" z-index="0"><position x="{bx:.0f}" y="{by:.0f}">'
            f'<transform>1,0,0,0,1,0,0,0,1</transform></position><content line-spacing="0" shadow="0;#64000000;3;3;3" font-underline="0" box-width="{bw:.0f}" '
            f'font="{x.get("family", "Helvetica")}" letter-spacing="0" font-pixel-size="{size}" font-italic="0" typewriter="0;2;1;0;0" alignment="4" '
            f'font-weight="{x.get("weight", 700)}" font-color="{col(x["color"])}" font-outline-color="{col(x.get("olcolour", "#000000"))}" '
            f'font-outline="{x.get("outline", 0)}">{escape(x["text"])}</content></item><startviewport rect="0,0,{W},{H}"/><endviewport rect="0,0,{W},{H}"/>'
            f'<background color="0,0,0,0"/></kdenlivetitle>')


@mcp.tool()
def add_text(project: str, text: str, start_s: float, dur_s: float, track: str = "V2", size: int = 72, color: str = "#ffffff",
             geometry: str = "0%/70%:100%x20%", outline_px: int = 0, outline_color: str = "#000000", weight: int = 700, font: str = "Helvetica Neue",
             bg: str = "0x00000000", titler: bool = False) -> dict:
    """Overlay a text title (MLT dynamictext), or with titler=True a real Kdenlive Titler clip (editable by double-click in the Kdenlive window). geometry is x/y:WxH in %; default = lower third, centered.
    outline_px (e.g. 4) + outline_color make captions readable on any footage; weight 100-1000; font = any installed font family."""
    p = load(project)
    c = place(p, ensure_track(p, track), {"text": {"text": text, "size": size, "color": color, "geometry": geometry, "outline": outline_px,
                                                    "olcolour": outline_color, "weight": weight, "family": font, "bg": bg, "titler": titler},
                                           "start": frames(p, start_s), "dur": max(1, frames(p, dur_s)), "filters": []})
    save(p)
    return {"clip": c["id"]}


# ============================================================ EffectCraft title styles (issue #5)
_EC_TITLE_LIB = r"""
var comp=app.project.items.addComp("G",W,H,1,DUR,FPS);
var S=Math.min(W,H),CX=W/2,CY=H/2,TXT=P.text,SUB=P.sub,COL=ecC(P.color),ACC=ecC(P.accent),FONT=P.font;
var IN=Math.min(0.7,DUR/3),OUT=Math.min(0.45,DUR/4),T0=DUR-OUT,SZ=Math.round(S*0.11),SSZ=Math.round(S*0.042);
function doc(l){return l.property("ADBE Text Properties").property("ADBE Text Document");}
function tx(t,sz,col,font,just){var l=comp.layers.addText(t);var p=doc(l);var d=p.value;d.fontSize=sz;d.font=font||FONT;d.fillColor=col;d.applyStroke=false;
  d.justification=just||ParagraphJustification.CENTER_JUSTIFY;p.setValue(d);return l;}
function wd(l){return l.sourceRectAtTime(0,false).width;}
function ht(l){return l.sourceRectAtTime(0,false).height;}
function fit(l,maxw){var w=wd(l);if(w>maxw){var p=doc(l);var d=p.value;d.fontSize=Math.max(8,Math.floor(d.fontSize*maxw/w));p.setValue(d);}return l;}
function TR(l){return l.property("ADBE Transform Group");}
function pos(l){return TR(l).property("ADBE Position");}
function scl(l){return TR(l).property("ADBE Scale");}
function opa(l){return TR(l).property("ADBE Opacity");}
function rotp(l){return TR(l).property("ADBE Rotate Z");}
function anc(l){return TR(l).property("ADBE Anchor Point");}
// sample f(u) for u in 0..1 between t0 and t1 at the frame rate: the easing is in f, so no keyframe-ease support is needed
function an(prop,t0,t1,f){var n=Math.max(2,Math.round((t1-t0)*FPS));for(var i=0;i<=n;i++){prop.setValueAtTime(t0+(t1-t0)*i/n,f(i/n));}}
function lerp(a,b,u){if(a.length){var r=[];for(var i=0;i<a.length;i++)r.push(a[i]+(b[i]-a[i])*u);return r;}return a+(b-a)*u;}
function eo(u){return 1-Math.pow(1-u,3);} function ei(u){return u*u*u;} function eio(u){return u<0.5?4*u*u*u:1-Math.pow(-2*u+2,3)/2;}
function ex(u){return u>=1?1:1-Math.pow(2,-10*u);}
function bk(u){var c=1.9;return 1+(c+1)*Math.pow(u-1,3)+c*Math.pow(u-1,2);}
function el(u){if(u<=0||u>=1)return u;return Math.pow(2,-10*u)*Math.sin((u*10-0.75)*2*Math.PI/3)+1;}
function bo(u){var n=7.5625,d=2.75;if(u<1/d)return n*u*u;if(u<2/d){u-=1.5/d;return n*u*u+0.75;}if(u<2.5/d){u-=2.25/d;return n*u*u+0.9375;}u-=2.625/d;return n*u*u+0.984375;}
function fade(l,a,b){var o=opa(l);o.setValueAtTime(0,0);o.setValueAtTime(a,0);o.setValueAtTime(b,100);o.setValueAtTime(T0,100);o.setValueAtTime(DUR,0);}
function box(name,col,w,h,x,y){var s=comp.layers.addSolid(col,name,Math.max(2,Math.round(w)),Math.max(2,Math.round(h)),1);pos(s).setValue([x,y]);return s;}
function matte(l,m){l.trackMatteType=TrackMatteType.ALPHA;}
function stroke(name,pts,col,wid,closed){var sh=comp.layers.addShape();sh.name=name;pos(sh).setValue([0,0]);
  var g=sh.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");var p=g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Group");
  var s=new Shape();s.vertices=pts;var z=[];for(var i=0;i<pts.length;i++)z.push([0,0]);s.inTangents=z;s.outTangents=z;s.closed=!!closed;p.property("ADBE Vector Shape").setValue(s);
  var st=g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Stroke");st.property("ADBE Vector Stroke Color").setValue(col);st.property("ADBE Vector Stroke Width").setValue(wid);
  st.property("ADBE Vector Stroke Line Cap").setValue(2);var tr=g.property("ADBE Vectors Group").addProperty("ADBE Vector Filter - Trim");sh.trimEnd=tr.property("ADBE Vector Trim End");sh.trimStart=tr.property("ADBE Vector Trim Start");return sh;}
function ring(name,x,y,r,col,wid){var sh=comp.layers.addShape();sh.name=name;pos(sh).setValue([x,y]);
  var g=sh.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");var e=g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Ellipse");e.property("ADBE Vector Ellipse Size").setValue([2*r,2*r]);
  var st=g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Stroke");st.property("ADBE Vector Stroke Color").setValue(col);st.property("ADBE Vector Stroke Width").setValue(wid);
  var tr=g.property("ADBE Vectors Group").addProperty("ADBE Vector Filter - Trim");sh.trimEnd=tr.property("ADBE Vector Trim End");return sh;}
function rnd(i,k){var x=Math.sin(i*12.9898+k*78.233)*43758.5453;return x-Math.floor(x);}
"""
# name: (what it looks like, when to use it, JSX body). add_title, the skill and tools/render_previews.py all read this one table.
_EC_TITLES = {
    "typewriter": ('characters typed one by one in a monospace face, with a blinking cursor', 'quotes, notes, code, a date or place stamp, anything that should read as written live', r"""
var l=fit(tx(TXT,Math.round(SZ*0.62),COL,"Menlo-Bold",ParagraphJustification.LEFT_JUSTIFY),W*0.86);var w=wd(l),h=ht(l),x0=CX-w/2;pos(l).setValue([x0,CY+h*0.35]);
var p=doc(l),d=p.value,N=Math.max(1,TXT.length),TT=Math.min(DUR*0.55,0.055*N+0.15);
for(var i=0;i<=N;i++){d.text=TXT.substr(0,i);p.setValueAtTime(TT*i/N,d);}
var cw=w/Math.max(1,N),cu=box("cursor",COL,Math.max(3,h*0.1),h*1.05,x0,CY);var cp=pos(cu);
for(i=0;i<=N;i++)cp.setValueAtTime(TT*i/N,[x0+cw*i+cw*0.15,CY]);
var co=opa(cu);for(var t=0;t<DUR;t+=0.25){co.setValueAtTime(t,(t<TT||Math.round(t/0.25)%2==0)?100:0);}
if(SUB){var s=fit(tx(SUB,SSZ,ACC,"Menlo-Regular",ParagraphJustification.LEFT_JUSTIFY),W*0.86);pos(s).setValue([x0,CY+h*0.35+SSZ*1.7]);fade(s,TT,TT+0.3);}
fade(l,0,0.01);
ecSave();
"""),
    "slide_up_mask": ('rises from behind an invisible line with an expo ease, a thin accent rule grows underneath', 'clean modern intros, section headers, brand and product names', r"""
var l=fit(tx(TXT,SZ,COL),W*0.86);var h=ht(l),y=CY+h*0.35;
var m=box("matte",[1,1,1],W,h*1.35,CX,CY);matte(l,m);
an(pos(l),0,IN,function(u){return [CX,lerp(y+h*1.2,y,ex(u))];});an(pos(l),T0,DUR,function(u){return [CX,lerp(y,y+h*1.2,ei(u))];});
var r=box("rule",ACC,wd(l)*1.05,Math.max(3,S*0.006),CX,CY+h*0.85);an(scl(r),0.15,IN+0.15,function(u){return [100*ex(u),100];});an(scl(r),T0,DUR,function(u){return [100*(1-ei(u)),100];});
if(SUB){var s=fit(tx(SUB,SSZ,COL),W*0.8);var sy=CY+h*0.85+SSZ*1.6;pos(s).setValue([CX,sy]);var m2=box("matte2",[1,1,1],W,SSZ*1.8,CX,sy-SSZ*0.35);matte(s,m2);
  an(pos(s),0.25,IN+0.25,function(u){return [CX,lerp(sy+SSZ*1.8,sy,ex(u))];});an(pos(s),T0,DUR,function(u){return [CX,lerp(sy,sy+SSZ*1.8,ei(u))];});}
ecSave();
"""),
    "split_reveal": ('two lines slide in from opposite sides and lock together, split by an accent divider', 'a name and a role, before/after, two-part statements', r"""
var a=TXT,b=SUB;if(!b){var ws=TXT.split(" ");var k=Math.ceil(ws.length/2);a=ws.slice(0,k).join(" ");b=ws.slice(k).join(" ");}
var la=fit(tx(a,Math.round(SZ*0.85),COL),W*0.8),lb=fit(tx(b||" ",Math.round(SZ*0.5),ACC),W*0.8);var ha=ht(la),ya=CY-ha*0.2,yb=CY+ha*0.3+ht(lb);
an(pos(la),0,IN,function(u){return [lerp(-W*0.6,CX,bk(u)),ya];});an(pos(lb),0.08,IN+0.08,function(u){return [lerp(W*1.6,CX,bk(u)),yb];});
an(pos(la),T0,DUR,function(u){return [lerp(CX,W*1.6,ei(u)),ya];});an(pos(lb),T0,DUR,function(u){return [lerp(CX,-W*0.6,ei(u)),yb];});
var dv=box("divider",ACC,Math.max(wd(la),wd(lb))*0.9,Math.max(3,S*0.005),CX,CY+ha*0.05);an(scl(dv),IN*0.6,IN+0.2,function(u){return [100*eo(u),100];});an(opa(dv),T0,DUR,function(u){return 100*(1-u);});
ecSave();
"""),
    "scale_blur_in": ('starts oversized and out of focus, then settles sharp, trailer style', 'cinematic statements, film and trailer cards, moody openers', r"""
var l=fit(tx(TXT,SZ,COL),W*0.84);pos(l).setValue([CX,CY+ht(l)*0.35]);var bl=ecFx(l,"ADBE Gaussian Blur 2");
an(scl(l),0,IN*1.6,function(u){var v=lerp(160,100,ex(u));return [v,v];});an(bl.property(1),0,IN*1.6,function(u){return lerp(60,0,ex(u));});an(opa(l),0,IN,function(u){return 100*eo(u);});
an(scl(l),IN*1.6,T0,function(u){var v=100-4*u;return [v,v];});
an(bl.property(1),T0,DUR,function(u){return 40*ei(u);});an(opa(l),T0,DUR,function(u){return 100*(1-u);});
if(SUB){var s=fit(tx(SUB,SSZ,COL),W*0.8);pos(s).setValue([CX,CY+ht(l)*0.35+SSZ*2]);fade(s,IN,IN*1.6);}
ecSave();
"""),
    "tracking_expand": ('letters drift apart slowly while the line fades in and out, in a serif face', 'luxury, fashion, travel, calm or elegant intros', r"""
var l=tx(TXT.toUpperCase(),Math.round(SZ*0.6),COL,"Georgia");var p=doc(l),d=p.value;d.tracking=900;p.setValue(d);fit(l,W*0.9);d=p.value;pos(l).setValue([CX,CY+ht(l)*0.35]);
an(p,0,DUR,function(u){d.tracking=Math.round(lerp(60,420,eo(u)));return d;});fade(l,0,IN*1.4);
if(SUB){var s=tx(SUB.toUpperCase(),Math.round(SSZ*0.8),ACC,"Georgia");var q=doc(s),e=q.value;e.tracking=500;q.setValue(e);fit(s,W*0.8);pos(s).setValue([CX,CY+ht(l)+SSZ]);fade(s,IN,IN*2);}
ecSave();
"""),
    "bounce_pop": ('pops in from nothing with an elastic overshoot and shrinks away', 'playful social posts, kids content, upbeat announcements', r"""
var l=fit(tx(TXT,SZ,COL),W*0.84);var h=ht(l);anc(l).setValue([0,-h*0.35]);pos(l).setValue([CX,CY]);
an(scl(l),0,IN*1.3,function(u){var v=100*el(u);return [v,v];});an(scl(l),T0,DUR,function(u){var v=100-100*ei(u);return [v,v];});
var r=box("pill",ACC,wd(l)*1.15,h*1.45,CX,CY);r.moveAfter(l);an(scl(r),0.1,IN*1.3+0.1,function(u){var v=100*el(u);return [v,v];});an(scl(r),T0,DUR,function(u){var v=100-100*ei(u);return [v,v];});
if(SUB){var s=fit(tx(SUB,SSZ,COL),W*0.8);pos(s).setValue([CX,CY+h*1.25]);an(scl(s),IN,IN*2,function(u){var v=100*el(u);return [v,v];});an(opa(s),T0,DUR,function(u){return 100-100*u;});}
ecSave();
"""),
    "drop_in": ('falls from above and bounces to rest, then drops out of frame', 'fun reveals, game and sport moments, comedic beats', r"""
var l=fit(tx(TXT,SZ,COL),W*0.84);var h=ht(l),y=CY+h*0.35;
an(pos(l),0,IN*1.5,function(u){return [CX,lerp(-h,y,bo(u))];});an(rotp(l),0,IN*1.5,function(u){return lerp(-9,0,eo(u));});
an(pos(l),T0,DUR,function(u){return [CX,lerp(y,H+h*2,ei(u))];});
if(SUB){var s=fit(tx(SUB,SSZ,ACC),W*0.8);var sy=y+SSZ*2;an(pos(s),0.15,IN*1.5+0.15,function(u){return [CX,lerp(-h,sy,bo(u))];});an(pos(s),T0,DUR,function(u){return [CX,lerp(sy,H+h*2,ei(u))];});}
ecSave();
"""),
    "underline_draw": ('text rises a little while an accent underline draws itself from left to right', 'tutorials, key terms, chapter names in explainers', r"""
var l=fit(tx(TXT,Math.round(SZ*0.8),COL),W*0.84);var h=ht(l),w=wd(l),y=CY+h*0.3;
an(pos(l),0,IN,function(u){return [CX,lerp(y+h*0.3,y,eo(u))];});fade(l,0,IN);
var ln=stroke("underline",[[CX-w/2,CY+h*0.55],[CX+w/2,CY+h*0.55]],ACC,Math.max(4,S*0.012));
an(ln.trimEnd,IN*0.5,IN*1.5,function(u){return 100*eio(u);});an(ln.trimStart,T0,DUR,function(u){return 100*eio(u);});
if(SUB){var s=fit(tx(SUB,SSZ,COL),W*0.8);pos(s).setValue([CX,CY+h*0.55+SSZ*1.8]);fade(s,IN,IN*1.6);}
ecSave();
"""),
    "boxed_wipe": ('an accent box wipes in from the left and leaves a label with the text on it', 'news-style labels, locations, explainer call-outs', r"""
var x0=W*0.06,y=H*0.8;var l=fit(tx(TXT,Math.round(SZ*0.5),COL,FONT,ParagraphJustification.LEFT_JUSTIFY),W*0.7);var w=wd(l),h=ht(l),pd=h*0.45;
var b=box("label",ACC,w+pd*2,h+pd*1.6,x0,y);anc(b).setValue([0,(h+pd*1.6)/2]);pos(b).setValue([x0,y]);b.moveAfter(l);
pos(l).setValue([x0+pd,y+h*0.38]);
an(scl(b),0,IN*0.6,function(u){return [100*ex(u),100];});an(scl(b),T0,DUR,function(u){return [100*(1-ei(u)),100];});
var o=opa(l);o.setValueAtTime(0,0);o.setValueAtTime(IN*0.5,0);o.setValueAtTime(IN*0.7,100);o.setValueAtTime(T0,100);o.setValueAtTime(T0+OUT*0.3,0);
if(SUB){var s=fit(tx(SUB,Math.round(SSZ*0.85),COL,FONT,ParagraphJustification.LEFT_JUSTIFY),W*0.7);var sw=wd(s),sh=ht(s);
  var b2=box("label2",[0,0,0],sw+pd*1.6,sh+pd,x0,y+h+pd*1.6);anc(b2).setValue([0,(sh+pd)/2]);pos(b2).setValue([x0,y+(h+pd*1.6)/2+(sh+pd)/2]);b2.moveAfter(s);
  pos(s).setValue([x0+pd*0.8,y+(h+pd*1.6)/2+(sh+pd)/2+sh*0.38]);an(scl(b2),IN*0.3,IN*0.9,function(u){return [100*ex(u),100];});an(scl(b2),T0,DUR,function(u){return [100*(1-ei(u)),100];});
  var o2=opa(s);o2.setValueAtTime(0,0);o2.setValueAtTime(IN*0.8,0);o2.setValueAtTime(IN,100);o2.setValueAtTime(T0,100);o2.setValueAtTime(T0+OUT*0.3,0);}
ecSave();
"""),
    "neon_flicker": ('glowing accent-coloured text that flickers on like a neon tube and stutters off', 'night scenes, music, gaming, bar and club promos', r"""
var l=fit(tx(TXT,SZ,ACC),W*0.84);pos(l).setValue([CX,CY+ht(l)*0.35]);ecGlow(l,30,S*0.03,2.2);
var core=fit(tx(TXT,SZ,[1,1,1]),W*0.84);pos(core).setValue([CX,CY+ht(core)*0.35]);core.blendingMode=BlendingMode.ADD;opa(core).setValue(35);
var seq=[0,1,0,0,1,1,0,1,1,1,0,1],dt=1/FPS*2,o=opa(l);for(var i=0;i<seq.length;i++)o.setValueAtTime(i*dt,seq[i]*100);
o.setValueAtTime(DUR*0.55,100);o.setValueAtTime(DUR*0.55+dt,40);o.setValueAtTime(DUR*0.55+dt*2,100);o.setValueAtTime(T0,100);
var off=[0,1,0,0,1,0];for(i=0;i<off.length;i++)o.setValueAtTime(T0+i*dt,off[i]*100);o.setValueAtTime(DUR,0);
var oc=opa(core);for(i=0;i<seq.length;i++)oc.setValueAtTime(i*dt,seq[i]*35);oc.setValueAtTime(T0,35);for(i=0;i<off.length;i++)oc.setValueAtTime(T0+i*dt,off[i]*35);oc.setValueAtTime(DUR,0);
if(SUB){var s=fit(tx(SUB,SSZ,COL),W*0.8);pos(s).setValue([CX,CY+ht(l)+SSZ*1.2]);fade(s,IN,IN+0.3);}
ecSave();
"""),
    "glitch_title": ('red, green and blue copies jitter and slice before snapping into clean text', 'tech, gaming, cyber themes, a reveal with an edge', r"""
var cols=[[1,0,0],[0,1,0],[0,0,1]],L=[];
for(var c=0;c<3;c++){var l=fit(tx(TXT,SZ,cols[c]),W*0.84);l.blendingMode=BlendingMode.ADD;L.push(l);}
var y=CY+ht(L[0])*0.35,n=Math.round(DUR*FPS);
for(c=0;c<3;c++){var pp=pos(L[c]);for(var i=0;i<=n;i++){var t=i/FPS,q=(t<IN?1-t/IN:0)+(t>T0?(t-T0)/OUT:0),j=(rnd(i,c+1)-0.5)*S*0.12*q*(rnd(i,9)>0.4?1:0);
  pp.setValueAtTime(t,[CX+j+(c-1)*S*0.006*q*10,y+(rnd(i,c+5)-0.5)*S*0.02*q]);}
  var o=opa(L[c]);for(i=0;i<=n;i++){var t2=i/FPS;o.setValueAtTime(t2,(t2<IN*0.3&&rnd(i,c+11)>0.5)||t2>DUR-OUT*0.3?0:100);}}
if(SUB){var s=fit(tx(SUB,SSZ,COL),W*0.8);pos(s).setValue([CX,y+SSZ*2]);fade(s,IN,IN+0.1);}
ecSave();
"""),
    "stamp": ('slams down from huge with a slight tilt, an outline frame and a quick shake', 'impact words: NEW, SOLD, DONE, a verdict or a score', r"""
var l=fit(tx(TXT.toUpperCase(),SZ,ACC),W*0.7);var w=wd(l),h=ht(l);anc(l).setValue([0,-h*0.35]);pos(l).setValue([CX,CY]);rotp(l).setValue(-8);
var fr=stroke("frame",[[CX-w*0.6,CY-h*0.8],[CX+w*0.6,CY-h*0.8],[CX+w*0.6,CY+h*0.8],[CX-w*0.6,CY+h*0.8]],ACC,Math.max(4,S*0.012),true);anc(fr).setValue([CX,CY]);pos(fr).setValue([CX,CY]);rotp(fr).setValue(-8);
var ts=[l,fr];for(var k=0;k<2;k++){an(scl(ts[k]),0,0.16,function(u){var v=lerp(320,100,ei(u));return [v,v];});var o=opa(ts[k]);o.setValueAtTime(0,0);o.setValueAtTime(0.04,100);o.setValueAtTime(T0,100);o.setValueAtTime(DUR,0);
  var pp=pos(ts[k]);for(var i=0;i<=8;i++){var t=0.16+i/FPS;pp.setValueAtTime(t,[CX+(rnd(i,1)-0.5)*S*0.03*(1-i/8),CY+(rnd(i,2)-0.5)*S*0.03*(1-i/8)]);}}
if(SUB){var s=fit(tx(SUB,SSZ,COL),W*0.8);pos(s).setValue([CX,CY+h*1.3]);fade(s,0.35,0.6);}
ecSave();
"""),
    "side_bar": ('an accent bar grows, then name and subtitle slide out from behind it', 'speaker names, interview lower thirds, documentary captions', r"""
var x0=W*0.07,y=H*0.78,sz=Math.round(SZ*0.48),sh=SUB?Math.round(SSZ*0.85):0,hb=sz*1.3+(SUB?sh*1.6:0);
var bar=box("bar",ACC,Math.max(4,S*0.01),hb,x0,y);   // the bar first: a track matte must sit directly above its layer
var l=fit(tx(TXT,sz,COL,FONT,ParagraphJustification.LEFT_JUSTIFY),W*0.7);var h=ht(l),w=wd(l),g=S*0.025;an(scl(bar),0,IN*0.5,function(u){return [100,100*ex(u)];});an(scl(bar),T0+OUT*0.4,DUR,function(u){return [100,100*(1-ei(u))];});
var top=y-hb/2+h*0.95;var m=box("matte",[1,1,1],W,hb,x0+g+W/2,y);matte(l,m);
an(pos(l),IN*0.4,IN*1.2,function(u){return [lerp(x0+g-w-g,x0+g,ex(u)),top];});an(pos(l),T0,T0+OUT*0.6,function(u){return [lerp(x0+g,x0+g-w-g,ei(u)),top];});
if(SUB){var s=fit(tx(SUB,sh,ACC,FONT,ParagraphJustification.LEFT_JUSTIFY),W*0.7);var sw=wd(s);var m2=box("matte2",[1,1,1],W,hb,x0+g+W/2,y);matte(s,m2);
  an(pos(s),IN*0.6,IN*1.4,function(u){return [lerp(x0+g-sw-g,x0+g,ex(u)),top+sh*1.5];});an(pos(s),T0,T0+OUT*0.6,function(u){return [lerp(x0+g,x0+g-sw-g,ei(u)),top+sh*1.5];});}
ecSave();
"""),
    "word_cascade": ('words arrive one after another, each sliding up with a small overshoot', 'punchy statements, quotes, lyrics, hooks at the start of a short', r"""
var ws=TXT.split(" "),L=[],tot=0,sz=SZ,gap;
for(var i=0;i<ws.length;i++){L.push(tx(ws[i],sz,i==ws.length-1?ACC:COL));}
gap=sz*0.28;for(i=0;i<L.length;i++)tot+=wd(L[i]);tot+=gap*(L.length-1);
if(tot>W*0.88){var f=W*0.88/tot;sz=Math.floor(sz*f);for(i=0;i<L.length;i++){var p=doc(L[i]),d=p.value;d.fontSize=sz;p.setValue(d);}gap=sz*0.28;tot=0;for(i=0;i<L.length;i++)tot+=wd(L[i]);tot+=gap*(L.length-1);}
var x=CX-tot/2,y=CY+sz*0.35,st=Math.min(0.14,(DUR*0.4)/Math.max(1,L.length));
for(i=0;i<L.length;i++){var w=wd(L[i]),cx=x+w/2;x+=w+gap;(function(l,cx,t0){
  an(pos(l),t0,t0+0.35,function(u){return [cx,lerp(y+sz*0.5,y,bk(u))];});var o=opa(l);o.setValueAtTime(0,0);o.setValueAtTime(t0,0);o.setValueAtTime(t0+0.12,100);
  var t1=T0+(t0/(st*L.length))*OUT*0.5;o.setValueAtTime(t1,100);o.setValueAtTime(Math.min(DUR,t1+OUT*0.5),0);an(pos(l),t1,Math.min(DUR,t1+OUT*0.5),function(u){return [cx,lerp(y,y+sz*0.4,ei(u))];});
 })(L[i],cx,i*st);}
if(SUB){var s=fit(tx(SUB,SSZ,COL),W*0.8);pos(s).setValue([CX,y+SSZ*2]);fade(s,st*L.length,st*L.length+0.3);}
ecSave();
"""),
    "circle_badge": ('an accent ring draws itself and the text pops in at its centre', 'a number or a short word: step 1, 2x, 90%, a rating', r"""
var l=fit(tx(TXT,Math.round(SZ*0.9),COL),S*0.34);var h=ht(l),r=Math.max(wd(l),h)*0.78;anc(l).setValue([0,-h*0.35]);pos(l).setValue([CX,CY]);
var rg=ring("ring",CX,CY,r,ACC,Math.max(5,S*0.014));
an(rg.trimEnd,0,IN,function(u){return 100*eio(u);});an(rotp(rg),0,IN,function(u){return lerp(-90,0,eo(u));});
an(scl(l),IN*0.6,IN*1.3,function(u){var v=100*bk(u);return [v,v];});var o=opa(l);o.setValueAtTime(0,0);o.setValueAtTime(IN*0.6,0);o.setValueAtTime(IN*0.65,100);
var all=[l,rg];for(var k=0;k<2;k++)an(scl(all[k]),T0,DUR,function(u){var v=100-100*ei(u);return [v,v];});
if(SUB){var s=fit(tx(SUB,SSZ,COL),W*0.8);pos(s).setValue([CX,CY+r+SSZ*1.6]);fade(s,IN,IN*1.5);}
ecSave();
"""),
    "cinematic_bars": ('letterbox bars slide in and a wide-spaced serif title fades up slowly', 'film openers, travel films, trailers, story chapters', r"""
var bh=H*0.12,bt=box("bar_top",[0,0,0],W,bh,CX,-bh/2),bb=box("bar_bottom",[0,0,0],W,bh,CX,H+bh/2);
an(pos(bt),0,IN,function(u){return [CX,lerp(-bh/2,bh/2,eo(u))];});an(pos(bb),0,IN,function(u){return [CX,lerp(H+bh/2,H-bh/2,eo(u))];});
an(pos(bt),T0,DUR,function(u){return [CX,lerp(bh/2,-bh/2,ei(u))];});an(pos(bb),T0,DUR,function(u){return [CX,lerp(H-bh/2,H+bh/2,ei(u))];});
var l=tx(TXT.toUpperCase(),Math.round(SZ*0.55),COL,"Georgia");var p=doc(l),d=p.value;d.tracking=320;p.setValue(d);fit(l,W*0.82);pos(l).setValue([CX,CY+ht(l)*0.35]);
an(opa(l),IN*0.5,IN*2,function(u){return 100*eio(u);});an(scl(l),IN*0.5,T0,function(u){var v=lerp(104,100,eo(u));return [v,v];});an(opa(l),T0-OUT*0.3,DUR-OUT*0.3,function(u){return 100*(1-u);});
if(SUB){var s=tx(SUB,Math.round(SSZ*0.8),ACC,"Georgia");fit(s,W*0.7);pos(s).setValue([CX,CY+ht(l)+SSZ*0.9]);an(opa(s),IN*1.5,IN*2.5,function(u){return 100*u;});an(opa(s),T0-OUT*0.3,DUR-OUT*0.3,function(u){return 100*(1-u);});}
ecSave();
"""),
    "flip_3d": ('flips up into place in 3D around its baseline and flips away at the end', 'topic changes, tech reveals, chaptering in tutorials', r"""
var l=fit(tx(TXT,SZ,COL),W*0.84);var h=ht(l);l.threeDLayer=true;anc(l).setValue([0,0,0]);pos(l).setValue([CX,CY+h*0.35,0]);var rx=TR(l).property("ADBE Rotate X");
an(rx,0,IN*1.2,function(u){return lerp(-90,0,bk(u));});an(rx,T0,DUR,function(u){return lerp(0,90,ei(u));});var o=opa(l);o.setValueAtTime(0,0);o.setValueAtTime(0.02,100);o.setValueAtTime(DUR-0.02,100);o.setValueAtTime(DUR,0);
if(SUB){var s=fit(tx(SUB,SSZ,ACC),W*0.8);s.threeDLayer=true;anc(s).setValue([0,0,0]);pos(s).setValue([CX,CY+h*0.35+SSZ*1.8,0]);var r2=TR(s).property("ADBE Rotate X");
  an(r2,0.12,IN*1.2+0.12,function(u){return lerp(-90,0,bk(u));});an(r2,T0,DUR,function(u){return lerp(0,90,ei(u));});var o2=opa(s);o2.setValueAtTime(0,0);o2.setValueAtTime(0.13,100);o2.setValueAtTime(DUR-0.02,100);o2.setValueAtTime(DUR,0);}
ecSave();
"""),
    "count_up": ('the number in the text counts up from zero with an ease-out, keeping any prefix and suffix', 'statistics, prices, follower counts, results (the text must contain a number)', r"""
var m=TXT.match(/^(.*?)(\d[\d,]*(?:\.\d+)?)(.*)$/);if(!m)throw "count_up needs a number in the text";
var pre=m[1],num=m[2],suf=m[3],dec=(num.split(".")[1]||"").length,val=parseFloat(num.replace(/,/g,"")),comma=num.indexOf(",")>=0;
function fmt(v){var s=v.toFixed(dec);if(comma){var q=s.split(".");q[0]=q[0].replace(/\B(?=(\d{3})+(?!\d))/g,",");s=q.join(".");}return pre+s+suf;}
var l=fit(tx(TXT,SZ,COL,"Menlo-Bold"),W*0.84);pos(l).setValue([CX,CY+ht(l)*0.35]);var p=doc(l),d=p.value;
an(p,0,Math.min(DUR*0.6,1.4),function(u){d.text=fmt(val*eo(u));return d;});fade(l,0,0.15);
if(SUB){var s=fit(tx(SUB,SSZ,ACC),W*0.8);pos(s).setValue([CX,CY+ht(l)*0.35+SSZ*2]);fade(s,0.3,0.7);}
ecSave();
"""),
    "outline_fill": ('appears as an outline first, then a solid fill wipes across it', 'bold headlines, sports, gym and product launches', r"""
var o=fit(tx(TXT.toUpperCase(),SZ,COL),W*0.84);var pd=doc(o),d=pd.value;d.applyFill=false;d.applyStroke=true;d.strokeColor=COL;d.strokeWidth=Math.max(2,Math.round(SZ/30));pd.setValue(d);
var w=wd(o),h=ht(o),y=CY+h*0.35;pos(o).setValue([CX,y]);
var f=fit(tx(TXT.toUpperCase(),SZ,COL),W*0.84);pos(f).setValue([CX,y]);var m=box("wipe",[1,1,1],w*1.1,h*1.4,CX,CY);anc(m).setValue([0,h*0.7]);pos(m).setValue([CX-w*0.55,CY]);matte(f,m);
an(scl(m),IN*0.7,IN*1.8,function(u){return [100*eio(u),100];});fade(o,0,IN*0.6);
var of=opa(f);of.setValueAtTime(T0,100);of.setValueAtTime(DUR,0);
if(SUB){var s=fit(tx(SUB,SSZ,ACC),W*0.8);pos(s).setValue([CX,y+SSZ*2]);fade(s,IN*1.2,IN*1.8);}
ecSave();
"""),
    "highlight_marker": ('a marker-coloured band sweeps behind the words like a highlighter pen', 'emphasising a phrase, study notes, explainers, reaction captions', r"""
var l=fit(tx(TXT,Math.round(SZ*0.6),COL),W*0.84);var w=wd(l),h=ht(l),y=CY+h*0.35;pos(l).setValue([CX,y]);
var b=box("marker",ACC,w*1.08,h*0.75,CX,CY+h*0.05);anc(b).setValue([0,h*0.375]);pos(b).setValue([CX-w*0.54,CY+h*0.05]);rotp(b).setValue(-1.5);b.moveAfter(l);opa(b).setValue(85);
an(scl(b),IN*0.3,IN*1.2,function(u){return [100*eio(u),100];});fade(l,0,IN*0.3);an(opa(b),T0,DUR,function(u){return 85*(1-u);});
if(SUB){var s=fit(tx(SUB,SSZ,COL),W*0.8);pos(s).setValue([CX,y+SSZ*2]);fade(s,IN,IN*1.5);}
ecSave();
"""),
}
_MLT_TITLES = {
    "lower_third": ("name plate with an accent subtitle bar that slides in and out", "a name or place under a person, kept editable in Kdenlive"),
    "card": ("centred accent-colour band with the title, fades in and out", "chapter and intro cards that should stay editable in Kdenlive"),
    "big": ("a huge centred statement that pops in", "one-line statements that should stay editable in Kdenlive"),
    "corner_tag": ("a small tag in the top-left corner", "a quiet label: episode number, series name, a source"),
}
TITLE_STYLES = {**{k: v for k, v in _MLT_TITLES.items()}, **{k: v[:2] for k, v in _EC_TITLES.items()}}


def _ec_font(font: str) -> str:
    """add_title's font is a family name for MLT; EffectCraft wants a PostScript name."""
    return {"Helvetica Neue": "HelveticaNeue-Bold", "Helvetica": "Helvetica-Bold", "Arial": "Arial-BoldMT"}.get(font, font if "-" in font else font.replace(" ", "") + "-Bold")


def _ec_title(project, text, start_s, dur_s, style, subtitle, color, accent, font, track="V3"):
    if not (text or "").strip():
        raise ValueError("text is empty: give the words to show")
    if float(dur_s) <= 0:
        raise ValueError("dur_s must be > 0")
    if not re.fullmatch(r"V[1-9]\d?", track or ""):   # the names ensure_track accepts, checked before anything renders
        raise ValueError("track must be a video track like V3")
    for v, n in ((color, "color"), (accent, "accent")):
        if not re.fullmatch(r"#[0-9a-fA-F]{6}", v or ""):
            raise ValueError(f"{n} must be a hex colour like #ffcc00")
    if style == "count_up" and not re.search(r"\d", text):
        raise ValueError("count_up needs a number in the text, e.g. '1,250 subscribers'")
    du = float(dur_s)   # the caller's length, so it never runs into the next clip
    aid, f = _ec_render(project, _EC_TITLE_LIB + _EC_TITLES[style][2], {"text": text, "sub": subtitle, "color": color, "accent": accent, "font": _ec_font(font)},
                        du, name="title_" + style)
    return {"clips": [_ec_place(project, aid, start_s, du, base=int(track[1:]))], "style": style, "file": str(f)}


@mcp.tool()
def add_title(project: str, text: str, start_s: float, dur_s: float, style: str = "lower_third", subtitle: str = "", color: str = "#ffffff",
              accent: str = "#ff3b30", track: str = "V3", animate_in: bool = True, font: str = "Helvetica Neue") -> dict:
    """Designed titles (not just plain text). style: lower_third (name plate + accent subtitle bar, slides in/out) | card (centred accent-colour band with
    the title: chapter/intro card, fades in/out) | big (huge centred statement, pops in) | corner_tag (small tag top-left); those four stay editable text in
    Kdenlive. EffectCraft styles (rendered with transparency, need EffectCraft): typewriter | slide_up_mask | split_reveal | scale_blur_in | tracking_expand
    | bounce_pop | drop_in | underline_draw | boxed_wipe | neon_flicker | glitch_title | stamp | side_bar | word_cascade | circle_badge | cinematic_bars
    | flip_3d | count_up (text must hold a number) | outline_fill | highlight_marker. Each has a preview at docs/previews/title_<style>.png and a
    use-when note in the skill. color = text colour, accent = bar/card colour (hex #rrggbb). track = the lowest track to use (the first free one from
    there up). EffectCraft styles always animate in and out (that is the style), so animate_in only applies to the four editable styles. Returns the clip ids."""
    if style in _EC_TITLES:
        return _ec_title(project, text, start_s, dur_s, style, subtitle, color, accent, font, track)
    p = load(project)
    W, H = p["width"], p["height"]
    ac = "0x" + accent.lstrip("#") + "ff"
    dk = "0x000000b8"
    ids = []
    def txt(t, geom, size, bg, col, wt=700):
        n = int(track[1:])
        while True:  # first free V track from `track` upwards (a title + its subtitle can't share one)
            try:
                return add_text(project, t, start_s, dur_s, f"V{n}", size, col, geom, 0, "#000000", wt, font, bg)["clip"]
            except ValueError as e:
                if "overlaps" not in str(e) or n > 30:
                    raise
                n += 1
    if style == "lower_third":
        ids.append(txt(text, "4%/72%:70%x7%", max(28, H // 28), dk, color))
        if subtitle:
            ids.append(txt(subtitle, "4%/79%:55%x4.5%", max(20, H // 44), ac, "#ffffff", 500))
    elif style == "card":
        ids.append(txt(text, "0%/42%:100%x14%", max(28, min(H // 16, int(W * 1.5 / max(1, len(text))))), ac, color, 800))
        if subtitle:
            ids.append(txt(subtitle, "0%/58%:100%x10%", max(22, H // 40), "0x00000000", color, 400))
    elif style == "big":
        ids.append(txt(text, "0%/35%:100%x30%", max(28, min(H // 10, int(W * 1.5 / max(1, len(text))))), "0x00000000", color, 900))
    elif style == "corner_tag":
        ids.append(txt(text, "3%/3%:40%x4.5%", max(20, H // 46), ac, "#ffffff", 700))
    else:
        raise ValueError("style must be one of " + ", ".join(TITLE_STYLES))
    if animate_in:
        p = load(project)
        d, n = min(frames(p, 0.4), max(1, frames(p, dur_s) // 3)), 0
        for cid in ids:
            _, c = find_clip(p, cid)
            full = f"0 0 {W} {H}"
            if style == "lower_third":
                kf = f"0=-{W} 0 {W} {H} 1;{d}={full} 1;{c['dur'] - d}={full} 1;{c['dur'] - 1}=-{W} 0 {W} {H} 1"
            elif style == "big":
                kf = f"0={W // 4} {H // 4} {W // 2} {H // 2} 0;{d}={full} 1;{c['dur'] - 1}={full} 1"
            else:
                kf = f"0={full} 0;{d}={full} 1;{c['dur'] - d}={full} 1;{c['dur'] - 1}={full} 0"
            c["filters"].append(_affine(kf))
        save(p)
    return {"clips": ids, "style": style}


@mcp.tool()
def stabilize(project: str, clip: str, smoothing: int = 15, shakiness: int = 5, zoom_pct: float = 0) -> dict:
    """Steady a shaky handheld clip (vidstab, two passes: analyses the clip first, then applies). smoothing = frames of low-pass (bigger = smoother
    but floatier), shakiness 1-10. The edges get slightly cropped/black; zoom_pct (e.g. 5) scales in to hide them."""
    p = load(project)
    t, c = find_clip(p, clip)
    if t["kind"] != "video" or not c.get("asset"):
        raise ValueError("stabilize works on a video clip")
    a = p["assets"][c["asset"]]
    trf = pdir(project) / "stab" / f"{clip}.trf"
    trf.parent.mkdir(exist_ok=True)
    trf.unlink(missing_ok=True)
    r = run([exe("melt"), a["path"], f"in={c['in']}", f"out={c['in'] + c['dur'] - 1}", "-filter", "vidstab", f"filename={trf}", f"shakiness={shakiness}",
             "-consumer", "null", "real_time=-1"], 900)
    if not trf.exists():
        raise RuntimeError("stabilize analysis failed: " + (r.stderr or r.stdout)[-300:])
    c["filters"].append({"service": "vidstab", "kid": "vidstab", "params": {"results": str(trf), "smoothing": smoothing}})
    if zoom_pct:
        W, H = p["width"], p["height"]
        z = 1 + zoom_pct / 100
        c["filters"].append(_affine(_rect(W, H, -W * (z - 1) / 2, -H * (z - 1) / 2, W * z, H * z)))
    save(p)
    return {"clip": clip, "analysis": str(trf)}


# ---------------------------------------------------------------- reel toolkit: hit-cut transitions, flashes, kinetic titles, fitting
def _plate(project: str, color: str) -> str:
    """Solid-colour image asset (cached) for bars, wipes and flashes; stretch it with an affine rect (distort=1)."""
    hexc = color.lstrip("#").lower()[:6]
    f = pdir(project) / "assets" / f"plate_{hexc}.png"
    if not f.exists():
        f.parent.mkdir(exist_ok=True)
        r = run([exe("ffmpeg"), "-y", "-v", "error", "-f", "lavfi", "-i", f"color=c=0x{hexc}:s=64x64", "-frames:v", "1", str(f)], 60)
        if r.returncode:
            raise RuntimeError(r.stderr[-200:])
    p = load(project)
    aid = _ingest(p, str(f), f"plate #{hexc}")
    save(p)
    return aid


def _free_track(p: dict, start: int, dur: int, base: int = 2, top: bool = False) -> dict:
    """First video track (from V<base> up) with nothing between start and start+dur; top=True always goes above every existing video track."""
    n = base
    if top:
        n = max([int(t["name"][1:]) for t in p["tracks"] if t["kind"] == "video"] + [base - 1]) + 1
    while True:
        t = next((x for x in p["tracks"] if x["name"] == f"V{n}"), None)
        if t is None or all(not (start < o["start"] + o["dur"] and o["start"] < start + dur) for o in t["clips"]):
            return ensure_track(p, f"V{n}")
        n += 1


@mcp.tool()
def portrait_fit(path: str, output: str | None = None, dur_s: float = 3, in_s: float = 0, width: int = 1080, height: int = 1920, mode: str = "fit", focus_x: float = 0.5, pan_to: float | None = None) -> dict:
    """Make landscape (or any-shaped) video/photo fit a vertical frame WITHOUT cropping anyone out: the whole picture sits at full width over a blurred,
    darkened copy of itself. mode="cover" instead fills the frame (crops around focus_x 0..1; pan_to=0..1 slides the crop from focus_x to pan_to over the clip, to sweep across a group). Returns a new vertical .mp4 to ingest (photos become a dur_s long clip). Use before cut_fx / add_clip."""
    src = Path(path).expanduser()
    if not src.is_file():
        raise ValueError(f"not a file: {src}")
    out = Path(output).expanduser() if output else ROOT / "_fit" / f"{src.stem}_{int(in_s * 100)}_{int(dur_s * 100)}.mp4"
    out.parent.mkdir(parents=True, exist_ok=True)
    img = src.suffix.lower() in (".jpg", ".jpeg", ".png", ".webp", ".heic")
    pre = ["-loop", "1", "-framerate", "30", "-t", str(dur_s)] if img else ["-ss", str(in_s), "-t", str(dur_s)]
    if mode == "cover":  # fill the frame, cropping around focus_x (0 = left edge, 1 = right edge)
        fx = f"{focus_x}" if pan_to is None else f"({focus_x}+({pan_to}-{focus_x})*min(1\\,t/{dur_s}))"
        fg = f"[0:v]scale={width}:{height}:force_original_aspect_ratio=increase:flags=lanczos,crop={width}:{height}:(iw-{width})*{fx}:0,unsharp=5:5:0.6,fps=30,format=yuv420p"
    else:
        fg = (f"[0:v]split[a][b];[a]scale={width}:{height}:force_original_aspect_ratio=increase,crop={width}:{height},gblur=sigma=26,eq=brightness=-0.12:saturation=1.1[bg];"
              f"[b]scale={width}:-2:flags=lanczos,unsharp=5:5:0.6[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,fps=30,format=yuv420p")
    r = run([exe("ffmpeg"), "-y", "-v", "error"] + pre + ["-i", str(src), "-filter_complex", fg, "-an", "-c:v", "libx264", "-preset", "fast", "-crf", "18", str(out)], 600)
    if r.returncode or not out.exists():
        raise RuntimeError("portrait_fit failed: " + r.stderr[-300:])
    return {"file": str(out), "dur_s": dur_s}


CUT_FX = ("whip_left", "whip_right", "whip_up", "whip_down", "punch", "spin", "mosaic", "glitch", "flash")


@mcp.tool()
def cut_fx(project: str, clip_a: str, clip_b: str, kind: str = "whip_left", dur_s: float = 0.3, flash_color: str = "#ffffff") -> dict:
    """Hit-cut transition between two clips that touch on the same track (A ends exactly where B starts, so the cut stays ON the beat). Effects run on
    the last half of A and the first half of B so the cut hides in the middle: """ + ", ".join(CUT_FX) + """.
    whip_* = fast pan with directional motion blur, punch = zoom-punch with blur, spin = rotate-whip, mosaic = pixelate out / back in, glitch = RGB split + block shift,
    flash = punch with a white flash. dur_s = total effect length (about 0.2-0.4)."""
    if kind not in CUT_FX:
        raise ValueError("kind: " + ", ".join(CUT_FX))
    p = load(project)
    W, H = p["width"], p["height"]
    ta, a = find_clip(p, clip_a)
    tb, b = find_clip(p, clip_b)
    if ta is not tb or a["start"] + a["dur"] != b["start"]:
        raise ValueError("clip_b must start exactly where clip_a ends, on the same track")
    na, nb = a["dur"], b["dur"]
    h = max(2, min(frames(p, dur_s) // 2, na - 1, nb - 1))
    R = lambda sc, ox=0.0, oy=0.0: _rect(W, H, W / 2 - W * sc / 2 + ox, H / 2 - H * sc / 2 + oy, W * sc, H * sc)
    ex, mid = na - h, na - h + max(1, h // 2)  # A keyframes: start of exit, midpoint, last frame
    last = na - 1
    fa, fb = [], []  # filters for A, for B
    blur = lambda svc, key, ka, kb: [{"service": svc, "kid": svc, "params": {key: ka}}] , None
    if kind.startswith("whip"):
        dx, dy = {"whip_left": (-0.2 * W, 0), "whip_right": (0.2 * W, 0), "whip_up": (0, -0.2 * H), "whip_down": (0, 0.2 * H)}[kind]
        horiz = kind in ("whip_left", "whip_right")
        px = 70 if horiz else 90
        key = "hori" if horiz else "vert"
        fa.append(_affine(f"{ex}={R(1)};{mid}={R(1.16, dx * 0.4, dy * 0.4)};{last}={R(1.4, dx, dy)}"))
        fb.append(_affine(f"0={R(1.4, -dx, -dy)};{max(1, h // 2)}={R(1.16, -dx * 0.4, -dy * 0.4)};{h}={R(1)}"))
        fa.append({"service": "boxblur", "kid": "boxblur", "params": {"hori": f"{ex}=0;{last}={px if horiz else 0}", "vert": f"{ex}=0;{last}={0 if horiz else px}"}})
        fb.append({"service": "boxblur", "kid": "boxblur", "params": {"hori": f"0={px if horiz else 0};{h}=0", "vert": f"0={0 if horiz else px};{h}=0"}})
    elif kind in ("punch", "flash"):
        fa.append(_affine(f"{ex}={R(1)};{last}={R(1.32)}"))
        fb.append(_affine(f"0={R(1.32)};{h}={R(1)}"))
        fa.append({"service": "avfilter.gblur", "kid": "avfilter.gblur", "params": {"av.sigma": f"{ex}=0;{last}=22"}})
        fb.append({"service": "avfilter.gblur", "kid": "avfilter.gblur", "params": {"av.sigma": f"0=22;{h}=0"}})
    elif kind == "spin":
        fa.append(_affine(f"{ex}={R(1)};{last}={R(1.7)}", rotate_kf=f"{ex}=0;{last}=-20"))
        fb.append(_affine(f"0={R(1.7)};{h}={R(1)}", rotate_kf=f"0=20;{h}=0"))
        fa.append({"service": "avfilter.gblur", "kid": "avfilter.gblur", "params": {"av.sigma": f"{ex}=0;{last}=18"}})
        fb.append({"service": "avfilter.gblur", "kid": "avfilter.gblur", "params": {"av.sigma": f"0=18;{h}=0"}})
    elif kind == "mosaic":
        fa.append({"service": "frei0r.pixeliz0r", "kid": "frei0r.pixeliz0r", "params": {"0": f"{ex}=0.002;{last}=0.2", "1": f"{ex}=0.002;{last}=0.2"}})
        fb.append({"service": "frei0r.pixeliz0r", "kid": "frei0r.pixeliz0r", "params": {"0": f"0=0.2;{h}=0.002", "1": f"0=0.2;{h}=0.002"}})
    elif kind == "glitch":
        fa.append({"service": "frei0r.rgbsplit0r", "kid": "frei0r.rgbsplit0r", "params": {"0": f"{ex}=0.5;{ex + 1}=0.72;{last}=0.72", "1": f"{ex}=0.5;{ex + 1}=0.3;{last}=0.3"}})
        fa.append({"service": "frei0r.glitch0r", "kid": "frei0r.glitch0r", "params": {"0": f"{ex}=0;{ex + 1}=0.95;{last}=0.95", "1": "0.35", "2": "0.8"}})
        fb.append({"service": "frei0r.rgbsplit0r", "kid": "frei0r.rgbsplit0r", "params": {"0": f"0=0.72;{h}=0.5", "1": f"0=0.3;{h}=0.5"}})
        fb.append({"service": "frei0r.glitch0r", "kid": "frei0r.glitch0r", "params": {"0": f"0=0.95;{h}=0", "1": "0.35", "2": "0.8"}})
    a["filters"] += fa
    b["filters"] += fb
    save(p)
    if kind == "flash":
        flash(project, secs(p, b["start"]), min(0.3, dur_s), flash_color)
    return {"cut_at_s": secs(p, b["start"]), "kind": kind, "frames_each_side": h}


@mcp.tool()
def flash(project: str, at_s: float, dur_s: float = 0.25, color: str = "#ffffff", peak: float = 0.95) -> dict:
    """White (or coloured) flash frame centred on at_s: opacity ramps up to the hit and falls away. Lay it on a cut for impact."""
    aid = _plate(project, color)
    p = load(project)
    W, H = p["width"], p["height"]
    d = max(3, frames(p, dur_s))
    st = max(0, frames(p, at_s) - d // 2)
    t = _free_track(p, st, d, base=30)
    c = place(p, t, {"asset": aid, "in": 0, "dur": d, "start": st, "filters": [_affine(_rect(W, H, 0, 0, W, H), distort=1),
                                                                 {"service": "brightness", "kid": "brightness", "params": {"alpha": f"0=0;{max(1, d // 3)}={peak};{d - 1}=0"}}]})
    save(p)
    return {"clip": c["id"], "track": t["name"]}


@mcp.tool()
def progress_bar(project: str, start_s: float, dur_s: float, color: str = "#ffb000", height_px: int = 10, bottom_px: int = 150) -> dict:
    """Thin line that grows across the bottom of the frame over dur_s (the short-form 'progress' look, a quiet motion graphic that ties the whole reel together)."""
    aid = _plate(project, color)
    p = load(project)
    W, H = p["width"], p["height"]
    d, st = max(2, frames(p, dur_s)), frames(p, start_s)
    y = H - bottom_px - height_px
    t = _free_track(p, st, d, top=True)
    c = place(p, t, {"asset": aid, "in": 0, "dur": d, "start": st, "filters": [_affine(f"0={_rect(W, H, 0, y, 2, height_px)};{d - 1}={_rect(W, H, 0, y, W, height_px)}", distort=1)]})
    save(p)
    return {"clip": c["id"]}


@mcp.tool()
def kinetic_title(project: str, lines: list[str], start_s: float, dur_s: float, y_pct: float = 62, size_px: int | None = None, color: str = "#ffffff", accent: str = "#ffb000",
                  stagger_s: float = 0.18, underline: bool = True, font: str = "Helvetica Neue", weight: int = 900, outline_px: int = 9) -> dict:
    """Big stacked title whose lines pop in one after another (scale overshoot + fade), with an accent underline that wipes in and out. Each line is its own
    clip. y_pct = vertical position of the first line (% of frame height). Lines out together at the end."""
    p0 = load(project)
    W, H = p0["width"], p0["height"]
    size = size_px or int(W * 0.19)
    line_h = size * 1.18
    n_total = max(4, frames(p0, dur_s))
    st0 = frames(p0, start_s)
    ids = []
    uid = None
    if underline:
        uid = _plate(project, accent)
    for i, line in enumerate(lines):
        p = load(project)
        st = st0 + frames(p, i * stagger_s)
        d = max(6, st0 + n_total - st)
        cy = H * y_pct / 100 + line_h * i + line_h / 2
        t = _free_track(p, st, d, top=True)
        geom = f"0%/{(cy - line_h / 2) / H * 100:.2f}%:100%x{line_h / H * 100:.2f}%"
        P = lambda sc, o: _rect(W, H, W / 2 * (1 - sc), cy * (1 - sc), W * sc, H * sc, o)
        kf = f"0={P(0.5, 0)};3={P(1.14, 1)};8={P(1, 1)};{d - 7}={P(1, 1)};{d - 1}={P(0.88, 0)}"
        c = place(p, t, {"text": {"text": line, "size": size, "color": color, "geometry": geom, "outline": outline_px, "olcolour": "#000000", "weight": weight, "family": font, "bg": "0x00000000"},
                         "start": st, "dur": d, "filters": [_affine(kf)]})
        save(project and p) if False else None
        save(p)
        ids.append(c["id"])
    if uid:
        p = load(project)
        by = H * y_pct / 100 + line_h * len(lines) + 4
        bw, bh, x0 = W * 0.62, max(8, size // 9), W * 0.19
        st = st0 + frames(p, len(lines) * stagger_s * 0.6)
        d = max(6, st0 + n_total - st)
        t = _free_track(p, st, d, top=True)
        kf = f"0={_rect(W, H, x0, by, 2, bh)};10={_rect(W, H, x0, by, bw, bh)};{d - 9}={_rect(W, H, x0, by, bw, bh)};{d - 1}={_rect(W, H, x0 + bw, by, 2, bh)}"
        c = place(p, t, {"asset": uid, "in": 0, "dur": d, "start": st, "filters": [_affine(kf, distort=1)]})
        save(p)
        ids.append(c["id"])
    return {"clips": ids}


# ---------------------------------------------------------------- lights: lens flares, sweeps, light leaks (soft alpha PNGs, no key needed)
def _write_png(path: Path, rgba) -> None:
    import zlib, struct
    h, w, _ = rgba.shape
    raw = b"".join(b"\x00" + rgba[y].tobytes() for y in range(h))
    def ch(t, d):
        c = struct.pack(">I", len(d)) + t + d
        return c + struct.pack(">I", zlib.crc32(t + d) & 0xffffffff)
    path.write_bytes(b"\x89PNG\r\n\x1a\n" + ch(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0)) + ch(b"IDAT", zlib.compress(raw, 6)) + ch(b"IEND", b""))


def _light_asset(project: str, kind: str, color: str) -> str:
    """Cached soft-light sprite as an ingested image asset: glow | streak | star | sweep | ring."""
    import numpy as np
    hexc = color.lstrip("#").lower()[:6]
    f = pdir(project) / "assets" / f"light_{kind}_{hexc}.png"
    if not f.exists():
        f.parent.mkdir(exist_ok=True)
        c = np.array([int(hexc[i:i + 2], 16) for i in (0, 2, 4)], float)
        if kind == "streak":
            w, h = 1024, 96
        elif kind == "sweep":
            w, h = 512, 512
        else:
            w, h = 512, 512
        y, x = np.mgrid[0:h, 0:w].astype(float)
        u, v = (x - w / 2) / (w / 2), (y - h / 2) / (h / 2)
        r = np.hypot(u, v)
        if kind == "glow":
            a = np.clip(1 - r, 0, 1) ** 2.2
        elif kind == "streak":
            a = np.exp(-(u / 0.55) ** 2 * 2.5) * np.exp(-(v / 0.10) ** 2 * 1.2)
        elif kind == "star":
            a = np.maximum(np.exp(-np.abs(v) * 40) * np.exp(-np.abs(u) * 3.2), np.exp(-np.abs(u) * 40) * np.exp(-np.abs(v) * 3.2)) + np.clip(1 - r * 2.2, 0, 1) ** 2
        elif kind == "ring":
            a = np.exp(-((r - 0.62) / 0.05) ** 2) * 0.8
        elif kind == "sweep":  # slanted soft band, brightest in the middle
            d = u * np.cos(0.35) + v * np.sin(0.35)
            a = np.exp(-(d / 0.16) ** 2) * np.clip(1.3 - np.abs(v) * 0.4, 0, 1)
        else:
            raise ValueError("kind: glow|streak|star|sweep|ring")
        a = np.clip(a, 0, 1)
        core = np.clip(a * 1.4 - 0.4, 0, 1)[..., None]  # white-hot centre, tinted edges
        rgb = c[None, None, :] * (1 - core) + 255 * core
        _write_png(f, np.dstack([rgb, a * 255]).astype(np.uint8))
    p = load(project)
    aid = _ingest(p, str(f), f"light {kind} #{hexc}")
    save(p)
    return aid


def _light_clip(project: str, aid: str, at_s: float, dur_s: float, rect_kf, alpha_kf: str, base: int = 24) -> str:
    """Place one light sprite; rect_kf(d) -> affine keyframe string for a clip of d frames (frames relative to clip start)."""
    p = load(project)
    d = max(4, frames(p, dur_s))
    st = max(0, frames(p, at_s))
    t = _free_track(p, st, d, base=base)
    kf = alpha_kf.replace("{d}", str(d - 1)).replace("{h}", str(max(1, d // 3)))
    c = place(p, t, {"asset": aid, "in": 0, "dur": d, "start": st,
                     "filters": [_affine(rect_kf(d), distort=1), {"service": "brightness", "kid": "brightness", "params": {"alpha": kf}}]})
    save(p)
    return c["id"]


def _dim(project: str, start_s: float, dur_s: float, amount: float) -> None:
    """Soft darkening of everything below, so light effects read on bright (white-car) footage. amount 0..1."""
    if amount <= 0:
        return
    aid = _plate(project, "#000000")
    p = load(project)
    W, H = p["width"], p["height"]
    d, st = max(6, frames(p, dur_s)), max(0, frames(p, start_s))
    t = _free_track(p, st, d, base=22)
    place(p, t, {"asset": aid, "in": 0, "dur": d, "start": st, "filters": [_affine(_rect(W, H, 0, 0, W, H), distort=1),
          {"service": "brightness", "kid": "brightness", "params": {"alpha": f"0=0;4={amount};{max(5, d - 6)}={amount};{d - 1}=0"}}]})
    save(p)


@mcp.tool()
def lens_flare(project: str, at_s: float, x_pct: float = 50, y_pct: float = 50, dur_s: float = 0.7, size_pct: float = 70, color: str = "#ffd9a0",
               streak_color: str = "#8fc8ff", peak: float = 0.95, dim: float = 0.35) -> dict:
    """Cinematic lens flare at a spot on the frame (x_pct/y_pct = % of frame): a hot glow that blooms and fades, a long anamorphic streak that
    stretches sideways, a 4-point star and a ring. Put it on a logo, headlight, sun or the moment a cover comes off."""
    p = load(project)
    W, H = p["width"], p["height"]
    cx, cy = W * x_pct / 100, H * y_pct / 100
    S = W * size_pct / 100
    def box(sx, sy):  # centred rect of size sx*S x sy*S
        return lambda d, k=1.0: _rect(W, H, cx - S * sx * k / 2, cy - S * sy * k / 2, S * sx * k, S * sy * k)
    ids = []
    _dim(project, at_s, dur_s, dim)
    g, st, sr, rg = _light_asset(project, "glow", color), _light_asset(project, "streak", streak_color), _light_asset(project, "star", "#ffffff"), _light_asset(project, "ring", color)
    ids.append(_light_clip(project, g, at_s, dur_s, lambda d: f"0={box(0.5, 0.5)(d)};{d - 1}={box(1.5, 1.5)(d)}", f"0=0;{{h}}={peak};{{d}}=0"))
    ids.append(_light_clip(project, st, at_s, dur_s, lambda d: f"0={box(1.0, 0.16)(d)};{d - 1}={box(3.4, 0.16)(d)}", f"0=0;{{h}}={peak * 0.9};{{d}}=0"))
    ids.append(_light_clip(project, sr, at_s, dur_s, lambda d: f"0={box(0.4, 0.4)(d)};{d - 1}={box(1.2, 1.2)(d)}", f"0=0;{{h}}={peak};{{d}}=0"))
    ids.append(_light_clip(project, rg, at_s, dur_s, lambda d: f"0={box(0.3, 0.3)(d)};{d - 1}={box(1.8, 1.8)(d)}", f"0=0;{{h}}={peak * 0.5};{{d}}=0"))
    return {"clips": ids}


@mcp.tool()
def light_sweep(project: str, start_s: float, dur_s: float = 0.6, color: str = "#fff2d6", peak: float = 0.8, direction: str = "right") -> dict:
    """A bright slanted band of light that sweeps across the whole frame (the 'shine passes over the paint/logo' hit). direction: right | left."""
    p = load(project)
    W, H = p["width"], p["height"]
    aid = _light_asset(project, "sweep", color)
    bw, bh = W * 0.9, H * 1.25
    xs, xe = (-bw, W) if direction == "right" else (W, -bw)
    c = _light_clip(project, aid, start_s, dur_s, lambda d: f"0={_rect(W, H, xs, (H - bh) / 2, bw, bh)};{d - 1}={_rect(W, H, xe, (H - bh) / 2, bw, bh)}", f"0=0;{{h}}={peak};{{d}}=0", base=28)
    return {"clip": c}


@mcp.tool()
def light_leak(project: str, start_s: float, dur_s: float = 0.8, color: str = "#ff7a2a", edge: str = "left", peak: float = 0.75) -> dict:
    """Warm film light-leak: a huge soft glow that drifts in from a frame edge (left | right | top | bottom | corner) and burns out. Lay on cuts for a filmic feel."""
    p = load(project)
    W, H = p["width"], p["height"]
    aid = _light_asset(project, "glow", color)
    S = max(W, H) * 1.5
    ex, ey = {"left": (-0.1 * W, 0.5 * H), "right": (1.1 * W, 0.5 * H), "top": (0.5 * W, -0.05 * H), "bottom": (0.5 * W, 1.05 * H), "corner": (1.0 * W, 0.0)}[edge]
    mx, my = W / 2 + (ex - W / 2) * 0.55, H / 2 + (ey - H / 2) * 0.55
    c = _light_clip(project, aid, start_s, dur_s, lambda d: f"0={_rect(W, H, ex - S / 2, ey - S / 2, S, S)};{d - 1}={_rect(W, H, mx - S / 2, my - S / 2, S, S)}", f"0=0;{{h}}={peak};{{d}}=0", base=27)
    return {"clip": c}


@mcp.tool()
def light_trace(project: str, start_s: float, dur_s: float = 0.7, x0_pct: float = 18, x1_pct: float = 88, y0_pct: float = 28, y1_pct: float | None = None,
                color: str = "#3fc4ff", thickness_px: int = 12, rings: bool = True, dim: float = 0.55) -> dict:
    """After-Effects-style light trace on a car's light bar / DRL / headlights: a glowing neon line DRAWS ON from x0 to x1 (hot white core + coloured bloom),
    a star flare rides the tip, then pulse rings burst from both ends (the headlight points). y0_pct -> y1_pct lets the line follow a drifting car. dim darkens the picture while it plays so the light pops on white paint.
    Coordinates are % of the frame; look at a frame first to find the light bar."""
    p = load(project)
    W, H = p["width"], p["height"]
    y1_pct = y0_pct if y1_pct is None else y1_pct
    d = max(8, frames(p, dur_s))
    x0, x1, L = W * x0_pct / 100, W * x1_pct / 100, W * abs(x1_pct - x0_pct) / 100
    Y = lambda f: H * (y0_pct + (y1_pct - y0_pct) * f / max(1, d - 1)) / 100
    fd = int(d * 0.45)
    th = thickness_px
    _dim(project, start_s, dur_s, dim)
    core, bloom, star, ring = _plate(project, "#ffffff"), _light_asset(project, "glow", color), _light_asset(project, "star", "#ffffff"), _light_asset(project, "ring", color)
    ids = []
    ids.append(_light_clip(project, bloom, start_s, dur_s,
                           lambda dd: f"0={_rect(W, H, x0 - 40, Y(0) - 90, 80, 180)};{fd}={_rect(W, H, x0 - 0.08 * L, Y(fd) - 90, L * 1.16, 180)};{dd - 1}={_rect(W, H, x0 - 0.08 * L, Y(dd - 1) - 90, L * 1.16, 180)}",
                           f"0=0;3=0.75;{int(d * 0.7)}=0.65;{{d}}=0", base=24))
    ids.append(_light_clip(project, core, start_s, dur_s,
                           lambda dd: f"0={_rect(W, H, x0, Y(0) - th / 2, 2, th)};{fd}={_rect(W, H, x0, Y(fd) - th / 2, L, th)};{dd - 1}={_rect(W, H, x0, Y(dd - 1) - th / 2, L, th)}",
                           f"0=0;3=1;{int(d * 0.7)}=1;{{d}}=0", base=24))
    ids.append(_light_clip(project, star, start_s, dur_s,
                           lambda dd: f"0={_rect(W, H, x0 - 130, Y(0) - 130, 260, 260)};{fd}={_rect(W, H, x1 - 130, Y(fd) - 130, 260, 260)};{dd - 1}={_rect(W, H, x1 - 130, Y(dd - 1) - 130, 260, 260)}",
                           f"0=0;3=1;{fd}=1;{int(d * 0.65)}=0;{{d}}=0", base=24))
    if rings:
        rs = start_s + secs(p, fd)
        rd = max(0.25, dur_s - secs(p, fd))
        for xx in (x0, x1):
            ids.append(_light_clip(project, ring, rs, rd,
                                   lambda dd, xx=xx: f"0={_rect(W, H, xx - 40, Y(fd) - 40, 80, 80)};{dd - 1}={_rect(W, H, xx - 230, Y(fd) - 230, 460, 460)}",
                                   "0=0;2=0.95;{d}=0", base=24))
    return {"clips": ids}


_FILTERS: set = set()


def melt_filters() -> set:
    if not _FILTERS:
        _FILTERS.update(l.strip()[2:] for l in run([exe("melt"), "-query", "filters"], 60).stdout.splitlines() if l.startswith("  - "))
    return _FILTERS


@mcp.tool()
def add_filter(project: str, clip: str, service: str, params: dict | None = None, kdenlive_id: str | None = None) -> dict:
    """Attach any MLT filter to a clip (e.g. service='avfilter.eq', params={'av.brightness':0.05}; 'volume' {'gain':0.5};
    'frei0r.glow'; 'avfilter.hue'). List services with `melt -query filters`."""
    if service not in melt_filters():
        raise ValueError(f"unknown MLT filter '{service}'; see `melt -query filters`")
    p = load(project)
    t, c = find_clip(p, clip)
    c["filters"].append({"service": service, "kid": kdenlive_id, "params": params or {}})
    save(p)
    return {"clip": clip, "filters": [f["service"] for f in c["filters"]]}


@mcp.tool()
def grade(project: str, clip: str = "all", brightness: float = 0.0, contrast: float = 1.0, saturation: float = 1.0) -> dict:
    """Color-adjust one clip or all video clips. brightness -1..1 (0 = none), contrast/saturation multipliers (1 = none)."""
    p = load(project)
    n = 0
    for t in p["tracks"]:
        for c in t["clips"]:
            if (clip == "all" and t["kind"] == "video" and c.get("asset")) or c["id"] == clip:
                c["filters"].append({"service": "avfilter.eq", "kid": "avfilter.eq", "params": {
                    "av.brightness": fnum(brightness), "av.contrast": fnum(contrast), "av.saturation": fnum(saturation)}})
                n += 1
    save(p)
    return {"graded": n}


@mcp.tool()
def fade(project: str, clip: str, in_s: float = 0, out_s: float = 0) -> dict:
    """Fade a clip in/out (video to black via brightness, audio via volume)."""
    p = load(project)
    t, c = find_clip(p, clip)
    svc, prm = ("volume", "gain") if t["kind"] == "audio" else ("brightness", "level")
    if in_s:
        c["filters"].append({"service": svc, "kid": "fade_from_black" if prm == "level" else "fadein", "params": {prm: f"0=0;{frames(p, in_s)}=1"}})
    if out_s:
        e = c["dur"]
        c["filters"].append({"service": svc, "kid": "fade_to_black" if prm == "level" else "fadeout", "params": {prm: f"{e - frames(p, out_s)}=1;{e}=0"}})
    save(p)
    return {"ok": True}


@mcp.tool()
def split_clip(project: str, clip: str, at_s: float) -> dict:
    """Split a clip (and its linked audio/video) at a timeline time."""
    p = load(project)
    _, c0 = find_clip(p, clip)
    at, made = frames(p, at_s), []
    newg = f"g{p['next']}x" if c0.get("group") else None   # the right half is its own linked pair, so editing one half never touches the other
    grp = {id(c) for _, c in _members(p, c0)}
    for t in p["tracks"]:
        for c in list(t["clips"]):
            if id(c) in grp and c["start"] < at < c["start"] + c["dur"]:
                cut = at - c["start"]
                right = {**c, "in": c.get("in", 0) + cut, "start": at, "dur": c["dur"] - cut, "filters": [dict(f) for f in c["filters"]]}
                if newg:
                    right["group"] = newg
                c["dur"] = cut
                right["id"] = f"c{p['next']}"
                p["next"] += 1
                t["clips"].append(right)
                made.append(right["id"])
    if not made:
        raise ValueError("split point is not inside the clip")
    save(p)
    return {"new_clips": made}


@mcp.tool()
def remove_clip(project: str, clip: str, ripple: bool = True) -> dict:
    """Delete a clip and its linked partner; ripple closes the gap on every track."""
    p = load(project)
    _, c0 = find_clip(p, clip)
    grp = c0.get("group") or c0["id"]
    gone = [(c["start"], c["dur"]) for t in p["tracks"] for c in t["clips"] if (c.get("group") or c["id"]) == grp]
    for t in p["tracks"]:
        t["clips"] = [c for c in t["clips"] if (c.get("group") or c["id"]) != grp]
    if ripple and gone:
        s, d = gone[0]
        for t in p["tracks"]:
            for c in t["clips"]:
                if c["start"] >= s + d:
                    c["start"] -= d
    save(p)
    return {"removed_s": secs(p, gone[0][1]) if gone else 0}


@mcp.tool()
def set_target_loudness(project: str, lufs: float | None) -> dict:
    """Integrated loudness (LUFS) the render will be normalised to, e.g. -14 for social, -16 podcasts. None disables."""
    p = load(project)
    p["target_lufs"] = lufs
    save(p)
    return {"target_lufs": lufs}


@mcp.tool()
def export_kdenlive(project: str, open_app: bool = False) -> dict:
    """Write <project>.kdenlive (editable in the Kdenlive GUI). open_app=True launches Kdenlive on it (macOS)."""
    p = load(project)
    f = pdir(project) / f"{project}.kdenlive"
    f.write_text(build_xml(p))
    if open_app and sys.platform == "darwin":
        subprocess.Popen(["open", "-a", "kdenlive", str(f)])
    return {"file": str(f)}


@mcp.tool()
def render(project: str, output: str | None = None, crf: int = 20, preset: str = "fast", start_s: float | None = None, end_s: float | None = None, draft: bool = False) -> dict:
    """Render to MP4 (H.264/AAC) with melt. Honors set_target_loudness. Optional start_s/end_s render a section. draft=True = fast half-size preview (use while iterating, final render without it)."""
    p = load(project)
    _check_media(p)
    d = pdir(project)
    xml = d / "_render.mlt"
    xml.write_text(build_xml(p, render=True))
    out = Path(output).expanduser() if output else d / "renders" / f"{project}.mp4"
    if ROOT not in out.resolve().parents and d not in out.resolve().parents:
        raise ValueError("output must be inside the workspace")
    raw = out.with_suffix(".raw.mp4") if p["target_lufs"] is not None else out
    cmd = [exe("melt"), str(xml)]
    if start_s is not None or end_s is not None:
        cmd += [f"in={frames(p, start_s or 0)}"] + ([f"out={frames(p, end_s) - 1}"] if end_s else [])
    if draft:
        crf, preset = 30, "ultrafast"
    cmd += ["-consumer", f"avformat:{raw}", "vcodec=libx264", "acodec=aac", f"crf={crf}", f"preset={preset}", "pix_fmt=yuv420p", "ab=192k", "movflags=+faststart"]
    r = run(cmd)
    if r.returncode or not raw.exists():
        raise RuntimeError(f"melt failed: {r.stderr[-800:]}")
    if draft:  # melt's consumer width/height hang, so halve the size with ffmpeg afterwards
        half = raw.with_name("_half.mp4")
        h = run([exe("ffmpeg"), "-y", "-v", "error", "-i", str(raw), "-vf", "scale=trunc(iw/4)*2:trunc(ih/4)*2", "-c:v", "libx264", "-preset", "ultrafast", "-crf", "30", "-c:a", "copy", str(half)])
        if h.returncode:
            raise RuntimeError(f"draft scale failed: {h.stderr[-300:]}")
        half.replace(raw)
    if p["target_lufs"] is not None:
        n = run([exe("ffmpeg"), "-y", "-v", "error", "-i", str(raw), "-c:v", "copy", "-af", f"loudnorm=I={p['target_lufs']}:TP=-1.5:LRA=11", "-c:a", "aac", "-b:a", "192k", str(out)])
        raw.unlink(missing_ok=True)
        if n.returncode:
            raise RuntimeError(f"loudnorm failed: {n.stderr[-400:]}")
    return {"file": str(out), **{k: v for k, v in probe(str(out)).items() if k in ("dur", "w", "h", "has_audio")}}


@mcp.tool()
def extract_frame(path: str, at_s: float, output: str | None = None) -> dict:
    """Save one PNG frame from any video (use it to eyeball a render, then Read the PNG)."""
    out = Path(output).expanduser() if output else ROOT / "_frames" / f"{hashlib.md5(f'{path}{at_s}'.encode()).hexdigest()[:10]}.png"
    out.parent.mkdir(parents=True, exist_ok=True)
    r = run([exe("ffmpeg"), "-y", "-v", "error", "-ss", str(at_s), "-i", str(Path(path).expanduser()), "-frames:v", "1", str(out)], 120)
    if r.returncode:
        raise RuntimeError(r.stderr[-300:])
    return {"file": str(out)}


# ---------------------------------------------------------------- sample-video analysis + style cloning
def dark_edge(y: list[float]) -> bool:
    """True if the first frame is near-black or much darker than the frames 0.4s later (a fade)."""
    return len(y) > 3 and (y[0] < 24 or y[0] < 0.6 * y[2])


def _analyze(path: str, threshold: float) -> dict:
    path = str(Path(path).expanduser().resolve())
    pr = probe(path)
    key = hashlib.md5(f"{path}{os.path.getmtime(path)}{threshold}".encode()).hexdigest()
    cache = ROOT / "_analysis" / f"{key}.json"
    if cache.exists():
        return json.loads(cache.read_text())
    ff = exe("ffmpeg")
    cuts = []
    if pr["kind"] == "video":
        r = run([ff, "-hide_banner", "-i", path, "-vf", f"select='gt(scene,{threshold})',showinfo", "-an", "-f", "null", "-"])
        cuts = [round(float(m), 3) for m in re.findall(r"pts_time:([\d.]+)", r.stderr)]
    bounds = [0.0] + [c for c in cuts if 0.2 < c < pr["dur"] - 0.2] + [round(pr["dur"], 3)]
    shots = [{"start": a, "end": b} for a, b in zip(bounds, bounds[1:]) if b > a]
    yavg, sat = [], []
    if pr["kind"] != "audio":
        r = run([ff, "-hide_banner", "-i", path, "-vf", "fps=5,scale=320:-2,signalstats,metadata=print:file=-", "-an", "-f", "null", "-"])
        yavg = [float(x) for x in re.findall(r"YAVG=([\d.]+)", r.stdout)]
        sat = [float(x) for x in re.findall(r"SATAVG=([\d.]+)", r.stdout)]
    loud = None
    if pr["has_audio"]:
        r = run([ff, "-hide_banner", "-i", path, "-vn", "-af", "ebur128=peak=true", "-f", "null", "-"])
        m = r.stderr.rsplit("Summary:", 1)[-1]
        g = lambda k: (re.search(k + r":\s+(-?[\d.]+)", m) or [None, None])[1]
        loud = {"lufs": float(g("I") or 0), "lra": float(g("LRA") or 0), "peak_dbfs": float(g("Peak") or 0)} if g("I") else None
    n = len(shots)
    res = {"path": path, "dur_s": round(pr["dur"], 3), "width": pr["w"], "height": pr["h"], "fps": pr["fps"], "has_audio": pr["has_audio"],
           "shots": shots, "shot_count": n, "cuts_per_min": round(n * 60 / pr["dur"], 1) if pr["dur"] else 0,
           "avg_shot_s": round(pr["dur"] / n, 2) if n else 0,
           "min_shot_s": min((s["end"] - s["start"] for s in shots), default=0),
           "brightness_0_255": round(sum(yavg) / len(yavg), 1) if yavg else None,
           "saturation": round(sum(sat) / len(sat), 1) if sat else None,
           "fades_in_from_black": dark_edge(yavg), "fades_out_to_black": dark_edge(yavg[::-1]),
           "loudness": loud, "kind": pr["kind"]}
    cache.parent.mkdir(parents=True, exist_ok=True)
    cache.write_text(json.dumps(res))
    return res


@mcp.tool()
def analyze_video(path: str, scene_threshold: float = 0.3) -> dict:
    """Study a (sample) video: duration, size, fps, shot cut times, pacing (cuts/min), average brightness & saturation,
    fade in/out, loudness (LUFS). Lower scene_threshold (0.2) detects softer cuts; raise (0.4) if too many."""
    return _analyze(path, scene_threshold)


@mcp.tool()
def recreate_edit(project: str, sample: str, footage: list[str], music: str | None = None, scene_threshold: float = 0.3,
                  match_grade: bool = True, keep_footage_audio: bool = True) -> dict:
    """Make a NEW project that edits `footage` the way `sample` is edited: same frame size/fps, same cut rhythm (every shot of
    the sample becomes a shot of the same length), same overall brightness/saturation, fade in/out if the sample has them,
    and the sample's loudness as render target. Optional `music` is looped under the whole edit. Footage is consumed in order
    so each cut shows new material. Refine afterwards with add_text/add_filter/split_clip, then render."""
    s = _analyze(sample, scene_threshold)
    if s["kind"] != "video":
        raise ValueError("sample must be a video")
    new_project(project, s["width"], s["height"], f"{s['fps'][0]}/{s['fps'][1]}")
    p = load(project)
    pool = []
    for f in footage:
        aid = _ingest(p, f)
        a = p["assets"][aid]
        if a["kind"] == "audio":
            continue
        st = _analyze(f, scene_threshold) if a["kind"] == "video" else None
        pool.append({"id": aid, "left": frames(p, a["dur"]) if a["kind"] == "video" else 10**6, "cur": 0, "len": frames(p, a["dur"]) if a["kind"] == "video" else 10**6,
                     "y": st and st["brightness_0_255"], "sat": st and st["saturation"], "has_audio": a["has_audio"], "crop": abs(a["w"] / a["h"] - s["width"] / s["height"]) > 0.02})
    if not pool:
        raise ValueError("no usable video/image footage")
    v1, cursor, report, last = ensure_track(p, "V1"), 0, [], None
    for sh in s["shots"]:
        need = frames(p, sh["end"] - sh["start"])
        while need > 0:
            src = max((x for x in pool if x is not last or len(pool) == 1), key=lambda x: x["left"])
            if src["left"] < 1:
                for x in pool:
                    x["left"], x["cur"] = x["len"], 0
                src = max((x for x in pool if x is not last or len(pool) == 1), key=lambda x: x["left"])
            take = min(need, src["left"])
            clip = {"asset": src["id"], "in": src["cur"], "dur": take, "start": cursor, "filters": [], "group": f"g{p['next']}"}
            if src["crop"]:
                clip["filters"].append({"service": "crop", "kid": "crop", "params": {"center": 1, "use_profile": 1}})
            if match_grade and src["y"] and s["brightness_0_255"] and src["sat"] and s["saturation"]:
                clip["filters"].append({"service": "avfilter.eq", "kid": "avfilter.eq", "params": {
                    "av.brightness": fnum(max(-0.25, min(0.25, (s["brightness_0_255"] - src["y"]) / 255))),
                    "av.saturation": fnum(max(0.5, min(1.8, s["saturation"] / max(src["sat"], 1))))}})
            ids = [place(p, v1, clip)["id"]]
            if keep_footage_audio and src["has_audio"] and not music:
                place(p, ensure_track(p, "A1"), {**clip, "filters": [f for f in clip["filters"] if f["service"] == "volume"]})
            last = src
            src["cur"] += take
            src["left"] -= take
            cursor += take
            need -= take
            report.append(ids[0])
    total = cursor
    if s["fades_in_from_black"] or s["fades_out_to_black"]:
        first = sorted(v1["clips"], key=lambda c: c["start"])
        for c, fi, fo in ((first[0], s["fades_in_from_black"], 0), (first[-1], 0, s["fades_out_to_black"])):
            if fi:
                c["filters"].append({"service": "brightness", "kid": "fade_from_black", "params": {"level": f"0=0;{frames(p, 0.5)}=1"}})
            if fo:
                c["filters"].append({"service": "brightness", "kid": "fade_to_black", "params": {"level": f"{c['dur'] - frames(p, 0.5)}=1;{c['dur']}=0"}})
    if music:
        aid = _ingest(p, music)
        m = p["assets"][aid]
        mt, pos, mlen = ensure_track(p, "A2"), 0, frames(p, m["dur"])
        while pos < total and mlen > 0:
            d = min(mlen, total - pos)
            place(p, mt, {"asset": aid, "in": 0, "dur": d, "start": pos, "filters": []})
            pos += d
        last = sorted(mt["clips"], key=lambda c: c["start"])[-1]
        last["filters"].append({"service": "volume", "kid": "fadeout", "params": {"gain": f"{last['dur'] - frames(p, 1.5)}=1;{last['dur']}=0"}})
    if s["loudness"]:
        p["target_lufs"] = round(s["loudness"]["lufs"], 1)
    save(p)
    return {"project": project, "sample_shots": s["shot_count"], "cuts_per_min": s["cuts_per_min"], "duration_s": secs(p, total),
            "target_lufs": p["target_lufs"], "next": "export_kdenlive to open in Kdenlive, or render"}


@mcp.tool()
def sfx_on_cuts(project: str, sfx: str, every: int = 1, gain: float = 0.7, max_len_s: float = 1.5, track: str = "A3") -> dict:
    """Drop a sound effect (asset id or file path) on every Nth cut of the V1 video track (whoosh/hit on cuts)."""
    p = load(project)
    if sfx not in p["assets"]:  # accept a file path too
        sfx = _ingest(p, sfx, None)
    a = p["assets"][sfx]
    cl = sorted((c for c in ensure_track(p, "V1")["clips"]), key=lambda c: c["start"])
    t, n = ensure_track(p, track), 0
    for i, c in enumerate(cl[1:], 1):
        if i % every == 0:
            d = min(frames(p, a["dur"]), frames(p, max_len_s))
            try:
                place(p, t, {"asset": sfx, "in": 0, "dur": d, "start": max(0, c["start"] - frames(p, 0.05)),
                             "filters": [{"service": "volume", "kid": "volume", "params": {"gain": gain}}]})
                n += 1
            except ValueError:
                pass  # overlapping sfx: skip
    save(p)
    return {"placed": n}


# ---------------------------------------------------------------- free media APIs
def http_json(url: str, headers: dict | None = None):
    req = urllib.request.Request(url, headers={"User-Agent": UA, **(headers or {})})
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def q(**kw) -> str:
    return urllib.parse.urlencode({k: v for k, v in kw.items() if v is not None})


def need(env: str) -> str:
    k = os.environ.get(env)
    if not k:
        raise KeyError(f"{env} not set (free key)")
    return k


def r_(provider, kind, title, url, lic, author="", page="", dur=None, thumb=""):
    return {"provider": provider, "kind": kind, "title": title, "url": url, "license": lic, "author": author, "page": page, "duration_s": dur, "thumb": thumb}


def s_openverse(kind, query, n):
    k = "images" if kind == "image" else "audio"
    d = http_json(f"https://api.openverse.org/v1/{k}/?{q(q=query, page_size=n, category=None if kind != 'music' else 'music')}")
    return [r_("openverse", kind, i["title"] or "untitled", i["url"], f"CC {i['license'].upper()} {i.get('license_version', '')}".strip(), i.get("creator") or "", i["foreign_landing_url"],
               round(i["duration"] / 1000, 1) if i.get("duration") else None, i.get("thumbnail") or "") for i in d.get("results", []) if i.get("url")]


def s_soundza(kind, query, n):
    # keyless: only the 20 CC0 sample sounds are downloadable without a key
    d = http_json("https://api.soundza.com/v1/sounds/samples?" + q(q=query))
    return [r_("soundza", "music" if s["type"] == "music" else "sfx", s["title"], f"https://api.soundza.com/v1/sounds/{s['id']}/file", "CC0", "soundza", s["url"], s.get("duration"), "")
            for s in d.get("sounds", [])][:n]


def s_wikimedia(kind, query, n):
    ft = {"video": "video", "music": "audio", "sfx": "audio", "image": "bitmap"}[kind]
    d = http_json("https://commons.wikimedia.org/w/api.php?" + q(action="query", generator="search", gsrnamespace=6, gsrsearch=f"{query} filetype:{ft}", gsrlimit=n,
                                                              prop="imageinfo", iiprop="url|extmetadata", format="json"))
    out = []
    for pg in (d.get("query") or {}).get("pages", {}).values():
        ii = pg["imageinfo"][0]
        m = ii.get("extmetadata", {})
        out.append(r_("wikimedia", kind, pg["title"].removeprefix("File:"), ii["url"], (m.get("LicenseShortName") or {}).get("value", "see page"),
                      re.sub("<[^>]+>", "", (m.get("Artist") or {}).get("value", "")), ii["descriptionurl"]))
    return out


def s_archive(kind, query, n):
    mt = "movies" if kind == "video" else "audio"
    d = http_json("https://archive.org/advancedsearch.php?" + q(q=f"({query}) AND mediatype:{mt} AND licenseurl:*", rows=n, output="json") + "&fl[]=identifier&fl[]=title&fl[]=licenseurl&fl[]=creator")
    return [r_("internetarchive", kind, i.get("title", i["identifier"]), f"ia:{i['identifier']}", i.get("licenseurl", ""), str(i.get("creator", "")), f"https://archive.org/details/{i['identifier']}")
            for i in d["response"]["docs"]]


def s_imgflip(kind, query, n):
    ms = http_json("https://api.imgflip.com/get_memes")["data"]["memes"]
    ms = [m for m in ms if query.lower() in m["name"].lower()] or ms
    return [r_("imgflip", "meme", m["name"], m["url"], "Meme template (copyright unclear; fine for commentary/parody, not guaranteed)", "", f"https://imgflip.com/meme/{m['id']}") for m in ms[:n]]


def s_gimages(kind, query, n):
    """google-images-download (hardikvasa): headless Chrome via Selenium, URLs only (no_download); download_media fetches the chosen one. Local personal use."""
    code = ("import sys\nfrom google_images_download import google_images_download as g\n"
            "g.googleimagesdownload().download({'keywords': sys.argv[1], 'limit': int(sys.argv[2]), 'no_download': True, 'print_urls': True, 'silent_mode': False})\n")
    try:
        pr = subprocess.run([sys.executable, "-I", "-c", code, query, str(max(1, min(n, 20)))], capture_output=True, text=True, timeout=150)
    except subprocess.TimeoutExpired:
        raise ValueError("google images timed out")
    urls = [l.split("Image URL:", 1)[1].strip() for l in pr.stdout.splitlines() if "Image URL:" in l]
    if not urls:
        raise ValueError("google images returned nothing (Google blocks headless Chrome at times, or Chrome/chromedriver is missing): " + (pr.stdout + pr.stderr)[-160:].replace("\n", " "))
    return [r_("gimages", "image", f"{query} #{i + 1}", u, "Unknown (Google Images; personal local use only)", "", u) for i, u in enumerate(urls[:n]) if u.startswith("http")]


def s_memeapi(kind, query, n):  # query = subreddit name, e.g. memes, dankmemes, wholesomememes
    sub = re.sub(r"[^A-Za-z0-9_]", "", query) or "memes"
    d = http_json(f"https://meme-api.com/gimme/{sub}/{min(n, 20)}")
    return [r_("memeapi", "meme", m["title"], m["url"], "Reddit user content (copyright unclear)", m["author"], m["postLink"]) for m in d.get("memes", []) if not m.get("nsfw")]


def s_klipy(kind, query, n):
    # GIFs + memes + clips from one key; picks the best mp4 (else gif) per item
    key, out = need("KLIPY_API_KEY"), []
    for ep in ("memes", "clips", "gifs"):
        try:
            d = http_json(f"https://api.klipy.com/api/v1/{key}/{ep}/search?{q(q=query, per_page=n, customer_id='kdenlive-pro')}")
        except Exception:
            continue
        for g in ((d.get("data") or {}).get("data") or []):
            f = g.get("file") or {}
            url = next((f[t][fmt]["url"] for t in ("hd", "md", "sm") for fmt in ("mp4", "gif", "webp") if (f.get(t) or {}).get(fmt, {}).get("url")), None)
            if url:
                out.append(r_("klipy", "meme", g.get("title") or f"klipy {ep}", url, "KLIPY Terms (no commercial guarantee)", "", f"https://klipy.com/{ep}/{g.get('slug', '')}"))
    return out[:n * 2]


def s_youtube(kind, query, n):
    # Data API search if a valid key is set, else yt-dlp's own search. Download is yt-dlp (personal use only; mind YouTube's ToS)
    qq = query + (" audio" if kind == "music" else "")
    try:
        d = http_json("https://www.googleapis.com/youtube/v3/search?" + q(part="snippet", type="video", q=qq, maxResults=n, key=need("YOUTUBE_API_KEY")))
        return [r_("youtube", kind, i["snippet"]["title"], "yt:" + i["id"]["videoId"], "YouTube (personal use, not cleared)", i["snippet"]["channelTitle"],
                   "https://www.youtube.com/watch?v=" + i["id"]["videoId"], None, (i["snippet"]["thumbnails"].get("medium") or {}).get("url", "")) for i in d.get("items", [])]
    except Exception:
        pass
    from yt_dlp import YoutubeDL
    with YoutubeDL({"quiet": True, "extract_flat": True, "skip_download": True}) as y:
        es = y.extract_info(f"ytsearch{n}:{qq}", download=False).get("entries", [])
    return [r_("youtube", kind, e["title"], "yt:" + e["id"], "YouTube (personal use, not cleared)", e.get("channel") or "", "https://www.youtube.com/watch?v=" + e["id"], e.get("duration")) for e in es]


def s_nasa(kind, query, n):
    d = http_json("https://images-api.nasa.gov/search?" + q(q=query, media_type="video" if kind == "video" else "image", page_size=n))
    out = []
    for i in d["collection"]["items"]:
        m = i["data"][0]
        href = i["href"] if kind == "video" else next((l["href"] for l in i.get("links", []) if l.get("render") == "image"), "")
        if href:
            out.append(r_("nasa", kind, m["title"], ("nasa:" + href) if kind == "video" else href, "Public domain (NASA media guidelines; no endorsement implied)", m.get("secondary_creator") or m.get("center", "NASA"), f"https://images.nasa.gov/details/{urllib.parse.quote(m['nasa_id'])}"))
    return out


def s_ccmixter(kind, query, n):
    d = http_json("https://ccmixter.org/api/query?" + q(f="json", search=query, search_type="all", limit=n, sort="rank"))
    out = []
    for u in d:
        mp3 = next((f["download_url"] for f in u.get("files", []) if f.get("file_format_info", {}).get("default-ext") == "mp3"), None)
        if mp3:
            out.append(r_("ccmixter", "music", u["upload_name"], mp3, u.get("license_name", "CC") + " " + u.get("license_url", ""), u["user_name"], u.get("file_page_url", "")))
    return out


PROVIDERS = {"gimages": s_gimages, "openverse": s_openverse, "imgflip": s_imgflip, "memeapi": s_memeapi, "klipy": s_klipy, "youtube": s_youtube, "nasa": s_nasa, "ccmixter": s_ccmixter,
             "wikimedia": s_wikimedia, "soundza": s_soundza, "internetarchive": s_archive}
BY_KIND = {"video": ["youtube", "nasa", "wikimedia", "internetarchive"], "music": ["youtube", "ccmixter", "openverse", "internetarchive", "wikimedia"],
           "meme": ["imgflip", "klipy", "memeapi"], "sfx": ["soundza", "openverse", "wikimedia"], "image": ["nasa", "openverse", "wikimedia", "gimages"]}


@mcp.tool()
def search_media(query: str, kind: str = "video", providers: list[str] | None = None, limit: int = 6, commercial_ok: bool = False) -> dict:
    """Search free media. kind: video | music | sfx | image | meme (templates, GIFs/mp4 reaction clips; for memeapi the query is a subreddit). Providers (no key): openverse, wikimedia, internetarchive.
    Needs a key (saved in ~/.kdenlive-pro/keys.env): klipy (KLIPY_API_KEY, GIFs/memes/clips), youtube (YOUTUBE_API_KEY, optional: search also works without it; downloads use yt-dlp). Also keyless: nasa (public-domain video/images), ccmixter (CC music), soundza (20 CC0 sfx), imgflip + memeapi (memes).
    commercial_ok=True drops NonCommercial (NC) licenses. Returns results to pass to download_media; license/author are included - keep them for credits."""
    if kind not in BY_KIND:
        raise ValueError(f"kind must be one of {list(BY_KIND)}")
    results, skipped = [], {}
    for name in providers or BY_KIND[kind]:
        try:
            results += PROVIDERS[name](kind, query, limit)
        except KeyError as e:
            skipped[name] = str(e.args[0])
        except Exception as e:  # one dead provider must not fail the search
            skipped[name] = f"{type(e).__name__}: {str(e)[:120]}"
    if commercial_ok:
        results = [r for r in results if not re.search(r"\bNC\b|-nc[-/]", r["license"], re.I)]
    return {"results": results, "skipped": skipped}


def _public_https(url: str) -> None:
    u = urllib.parse.urlparse(url)
    if u.scheme != "https" or not u.hostname:
        raise ValueError("only https downloads")
    for fam, _, _, _, sa in socket.getaddrinfo(u.hostname, 443):
        ip = ipaddress.ip_address(sa[0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
            raise ValueError("refusing non-public address")


@mcp.tool()
def download_media(project: str, result: dict, add_to_bin: bool = True) -> dict:
    """Download a search_media result into the project's assets folder, record license/credit in credits.json, and ingest it."""
    p = load(project)
    url = result["url"]
    if url.startswith("ia:"):  # Internet Archive: pick the first suitable file
        files = http_json(f"https://archive.org/metadata/{urllib.parse.quote(url[3:])}").get("files", [])
        want = (".mp4", ".ogv", ".webm") if result["kind"] == "video" else (".mp3", ".ogg", ".flac", ".wav")
        f = next((f for f in files if f["name"].lower().endswith(want)), None)
        if not f:
            raise ValueError("no playable file in that Internet Archive item")
        url = f"https://archive.org/download/{url[3:]}/{urllib.parse.quote(f['name'])}"
    if url.startswith("nasa:"):  # collection.json lists the item's files
        fl = http_json(urllib.parse.quote(url[5:], safe=":/"))
        pick = lambda suf: next((x for x in fl if x.lower().endswith(suf)), None)
        url = pick("~medium.mp4") or pick("~mobile.mp4") or pick(".mp4")
        if not url:
            raise ValueError("no mp4 in that NASA item")
        url = urllib.parse.quote(url.replace("http://", "https://", 1), safe=":/")
    if url.startswith("yt:"):  # yt-dlp: mp4 for video, mp3 for music/sfx
        slug = re.sub(r"[^A-Za-z0-9]+", "-", result.get("title", "yt"))[:40].strip("-") or "yt"
        stem = pdir(project) / "assets" / f"youtube-{slug}-{url[3:]}"
        audio = result["kind"] in ("music", "sfx")
        cmd = [sys.executable, "-m", "yt_dlp", "--no-playlist", "--ffmpeg-location", str(Path(exe("ffmpeg")).parent), "-o", f"{stem}.%(ext)s",
               *(["-x", "--audio-format", "mp3"] if audio else ["-f", "bv*[height<=1080]+ba/b[height<=1080]", "--merge-output-format", "mp4"]),
               "--max-filesize", "500M", "https://www.youtube.com/watch?v=" + url[3:]]
        pr = subprocess.run(cmd, capture_output=True, text=True, timeout=600)
        dest = next(iter(stem.parent.glob(stem.name + ".*")), None)
        if pr.returncode or not dest:
            raise ValueError("yt-dlp failed: " + pr.stderr[-300:])
        size = dest.stat().st_size
        return _finish(p, project, dest, size, result, add_to_bin)
    _public_https(url)
    ext = Path(urllib.parse.urlparse(url).path).suffix.lower()
    if ext not in {".mp4", ".mov", ".webm", ".ogv", ".mp3", ".wav", ".ogg", ".flac", ".m4a", ".jpg", ".jpeg", ".png", ".webp", ".gif"}:
        ext = {"video": ".mp4", "music": ".mp3", "sfx": ".mp3", "image": ".jpg", "meme": ".mp4"}[result["kind"]]
    slug = re.sub(r"[^A-Za-z0-9]+", "-", result.get("title", "media"))[:40].strip("-") or "media"
    dest = pdir(project) / "assets" / f"{result['provider']}-{slug}-{hashlib.md5(url.encode()).hexdigest()[:6]}{ext}"
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    size = 0
    with urllib.request.urlopen(req, timeout=60) as r, open(dest, "wb") as fh:
        while chunk := r.read(1 << 20):
            size += len(chunk)
            if size > MAX_DOWNLOAD:
                fh.close()
                dest.unlink()
                raise ValueError("file over 500MB cap")
            fh.write(chunk)
    head = dest.read_bytes()[:12]
    real = ".wav" if head[:4] == b"RIFF" and head[8:12] == b"WAVE" else ".mp3" if head[:3] == b"ID3" or head[:2] in (b"\xff\xfb", b"\xff\xf3") else ".ogg" if head[:4] == b"OggS" else None
    if real and real != dest.suffix:
        dest = dest.rename(dest.with_suffix(real))
    return _finish(p, project, dest, size, result, add_to_bin)


def _finish(p, project, dest, size, result, add_to_bin):
    cf = pdir(project) / "credits.json"
    credits = json.loads(cf.read_text()) if cf.exists() else []
    credits.append({"file": dest.name, **{k: result.get(k) for k in ("title", "author", "license", "page", "provider")}})
    cf.write_text(json.dumps(credits, indent=1))
    out = {"file": str(dest), "bytes": size, "license": result.get("license")}
    if add_to_bin:
        aid = _ingest(p, str(dest), result.get("title"))
        save(p)
        out["asset"] = aid
    return out


# ---------------------------------------------------------------- editing power tools
def _members(p: dict, c0: dict) -> list:
    g = c0.get("group") or c0["id"]
    return [(t, c) for t in p["tracks"] for c in t["clips"] if (c.get("group") or c["id"]) == g]


def _shift_after(p: dict, at: int, delta: int, skip: set) -> None:
    for t in p["tracks"]:
        for c in t["clips"]:
            if c["start"] >= at and c["id"] not in skip:
                c["start"] += delta


@mcp.tool()
def undo(project: str, steps: int = 1) -> dict:
    """Undo the last N edits (the project keeps its last 40 versions)."""
    d = pdir(project) / "_history"
    done = 0
    for _ in range(steps):
        fs = sorted(d.glob("*.json")) if d.exists() else []
        if not fs:
            break
        cur = load(project)
        prev = json.loads(fs[-1].read_text())
        prev["rev"] = cur["rev"] + 1
        (pdir(project) / "project.json").write_text(json.dumps(prev, indent=1))
        fs[-1].unlink()
        done += 1
    return {"undone": done}


@mcp.tool()
def set_speed(project: str, clip: str, speed: float, ripple: bool = True) -> dict:
    """Change a clip's speed (linked audio follows). 0.5 = slow-mo, 2 = fast, negative = reverse (-1 = reverse at normal speed). Range 0.05-20.
    ripple=True shifts everything after it so there is no gap/overlap."""
    if speed == 0 or not 0.05 <= abs(speed) <= 20:
        raise ValueError("speed must be 0.05..20 (negative = reverse)")
    p = load(project)
    _, c0 = find_clip(p, clip)
    mem = [(t, c) for t, c in _members(p, c0) if c.get("asset")]
    src = c0["dur"] * abs(c0.get("speed") or 1)
    nd = max(1, round(src / abs(speed)))
    delta, end = nd - c0["dur"], c0["start"] + c0["dur"]
    ids = set()
    for _, c in mem:
        c["speed"], c["dur"] = speed, nd
        ids.add(c["id"])
    if ripple and delta:
        _shift_after(p, end, delta, ids)
    save(p)
    return {"speed": speed, "new_dur_s": secs(p, nd), "shifted_s": secs(p, delta)}


def _rect(W, H, x, y, w, h, o=1):
    return f"{round(x)} {round(y)} {round(w)} {round(h)} {o:g}"


def _affine(rect_kf: str, distort: int = 0, rotate_kf: str | None = None) -> dict:
    prm = {"transition.rect": rect_kf, "transition.distort": distort, "transition.halign": "center", "transition.valign": "middle"}
    if rotate_kf:
        prm["transition.fix_rotate_x"] = rotate_kf
    return {"service": "affine", "kid": "affine", "params": prm}


@mcp.tool()
def animate(project: str, clip: str, kind: str = "zoom_in", amount: float = 0.2, start_s: float = 0, dur_s: float | None = None) -> dict:
    """Keyframed camera move on a video clip. kind: zoom_in | zoom_out (Ken Burns), pan_left | pan_right | pan_up | pan_down,
    punch (quick snap-zoom at start_s then hold: the classic emphasis cut), shake (handheld jitter), drift (slow diagonal float).
    amount = strength (0.2 = 20%). start_s/dur_s are relative to the clip start (default whole clip)."""
    p = load(project)
    t, c = find_clip(p, clip)
    if t["kind"] != "video":
        raise ValueError("animate works on video/image clips")
    W, H, a = p["width"], p["height"], frames(p, start_s)
    b = c["dur"] if dur_s is None else min(c["dur"], a + frames(p, dur_s))
    z = 1 + amount
    base, big = _rect(W, H, 0, 0, W, H), _rect(W, H, -W * amount / 2, -H * amount / 2, W * z, H * z)
    if kind == "zoom_in":
        kf = f"{a}={base};{b}={big}"
    elif kind == "zoom_out":
        kf = f"{a}={big};{b}={base}"
    elif kind in ("pan_left", "pan_right", "pan_up", "pan_down", "drift"):
        s, e = {"pan_left": ((0, -H * amount / 2), (-W * amount, -H * amount / 2)), "pan_right": ((-W * amount, -H * amount / 2), (0, -H * amount / 2)),
                "pan_up": ((-W * amount / 2, 0), (-W * amount / 2, -H * amount)), "pan_down": ((-W * amount / 2, -H * amount), (-W * amount / 2, 0)),
                "drift": ((0, 0), (-W * amount, -H * amount))}[kind]
        kf = f"{a}={_rect(W, H, s[0], s[1], W * z, H * z)};{b}={_rect(W, H, e[0], e[1], W * z, H * z)}"
    elif kind == "punch":
        k = min(b, a + max(2, frames(p, 0.12)))
        kf = f"{a}={base};{k}={big};{b}={big}"
    elif kind == "shake":
        import random
        rnd, pts = random.Random(7), []
        for f in range(a, b + 1, 2):
            pts.append(f"{f}={_rect(W, H, -W * amount / 2 + rnd.uniform(-1, 1) * W * amount / 2, -H * amount / 2 + rnd.uniform(-1, 1) * H * amount / 2, W * z, H * z)}")
        kf = ";".join(pts)
    else:
        raise ValueError("kind: zoom_in zoom_out pan_left pan_right pan_up pan_down punch shake drift")
    c["filters"].append(_affine(kf))
    save(p)
    return {"clip": clip, "kind": kind}


@mcp.tool()
def transform(project: str, clip: str, x_pct: float = 0, y_pct: float = 0, w_pct: float = 100, h_pct: float = 100, opacity: float = 1.0) -> dict:
    """Position/scale a clip on the frame in percent of the frame (picture-in-picture, stickers, memes in a corner).
    Example PiP bottom-right: x_pct=62,y_pct=62,w_pct=35,h_pct=35. Put the clip on a higher track (V2+) so it overlays."""
    p = load(project)
    _, c = find_clip(p, clip)
    W, H = p["width"], p["height"]
    c["filters"].append(_affine(f"0={_rect(W, H, W * x_pct / 100, H * y_pct / 100, W * w_pct / 100, H * h_pct / 100, opacity)}"))
    save(p)
    return {"clip": clip}


@mcp.tool()
def transition(project: str, clip: str, kind: str = "dissolve", dur_s: float = 0.5) -> dict:
    """Transition INTO a clip from the previous clip on its track: kind = dissolve | slide_left | slide_right | slide_up | zoom.
    The clip is moved to another video track so it overlaps the previous one by dur_s (everything after shifts earlier by dur_s),
    video and linked audio cross-fade."""
    p = load(project)
    t, b = find_clip(p, clip)
    if t["kind"] != "video":
        raise ValueError("pick a video clip")
    prevs = [c for c in t["clips"] if c is not b and c["start"] + c["dur"] <= b["start"] + 1]
    if not prevs:
        raise ValueError("no previous clip on this track to transition from")
    a = max(prevs, key=lambda c: c["start"] + c["dur"])
    d = max(2, min(frames(p, dur_s), a["dur"], b["dur"] // 2))
    mem = _members(p, b)
    new_start, ids = b["start"] - d, {c["id"] for _, c in mem}
    _shift_after(p, b["start"], -d, ids)  # close the overlap for everything after (and group below)
    for tt, c in mem:
        c["start"] = new_start
    # move each member to a track free over its new span
    for tt, c in mem:
        tt["clips"].remove(c)
        n = 1
        while True:
            name = f"{tt['name'][0]}{n}"
            cand = next((x for x in p["tracks"] if x["name"] == name), None)
            if name != tt["name"] and (cand is None or all(not (c["start"] < o["start"] + o["dur"] and o["start"] < c["start"] + c["dur"]) for o in cand["clips"])):
                break
            n += 1
        ensure_track(p, name)["clips"].append(c)
        if tt["kind"] == "video":
            W, H = p["width"], p["height"]
            kf = {"slide_left": f"0={_rect(W, H, W, 0, W, H)};{d}={_rect(W, H, 0, 0, W, H)}", "slide_right": f"0={_rect(W, H, -W, 0, W, H)};{d}={_rect(W, H, 0, 0, W, H)}",
                  "slide_up": f"0={_rect(W, H, 0, H, W, H)};{d}={_rect(W, H, 0, 0, W, H)}",
                  "zoom": f"0={_rect(W, H, W / 2, H / 2, 0, 0, 0)};{d}={_rect(W, H, 0, 0, W, H)}"}.get(kind)
            c["filters"].append(_affine(kf) if kf else {"service": "brightness", "kid": "fade_from_black", "params": {"alpha": f"0=0;{d}=1"}})
        else:
            c["filters"].append({"service": "volume", "kid": "fadein", "params": {"gain": f"0=0;{d}=1"}})
    for tt, c in _members(p, a):  # fade the outgoing audio under the overlap
        if tt["kind"] == "audio":
            c["filters"].append({"service": "volume", "kid": "fadeout", "params": {"gain": f"{c['dur'] - d}=1;{c['dur']}=0"}})
    save(p)
    return {"overlap_s": secs(p, d), "clip_moved_to": [t2["name"] for t2 in p["tracks"] if any(c["id"] in ids for c in t2["clips"])]}


@mcp.tool()
def fill_frame(project: str, clip: str = "all") -> dict:
    """Center-crop clip(s) to fill the project frame (e.g. landscape footage in a vertical 9:16 project) instead of letterboxing.
    Use before animate/transform so zooms have no black bars."""
    p = load(project)
    n = 0
    for t in p["tracks"]:
        for c in t["clips"]:
            if t["kind"] == "video" and c.get("asset") and (clip == "all" or c["id"] == clip) and not any(f["service"] == "crop" for f in c["filters"]):
                c["filters"].insert(0, {"service": "crop", "kid": "crop", "params": {"center": 1, "use_profile": 1}})
                n += 1
    save(p)
    return {"cropped": n}


def _silences(path: str, start_s: float, end_s: float, db: float, min_s: float) -> list[tuple[float, float]]:
    r = run([exe("ffmpeg"), "-v", "info", "-ss", str(start_s), "-t", str(end_s - start_s), "-i", path, "-vn", "-af", f"silencedetect=noise={db}dB:d={min_s}", "-f", "null", "-"], 600)
    out, cur = [], None
    for ln in r.stderr.splitlines():
        if "silence_start:" in ln:
            cur = float(ln.split("silence_start:")[1].split()[0])
        elif "silence_end:" in ln and cur is not None:
            out.append((start_s + max(0, cur), start_s + float(ln.split("silence_end:")[1].split()[0])))
            cur = None
    if cur is not None:
        out.append((start_s + max(0, cur), end_s))
    return out


def _speech(path, start_s, end_s, db, min_s):
    """(start,end) source-time intervals that are NOT silent."""
    segs, t = [], start_s
    for a, b in _silences(path, start_s, end_s, db, min_s):
        if a > t:
            segs.append((t, a))
        t = max(t, b)
    if t < end_s:
        segs.append((t, end_s))
    return segs


@mcp.tool()
def remove_silence(project: str, clip: str, thresh_db: float = -35, min_silence_s: float = 0.35, pad_s: float = 0.08) -> dict:
    """Jump-cut a talking clip: cut out the silent gaps (and linked audio), then close the gaps (ripple). Works on speed-1 clips."""
    p = load(project)
    _, c0 = find_clip(p, clip)
    mem = [(t, c) for t, c in _members(p, c0) if c.get("asset")]
    if (c0.get("speed") or 1) != 1:
        raise ValueError("reset speed to 1 first")
    fps = p["fps"][0] / p["fps"][1]
    path = p["assets"][c0["asset"]]["path"]
    s0, e0 = c0["in"] / fps, (c0["in"] + c0["dur"]) / fps
    segs = [(max(s0, a - pad_s), min(e0, b + pad_s)) for a, b in _speech(path, s0, e0, thresh_db, min_silence_s) if b - a > 0.12]
    merged = []
    for a, b in segs:
        if merged and a - merged[-1][1] < 0.02:
            merged[-1] = (merged[-1][0], b)
        else:
            merged.append((a, b))
    if not merged:
        raise ValueError("everything is silent at that threshold; lower thresh_db")
    tot_old, cursor, new_ids = c0["dur"], c0["start"], 0
    for t, c in mem:
        t["clips"].remove(c)
    cursor = c0["start"]
    for a, b in merged:
        d = max(1, frames(p, b - a))
        grp = f"g{p['next']}"
        for t, c in mem:
            place(p, t, {**{k: v for k, v in c.items() if k not in ("id",)}, "in": round(a * fps), "dur": d, "start": cursor, "group": grp, "filters": [dict(f) for f in c["filters"]]})
            new_ids += 1
        cursor += d
    delta = cursor - (c0["start"] + tot_old)
    _shift_after(p, c0["start"] + tot_old, delta, {c["id"] for t in p["tracks"] for c in t["clips"] if c["start"] < cursor and c["start"] >= c0["start"]})
    save(p)
    return {"segments": len(merged), "removed_s": round(-delta / fps, 2), "new_length_s": round((cursor - c0["start"]) / fps, 2)}


def _beats(path: str, start_s: float = 0, dur_s: float | None = None) -> dict:
    import numpy as np
    sr, DELAY_S = 11025, -0.04  # analysis-window latency measured on a click track
    cmd = [exe("ffmpeg"), "-v", "error", "-ss", str(start_s)] + (["-t", str(dur_s)] if dur_s else []) + ["-i", str(Path(path).expanduser()), "-vn", "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"]
    raw = subprocess.run(cmd, capture_output=True, timeout=600).stdout
    x = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768
    if len(x) < sr * 3:
        raise ValueError("audio too short to find a beat")
    n, hop = 512, 128
    win = np.hanning(n)
    frames_ = np.lib.stride_tricks.sliding_window_view(x, n)[::hop] * win
    mag = np.abs(np.fft.rfft(frames_, axis=1))
    flux = np.maximum(0, np.diff(np.log1p(mag * 50), axis=0)).sum(axis=1)
    flux = flux - np.convolve(flux, np.ones(43) / 43, mode="same")
    flux = np.maximum(flux, 0)
    fr = sr / hop
    ac = np.correlate(flux, flux, "full")[len(flux) - 1:]
    lo, hi = int(fr * 60 / 180), int(fr * 60 / 70)
    lags = np.arange(lo, hi)
    score = ac[lo:hi] * (1 - 0.15 * np.abs(np.log2((60 * fr / lags) / 120)))  # mild preference around 120 BPM
    k = int(np.argmax(score)) + lo
    y0, y1, y2 = ac[k - 1], ac[k], ac[k + 1]
    lag = k + (0.5 * (y0 - y2) / (y0 - 2 * y1 + y2) if (y0 - 2 * y1 + y2) != 0 else 0)  # parabolic peak -> fractional lag
    bpm = 60 * fr / lag
    best, off = -1, 0.0
    for o in np.arange(0, lag, 0.5):  # phase of the beat grid that lands on the most onset energy
        idx = np.round(np.arange(o, len(flux), lag)).astype(int)
        v = flux[idx[idx < len(flux)]].sum()
        if v > best:
            best, off = v, o
    grid = np.arange(off, len(flux), lag)
    w = max(1, int(lag / 4))
    snapped = []
    for g in grid:  # snap each beat to the nearest real onset so swing/drift doesn't accumulate
        i = int(round(g))
        lo2, hi2 = max(0, i - w), min(len(flux), i + w + 1)
        snapped.append((lo2 + int(np.argmax(flux[lo2:hi2]))) if hi2 > lo2 and flux[lo2:hi2].max() > 0 else i)
    t = (np.array(snapped) + 0.5) * hop / sr - DELAY_S
    t = t[t >= 0]
    return {"bpm": round(float(bpm), 1), "beats_s": [round(float(start_s + b), 3) for b in t], "duration_s": round(len(x) / sr, 2)}


@mcp.tool()
def detect_beats(path: str, start_s: float = 0, dur_s: float | None = None) -> dict:
    """Find the tempo (BPM) and beat times (seconds) of a song/audio file. Use for cutting to the beat."""
    r = _beats(path, start_s, dur_s)
    return {**r, "beats_s": r["beats_s"][:200], "n_beats": len(r["beats_s"])}


@mcp.tool()
def beat_montage(project: str, footage: list[str], music: str, beats_per_cut: int = 2, dur_s: float = 30, music_start_s: float = 0,
                 fill: bool = True, effect_on_beat: str | None = None) -> dict:
    """Auto-build a beat-synced montage: cuts between the footage files (video or images, round-robin, progressing through each) on every
    Nth beat of `music`, music on A2. effect_on_beat: optional animate kind ('punch', 'zoom_in', 'shake') applied to each shot."""
    p = load(project)
    b = _beats(music, music_start_s, dur_s + 1)["beats_s"]
    cuts = [x - music_start_s for x in b[::max(1, beats_per_cut)]]
    cuts = [0.0] + [c for c in cuts if 0.3 < c < dur_s] + [dur_s]
    assets = [_ingest(p, f) for f in footage]
    pos = {a: 0.0 for a in assets}
    mu = _ingest(p, music)
    v1 = ensure_track(p, "V1")
    made = []
    for i in range(len(cuts) - 1):
        a = assets[i % len(assets)]
        A = p["assets"][a]
        d = cuts[i + 1] - cuts[i]
        if A["kind"] == "image":
            ins = 0.0
        else:
            ins = pos[a] if pos[a] + d <= A["dur"] else 0.0
            pos[a] = ins + d
        f0, f1 = frames(p, cuts[i]), frames(p, cuts[i + 1])   # snap both edges to whole frames so neighbours never overlap by a frame
        if f1 - f0 < 2:
            continue
        c = place(p, v1, {"asset": a, "in": frames(p, ins), "dur": f1 - f0, "start": f0, "filters": []})
        if fill:
            c["filters"].append({"service": "crop", "kid": "crop", "params": {"center": 1, "use_profile": 1}})
        made.append(c["id"])
    place(p, ensure_track(p, "A2"), {"asset": mu, "in": frames(p, music_start_s), "dur": frames(p, dur_s), "start": 0, "filters": [
        {"service": "volume", "kid": "fadeout", "params": {"gain": f"{frames(p, dur_s) - frames(p, 1.5)}=1;{frames(p, dur_s)}=0"}}]})
    save(p)
    if effect_on_beat:
        for cid in made:
            animate(project, cid, effect_on_beat, 0.12, 0, 0.5)
    return {"shots": len(made), "cuts_s": [round(c, 2) for c in cuts], "bpm": _beats(music, music_start_s, 20)["bpm"]}


@mcp.tool()
def duck_music(project: str, music_clip: str, voice_clip: str, db: float = -14, thresh_db: float = -35, pad_s: float = 0.2) -> dict:
    """Auto-duck: lower a music clip's volume by `db` whenever the voice clip is speaking (keyframed volume)."""
    p = load(project)
    _, m = find_clip(p, music_clip)
    _, v = find_clip(p, voice_clip)
    fps = p["fps"][0] / p["fps"][1]
    path = p["assets"][v["asset"]]["path"]
    s0, e0 = v["in"] / fps, (v["in"] + v["dur"]) / fps
    sp = [(a, b) for a, b in _speech(path, s0, e0, thresh_db, 0.4) if b - a > 0.2]
    low, pts, last = 10 ** (db / 20), [], -1
    for a, b in sp:
        ta, tb = v["start"] + (a - s0) * fps - m["start"], v["start"] + (b - s0) * fps - m["start"]
        ra, rb, pad = round(ta - pad_s * fps), round(tb + pad_s * fps), round(pad_s * fps)
        for f, g in ((ra, 1), (ra + pad, low), (rb, low), (rb + pad, 1)):
            f = max(f, last + 1)
            pts.append(f"{f}={g:.3f}")
            last = f
    if not pts:
        raise ValueError("no speech found in the voice clip")
    m["filters"].append({"service": "volume", "kid": "volume", "params": {"gain": ";".join(pts)}})
    save(p)
    return {"duck_regions": len(sp), "db": db}


EFFECTS = {"glitch": [("frei0r.glitch0r", {"0": "0.7", "2": "0.6"})], "rgb_split": [("frei0r.rgbsplit0r", {"0": "0.62", "1": "0.4"})], "shake_cam": [("frei0r.camerashake", {})],
           "vhs": [("frei0r.ntsc", {}), ("grain", {})], "old_film": [("oldfilm", {}), ("frei0r.vignette", {})], "vignette": [("frei0r.vignette", {})],
           "bw": [("greyscale", {})], "sepia": [("sepia", {})], "blur": [("boxblur", {})], "pixelate": [("frei0r.pixeliz0r", {})], "mirror": [("mirror", {})],
           "cartoon": [("frei0r.cartoon", {})], "glow": [("frei0r.glow", {})], "strobe": [("strobe", {})], "film_grain": [("frei0r.filmgrain", {})],
           "cinematic": [("frei0r.letterb0xed", {}), ("frei0r.vignette", {}), ("avfilter.eq", {"av.contrast": "1.12", "av.saturation": "0.92"})],
           "dream": [("frei0r.softglow", {}), ("avfilter.eq", {"av.brightness": "0.04", "av.saturation": "1.2"})],
           "pop": [("avfilter.eq", {"av.contrast": "1.15", "av.saturation": "1.35"})]}


@mcp.tool()
def effect(project: str, clip: str, preset: str) -> dict:
    """One-call look/FX presets on a clip: """ + ", ".join(EFFECTS) + ". (Anything else: add_filter.)"
    if preset not in EFFECTS:
        raise ValueError("presets: " + ", ".join(EFFECTS))
    p = load(project)
    _, c = find_clip(p, clip)
    for svc, prm in EFFECTS[preset]:
        c["filters"].append({"service": svc, "kid": svc, "params": dict(prm)})
    save(p)
    return {"clip": clip, "preset": preset}


@mcp.tool()
def chroma_key(project: str, clip: str, color: str = "0x00ff00", variance: float = 0.15) -> dict:
    """Green-screen: make `color` transparent on a clip (put the clip on a track above the background)."""
    p = load(project)
    _, c = find_clip(p, clip)
    # melt's `chroma` and avfilter.colorkey both stay opaque inside a project render; frei0r.bluescreen0r keys correctly (verified)
    hexc = "#" + color.replace("0x", "").replace("#", "").lower()[:6].zfill(6)
    c["filters"].append({"service": "frei0r.bluescreen0r", "kid": "frei0r.bluescreen0r", "params": {"0": hexc, "1": variance}})
    save(p)
    return {"clip": clip}


@mcp.tool()
def storyboard(path: str, frames_n: int = 12, cols: int = 4, width: int = 270) -> dict:
    """Contact sheet (JPG grid of evenly spaced frames) of any video: look at the whole edit in one image (then Read the file)."""
    path = str(Path(path).expanduser())
    dur = probe(path)["dur"]
    out = ROOT / "_frames" / f"sheet_{hashlib.md5((path + str(frames_n)).encode()).hexdigest()[:8]}.jpg"
    out.parent.mkdir(exist_ok=True)
    rows = -(-frames_n // cols)
    r = run([exe("ffmpeg"), "-y", "-v", "error", "-i", path, "-vf", f"fps={frames_n}/{max(dur, 0.1)},scale={width}:-2,tile={cols}x{rows}", "-frames:v", "1", "-q:v", "3", str(out)], 300)
    if r.returncode:
        raise RuntimeError(r.stderr[-300:])
    return {"file": str(out), "times_s": [round(dur * (i + 0.5) / frames_n, 2) for i in range(frames_n)]}


# ---------------------------------------------------------------- voice: transcribe, captions, text-to-speech
KIT = Path(os.environ.get("ANIM_KIT", Path.home() / "claude-animation-skills" / "kit"))
KIT_PY = KIT / ".venv" / "bin" / "python"


def _need_voice():
    if not KIT_PY.exists() or not list((KIT / "models").glob("sherpa-onnx-nemo-parakeet*")):
        raise RuntimeError(f"voice models missing: run `bash {KIT}/setup.sh --voice` (needs Python 3.10-3.13)")


@mcp.tool()
def transcribe(path: str, script: str | None = None, start_s: float = 0, dur_s: float | None = None) -> dict:
    """Speech to text with per-word timings (local Parakeet, no key). Works on any audio/video. Returns words=[{w,s,e}] in seconds
    (relative to start_s) plus the text. Pass `script` (the text you know was said) to get exact spelling with real timings."""
    _need_voice()
    src = str(Path(path).expanduser().resolve())
    wav = ROOT / "_asr" / f"{hashlib.md5((src + str(start_s) + str(dur_s)).encode()).hexdigest()[:10]}.wav"
    wav.parent.mkdir(exist_ok=True)
    r = run([exe("ffmpeg"), "-y", "-v", "error", "-ss", str(start_s)] + (["-t", str(dur_s)] if dur_s else []) + ["-i", src, "-vn", "-ac", "1", "-ar", "16000", str(wav)], 600)
    if r.returncode:
        raise RuntimeError(r.stderr[-300:])
    cmd = [str(KIT_PY), str(KIT / "words.py"), str(wav)]
    if script:
        sf_ = wav.with_suffix(".script.txt")
        sf_.write_text(script)
        cmd.append(str(sf_))
    env = {**os.environ, "PATH": f"{Path(exe('ffmpeg')).parent}:{os.environ.get('PATH', '')}"}
    pr = subprocess.run(cmd, capture_output=True, text=True, timeout=1800, env=env)
    jf = wav.with_suffix(".words.json")
    if pr.returncode or not jf.exists():
        raise RuntimeError("transcribe failed: " + (pr.stderr or pr.stdout)[-400:])
    words = json.loads(jf.read_text())
    return {"text": " ".join(w["w"] for w in words), "words": words}


@mcp.tool()
def add_captions(project: str, words: list[dict], style: str = "pop", words_per_line: int = 3, offset_s: float = 0, track: str = "V3",
                 size: int = 84, color: str = "#ffffff", outline_color: str = "#000000", highlight_color: str = "#ffe600", y_pct: float = 62) -> dict:
    """Burn-in captions from word timings (output of `transcribe`, or any list of {w,s,e} seconds). offset_s = where the speech starts on the timeline.
    style: pop = N words at a time (reels default) | word = one big word at a time in highlight_color (hype style) | line = whole sentences.
    Bold outlined text sized for 9:16; change y_pct to move it (0 top, 100 bottom)."""
    p = load(project)
    ws = [w for w in words if w.get("w")]
    if not ws:
        raise ValueError("no words")
    if track == "V3":   # default: put captions above every video track in use (transitions/overlays also use V2, V3, ...), never collide
        used = [int(t["name"][1:]) for t in p["tracks"] if t["kind"] == "video" and t["clips"]]
        track = f"V{max([3] + [u + 1 for u in used])}"
    groups: list[list[dict]] = []
    if style == "word":
        groups = [[w] for w in ws]
    elif style == "line":
        cur: list[dict] = []
        for w in ws:
            cur.append(w)
            if w["w"].endswith((".", "?", "!")) or len(cur) >= 8:
                groups.append(cur)
                cur = []
        if cur:
            groups.append(cur)
    elif style == "pop":
        groups = [ws[i:i + words_per_line] for i in range(0, len(ws), words_per_line)]
    else:
        raise ValueError("style: pop | word | line")
    n = 0
    geo = f"5%/{y_pct}%:90%x16%"
    fps = max(1, frames(p, 1.0))
    prev_end = 0   # snap to whole frames and never overlap the previous caption (independent rounding made clips overlap by 1 frame)
    for gi, g in enumerate(groups):
        s = offset_s + g[0]["s"]
        e = offset_s + (groups[gi + 1][0]["s"] if gi + 1 < len(groups) and groups[gi + 1][0]["s"] - g[-1]["e"] < 0.4 else g[-1]["e"])
        txt = " ".join(w["w"] for w in g)
        if style != "line":
            txt = txt.upper()
        f0 = max(round(s * fps), prev_end)
        f1 = round(e * fps)
        if f1 - f0 < 2:
            continue
        prev_end = f1
        s, e = f0 / fps, f1 / fps
        add_text(project, txt, s, e - s, track=track, size=size if style != "word" else int(size * 1.25), color=highlight_color if style == "word" else color,
                 geometry=geo, outline_px=max(4, size // 9), outline_color=outline_color, weight=900)
        n += 1
    return {"caption_clips": n, "style": style, "track": track}


VOICES = {"af_heart": "warm female (US) - best all-round", "af_bella": "bright female (US)", "af_nicole": "soft/ASMR female", "af_sarah": "calm female",
          "am_michael": "deep male (US) - explainers", "am_adam": "casual male (US)", "am_fenrir": "strong male", "bf_emma": "British female", "bm_george": "British male",
          "bm_lewis": "British male, warm"}


@mcp.tool()
def voiceover(project: str, text: str, voice: str = "af_heart", speed: float = 1.0, start_s: float | None = None, track: str = "A1",
              captions: bool = False, caption_style: str = "pop") -> dict:
    """Generate a studio-quality narration (local Kokoro TTS, free, no key) and place it on the timeline. voices: """ + ", ".join(VOICES) + """.
    start_s defaults to the end of the track. captions=True also transcribes it for exact word timings and burns in captions (needs voice models)."""
    p = load(project)
    if not KIT_PY.exists():
        raise RuntimeError(f"Kokoro voice not installed: run `bash {KIT}/setup.sh --voice` (macOS `say` is the only fallback and sounds robotic)")
    out = pdir(project) / "assets" / f"vo-{hashlib.md5((text + voice).encode()).hexdigest()[:8]}.wav"
    pr = subprocess.run([str(KIT_PY), str(Path(__file__).parent / "voice" / "tts.py"), str(out), voice, str(speed)], input=text, capture_output=True, text=True, timeout=900,
                        env={**os.environ, "ANIM_KIT": str(KIT)})
    if pr.returncode or not out.exists():
        raise RuntimeError("tts failed: " + pr.stderr[-500:])
    aid = _ingest(p, str(out), f"voiceover ({voice})")
    save(p)
    r = add_clip(project, aid, track=track, start_s=start_s)
    res = {"asset": aid, "clip": r["clips"][0], "start_s": r["start_s"], "dur_s": r["dur_s"], "file": str(out)}
    if captions:
        w = transcribe(str(out), script=text)["words"]
        res["captions"] = add_captions(project, w, caption_style, offset_s=r["start_s"])
        res["words"] = w
    return res


# ---------------------------------------------------------------- everyday timeline ops
@mcp.tool()
def move_clip(project: str, clip: str, start_s: float | None = None, track: str | None = None, unlink: bool = False) -> dict:
    """Move a clip (and its linked partner) to a new start time and/or another track of the same kind. Fails if it would overlap something.
    unlink=True moves ONLY this clip and cuts its link to its partner: that is how you make a J-cut or L-cut (audio starts before / ends after the picture)."""
    p = load(project)
    t0, c0 = find_clip(p, clip)
    mem = [(t0, c0)] if unlink else _members(p, c0)
    if unlink:
        c0["group"] = None
    delta = frames(p, start_s) - c0["start"] if start_s is not None else 0
    tgt0 = ensure_track(p, track) if track else t0
    if tgt0["kind"] != t0["kind"]:
        raise ValueError("can't move between video and audio tracks")
    for t, c in mem:
        t["clips"].remove(c)
    try:
        for t, c in mem:
            c["start"] += delta
            tgt = tgt0 if c is c0 else t
            if any(c["start"] < o["start"] + o["dur"] and o["start"] < c["start"] + c["dur"] for o in tgt["clips"]):
                raise ValueError(f"would overlap on {tgt['name']}")
            tgt["clips"].append(c)
    except ValueError:
        return_state = load(project)  # nothing saved yet: discard the in-memory change
        raise
    save(p)
    return {"clip": clip, "start_s": secs(p, c0["start"])}


@mcp.tool()
def trim_clip(project: str, clip: str, in_s: float | None = None, dur_s: float | None = None, ripple: bool = True) -> dict:
    """Change which part of the source a clip uses: new source in-point (in_s) and/or new length (dur_s). Linked audio follows. ripple closes/opens the gap after."""
    p = load(project)
    _, c0 = find_clip(p, clip)
    old_end = c0["start"] + c0["dur"]
    nd = max(1, frames(p, dur_s)) if dur_s is not None else c0["dur"]
    ids = set()
    for _, c in _members(p, c0):
        if in_s is not None:
            c["in"] = frames(p, in_s)
        c["dur"] = nd
        ids.add(c["id"])
    delta = (c0["start"] + nd) - old_end
    if ripple and delta:
        _shift_after(p, old_end, delta, ids)
    save(p)
    return {"clip": clip, "dur_s": secs(p, nd), "shifted_s": secs(p, delta)}


@mcp.tool()
def duplicate_clip(project: str, clip: str, start_s: float | None = None, track: str | None = None) -> dict:
    """Copy a clip (with its filters) to start_s (default: right after the original) on the same or another track."""
    p = load(project)
    t0, c0 = find_clip(p, clip)
    grp = f"g{p['next']}"
    ids = []
    st = frames(p, start_s) if start_s is not None else c0["start"] + c0["dur"]
    for t, c in _members(p, c0):
        tgt = ensure_track(p, track) if (track and c is c0) else t
        n = place(p, tgt, {**{k: v for k, v in c.items() if k != "id"}, "start": st, "group": grp, "filters": [dict(f) for f in c["filters"]]})
        ids.append(n["id"])
    save(p)
    return {"clips": ids}


@mcp.tool()
def set_volume(project: str, clip: str, gain: float = 1.0) -> dict:
    """Set an audio clip's volume (1 = unchanged, 0.5 = -6 dB, 0 = mute, up to ~4). On a video clip it sets its linked audio."""
    p = load(project)
    _, c0 = find_clip(p, clip)
    n = 0
    for t, c in _members(p, c0):
        if t["kind"] == "audio":
            c["filters"].append({"service": "volume", "kid": "volume", "params": {"gain": f"{gain:g}"}})
            n += 1
    if not n:
        raise ValueError("no audio on this clip")
    save(p)
    return {"audio_clips": n, "gain": gain}


POS = {"top_left": (4, 4), "top_right": (None, 4), "bottom_left": (4, None), "bottom_right": (None, None), "center": (None, None), "top": (None, 6), "bottom": (None, None)}


@mcp.tool()
def overlay(project: str, asset: str, start_s: float, dur_s: float, position: str = "bottom_right", scale_pct: float = 38, track: str = "",
            in_s: float = 0, opacity: float = 1.0) -> dict:
    """One call: place a video/image/meme/GIF asset as a picture-in-picture overlay. position: top_left|top_right|bottom_left|bottom_right|center|top|bottom.
    The overlay keeps its own aspect ratio, fitted inside the scale_pct square-ish box."""
    p = load(project)
    if not track:   # first video track above V1 that is free for this window, so several overlays can coexist
        track = _free_track(p, frames(p, start_s), max(1, frames(p, dur_s)), base=2)["name"]
        save(p)
    r = add_clip(project, asset, track=track, start_s=start_s, in_s=in_s, dur_s=dur_s, with_audio=False)
    w = h = scale_pct
    mx = 4
    x = {"top_left": mx, "bottom_left": mx, "center": (100 - w) / 2, "top": (100 - w) / 2, "bottom": (100 - w) / 2}.get(position, 100 - w - mx)
    y = {"top_left": 5, "top_right": 5, "top": 5, "center": (100 - h) / 2}.get(position, 100 - h - 8)
    transform(project, r["clips"][0], x, y, w, h, opacity)
    return {"clip": r["clips"][0], "position": position}


@mcp.tool()
def sfx_at(project: str, sfx: str, times_s: list[float], gain: float = 0.8, track: str = "A3", max_len_s: float = 2.0) -> dict:
    """Drop a sound effect (asset id or file path) at specific timeline times (hits on text pops, jokes, beats)."""
    p = load(project)
    if sfx not in p["assets"]:
        sfx = _ingest(p, sfx, None)
    a, t, n = p["assets"][sfx], ensure_track(p, track), 0
    for ts in times_s:
        try:
            place(p, t, {"asset": sfx, "in": 0, "dur": min(frames(p, a["dur"]), frames(p, max_len_s)), "start": frames(p, ts),
                         "filters": [{"service": "volume", "kid": "volume", "params": {"gain": gain}}]})
            n += 1
        except ValueError:
            pass
    save(p)
    return {"placed": n}


AUDIO_FX = {"voice_clean": [("avfilter.highpass", {"av.f": "90"}), ("avfilter.afftdn", {}), ("avfilter.acompressor", {"av.threshold": "0.1", "av.ratio": "3"})],
            "telephone": [("avfilter.highpass", {"av.f": "400"}), ("avfilter.lowpass", {"av.f": "3200"})],
            "bass_boost": [("avfilter.bass", {"av.g": "8"})], "echo": [("avfilter.aecho", {"av.in_gain": "0.8", "av.out_gain": "0.8", "av.delays": "250", "av.decays": "0.4"})],
            "deep_voice": [("rbpitch", {"pitchscale": "0.8"})], "chipmunk": [("rbpitch", {"pitchscale": "1.4"})],
            "denoise": [("avfilter.afftdn", {})],
            "eq_voice": [("avfilter.highpass", {"av.f": "80"}), ("avfilter.equalizer", {"av.f": "3000", "av.t": "q", "av.w": "1", "av.g": "3"})],
            "compress": [("avfilter.acompressor", {"av.threshold": "0.1", "av.ratio": "4", "av.makeup": "2"})],
            "normalize": [("avfilter.dynaudnorm", {})],
            "radio": [("avfilter.highpass", {"av.f": "300"}), ("avfilter.lowpass", {"av.f": "5000"}), ("avfilter.acompressor", {"av.threshold": "0.08", "av.ratio": "6"})]}


@mcp.tool()
def audio_fx(project: str, clip: str, preset: str) -> dict:
    """Audio presets on a clip: """ + ", ".join(AUDIO_FX) + "."
    if preset not in AUDIO_FX:
        raise ValueError("presets: " + ", ".join(AUDIO_FX))
    p = load(project)
    _, c0 = find_clip(p, clip)
    n = 0
    for t, c in _members(p, c0):
        if t["kind"] == "audio":
            for svc, prm in AUDIO_FX[preset]:
                c["filters"].append({"service": svc, "kid": svc, "params": dict(prm)})
            n += 1
    if not n:
        raise ValueError("no audio on this clip")
    save(p)
    return {"audio_clips": n, "preset": preset}


_TENX = Path(os.environ.get("TENX_HOME", Path.home() / ".10xeditor"))
UPSCALE_VENV = _TENX / "upscale-venv"
UPSCALE_MODEL = _TENX / "models" / "realesr-general-x4v3.pth"


@mcp.tool()
def upscale(project: str, asset: str, scale: float = 2, start_s: float = 0, dur_s: float | None = None) -> dict:
    """AI-upscale a section of a low-resolution video (for example 576x1024 phone footage going into a 1080x1920 reel) with a local model
    (Real-ESRGAN compact, BSD-3-Clause, no key, runs on this machine). Only the section you use: start_s / dur_s in the asset's own time,
    at most 30 s per call. scale 1.5-4. Adds the result as a new video asset (with the section's sound); put it on the timeline with add_clip
    at in_s=0. Needs the optional install (Apple Silicon Mac): `10x repair --upscale`."""
    import time as _t
    def f3(x):
        return f"{x:.3f}".rstrip("0").rstrip(".")
    if not 1.5 <= scale <= 4:
        raise ValueError("scale must be 1.5 to 4")
    if start_s < 0:
        raise ValueError("start_s must be >= 0")
    if dur_s is not None and dur_s <= 0:
        raise ValueError("dur_s must be > 0")
    p = load(project)
    a = p["assets"].get(asset) or (_ for _ in ()).throw(ValueError(f"unknown asset {asset}"))
    if a["kind"] != "video":
        raise ValueError(f"{asset} ({a['name']}) is not a video")
    if start_s >= a["dur"]:
        raise ValueError(f"start_s is past the end of {a['name']} ({round(a['dur'], 2)}s)")
    dur = min(a["dur"] - start_s, dur_s if dur_s is not None else a["dur"])
    if dur > 30.0001:
        raise ValueError(f"that is {round(dur, 1)}s; upscale at most 30 s per call (set start_s / dur_s to the part you use)")
    W, H = round(a["w"] * scale / 2) * 2, round(a["h"] * scale / 2) * 2
    if max(W, H) > 4096:
        raise ValueError(f"{a['w']}x{a['h']} x{scale:g} = {W}x{H}; keep the result at most 4096 px on its long side")
    py = UPSCALE_VENV / "bin" / "python"
    if not py.exists() or run([str(py), "-c", "import torch"], 120).returncode:
        raise RuntimeError("AI upscaling is not installed. run: 10x repair --upscale")
    if not UPSCALE_MODEL.is_file():
        raise RuntimeError(f"the upscale model is missing ({UPSCALE_MODEL.name}). run: 10x repair --upscale")
    out_dir = pdir(project) / "upscaled"
    out_dir.mkdir(parents=True, exist_ok=True)
    out = out_dir / f"{asset}-{f3(start_s)}s-{f3(dur)}s-x{f3(scale)}.mp4"
    t0 = _t.time()
    r = run([str(py), str(Path(__file__).with_name("upscale.py")), exe("ffmpeg"), a["path"], f3(start_s), f3(dur), str(out),
             f3(scale), str(UPSCALE_MODEL), str(a["w"]), str(a["h"]), "/".join(map(str, a.get("fps") or [30, 1]))], 3600)
    took = _t.time() - t0
    if r.returncode or not out.is_file():
        out.unlink(missing_ok=True)
        msg = (r.stderr.strip().splitlines() or ["unknown error"])[-1]
        raise RuntimeError(f"upscaling failed: {msg[:400]}")
    info = json.loads(r.stdout.strip().splitlines()[-1])
    aid = _ingest(p, str(out), f"{Path(a['name']).stem} ({f3(scale)}x, {f3(start_s)}-{f3(start_s + dur)}s)")
    save(p)
    return {"asset": aid, "size": f"{W}x{H}", "from": f"{a['w']}x{a['h']}", "section_s": [round(start_s, 3), round(start_s + dur, 3)],
            "device": info["device"], "frames": info["frames"], "seconds_per_second_of_video": round(took / max(dur, 1e-6), 1),
            "note": "The new asset starts at the section's start: add_clip it with in_s=0. The original asset is unchanged."}

STEMS_VENV = Path(os.environ.get("TENX_HOME", Path.home() / ".10xeditor")) / "stems-venv"
_STEMS = ("vocals", "instrumental", "drums", "bass", "other")


@mcp.tool()
def separate_audio(project: str, asset: str, stems: list[str] | None = None, model: str = "htdemucs") -> dict:
    """Split the sound of an audio or video asset into stems with a local model (Demucs, no key, runs on this machine) and add each stem as a new
    audio asset. stems: any of vocals, instrumental (the source minus the vocals, so the two always add back to the original), drums, bass, other; default ["vocals", "instrumental"].
    Use it to pull a vocal out of a song, drop background music under speech, or keep only the instrumental. Max 10 minutes of audio per call.
    Needs the optional stems install (Apple Silicon Mac, large download): run `10x repair --stems` once."""
    stems = list(dict.fromkeys(stems or ["vocals", "instrumental"]))
    bad = [x for x in stems if x not in _STEMS]
    if bad or not stems:
        raise ValueError(f"stems: any of {', '.join(_STEMS)}; got {bad or 'nothing'}")
    if not re.fullmatch(r"[a-z0-9_]{1,32}", model):
        raise ValueError("model must be a Demucs model name such as htdemucs")
    py = STEMS_VENV / "bin" / "python"
    if not py.exists() or run([str(py), "-c", "import demucs, torch"], 120).returncode:
        raise RuntimeError("stem separation is not installed. run: 10x repair --stems")
    p = load(project)
    a = p["assets"].get(asset) or (_ for _ in ()).throw(ValueError(f"unknown asset {asset}"))
    if a["kind"] == "image" or (a["kind"] == "video" and not a.get("has_audio")):
        raise ValueError(f"{asset} ({a['name']}) has no sound to separate")
    if a["dur"] > 600:
        raise ValueError(f"{a['name']} is {round(a['dur'] / 60, 1)} min; the limit is 10 min. Trim it first (export a section) and separate that.")
    out = pdir(project) / "stems" / f"{asset}-{model}"
    out.mkdir(parents=True, exist_ok=True)
    raw = out / "in.f32"
    try:
        r = run([exe("ffmpeg"), "-v", "error", "-y", "-i", a["path"], "-vn", "-ac", "2", "-ar", "44100", "-f", "f32le", str(raw)], 600)
        if r.returncode or not raw.exists():
            raise ValueError(f"could not decode the sound of {a['name']}: {r.stderr.strip()[-300:]}")
        t0 = _time.time()
        r = run([str(py), str(Path(__file__).with_name("stems.py")), str(raw), "2", "44100", str(out), model, ",".join(stems)], 3600)
        took = _time.time() - t0
        if r.returncode:
            msg = (r.stderr.strip().splitlines() or ["unknown error"])[-1]
            if "No such file" in msg or "ModuleNotFoundError" in msg:
                msg += ". run: 10x repair --stems"
            raise RuntimeError(f"stem separation failed: {msg[:400]}")
        info = json.loads(r.stdout.strip().splitlines()[-1])
        made = {}
        for name, f in info["stems"].items():
            wav = out / f"{name}.wav"
            r = run([exe("ffmpeg"), "-v", "error", "-y", "-f", "f32le", "-ar", "44100", "-ac", "2", "-i", f, "-c:a", "pcm_s24le", str(wav)], 600)
            if r.returncode:
                raise RuntimeError(f"could not write the {name} stem: {r.stderr.strip()[-300:]}")
            aid = _ingest(p, str(wav), f"{Path(a['name']).stem} ({name})")
            made[name] = {"asset": aid, "dur": p["assets"][aid]["dur"]}
        save(p)
    finally:  # raw PCM is large (about 21 MB a minute): never leave it behind, also on failure
        for f in out.glob("*.f32"):
            f.unlink(missing_ok=True)
    mins = max(a["dur"] / 60, 1e-6)
    return {"stems": made, "source_dur": a["dur"], "model": info["model"], "device": info["device"],
            "seconds_per_minute_of_audio": round(took / mins, 1), "note": "Add a stem with add_clip like any audio asset; the source is unchanged."}


@mcp.tool()
def apply_lut(project: str, clip: str, cube_path: str) -> dict:
    """Apply a .cube colour LUT (film looks) to a video clip."""
    f = Path(cube_path).expanduser()
    if not f.is_file() or f.suffix.lower() != ".cube":
        raise ValueError("need an existing .cube file")
    p = load(project)
    _, c = find_clip(p, clip)
    c["filters"].append({"service": "avfilter.lut3d", "kid": "avfilter.lut3d", "params": {"av.file": str(f.resolve())}})
    save(p)
    return {"clip": clip}


@mcp.tool()
def freeze_frame(project: str, clip: str, at_s: float, hold_s: float = 1.5) -> dict:
    """Freeze the picture at a timeline time for hold_s seconds (splits the clip there, inserts a still, ripples everything after)."""
    p = load(project)
    t, c0 = find_clip(p, clip)
    if t["kind"] != "video" or not c0.get("asset"):
        raise ValueError("pick a video clip")
    at = frames(p, at_s)
    if not c0["start"] < at < c0["start"] + c0["dur"]:
        raise ValueError("time is not inside the clip")
    fps = p["fps"][0] / p["fps"][1]
    src_t = (c0["in"] + (at - c0["start"]) * abs(c0.get("speed") or 1)) / fps
    png = pdir(project) / "assets" / f"freeze-{c0['id']}-{at}.png"
    run([exe("ffmpeg"), "-y", "-v", "error", "-ss", str(src_t), "-i", p["assets"][c0["asset"]]["path"], "-frames:v", "1", str(png)], 120)
    aid = _ingest(p, str(png), "freeze frame")
    save(p)
    split_clip(project, clip, at_s)
    p = load(project)
    tn = t["name"]
    t = next(x for x in p["tracks"] if x["name"] == tn)
    hold = frames(p, hold_s)
    _shift_after(p, at, hold, set())  # everything from the split point on (right half + later clips) moves right
    place(p, t, {"asset": aid, "in": 0, "dur": hold, "start": at, "filters": []})
    save(p)
    return {"frozen_at_s": at_s, "hold_s": hold_s}


@mcp.tool()
def caption_timeline(project: str, style: str = "pop", words_per_line: int = 3, track_filter: str = "A1") -> dict:
    """Transcribe the speech on an audio track (default A1 = clip audio) and burn in captions at the right timeline times. Needs the voice models."""
    p = load(project)
    fps = p["fps"][0] / p["fps"][1]
    allw = []
    for t in p["tracks"]:
        if t["name"] != track_filter:
            continue
        for c in sorted(t["clips"], key=lambda c: c["start"]):
            if not c.get("asset") or (c.get("speed") or 1) != 1:
                continue
            tr = transcribe(p["assets"][c["asset"]]["path"], start_s=c["in"] / fps, dur_s=c["dur"] / fps)
            off = c["start"] / fps
            allw += [{"w": w["w"], "s": w["s"] + off, "e": w["e"] + off} for w in tr["words"]]
    if not allw:
        raise ValueError(f"no speech found on {track_filter}")
    return {"words": len(allw), **add_captions(project, allw, style, words_per_line)}


@mcp.tool()
def reverse_engineer(path: str, lang: str = "en", vlm: bool = False) -> dict:
    """Deep shot-by-shot breakdown of a reference video with rea-video (live/AI/3D/code per shot, subtitles + styled text timing, stickers,
    voice vs music vs sound effects with BPM, editing rhythm, colour, remake plan). Slow (minutes). Returns the VIDEO.md folder and its summary card;
    then read VIDEO.md / video/timeline.md in that folder for details."""
    exe_ = shutil.which("rea-video") or str(Path.home() / ".local/bin/rea-video")
    if not Path(exe_).exists():
        raise RuntimeError("rea-video not installed: cd ~/rea-video && PYTHON_BIN=python3.12 bash scripts/install_skill.sh")
    src = Path(path).expanduser().resolve()
    out = ROOT / "_rea" / hashlib.md5(str(src).encode()).hexdigest()[:8]
    if not (out / "VIDEO.md").exists():
        pr = subprocess.run([exe_, "decompose", str(src), "-o", str(out), "--lang", lang] + (["--vlm"] if vlm else []), capture_output=True, text=True, timeout=3600)
        if not (out / "VIDEO.md").exists():
            raise RuntimeError("rea-video failed: " + (pr.stderr or pr.stdout)[-500:])
    card = (out / "VIDEO.md").read_text()
    return {"folder": str(out), "video_md": str(out / "VIDEO.md"), "timeline": str(out / "video" / "timeline.md"), "summary": card[:3500]}


# ---------------------------------------------------------------- EffectCraft (After-Effects-style motion graphics)
def _ec_bin() -> str:
    for c in (os.environ.get("EFFECTCRAFT_BIN"), str(Path(os.environ.get("TENX_HOME", Path.home() / ".10xeditor")) / "effectcraft" / "effectcraft-cli"),
              shutil.which("effectcraft-cli")):
        if c and Path(c).is_file():
            return c
    raise RuntimeError("EffectCraft not found. Run `10x repair` (installs it) or set EFFECTCRAFT_BIN to effectcraft-cli.")


_EC_LIB = r"""
var W=P.W,H=P.H,FPS=P.fps,DUR=P.dur;
function ecC(h){h=h.replace("#","");return [parseInt(h.substr(0,2),16)/255,parseInt(h.substr(2,2),16)/255,parseInt(h.substr(4,2),16)/255];}
function ecPx(pt){return [pt[0]/100*W, pt[1]/100*H];}
function ecFx(l,n){return l.property("ADBE Effect Parade").addProperty(n);}
function ecBlur(l,v){if(v>0){ecFx(l,"ADBE Gaussian Blur 2").property("ADBE Gaussian Blur 2-0001").setValue(v);}}
function ecGlow(l,thr,rad,inten){var g=ecFx(l,"ADBE Glo2");g.property("ADBE Glo2-0002").setValue(thr);g.property("ADBE Glo2-0003").setValue(rad);g.property("ADBE Glo2-0004").setValue(inten);}
function ecOp(l,keys){var o=l.property("Transform").property("Opacity");for(var i=0;i<keys.length;i++)o.setValueAtTime(keys[i][0],keys[i][1]);}
function ecShape(comp,name){var sh=comp.layers.addShape();sh.name=name;sh.property("Transform").property("Position").setValue([0,0]);return sh;}
function ecLine(comp,name,pts,col,wid,blur,glow,t0,t1,tailA,tailB){
  var sh=ecShape(comp,name);
  var g=sh.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
  var p=g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Group");
  var s=new Shape();s.vertices=pts;var z=[];for(var i=0;i<pts.length;i++)z.push([0,0]);s.inTangents=z;s.outTangents=z;s.closed=false;
  p.property("ADBE Vector Shape").setValue(s);
  var st=g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Stroke");
  st.property("ADBE Vector Stroke Color").setValue(col);st.property("ADBE Vector Stroke Width").setValue(wid);st.property("ADBE Vector Stroke Line Cap").setValue(2);st.property("ADBE Vector Stroke Line Join").setValue(2);
  var tr=g.property("ADBE Vectors Group").addProperty("ADBE Vector Filter - Trim");
  var e=tr.property("ADBE Vector Trim End");e.setValueAtTime(t0,0);e.setValueAtTime(t1,100);
  if(tailA!==undefined){var b=tr.property("ADBE Vector Trim Start");b.setValueAtTime(tailA,0);b.setValueAtTime(tailB,100);}
  sh.blendingMode=BlendingMode.ADD;ecBlur(sh,blur);if(glow)ecGlow(sh,glow[0],glow[1],glow[2]);return sh;
}
function ecDisc(comp,name,x,y,w,h,col,stroke){
  var sh=comp.layers.addShape();sh.name=name;sh.property("Transform").property("Position").setValue([x,y]);
  var g=sh.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
  var el=g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Ellipse");el.property("ADBE Vector Ellipse Size").setValue([w,h]);
  if(stroke){var st=g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Stroke");st.property("ADBE Vector Stroke Color").setValue(col);st.property("ADBE Vector Stroke Width").setValue(stroke);}
  else{var f=g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Fill");f.property("ADBE Vector Fill Color").setValue(col);}
  sh.blendingMode=BlendingMode.ADD;return sh;
}
function ecBloom(comp,name,x,y,t0,col,rad,life,peak){
  var sh=ecDisc(comp,name,x,y,rad,rad*0.6,col,0);
  ecOp(sh,[[t0,0],[t0+0.1,peak],[t0+life*0.45,peak*0.4],[t0+life,0]]);
  var sc=sh.property("Transform").property("Scale");sc.setValueAtTime(t0,[35,35]);sc.setValueAtTime(t0+0.22,[125,125]);sc.setValueAtTime(t0+life,[100,100]);
  ecBlur(sh,rad*0.33);return sh;
}
function ecFlare(comp,name,x,y,t0,life,bright,peak){
  var s=comp.layers.addSolid([0,0,0],name,W,H,1);s.blendingMode=BlendingMode.ADD;
  var f=ecFx(s,"ADBE Lens Flare");f.property("ADBE Lens Flare-0001").setValue([x,y]);f.property("ADBE Lens Flare-0002").setValue(bright);
  ecOp(s,[[t0,0],[t0+0.1,peak],[t0+life*0.5,peak*0.55],[t0+life,0]]);return s;
}
function ecStreak(comp,name,x,y,t0,life,len,col,peak){peak=(peak===undefined?100:peak);
  var sh=ecShape(comp,name);sh.property("Transform").property("Position").setValue([x,y]);
  var g=sh.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
  var p=g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Group");
  var s=new Shape();s.vertices=[[-len,0],[len,0]];s.inTangents=[[0,0],[0,0]];s.outTangents=[[0,0],[0,0]];s.closed=false;p.property("ADBE Vector Shape").setValue(s);
  var st=g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Stroke");st.property("ADBE Vector Stroke Color").setValue(col);st.property("ADBE Vector Stroke Width").setValue(5);st.property("ADBE Vector Stroke Line Cap").setValue(2);
  sh.blendingMode=BlendingMode.ADD;ecBlur(sh,6);
  ecOp(sh,[[t0,0],[t0+0.08,peak],[t0+life,0]]);
  var sc=sh.property("Transform").property("Scale");sc.setValueAtTime(t0,[20,100]);sc.setValueAtTime(t0+0.25,[100,100]);sc.setValueAtTime(t0+life,[135,100]);return sh;
}
function ecPlate(comp){ if(!P.plate)return; var pl=comp.layers.add(app.project.importFile(new ImportOptions(new File(P.plate))));pl.name="PLATE";
  var d=comp.layers.addSolid([0,0,0],"plate_dim",W,H,1);ecOp(d,[[0,0],[0.4,P.plate_dim*100],[DUR-0.5,P.plate_dim*100],[DUR,0]]);}
function ecSave(){app.project.save(new File(P.ecproj));}
"""

_EC_PRESETS = {
"light_signature": r"""
var comp=app.project.items.addComp("G",W,H,1,DUR,FPS);
var cen=ecPx(P.center),lp=ecPx(P.left),rp=ecPx(P.right),Y=cen[1],CX=cen[0],LX=lp[0],RX=rp[0],LY=lp[1],RY=rp[1];
var ICE=ecC(P.color),HOT=[Math.min(1,ICE[0]+0.5),Math.min(1,ICE[1]+0.3),1],K=P.thickness;
// eased progress curve (easeOutCubic) as dense keys so it works in any interpreter
function easeKeys(prop,t0,t1,v0,v1,n){ for(var i=0;i<=n;i++){ var u=i/n, e=1-Math.pow(1-u,3); prop.setValueAtTime(t0+(t1-t0)*u, v0+(v1-v0)*e);} }
function half(name,x0,x1,y0,y1,col,wid,blur,glow,t0,t1,tailA,tailB){
  var sh=ecShape(comp,name);
  var g=sh.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
  var p=g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Group");
  var s=new Shape(); s.vertices=[[x0,y0],[(x0+x1)/2,(y0+y1)/2-3],[x1,y1]]; s.inTangents=[[0,0],[0,0],[0,0]]; s.outTangents=[[0,0],[0,0],[0,0]]; s.closed=false;
  p.property("ADBE Vector Shape").setValue(s);
  var st=g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Stroke");
  st.property("ADBE Vector Stroke Color").setValue(col); st.property("ADBE Vector Stroke Width").setValue(wid); st.property("ADBE Vector Stroke Line Cap").setValue(2);
  var tr=g.property("ADBE Vectors Group").addProperty("ADBE Vector Filter - Trim");
  easeKeys(tr.property("ADBE Vector Trim End"),t0,t1,0,100,10);
  if(tailA!==undefined){ easeKeys(tr.property("ADBE Vector Trim Start"),tailA,tailB,0,100,10); }
  sh.blendingMode=BlendingMode.ADD; ecBlur(sh,blur); if(glow) ecGlow(sh,glow[0],glow[1],glow[2]); return sh;
}
// LED stutter ignition on a layer
function ledOn(l,t0,hold,fadeA,fadeB){ ecOp(l,[[t0-0.001,0],[t0,100],[t0+0.03,10],[t0+0.06,100],[t0+0.09,30],[t0+0.12,100],[t0+0.15,60],[t0+0.18,100],[fadeA,hold],[fadeB,0]]); }
var T0=DUR*0.10, T1=DUR*0.30, FA=DUR*0.68, FB=DUR*0.86;   // draw-on, afterglow start, end
var sides=[[LX,LY,-1],[RX,RY,1]];
for(var i=0;i<2;i++){
  var ex=sides[i][0], ey=sides[i][1], d=sides[i][2], nm=(i?"R":"L");
  var h1=half("halo"+nm,CX,ex,Y,ey,ICE,30*K,14*K,null,T0,T1,FA-0.2,FB); ledOn(h1,T0,45,FA,FB);
  var h2=half("mid"+nm,CX,ex,Y,ey,HOT,11*K,4*K,[55,16*K,1.0],T0,T1,FA-0.2,FB); ledOn(h2,T0,55,FA,FB);
  var h3=half("core"+nm,CX,ex,Y,ey,[1,1,1],4*K,0,[40,7*K,1.0],T0,T1,FA-0.2,FB); ledOn(h3,T0,65,FA,FB);
  // chromatic fringe, ±2px, low opacity
  var cr=half("fringeR"+nm,CX,ex,Y-2,ey-2,[1,0.15,0.35],3,1.5,null,T0,T1,FA-0.2,FB); ecOp(cr,[[T0,0],[T0+0.05,55],[FA,30],[FB,0]]);
  var cc=half("fringeC"+nm,CX,ex,Y+2,ey+2,[0.1,0.9,1],3,1.5,null,T0,T1,FA-0.2,FB); ecOp(cc,[[T0,0],[T0+0.05,55],[FA,30],[FB,0]]);
  // hairline rails offset above/below, arrive slightly later
  for(var r=-1;r<=1;r+=2){ var rl=half("rail"+nm+r,CX+d*18,ex-d*6,Y+r*26,ey+r*22,HOT,2,1.5,[50,8,1.0],T0+0.10,T1+0.12,FA-0.1,FB); ecOp(rl,[[T0+0.1,0],[T0+0.2,70],[FA,35],[FB,0]]); }
  // ignition at the headlight when the trace lands
  var bl=ecBloom(comp,"bloom"+nm,ex,ey,T1-0.06,ICE,135*K,1.4,62);
  var wh=ecBloom(comp,"white"+nm,ex,ey,T1-0.06,[1,1,1],44*K,1.0,80);
  ecStreak(comp,"streak"+nm,ex,ey,T1-0.06,1.1,W*0.2,HOT,70);
  if(P.flare){ecFlare(comp,"flare"+nm,ex,ey,T1-0.06,1.1,P.flare_bright*0.45,P.flare_peak*0.45);}
  // pulse ring
  var rg=ecDisc(comp,"ring"+nm,ex,ey,110,110,HOT,3); var sc=rg.property("Transform").property("Scale"); sc.setValueAtTime(T1-0.04,[8,8]); sc.setValueAtTime(T1+0.8,[135,135]);
  ecOp(rg,[[T1-0.04,0],[T1,70],[T1+0.8,0]]); ecBlur(rg,2); ecGlow(rg,45,14,1.0);
}
// badge spark at the centre where it starts
ecBloom(comp,"seed",CX,Y,T0-0.02,[1,1,1],50,0.7,85); ecBloom(comp,"seedhalo",CX,Y,T0-0.02,ICE,150,0.9,55);
ecSave();""",
"flare": r"""
var comp=app.project.items.addComp("G",W,H,1,DUR,FPS);
var col=ecC(P.color),c=ecPx([P.x,P.y]),k=P.size;
ecBloom(comp,"bloom",c[0],c[1],0,col,260*k,DUR,100);ecBloom(comp,"white",c[0],c[1],0,[1,1,1],90*k,DUR*0.8,100);
ecFlare(comp,"flare",c[0],c[1],0,DUR,P.bright,P.peak);ecStreak(comp,"streak",c[0],c[1],0,DUR,W*0.5*k,col);
ecSave();""",
"shockwave": r"""
var comp=app.project.items.addComp("G",W,H,1,DUR,FPS);
var col=ecC(P.color),c=ecPx([P.x,P.y]),k=P.size;
for(var i=0;i<3;i++){
  var r=ecDisc(comp,"ring"+i,c[0],c[1],300*k,300*k,col,10-i*2);var t0=i*0.07;
  var sc=r.property("Transform").property("Scale");sc.setValueAtTime(t0,[6,6]);sc.setValueAtTime(DUR,[300+i*60,300+i*60]);
  ecOp(r,[[t0,0],[t0+0.04,100],[DUR*0.7,35],[DUR,0]]);ecBlur(r,3+i*3);ecGlow(r,40,18,1.2);
}
ecBloom(comp,"flash",c[0],c[1],0,[1,1,1],200*k,DUR*0.5,100);ecBloom(comp,"flashc",c[0],c[1],0,col,380*k,DUR*0.7,70);
ecSave();""",
"sweep": r"""
var comp=app.project.items.addComp("G",W,H,1,DUR,FPS);
var col=ecC(P.color);
var sh=comp.layers.addShape();sh.name="band";
var g=sh.property("ADBE Root Vectors Group").addProperty("ADBE Vector Group");
var rc=g.property("ADBE Vectors Group").addProperty("ADBE Vector Shape - Rect");rc.property("ADBE Vector Rect Size").setValue([P.width*W/100,H*1.8]);
var f=g.property("ADBE Vectors Group").addProperty("ADBE Vector Graphic - Fill");f.property("ADBE Vector Fill Color").setValue(col);
var tf=sh.property("Transform");tf.property("Rotation").setValue(P.angle);
var pos=tf.property("Position");pos.setValueAtTime(0,[-W*0.4,H*0.5]);pos.setValueAtTime(DUR,[W*1.4,H*0.5]);
ecOp(sh,[[0,0],[DUR*0.2,P.peak],[DUR*0.8,P.peak],[DUR,0]]);sh.blendingMode=BlendingMode.ADD;ecBlur(sh,P.width*W/100*0.45);
ecSave();""",
"leak": r"""
var comp=app.project.items.addComp("G",W,H,1,DUR,FPS);
var cols=[ecC(P.color),ecC(P.color2),ecC(P.color)];
for(var i=0;i<3;i++){
  var x0=[-0.1,0.45,1.0][i]*W, y0=[0.2,0.75,0.5][i]*H;
  var d=ecDisc(comp,"leak"+i,x0,y0,W*0.9,H*0.5,cols[i],0);ecBlur(d,W*0.28);
  var pos=d.property("Transform").property("Position");pos.setValueAtTime(0,[x0,y0]);pos.setValueAtTime(DUR,[x0+(i%2?-1:1)*W*0.35,y0+(i==1?-1:1)*H*0.12]);
  ecOp(d,[[0,0],[DUR*0.3,P.peak*(0.6+0.2*i)],[DUR*0.7,P.peak*0.8],[DUR,0]]);
}
ecSave();""",
}


def _ec_render(project: str, body: str, params: dict, dur_s: float, comp: str = "G", name: str = "gfx", fmt: str = "prores") -> tuple[str, Path]:
    """Run a JSX body in EffectCraft, render comp `comp` with alpha (ProRes 4444), ingest into the Kdenlive project. Returns (asset id, file)."""
    p = load(project)
    W, H, fps = p["width"], p["height"], max(1, frames(p, 1.0))
    d = pdir(project) / "ec"
    d.mkdir(exist_ok=True)
    tag = f"{re.sub(r'[^A-Za-z0-9_-]', '', name)[:24]}_{uuid.uuid4().hex[:6]}"
    prm = {"W": W, "H": H, "fps": fps, "dur": dur_s, "ecproj": str(d / f"{tag}.ecproj"), **params}
    (d / f"{tag}.jsx").write_text("var P=" + json.dumps(prm) + ";\n" + _EC_LIB + body)
    ec = _ec_bin()
    r = run([ec, "script", str(d / f"{tag}.jsx")], 300)
    if r.returncode != 0 or "rror" in (r.stdout + r.stderr)[:400]:
        raise RuntimeError("EffectCraft script failed: " + (r.stderr or r.stdout)[-600:])
    out = d / f"{tag}.mov"
    r = run([ec, "render", str(d / f"{tag}.ecproj"), "--comp", comp, "--out", str(out), "--format", "prores", "--prores", "4444", "--channels", "rgba"], 900)
    if r.returncode != 0 or not out.exists():
        raise RuntimeError("EffectCraft render failed: " + (r.stderr or r.stdout)[-600:])
    aid = _ingest(p, str(out), tag)
    save(p)
    return aid, out


def _ec_place(project: str, aid: str, at_s: float, dur_s: float, base: int = 26) -> str:
    p = load(project)
    d, st = max(2, frames(p, dur_s)), max(0, frames(p, at_s))
    t = _free_track(p, st, d, base=base)
    c = place(p, t, {"asset": aid, "in": 0, "dur": d, "start": st, "filters": []})
    save(p)
    return c["id"]


def _ec_preset(project, kind, at_s, dur_s, params, dim=0.0, name=None):
    aid, f = _ec_render(project, _EC_PRESETS[kind], params, dur_s, name=name or kind)
    cid = _ec_place(project, aid, at_s, dur_s)
    if dim > 0:
        _dim(project, at_s, dur_s, dim)
    return {"clip": cid, "asset": aid, "file": str(f), "at_s": at_s, "dur_s": dur_s}


_EC_TRANS_JSX = r"""
// Pro transition on a single window clip (the rendered timeline around the cut). Intensity a(t) peaks exactly on the cut so the hard cut is hidden at full motion blur.
var comp=app.project.items.addComp("G",W,H,1,DUR,FPS);
var bk=comp.layers.addSolid([0,0,0],"bk",W,H,1);
var L=comp.layers.add(app.project.importFile(new ImportOptions(new File(P.win))));L.name="win";
var T=L.property("Transform"),pos=T.property("Position"),sc=T.property("Scale"),rot=T.property("Rotation");
var B=pos.value,M=DUR/2,N=Math.max(6,Math.round(DUR*FPS)),K=P.intensity,ST=P.style;
// styles that move the picture off its frame get a blurred, enlarged copy underneath, so the gaps show picture instead of black bars
if(ST.indexOf("whip")==0||",spin,shake,roll,twirl,swing,flip_3d,pull_back,stretch,".indexOf(","+ST+",")>=0){var fl=comp.layers.add(L.source);fl.name="fill";fl.moveAfter(L);fl.property("Transform").property("Scale").setValue([160,160]);
  ecFx(fl,"ADBE Gaussian Blur 2").property(1).setValue(90);}
function a(t){var u=t<M?t/M:(DUR-t)/M;return Math.pow(Math.max(0,Math.min(1,u)),2.2);}   // 0 -> 1 on the cut -> 0
function sg(t){return t<M?-1:1;}
function rnd(i,k){var x=Math.sin(i*12.9898+k*78.233)*43758.5453;return x-Math.floor(x);}
function key(prop,fn){for(var i=0;i<=N;i++){var t=DUR*i/N;prop.setValueAtTime(t,fn(t,i));}}
var dirs={"left":[1,0],"right":[-1,0],"up":[0,1],"down":[0,-1]};
if(ST.indexOf("whip")==0){
  var d=dirs[ST.split("_")[1]]||dirs.left,S=(d[0]?W:H)*0.42*K;
  key(pos,function(t){var o=-sg(t)*S*a(t);return [B[0]+d[0]*o,B[1]+d[1]*o];});
  key(sc,function(t){var v=100+26*K*a(t);return [v,v];});
  var mb=ecFx(L,"ADBE Motion Blur");mb.property(1).setValue(d[0]?0:90);key(mb.property(2),function(t){return 220*K*a(t);});
}else if(ST=="punch"){
  key(sc,function(t){var v=100+60*K*a(t);return [v,v];});
  var rb=ecFx(L,"ADBE Radial Blur");rb.property(2).setValue([W/2,H/2]);rb.property(3).setValue(2);key(rb.property(1),function(t){return 55*K*a(t);});
  var g=ecFx(L,"ADBE Glo2");g.property(2).setValue(55);g.property(3).setValue(30);key(g.property(4),function(t){return 0.2+1.6*K*a(t);});
}else if(ST=="spin"){
  key(rot,function(t){return sg(t)*-110*K*a(t);});
  key(sc,function(t){var v=100+75*K*a(t);return [v,v];});
  var rb2=ecFx(L,"ADBE Radial Blur");rb2.property(2).setValue([W/2,H/2]);rb2.property(3).setValue(1);key(rb2.property(1),function(t){return 40*K*a(t);});
}else if(ST=="glitch"){
  var td=ecFx(L,"ADBE Turbulent Displace");td.property(3).setValue(60);
  key(td.property(2),function(t,i){return (220*K*a(t))*(0.5+rnd(i,1));});key(td.property(4),function(t,i){return [rnd(i,2)*800,rnd(i,3)*800];});
  var hs=ecFx(L,"ADBE HUE SATURATION");key(hs.property(2),function(t,i){return a(t)>0.2?(rnd(i,4)-0.5)*220*K:0;});
  key(pos,function(t,i){var q=a(t)>0.2?1:0;return [B[0]+(rnd(i,5)-0.5)*90*K*q,B[1]+(rnd(i,6)-0.5)*40*K*q];});
  key(sc,function(t){var v=100+12*K*a(t);return [v,v];});
  var bc=ecFx(L,"ADBE Brightness & Contrast 2");key(bc.property(1),function(t,i){return a(t)>0.6&&rnd(i,7)>0.5?70*K:0;});
}else if(ST=="flash"){
  var bc2=ecFx(L,"ADBE Brightness & Contrast 2");key(bc2.property(1),function(t){return 150*K*a(t);});key(bc2.property(2),function(t){return -60*a(t);});
  var g2=ecFx(L,"ADBE Glo2");g2.property(2).setValue(40);g2.property(3).setValue(60);key(g2.property(4),function(t){return 3*K*a(t);});
  key(sc,function(t){var v=100+10*K*a(t);return [v,v];});
}else if(ST=="shake"){
  key(pos,function(t,i){var o=a(t)*70*K;return [B[0]+(rnd(i,8)-0.5)*2*o,B[1]+(rnd(i,9)-0.5)*2*o];});
  key(rot,function(t,i){return (rnd(i,10)-0.5)*14*K*a(t);});
  key(sc,function(t){var v=100+22*K*a(t);return [v,v];});
  var mb2=ecFx(L,"ADBE Motion Blur");mb2.property(1).setValue(35);key(mb2.property(2),function(t){return 120*K*a(t);});
}else if(ST=="blur_pull"){
  var gb=ecFx(L,"ADBE Gaussian Blur 2");key(gb.property(1),function(t){return 90*K*a(t);});
  key(sc,function(t){var v=100+14*K*a(t);return [v,v];});
  var bc3=ecFx(L,"ADBE Brightness & Contrast 2");key(bc3.property(1),function(t){return 35*K*a(t);});
}else if(ST=="pull_back"){
  var bg=comp.layers.add(L.source);bg.moveAfter(L);var bt=bg.property("Transform");bt.property("Scale").setValue([135,135]);
  var gbb=ecFx(bg,"ADBE Gaussian Blur 2");gbb.property(1).setValue(70);var dk=ecFx(bg,"ADBE Brightness & Contrast 2");dk.property(1).setValueAtTime(0,-35);dk.property(1).setValueAtTime(DUR,-35);
  key(bg.property("Transform").property("Opacity"),function(t){return 100*Math.min(1,a(t)*4);});
  key(sc,function(t){var v=100-38*K*a(t);return [v,v];});key(rot,function(t){return sg(t)*3*K*a(t);});
}else if(ST=="dip_black"||ST=="dip_white"){
  var dp=comp.layers.addSolid(ST=="dip_black"?[0,0,0]:[1,1,1],"dip",W,H,1);
  key(dp.property("Transform").property("Opacity"),function(t){return 100*Math.pow(a(t),0.45);});
}else if(ST=="twirl"){
  var tw=ecFx(L,"ADBE Twirl");tw.property(2).setValue(Math.max(W,H)*0.55);tw.property(3).setValue([W/2,H/2]);key(tw.property(1),function(t){return sg(t)*-420*K*a(t);});
  key(sc,function(t){var v=100+18*K*a(t);return [v,v];});
}else if(ST=="ripple"){
  var ww=ecFx(L,"ADBE Wave Warp");ww.property(3).setValue(Math.round(W/9));ww.property(4).setValue(0);ww.property(5).setValue(2);key(ww.property(2),function(t){return 70*K*a(t);});
  key(sc,function(t){var v=100+10*K*a(t);return [v,v];});
}else if(ST=="bulge"){
  var bu=ecFx(L,"ADBE Bulge");bu.property(1).setValue(W*0.42);bu.property(2).setValue(H*0.42);bu.property(3).setValue([W/2,H/2]);key(bu.property(4),function(t){return 3.2*K*a(t);});
  key(sc,function(t){var v=100+8*K*a(t);return [v,v];});
}else if(ST=="pixelate"){
  var mo=ecFx(L,"ADBE Mosaic");key(mo.property(1),function(t){var b=1+70*K*a(t);return Math.max(2,Math.round(W/b));});key(mo.property(2),function(t){var b=1+70*K*a(t);return Math.max(2,Math.round(H/b));});
}else if(ST=="roll"){
  key(rot,function(t){var u=t/DUR;var e=u<0.5?4*u*u*u:1-Math.pow(-2*u+2,3)/2;return 360*e;});
  key(sc,function(t){var v=100+80*K*a(t);return [v,v];});
  var rb3=ecFx(L,"ADBE Radial Blur");rb3.property(2).setValue([W/2,H/2]);rb3.property(3).setValue(1);key(rb3.property(1),function(t){return 30*K*a(t);});
}else if(ST=="tv_off"){
  key(sc,function(t){var q=a(t);return [100+25*K*q,Math.max(1.5,100-98.5*Math.pow(q,0.7))];});
  var bc4=ecFx(L,"ADBE Brightness & Contrast 2");key(bc4.property(1),function(t){return 90*K*a(t);});
}else if(ST=="flip_3d"){
  L.threeDLayer=true;var ry=T.property("ADBE Rotate Y");key(ry,function(t){return -sg(t)*89*Math.min(1,a(t));});
  key(sc,function(t){var v=100-12*a(t);return [v,v,v];});
}else if(ST=="stretch"){
  key(sc,function(t){return [100+110*K*a(t),100-20*K*a(t)];});
  var mb3=ecFx(L,"ADBE Motion Blur");mb3.property(1).setValue(0);key(mb3.property(2),function(t){return 160*K*a(t);});
}else if(ST=="strobe"){
  var bc5=ecFx(L,"ADBE Brightness & Contrast 2");key(bc5.property(1),function(t,i){return a(t)>0.12?(i%2==0?110*K:-60*K):0;});
  key(sc,function(t,i){var v=100+(a(t)>0.12&&i%2==0?6*K:0);return [v,v];});
}else if(ST=="stutter"){
  var pt=ecFx(L,"ADBE Posterize Time");key(pt.property(1),function(t){return Math.max(4,Math.round(FPS-(FPS-5)*Math.min(1,a(t)*1.6)));});
  key(pos,function(t,i){var q=a(t)>0.25?1:0;var s=Math.floor(i/3);return [B[0]+(rnd(s,12)-0.5)*40*K*q,B[1]+(rnd(s,13)-0.5)*24*K*q];});
  key(sc,function(t){var v=100+6*K*a(t);return [v,v];});
}else if(ST=="swing"){
  T.property("Anchor Point").setValue([0,H]);pos.setValue([0,H]);B=[0,H];
  key(rot,function(t){return sg(t)*-28*K*a(t);});
  var mb4=ecFx(L,"ADBE Motion Blur");mb4.property(1).setValue(90);key(mb4.property(2),function(t){return 90*K*a(t);});
}else{throw "unknown style "+ST;}
ecSave();
"""
# name: (what it does, when to use it). The skill and tools/render_previews.py read this table; the motion itself lives in _EC_TRANS_JSX.
_EC_TRANS = {
    "whip_left": ('slide left with heavy motion blur', 'fast montages, travel, moving from one place to the next'),
    "whip_right": ('slide right with heavy motion blur', 'the same as whip_left, alternating direction between cuts'),
    "whip_up": ('slide up with vertical motion blur', 'rising energy, a reveal from below, going up a level'),
    "whip_down": ('slide down with vertical motion blur', 'dropping into detail, landing on a result'),
    "punch": ('zoom in with radial blur and glow', 'beat drops, hype edits, the hit of a song'),
    "spin": ('rotation with a spin blur', 'playful or chaotic changes, party and sport edits'),
    "glitch": ('displacement, hue flicker and jitter', 'tech and gaming, an error or a twist'),
    "flash": ('a white-hot burn of the picture', 'camera-flash moments, before/after, high energy'),
    "shake": ('a camera hit with blur', 'impacts, a punchline, bass hits'),
    "blur_pull": ('defocus and refocus', 'calm changes of scene, memories, a softer edit'),
    "pull_back": ('the picture shrinks into a blurred copy of itself and grows back', 'stepping back to show the bigger picture, chapter changes'),
    "dip_black": ('fades to black on the cut and back', 'time passing, endings, serious or emotional beats'),
    "dip_white": ('fades to flat white on the cut and back', 'dreams, flashbacks, weddings, bright and airy edits'),
    "twirl": ('the picture swirls like water down a drain', 'a trip, a dream, a surreal or comic change'),
    "ripple": ('horizontal waves run through the picture', 'memories, under water, music with a wobble'),
    "bulge": ('the centre of the picture swells like a lens', 'cartoonish emphasis, a zoom on an idea'),
    "pixelate": ('blocks grow until the picture is a mosaic, then resolve', 'retro, games, a hidden reveal'),
    "roll": ('one full turn with a spin blur', 'a complete change of topic, skate and action edits'),
    "tv_off": ('the picture squashes to a bright line like an old TV turning off', 'retro, comedy, switching channels or ending a segment'),
    "flip_3d": ('the picture turns edge-on in 3D and turns back', 'before/after, the other side of a story, product turns'),
    "stretch": ('a horizontal squash and stretch with motion blur', 'cartoony energy, fast comedic changes'),
    "strobe": ('alternate frames flash bright and dark around the cut', 'club and music edits, intense beats'),
    "stutter": ('the frame rate drops and the picture jumps', 'hip-hop and skate edits, a broken-video feel'),
    "swing": ('the picture swings away from its bottom-left corner like a door', 'opening a new section, a playful handover'),
}
_EC_TRANS_STYLES = list(_EC_TRANS)


def _ec_transitions(project: str, items: list[dict]) -> list[dict]:
    """items: [{at_s, style, dur_s, intensity}]. Renders the timeline once, cuts a window around each cut, runs EffectCraft on it, places the result over the cut."""
    p = load(project)
    for it in items:
        if it.get("style", "whip_left") not in _EC_TRANS_STYLES:
            raise ValueError(f"style must be one of {_EC_TRANS_STYLES}")
    base = render(project)["file"]
    total = probe(base)["dur"]
    d = pdir(project) / "ec"
    d.mkdir(exist_ok=True)
    out = []
    for i, it in enumerate(items):
        du = max(0.2, min(float(it.get("dur_s", 0.4)), 1.5))
        at = float(it["at_s"])
        st = min(max(0.0, at - du / 2), max(0.0, total - du))
        win = d / f"win_{uuid.uuid4().hex[:6]}.mp4"
        r = run([exe("ffmpeg"), "-y", "-v", "error", "-ss", f"{st:.3f}", "-t", f"{du:.3f}", "-i", base, "-an", "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", str(win)], 120)
        if r.returncode != 0 or not win.exists():
            raise RuntimeError("window cut failed: " + r.stderr[-300:])
        aid, f = _ec_render(project, _EC_TRANS_JSX, {"win": str(win), "style": it.get("style", "whip_left"), "intensity": float(it.get("intensity", 1.0))}, du, name="tr_" + it.get("style", "whip_left"))
        cid = _ec_place(project, aid, st, du)
        out.append({"clip": cid, "style": it.get("style", "whip_left"), "at_s": round(st + du / 2, 3), "dur_s": du})
    return out


@mcp.tool()
def ec_transition(project: str, at_s: float, style: str = "whip_left", dur_s: float = 0.4, intensity: float = 1.0) -> dict:
    """Pro transition ON A CUT at at_s (the cut time on the timeline). The picture around the cut is run through After-Effects-style
    motion: style = whip_left|whip_right|whip_up|whip_down (slide + heavy motion blur) | punch (zoom + radial blur + glow) | spin | glitch (displace + hue flicker + shake)
    | flash (white-hot burn) | shake (camera hit) | blur_pull (defocus) | pull_back | dip_black | dip_white | twirl | ripple | bulge | pixelate | roll | tv_off
    | flip_3d | stretch | strobe | stutter | swing. Each has a preview at docs/previews/transition_<style>.png and a use-when note in the skill.
    The effect peaks exactly on the cut so the cut is hidden at full blur.
    Everything is real footage (no frozen frames). Hard cuts first, then transitions on story turns only, a different style each time. intensity 0.5-1.5."""
    return _ec_transitions(project, [{"at_s": at_s, "style": style, "dur_s": dur_s, "intensity": intensity}])[0]


@mcp.tool()
def ec_transitions(project: str, cuts: list[dict]) -> list[dict]:
    """Many transitions in one pass (renders the timeline once). cuts = [{at_s, style, dur_s?, intensity?}, ...]. See ec_transition for the styles."""
    return _ec_transitions(project, cuts)



_EC_REGION_JSX = r"""
// Effect on PART of the picture: bottom = the window untouched or "outside-treated", top = a duplicate with a feathered mask. Mask can travel from `from` to `to`.
var comp=app.project.items.addComp("G",W,H,1,DUR,FPS);
var it=app.project.importFile(new ImportOptions(new File(P.win)));
var base=comp.layers.add(it);base.name="outside";
var top=comp.layers.add(it);top.name="inside";
var FX=P.effect,AM=P.amount,INV=P.invert;
function mk(cx,cy,w,h,kind){var k=0.5523,sh=new Shape();
  if(kind=="rect"){sh.vertices=[[cx-w/2,cy-h/2],[cx+w/2,cy-h/2],[cx+w/2,cy+h/2],[cx-w/2,cy+h/2]];sh.inTangents=[[0,0],[0,0],[0,0],[0,0]];sh.outTangents=[[0,0],[0,0],[0,0],[0,0]];}
  else{sh.vertices=[[cx,cy-h/2],[cx+w/2,cy],[cx,cy+h/2],[cx-w/2,cy]];
    sh.inTangents=[[-w/2*k,0],[0,-h/2*k],[w/2*k,0],[0,h/2*k]];sh.outTangents=[[w/2*k,0],[0,h/2*k],[-w/2*k,0],[0,-h/2*k]];}
  sh.closed=true;return sh;}
var c0=ecPx(P.from),c1=ecPx(P.to||P.from),w=P.w/100*W,h=P.h/100*H;
var ZS=(FX=="zoom")?(100+AM)/100:1;   // zoom: the inside layer is scaled about the mask centre, so its mask is drawn 1/ZS the size
var N=P.to?Math.max(4,Math.round(DUR*FPS)):0;
function ctr(u){var e=u*u*(3-2*u);return [c0[0]+(c1[0]-c0[0])*e,c0[1]+(c1[1]-c0[1])*e];}
// the same feathered mask on any layer; inv=true covers everything outside it
function addMask(L,inv,s){var m=L.property("ADBE Mask Parade").addProperty("ADBE Mask Atom");var path=m.property("ADBE Mask Shape");
  if(N){for(var i=0;i<=N;i++){var c=ctr(i/N);path.setValueAtTime(DUR*i/N,mk(c[0],c[1],w/s,h/s,P.shape));}}
  else path.setValue(mk(c0[0],c0[1],w/s,h/s,P.shape));
  m.property("ADBE Mask Feather").setValue([P.feather/s,P.feather/s]);if(inv)m.inverted=true;return m;}
// static values go in as two keyframes: some effects ignore a plain setValue (Brightness & Contrast and Mosaic did on the Mac runner)
function hold(pr,v){pr.setValueAtTime(0,v);pr.setValueAtTime(DUR,v);}
addMask(top,INV,ZS);
if(FX=="color_pop"){var q=ecFx(base,"ADBE HUE SATURATION");q.property(3).setValue(-100);}
else if(FX=="blur_bg"){ecFx(base,"ADBE Gaussian Blur 2").property(1).setValue(AM);}
else if(FX=="spotlight"){var dim=comp.layers.addSolid([0,0,0],"dim",W,H,1);addMask(dim,!INV,1);ecOp(dim,[[0,AM],[DUR,AM]]);}
else if(FX=="exposure"){var lift=comp.layers.addSolid([1,1,1],"lift",W,H,1);addMask(lift,INV,1);lift.blendingMode=BlendingMode.ADD;ecOp(lift,[[0,AM*0.6],[DUR,AM*0.6]]);}
else if(FX=="glow"){var g=ecFx(top,"ADBE Glo2");g.property(2).setValue(45);g.property(3).setValue(AM*0.6);g.property(4).setValue(AM/25);}
else if(FX=="tint"){var tn=ecFx(top,"ADBE Tint");tn.property(1).setValue(ecC(P.color));tn.property(3).setValue(AM);}
else if(FX=="glitch"){var td=ecFx(top,"ADBE Turbulent Displace");td.property(2).setValue(AM);td.property(3).setValue(50);}
else if(FX=="pixelate"){var mo=ecFx(top,"ADBE Mosaic");hold(mo.property(1),Math.max(2,Math.round(W/AM)));hold(mo.property(2),Math.max(2,Math.round(H/AM)));}
else if(FX=="zoom"){var tr=top.property("Transform"),an=tr.property("Anchor Point"),po=tr.property("Position");
  if(N){for(var j=0;j<=N;j++){var cz=ctr(j/N);an.setValueAtTime(DUR*j/N,cz);po.setValueAtTime(DUR*j/N,cz);}}else{hold(an,c0);hold(po,c0);}
  hold(tr.property("Scale"),[ZS*100,ZS*100]);}
else throw "unknown effect "+FX;
ecSave();
"""
_EC_REGION_FX = ["color_pop", "spotlight", "blur_bg", "glow", "tint", "exposure", "glitch", "pixelate", "zoom"]


@mcp.tool()
def ec_region_fx(project: str, at_s: float, dur_s: float, effect: str, x_pct: float = 50, y_pct: float = 50, w_pct: float = 50, h_pct: float = 40,
                 to_x_pct: float | None = None, to_y_pct: float | None = None, shape: str = "ellipse", feather_px: float = 90, amount: float = 60,
                 color: str = "#ff7a2f", invert: bool = False) -> dict:
    """Apply an effect to PART of the picture (a feathered mask), the way editors isolate a subject. effect = color_pop (everything outside stays B&W)
    | spotlight (outside dims by `amount`) | blur_bg (outside blurs) | glow | tint | exposure | glitch | pixelate | zoom (magnifier). shape = ellipse|rect;
    centre x/y_pct, size w/h_pct; give to_x_pct/to_y_pct to make the mask TRAVEL across the window (follow a subject). invert=True flips inside/outside.
    Read the coordinates off a gridded frame first (extract_frame), then check with a contact sheet."""
    if effect not in _EC_REGION_FX:
        raise ValueError(f"effect must be one of {_EC_REGION_FX}")
    p = load(project)
    base = render(project)["file"]
    total = probe(base)["dur"]
    du = max(0.3, dur_s)
    st = min(max(0.0, at_s), max(0.0, total - du))
    d = pdir(project) / "ec"
    d.mkdir(exist_ok=True)
    win = d / f"rg_{uuid.uuid4().hex[:6]}.mp4"
    r = run([exe("ffmpeg"), "-y", "-v", "error", "-ss", f"{st:.3f}", "-t", f"{du:.3f}", "-i", base, "-an", "-c:v", "libx264", "-crf", "10", "-pix_fmt", "yuv420p", str(win)], 120)
    if r.returncode != 0 or not win.exists():
        raise RuntimeError("window cut failed: " + r.stderr[-300:])
    prm = {"win": str(win), "effect": effect, "amount": amount, "invert": invert, "shape": shape, "feather": feather_px, "color": color,
           "from": [x_pct, y_pct], "w": w_pct, "h": h_pct}
    if to_x_pct is not None and to_y_pct is not None:
        prm["to"] = [to_x_pct, to_y_pct]
    aid, f = _ec_render(project, _EC_REGION_JSX, prm, du, name="rg_" + effect)
    cid = _ec_place(project, aid, st, du)
    return {"clip": cid, "effect": effect, "at_s": round(st, 3), "dur_s": du, "file": str(f)}



def _srt_time(t: str) -> float:
    h, m, rest = t.strip().split(":")
    sec, ms = re.split(r"[,.]", rest)
    return int(h) * 3600 + int(m) * 60 + int(sec) + int(ms.ljust(3, "0")[:3]) / 1000


@mcp.tool()
def import_subtitles(project: str, srt_path: str, offset_s: float = 0, size: int = 64, color: str = "#ffffff", outline_color: str = "#000000",
                     y_pct: float = 74, titler: bool = False, track: str = "") -> dict:
    """Burn in an existing .srt subtitle file (any language, multi-line cues). offset_s shifts every cue. Cues are placed on one track above all video tracks
    (or `track`), snapped to whole frames so none overlap. titler=True makes real editable Kdenlive Titler clips. Use export_srt to make an .srt from speech."""
    p = load(project)
    raw = Path(srt_path).expanduser().read_text(encoding="utf-8-sig", errors="replace").replace("\r\n", "\n")
    cues = []
    for blk in re.split(r"\n\s*\n", raw.strip()):
        ls = [l for l in blk.split("\n") if l.strip() != ""]
        k = next((i for i, l in enumerate(ls) if "-->" in l), None)
        if k is None:
            continue
        a, b = (x.strip().split(" ")[0] for x in ls[k].split("-->"))
        txt = "\n".join(re.sub(r"<[^>]+>|\{[^}]*\}", "", l) for l in ls[k + 1:]).strip()
        if txt:
            cues.append((_srt_time(a) + offset_s, _srt_time(b) + offset_s, txt))
    if not cues:
        raise ValueError("no cues found in that .srt")
    if not track:
        used = [int(t["name"][1:]) for t in p["tracks"] if t["kind"] == "video" and t["clips"]]
        track = f"V{max([3] + [u + 1 for u in used])}"
    fps = max(1, frames(p, 1.0))
    prev, n = 0, 0
    for a, b, txt in sorted(cues):
        f0, f1 = max(round(a * fps), prev), round(b * fps)
        if f0 < 0 or f1 - f0 < 2:
            continue
        prev = f1
        add_text(project, txt, f0 / fps, (f1 - f0) / fps, track=track, size=size, color=color, geometry=f"5%/{y_pct}%:90%x20%", outline_px=max(3, size // 12),
                 outline_color=outline_color, weight=800, titler=titler)
        n += 1
    return {"cues": n, "track": track}


@mcp.tool()
def export_srt(path: str, output: str = "", max_words: int = 7) -> dict:
    """Transcribe speech in any audio/video file (local Parakeet) and write a .srt next to it (or to `output`). Lines break on sentence ends or after max_words."""
    ws = transcribe(path)["words"]
    if not ws:
        raise ValueError("no speech found")
    lines, cur = [], []
    for w in ws:
        cur.append(w)
        if w["w"].endswith((".", "?", "!")) or len(cur) >= max_words:
            lines.append(cur)
            cur = []
    if cur:
        lines.append(cur)
    ts = lambda t: f"{int(t // 3600):02d}:{int(t % 3600 // 60):02d}:{int(t % 60):02d},{int(round((t % 1) * 1000)) % 1000:02d}0"[:12]
    body = "\n".join(f"{i + 1}\n{ts(l[0]['s'])} --> {ts(l[-1]['e'])}\n{' '.join(x['w'] for x in l)}\n" for i, l in enumerate(lines))
    out = Path(output).expanduser() if output else Path(path).with_suffix(".srt")
    out.write_text(body, encoding="utf-8")
    return {"file": str(out), "cues": len(lines)}


_EXPORT_PRESETS = {
    "youtube_1080": ("mp4", ["-vf", "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2:black", "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]),
    "youtube_4k": ("mp4", ["-vf", "scale=3840:2160:flags=lanczos:force_original_aspect_ratio=decrease,pad=3840:2160:(ow-iw)/2:(oh-ih)/2:black", "-c:v", "libx264", "-crf", "17", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "256k", "-movflags", "+faststart"]),
    "reels_9x16": ("mp4", ["-vf", "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2:black", "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]),
    "square_1x1": ("mp4", ["-vf", "scale=1080:1080:force_original_aspect_ratio=increase,crop=1080:1080", "-c:v", "libx264", "-crf", "18", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart"]),
    "whatsapp_small": ("mp4", ["-vf", "scale='min(720,iw)':-2", "-c:v", "libx264", "-crf", "28", "-preset", "slow", "-pix_fmt", "yuv420p", "-c:a", "aac", "-b:a", "96k", "-movflags", "+faststart"]),
    "gif": ("gif", ["-vf", "fps=15,scale=480:-1:flags=lanczos,split[a][b];[a]palettegen[p];[b][p]paletteuse", "-an"]),
    "prores": ("mov", ["-c:v", "prores_ks", "-profile:v", "3", "-pix_fmt", "yuv422p10le", "-c:a", "pcm_s16le"]),
    "mp3": ("mp3", ["-vn", "-c:a", "libmp3lame", "-b:a", "256k"]),
    "wav": ("wav", ["-vn", "-c:a", "pcm_s16le"]),
}


@mcp.tool()
def export_media(project: str, preset: str = "youtube_1080", output: str = "", at_s: float = 1.0) -> dict:
    """Deliver the project in a ready-to-share format. preset = youtube_1080 | youtube_4k | reels_9x16 | square_1x1 | whatsapp_small (small file) | gif | prores (editing master)
    | mp3 | wav (audio only) | thumbnail (jpg frame at at_s). Renders the project first, then converts; the aspect is kept with black bars or a centre crop (square)."""
    master = render(project)["file"]
    stem = Path(master).with_suffix("")
    if preset == "thumbnail":
        out = Path(output).expanduser() if output else Path(str(stem) + "_thumb.jpg")
        extract_frame(master, at_s, str(out))
        return {"file": str(out), "preset": preset}
    if preset not in _EXPORT_PRESETS:
        raise ValueError("preset: " + " | ".join(list(_EXPORT_PRESETS) + ["thumbnail"]))
    ext, args = _EXPORT_PRESETS[preset]
    out = Path(output).expanduser() if output else Path(f"{stem}_{preset}.{ext}")
    r = run([exe("ffmpeg"), "-y", "-v", "error", "-i", master, *args, str(out)], 1800)
    if r.returncode != 0 or not out.exists():
        raise RuntimeError("export failed: " + r.stderr[-300:])
    return {"file": str(out), "preset": preset, "mb": round(out.stat().st_size / 1048576, 2)}



_MEDIA_EXT = {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".mp3", ".wav", ".m4a", ".aac", ".flac", ".jpg", ".jpeg", ".png", ".webp", ".heic"}


@mcp.tool()
def survey_media(paths: list[str], reference: str = "") -> dict:
    """FIRST STEP of any edit. Survey the user's inputs (files and/or folders, plus an optional reference/sample video) and return facts, the
    questions worth asking, and the autopilot defaults. It reads only; nothing is created. Use the result for either mode:
    AUTOPILOT = apply `autopilot` as-is, state the assumptions in one line, and build.
    DIRECTED  = ask the user `questions` (AskUserQuestion, max 4 at a time, recommended option first), then map the answers to edit parameters
    (see the skill, 'Answers to edit')."""
    files = []
    for q in paths:
        pp = Path(q).expanduser().resolve()
        files += sorted(f for f in pp.rglob("*") if f.suffix.lower() in _MEDIA_EXT and not f.name.startswith(".")) if pp.is_dir() else [pp]
    if not files:
        raise ValueError("no media files found in the given paths")
    rows = []
    for f in files[:120]:
        try:
            pr = probe(str(f))
            rot = 0
            if pr["kind"] == "video":
                j = json.loads(run([exe("ffprobe"), "-v", "error", "-print_format", "json", "-show_streams", "-select_streams", "v:0", str(f)], 60).stdout)
                st = j["streams"][0]
                rot = abs(int(float(st.get("tags", {}).get("rotate", 0) or next((d.get("rotation", 0) for d in st.get("side_data_list", []) if "rotation" in d), 0))))
            w, h = (pr["h"], pr["w"]) if rot in (90, 270) else (pr["w"], pr["h"])
            row = {"file": str(f), "kind": pr["kind"], "dur_s": round(pr["dur"], 1), "w": w, "h": h,
                   "orient": "none" if not w else "portrait" if h > w * 1.1 else "landscape" if w > h * 1.1 else "square"}
            if pr["kind"] in ("video", "audio") and pr["has_audio"] and pr["dur"] > 1:
                r = run([exe("ffmpeg"), "-hide_banner", "-nostats", "-t", "90", "-i", str(f), "-vn", "-af", "silencedetect=n=-35dB:d=0.4,volumedetect", "-f", "null", "-"], 120).stderr
                sil = sum(float(x) for x in re.findall(r"silence_duration: ([\d.]+)", r))
                mv = re.search(r"mean_volume: (-?[\d.]+)", r)
                span = min(pr["dur"], 90)
                row["speech_like"] = bool(mv) and float(mv.group(1)) > -38 and sil / span < 0.45 and pr["kind"] == "video"
                row["mean_db"] = float(mv.group(1)) if mv else None
            rows.append(row)
        except Exception as e:
            rows.append({"file": str(f), "kind": "unreadable", "why": str(e)[:80]})
    # loudness alone cannot tell speech from crowd noise: confirm candidates with the local transcriber (words per second)
    for r in [r for r in rows if r.get("speech_like")][:8]:
        try:
            t = transcribe(r["file"], dur_s=25)
            r["words_per_s"] = round(len(t["words"]) / min(25, r["dur_s"]), 2)
            r["speech_like"] = r["words_per_s"] >= 1.0
        except Exception:
            r["speech_like"], r["speech_unconfirmed"] = False, True
    for r in rows:
        if r.get("speech_like") and "words_per_s" not in r:
            r["speech_like"], r["speech_unconfirmed"] = False, True
    ok = [r for r in rows if r["kind"] in ("video", "image", "audio")]
    vis = [r for r in ok if r["kind"] in ("video", "image")]
    n_port = sum(r["orient"] == "portrait" for r in vis)
    n_land = sum(r["orient"] == "landscape" for r in vis)
    vid_s = sum(r["dur_s"] for r in ok if r["kind"] == "video")
    speech = [r for r in ok if r.get("speech_like")]
    low = [r for r in vis if r["w"] and max(r["w"], r["h"]) < 1280]
    ref = _analyze(reference, 0.3) if reference else None
    fmt = "9:16" if n_port >= n_land else "16:9"
    speech_s = sum(r["dur_s"] for r in speech)
    talk = speech_s >= 8 and speech_s >= 0.5 * vid_s   # speech must dominate the footage, one chatty clip is not a vlog
    length = round(ref["dur_s"]) if ref else (min(60, max(15, round(vid_s * 0.35 / 5) * 5)) if vis else 30)
    style = "talking-head cleanup" if talk else "beat-cut reel"
    auto = {"goal": style, "format": fmt, "length_s": length, "music": "duck under speech, search free music" if talk else "find or compose a track, cut on the beat",
            "captions": talk, "titles": False, "light_effects": "one signature moment on the hero shot" if not talk else "none",
            "clone_reference": bool(ref), "people_all_shown": True}
    qs = [
        {"id": "goal", "q": "What are we making?", "options": ["Beat-cut reel (Recommended)" if not talk else "Beat-cut reel", "Talking-head / vlog cleanup" + (" (Recommended)" if talk else ""), "Recap / montage with voiceover", "Explainer"], "why": f"{len(vis)} visual files, {len(speech)} with confirmed speech ({round(speech_s)} of {round(vid_s)} s of video)"},
        {"id": "format", "q": "Which format?", "options": [f"{fmt} (Recommended)", "9:16 vertical" if fmt != "9:16" else "16:9 landscape", "1:1 square"], "why": f"{n_port} portrait vs {n_land} landscape inputs"},
        {"id": "length", "q": "How long should it be?", "options": [f"~{length} s (Recommended)", "15 s", "30 s", "60 s"], "why": f"{round(vid_s)} s of footage available"},
        {"id": "music", "q": "Music?", "options": ["I'll give you the song", "Pick a track for me (free sources / YouTube)", "Compose one (GarageBand engine)", "No music"], "why": "sets beat grid and cut rhythm"},
        {"id": "text", "q": "Text on screen?", "options": (["Captions (Recommended)", "Captions + titles", "None"] if talk else (["None (Recommended)", "Titles", "Captions for the spoken parts"] if speech else ["None (Recommended)", "Titles"])), "why": "speech detected" if talk else "no speech detected"},
        {"id": "look", "q": "Look and effects?", "options": (["Cinematic grade + light effects (Recommended)", "Clean, natural", "Punchy, high-contrast with glitch/whip moves"] if not talk else ["Clean, natural (Recommended)", "Cinematic grade", "Punchy, high-contrast"]), "why": "drives grade, cut effects, EffectCraft moments"},
    ]
    if ref:
        qs.insert(0, {"id": "clone", "q": "How closely should I copy the reference?", "options": ["Rhythm + grade + loudness (Recommended)", "Rhythm only", "Just inspiration"], "why": f"reference: {ref['dur_s']:.0f} s, {ref['shot_count']} shots"})
    notes = []
    if low:
        notes.append(f"{len(low)} visual file(s) are under 1280 px: they will upscale and look soft in 1080p")
    if n_port and n_land:
        notes.append("mixed portrait and landscape: portrait_fit will blur-fill landscape clips")
    if any(r["kind"] == "unreadable" for r in rows):
        notes.append("some files could not be read and are ignored")
    return {"counts": {"video": sum(r["kind"] == "video" for r in ok), "image": sum(r["kind"] == "image" for r in ok), "audio": sum(r["kind"] == "audio" for r in ok), "video_s": round(vid_s)},
            "files": rows, "reference": ref and {"dur_s": ref["dur_s"], "shots": ref["shot_count"], "cuts_per_min": ref["cuts_per_min"]}, "notes": notes, "autopilot": auto, "questions": qs}


@mcp.tool()
def drive_download(project: str, url: str, ingest_media: bool = True, max_files: int = 50) -> dict:
    """Download from a PUBLIC Google Drive link ("anyone with the link") - a single file or a whole folder - into the project's media folder and add
    every video/audio/image to the media bin, ready for add_clip / recreate_edit. Private files are not supported (no sign-in): if the link asks for
    access, tell the user to set sharing to "Anyone with the link" or to download it themselves. Folders are capped at max_files."""
    import gdown
    if not re.match(r"^https://(drive|docs)\.google\.com/", url):
        raise ValueError("only https://drive.google.com/... links are accepted")
    p = load(project)
    out = pdir(project) / "drive" / uuid.uuid4().hex[:6]
    out.mkdir(parents=True, exist_ok=True)
    try:
        if "/folders/" in url:
            got = gdown.download_folder(url=url, output=str(out), quiet=True, use_cookies=False, timeout=60)
            files = [Path(g) for g in (got or [])][:max_files]
        else:
            f = gdown.download(url=url, output=str(out) + "/", quiet=True, use_cookies=False, timeout=60)
            files = [Path(f)] if f else []
    except Exception as e:
        raise RuntimeError("Drive download failed. The link must be public (Anyone with the link: Viewer). " + str(e)[:300])
    if not files:
        raise RuntimeError("Nothing downloaded: the link is private, deleted, or over Drive's download quota. Ask the user to make it public.")
    ok = {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".avi", ".mp3", ".wav", ".m4a", ".aac", ".flac", ".ogg", ".jpg", ".jpeg", ".png", ".webp", ".heic"}
    res, skipped = [], []
    for f in files:
        if ingest_media and f.suffix.lower() in ok:
            try:
                res.append({"asset": _ingest(p, str(f)), "file": str(f)})
            except Exception as e:
                skipped.append({"file": str(f), "why": str(e)[:100]})
        else:
            skipped.append({"file": str(f), "why": "not a media file" if ingest_media else "ingest off"})
    save(p)
    return {"downloaded": len(files), "assets": res, "skipped": skipped, "folder": str(out)}


@mcp.tool()
def ec_doctor() -> dict:
    """Check the EffectCraft engine (the After-Effects-style compositor used for lights/flares/motion graphics): path, version, and a tiny test render."""
    ec = _ec_bin()
    v = run([ec, "--version"], 30)
    return {"path": ec, "version": (v.stdout or v.stderr).strip(), "ok": v.returncode == 0,
            "presets": list(_EC_PRESETS), "note": "ec_light_signature, ec_flare, ec_shockwave, ec_sweep, ec_leak, ec_script"}


@mcp.tool()
def ec_light_signature(project: str, at_s: float, center: list[float], left: list[float], right: list[float], dur_s: float = 2.6, color: str = "#4da0ff",
                       thickness: float = 1.0, flare: bool = True, flare_bright: float = 70, flare_peak: float = 70, dim: float = 0.28) -> dict:
    """Signature light effect (EffectCraft, After-Effects quality). A neon bar ignites at `center` (e.g. the badge) and draws OUTWARD to `left` and `right`
    (e.g. the two headlights) with LED-flicker ignition, hairline rails, chromatic fringing, a bloom + tiny flare + streak + pulse ring where it lands,
    then settles into a soft afterglow. Points are [x%, y%] of the frame; read them off a gridded extract_frame of the real shot (the effect must sit
    exactly on the car's light bar). dim darkens footage underneath so it reads on white paint. It is a BASE: for a bespoke look use ec_script."""
    return _ec_preset(project, "light_signature", at_s, dur_s, {"center": center, "left": left, "right": right, "color": color, "thickness": thickness,
                      "flare": flare, "flare_bright": flare_bright, "flare_peak": flare_peak}, dim, "lightsig")


@mcp.tool()
def ec_flare(project: str, at_s: float, x_pct: float = 50, y_pct: float = 50, dur_s: float = 0.9, color: str = "#ffcf8a", size: float = 1.0,
             bright: float = 80, peak: float = 80, dim: float = 0.25) -> dict:
    """A proper cinematic lens flare at a point (logo, headlight, sun, reveal moment): glow bloom + hot core + EffectCraft lens flare (star rays, ghosts) + anamorphic streak."""
    return _ec_preset(project, "flare", at_s, dur_s, {"x": x_pct, "y": y_pct, "color": color, "size": size, "bright": bright, "peak": peak}, dim, "flare")


@mcp.tool()
def ec_shockwave(project: str, at_s: float, x_pct: float = 50, y_pct: float = 50, dur_s: float = 0.8, color: str = "#6fd0ff", size: float = 1.0, dim: float = 0.0) -> dict:
    """Beat-drop impact: three glowing rings expand from a point with a white flash. Good on the drop or a hit-cut."""
    return _ec_preset(project, "shockwave", at_s, dur_s, {"x": x_pct, "y": y_pct, "color": color, "size": size}, dim, "shock")


@mcp.tool()
def ec_sweep(project: str, at_s: float, dur_s: float = 0.9, color: str = "#ffffff", angle: float = 20, width_pct: float = 14, peak: float = 55) -> dict:
    """A glossy light band sweeping diagonally across the frame (the 'shine across the paint' look)."""
    return _ec_preset(project, "sweep", at_s, dur_s, {"color": color, "angle": angle, "width": width_pct, "peak": peak}, 0, "sweep")


@mcp.tool()
def ec_leak(project: str, at_s: float, dur_s: float = 1.2, color: str = "#ff8a3c", color2: str = "#ff3d8b", peak: float = 70) -> dict:
    """Warm drifting light leaks (big soft blobs of colour that float and fade) for transitions and mood."""
    return _ec_preset(project, "leak", at_s, dur_s, {"color": color, "color2": color2, "peak": peak}, 0, "leak")


@mcp.tool()
def ec_preview(project: str, jsx: str, dur_s: float, times: list[float], plate: str, comp: str = "G", plate_dim: float = 0.28, cols: int = 3) -> dict:
    """DESIGN LOOP for bespoke motion graphics: run your JSX over a real frame of the shot and get a contact sheet of the result at several times,
    WITHOUT touching the timeline. `plate` = a 1080x1920-ish still of the actual shot (use portrait_fit + extract_frame). In your JSX call ecPlate(comp)
    right after creating the comp so the plate sits underneath. Iterate until it looks hand-crafted, then place it with ec_script (same JSX, no plate)."""
    p = load(project)
    d = pdir(project) / "ec"
    d.mkdir(exist_ok=True)
    tag = "prev_" + uuid.uuid4().hex[:6]
    prm = {"W": p["width"], "H": p["height"], "fps": max(1, frames(p, 1.0)), "dur": dur_s, "ecproj": str(d / f"{tag}.ecproj"), "plate": plate, "plate_dim": plate_dim}
    (d / f"{tag}.jsx").write_text("var P=" + json.dumps(prm) + ";\n" + _EC_LIB + jsx)
    ec = _ec_bin()
    r = run([ec, "script", str(d / f"{tag}.jsx")], 300)
    if r.returncode != 0 or "rror" in (r.stdout + r.stderr)[:400]:
        raise RuntimeError("EffectCraft script failed: " + (r.stderr or r.stdout)[-600:])
    shots = []
    for i, t in enumerate(times):
        f = d / f"{tag}_{i}.png"
        r = run([ec, "render-frame", str(d / f"{tag}.ecproj"), "--comp", comp, "--time", str(t), "--out", str(f)], 120)
        if r.returncode != 0 or not f.exists():
            raise RuntimeError("preview render failed: " + (r.stderr or r.stdout)[-400:])
        shots.append(f)
    n = len(shots)
    rows = (n + cols - 1) // cols
    inp = [x for f in shots for x in ("-i", str(f))]
    fl = "".join(f"[{i}]scale=360:-2[s{i}];" for i in range(n))
    fl += "".join(f"[s{i}]" for i in range(n)) + f"xstack=inputs={n}:layout=" + "|".join(f"{(i % cols) * 360}_{(i // cols) * 640}" for i in range(n))
    sheet = d / f"{tag}_sheet.png"
    run([exe("ffmpeg"), "-v", "error", "-y", *inp, "-filter_complex", fl, str(sheet)], 120)
    return {"sheet": str(sheet), "frames": [str(f) for f in shots], "times": times, "note": "Look at the sheet (Read it). Check: effect sits exactly on the real feature, nothing blows out faces, motion eases, restraint."}


@mcp.tool()
def ec_script(project: str, jsx: str, dur_s: float, at_s: float = 0, comp: str = "G", name: str = "custom", place_clip: bool = True) -> dict:
    """Run ANY After-Effects-style ExtendScript (JSX) in EffectCraft and drop the result on the timeline with transparency. Full AE object model
    (comps, shape/text/solid layers, keyframes, expressions, 300+ effects: Glow, Lens Flare, Light Rays, Fractal Noise, Radial Blur, Echo...).
    Pre-defined for you: P.W, P.H (project size), P.fps, P.dur, P.ecproj and helpers ecC(hex), ecPx([x%,y%]), ecLine, ecBloom, ecFlare, ecStreak, ecDisc, ecGlow, ecBlur.
    Your script must create a comp named `comp` with size W x H, FPS and DUR, then call ecSave(). Shape layers are positioned from the comp centre unless you set Position [0,0]."""
    aid, f = _ec_render(project, jsx, {}, dur_s, comp=comp, name=name)
    out = {"asset": aid, "file": str(f)}
    if place_clip:
        out["clip"] = _ec_place(project, aid, at_s, dur_s)
    return out



# ============================================================ Apple on-device analysis (free, offline, no AI credits)
APPLE = Path(os.environ.get("TENX_HOME", Path.home() / ".10xeditor")) / "apple-vision"
STYLES = Path(os.environ.get("TENX_HOME", Path.home() / ".10xeditor")) / "styles"


def _apple(*args, timeout: int = 300):
    if not APPLE.is_file():
        raise RuntimeError("apple-vision helper missing. Run `10x repair` (compiles it; needs Xcode command line tools) "
                           "or compile mcp/kdenlive-pro/apple/main.swift to ~/.10xeditor/apple-vision.")
    r = subprocess.run([str(APPLE), *map(str, args)], capture_output=True, text=True, timeout=timeout)
    try:
        out = json.loads(r.stdout)
    except Exception:
        raise RuntimeError("apple-vision failed: " + (r.stderr or r.stdout)[-300:])
    if isinstance(out, dict) and out.get("error"):
        raise RuntimeError(out["error"])
    return out


def _frames_at(path: str, times: list[float], width: int = 720) -> list[str]:
    outs = []
    try:
        st_ = Path(path).stat()
        ver = f"{st_.st_mtime_ns}:{st_.st_size}"   # a re-rendered file at the same path must not reuse old frames
    except OSError:
        ver = ""
    for t in times:
        o = ROOT / "_av" / f"{hashlib.md5((path + ver + str(t) + str(width)).encode()).hexdigest()[:10]}.jpg"
        o.parent.mkdir(exist_ok=True)
        if not o.exists():
            run([exe("ffmpeg"), "-y", "-v", "error"] + (["-ss", str(t)] if t else []) + ["-i", path, "-frames:v", "1", "-vf", f"scale={width}:-2", str(o)], 120)   # -ss on a still yields no frame
        if o.exists():
            outs.append(str(o))
    return outs


def _subject_x(r: dict):
    """Horizontal centre (0..1) of the main subject in one analysed frame: biggest face, else biggest person, else salient region."""
    for k in ("faces", "people", "salient"):
        bs = r.get(k) or []
        if bs:
            b = max(bs, key=lambda b: b[2] * b[3])
            return round(b[0] + b[2] / 2, 3)
    return None


@mcp.tool()
def apple_analyze(path: str, samples: int = 5, start_s: float = 0, dur_s: float | None = None) -> dict:
    """FREE on-device analysis with Apple Vision (no AI credits, offline). For a photo, or `samples` frames across a video: faces, people and the
    salient subject (boxes as [x, y_from_top, w, h] in 0..1), an aesthetics score 0..1 (higher = better looking), and what the picture shows.
    Use it instead of looking at frames yourself when you only need facts: where is the subject, is anyone in shot, which frame looks best."""
    src = str(Path(path).expanduser())
    pr = probe(src)
    if pr["kind"] == "image":
        files, times = [src], [0.0]
    else:
        d = dur_s or max(0.1, pr["dur"] - start_s)
        times = [round(start_s + d * (i + 0.5) / samples, 2) for i in range(samples)]
        files = _frames_at(src, times)
    res = _apple("analyze", *files)
    for r, t in zip(res, times):
        r["t"] = t
        r.pop("file", None)
        r["subject_x"] = _subject_x(r)
    aes = [r["aesthetic"] for r in res if "aesthetic" in r]
    return {"frames": res, "aesthetic_avg": round(sum(aes) / len(aes), 3) if aes else None,
            "people_in_shot": any(r.get("faces") or r.get("people") for r in res), "faces_seen": max((len(r.get("faces") or []) for r in res), default=0)}


@mcp.tool()
def apple_cutout(project: str, path: str, at_s: float = 0, name: str | None = None) -> dict:
    """FREE subject cut-out (Apple Vision, no credits): removes the background of a photo, or of one video frame at at_s, and adds the transparent PNG to
    the project bin. Put it on a track ABOVE a copy of the footage (or above text) to get text-behind-the-subject, sticker and pop-out effects."""
    src = str(Path(path).expanduser())
    pr = probe(src)
    if pr["kind"] == "video":
        o = ROOT / "_av" / f"full_{hashlib.md5((src + str(at_s)).encode()).hexdigest()[:10]}.png"
        o.parent.mkdir(exist_ok=True)
        run([exe("ffmpeg"), "-y", "-v", "error", "-ss", str(at_s), "-i", src, "-frames:v", "1", str(o)], 120)
        src = str(o)
    out = ROOT / "_av" / f"cut_{hashlib.md5((src).encode()).hexdigest()[:10]}.png"
    r = _apple("mask", src, out)
    if not r.get("subjects"):
        raise ValueError("no foreground subject found in this image")
    a = ingest(project, str(out), name or (Path(path).stem + "_cutout"))
    return {"asset": a["asset"], "file": str(out), "subjects": r["subjects"]}


@mcp.tool()
def apple_sound(path: str, start_s: float = 0, dur_s: float | None = None) -> dict:
    """FREE sound classification (Apple SoundAnalysis, no credits): says when there is speech, music, laughter, applause, crowd, vehicles, etc. Returns
    per-class time ranges. Use it to find where people talk, where music plays, or where a laugh or cheer lands, before cutting."""
    src = str(Path(path).expanduser())
    wav = ROOT / "_av" / f"snd_{hashlib.md5((src + str(start_s) + str(dur_s)).encode()).hexdigest()[:10]}.wav"
    wav.parent.mkdir(exist_ok=True)
    run([exe("ffmpeg"), "-y", "-v", "error", "-ss", str(start_s)] + (["-t", str(dur_s)] if dur_s else []) + ["-i", src, "-vn", "-ac", "1", "-ar", "16000", str(wav)], 300)
    ev = _apple("sound", wav)
    ranges: dict[str, list] = {}
    for e in ev:
        for c in e["top"][:2]:
            if c["conf"] >= 0.45:
                rs = ranges.setdefault(c["label"], [])
                s, t = e["t"] + start_s, e["t"] + start_s + e["d"]
                if rs and s <= rs[-1][1] + 0.05:
                    rs[-1][1] = round(t, 2)
                else:
                    rs.append([round(s, 2), round(t, 2)])
    tot = {k: round(sum(b - a for a, b in v), 1) for k, v in ranges.items()}
    top = dict(sorted(tot.items(), key=lambda kv: -kv[1])[:8])
    return {"seconds_by_class": top, "ranges": {k: ranges[k] for k in top}}


@mcp.tool()
def apple_ask(prompt: str) -> dict:
    """Ask Apple's FREE on-device language model (Apple Intelligence, no credits, offline). It is small, so use it for short jobs only: rate or label a
    line, summarise a sentence, pick between options. Not for creative direction or long reasoning; do those yourself."""
    return _apple("ask", prompt, timeout=120)


@mcp.tool()
def smart_reframe(path: str, output: str | None = None, in_s: float = 0, dur_s: float = 3, width: int = 1080, height: int = 1920) -> dict:
    """Landscape (or any) clip to vertical that FOLLOWS THE SUBJECT: finds the face/person/subject in sampled frames with Apple Vision (free), then crops the
    frame around them and pans as they move. If the subject is too wide to crop (a group, a wide shot) it falls back to the blurred-fill fit instead of
    cutting people off. Returns the new file; ingest it and add_clip as usual."""
    src = str(Path(path).expanduser())
    pr = probe(src)
    if pr["kind"] == "image" or pr["w"] <= pr["h"]:
        return portrait_fit(src, output, dur_s, in_s, width, height, "cover" if pr["w"] <= pr["h"] else "fit")
    times = [round(in_s + dur_s * (i + 0.5) / 5, 2) for i in range(5)]
    res = _apple("analyze", *_frames_at(src, times))
    xs = [_subject_x(r) for r in res]
    wide = [max((b[2] for b in (r.get("faces") or r.get("people") or r.get("salient") or [])), default=0) for r in res]
    iw = height * pr["w"] / pr["h"]
    fit = lambda sx: max(0.0, min(1.0, (sx * iw - width / 2) / (iw - width)))
    if max(wide, default=0) * iw > width * 0.92 or not any(x is not None for x in xs):
        out = portrait_fit(src, output, dur_s, in_s, width, height, "fit")
        out["reframe"] = "fit (subject too wide to crop)" if any(x is not None for x in xs) else "fit (no subject found)"
        return out
    pts = [x for x in xs if x is not None]
    f0, f1 = fit(pts[0]), fit(pts[-1])
    pan = None if abs(f1 - f0) < 0.06 else f1
    out = portrait_fit(src, output, dur_s, in_s, width, height, "cover", focus_x=round(f0 if pan else fit(sorted(pts)[len(pts) // 2]), 3), pan_to=pan)
    out["reframe"] = {"subject_x": pts, "pan": bool(pan)}
    return out


@mcp.tool()
def rank_shots(paths: list[str], samples: int = 3) -> dict:
    """Rank clips/photos best-first for a reel using free on-device Apple Vision: aesthetics score, plus a bonus when a person or face is in shot and when
    a clear subject exists. Use it to choose which shots get the strongest beats and to avoid starting on a weak one."""
    out = []
    for p in paths:
        try:
            a = apple_analyze(p, samples)
        except Exception as e:
            out.append({"path": p, "score": 0, "error": str(e)[:80]})
            continue
        fr = a["frames"]
        sc = (a["aesthetic_avg"] or 0) + (0.15 if a["people_in_shot"] else 0) + (0.05 if any(f.get("salient") for f in fr) else 0)
        out.append({"path": p, "score": round(sc, 3), "aesthetic": a["aesthetic_avg"], "people": a["people_in_shot"], "faces": a["faces_seen"]})
    return {"ranked": sorted(out, key=lambda r: -r["score"])}


# ============================================================ hand, body and face tracking (Apple Vision)
def _anchor(kind: str, pts: dict):
    """One (x, y) per frame to follow: the face centre, the nose (else neck) of a body, the point between thumb and index tips of a hand.
    When those joints are hidden (a hand half out of frame, a body seen from behind), the middle of the joints that were found."""
    g = lambda k: pts[k][:2] if k in pts else None
    if kind == "face":
        return g("center")
    if kind == "body":
        hit = g("nose") or g("neck")
    else:
        a, b = g("thumb_tip"), g("index_tip")
        hit = [round((a[0] + b[0]) / 2, 3), round((a[1] + b[1]) / 2, 3)] if a and b else (b or g("wrist"))
    if hit or not pts:
        return hit
    xy = [v[:2] for v in pts.values()]
    return [round(sum(x for x, _ in xy) / len(xy), 3), round(sum(y for _, y in xy) / len(xy), 3)]


@mcp.tool()
def track_points(project: str, asset: str, kind: str = "hand", fps: float = 10, start_s: float = 0, dur_s: float | None = None, detail: bool = False) -> dict:
    """Per-frame tracking with Apple Vision (free, on-device): kind = hand (21 finger joints) | body (19 joints: nose, shoulders, wrists...) | face (box).
    Returns `anchor` = [[t, x, y] or [t, null, null]] (t in seconds of the asset, x/y 0..1 of the upright picture, y from the top): the point between
    thumb and index tips for a hand, the nose for a body, the face centre for a face (the middle of the joints found when those are hidden). coverage = share of sampled frames with a point.
    detail=True also returns every joint per frame. The full track is saved beside the project (tracks/) and its path returned; a later call
    with the same asset and settings reuses it while the source file is unchanged."""
    if kind not in ("hand", "body", "face"):
        raise ValueError("kind must be hand, body or face")
    if not 1 <= fps <= 30:
        raise ValueError("fps must be 1-30")
    if start_s < 0 or (dur_s is not None and dur_s <= 0):
        raise ValueError("start_s must be >= 0 and dur_s > 0")
    p = load(project)
    if asset not in p["assets"]:
        raise ValueError(f"no asset {asset}")
    a = p["assets"][asset]
    if a["kind"] != "video":
        raise ValueError("track_points needs a video asset")
    if start_s >= a["dur"]:
        raise ValueError(f"start_s is past the end of the asset ({a['dur']:.2f}s)")
    out_f = pdir(project) / "tracks" / f"{safe(asset)}-{kind}-{fps:g}fps-{start_s:g}-{dur_s or 0:g}.json"
    src = Path(a["path"])
    stamp = {"path": str(src), "size": src.stat().st_size, "mtime": src.stat().st_mtime} if src.is_file() else None
    res = None
    if stamp and out_f.is_file():   # same asset, same settings, same file on disk: reuse the saved track (tracked_caption calls this every time)
        try:
            old = json.loads(out_f.read_text())
            if old.get("source") == stamp and isinstance(old.get("track"), list):
                res = old
        except (OSError, ValueError):
            pass
    if res is None:
        try:
            res = _apple("track", a["path"], kind, fps, start_s, dur_s or 0, timeout=1800)
        except RuntimeError as e:
            if "unknown command" in str(e):
                raise RuntimeError("this apple-vision helper predates tracking: run `10x repair` to rebuild it") from None
            raise
        if not isinstance(res, dict) or "track" not in res:
            raise RuntimeError("this apple-vision helper predates tracking: run `10x repair` to rebuild it")
        res["source"] = stamp
        out_f.parent.mkdir(exist_ok=True)
        out_f.write_text(json.dumps(res))
    anchor = [[f["t"], *(_anchor(kind, f["points"]) or [None, None])] for f in res["track"]]
    n = len(anchor)
    hit = sum(1 for x in anchor if x[1] is not None)
    r = {"asset": asset, "kind": kind, "fps": res["fps"], "frames": n, "found": hit, "coverage": round(hit / n, 3) if n else 0,
         "anchor": anchor, "file": str(out_f)}
    if detail:
        r["track"] = res["track"]
    if n and hit / n < 0.9:
        r["note"] = f"a {kind} was found in {hit} of {n} sampled frames; gaps hold the last known point when followed"
    return r


@mcp.tool()
def tracked_caption(project: str, clip: str, text: str, follow: str = "face", side: str = "right", gap_pct: float = 4, size: int = 64,
                    color: str = "#ffffff", track: str | None = None, fps: float = 10, smooth: int = 3, font: str = "Helvetica Neue") -> dict:
    """A caption that stays beside a moving head or hand for the whole clip (tracked with Apple Vision, free). follow = face | body | hand;
    side = right | left | above | below of the tracked point; gap_pct = distance from the point in % of the frame. The text is a normal text clip
    with position keyframes, so it stays editable in Kdenlive. Assumes the video clip fills the frame without its own transform or crop."""
    if side not in ("right", "left", "above", "below"):
        raise ValueError("side must be right, left, above or below")
    if not 1 <= smooth <= 15:
        raise ValueError("smooth must be 1-15 samples")
    p = load(project)
    t, c = find_clip(p, clip)
    if t["kind"] != "video" or not c.get("asset") or p["assets"][c["asset"]]["kind"] != "video":
        raise ValueError("tracked_caption follows a video clip")
    sp = c.get("speed") or 1
    if sp <= 0:
        raise ValueError("tracked_caption does not follow reversed clips")
    a = p["assets"][c["asset"]]
    fr = p["fps"][0] / p["fps"][1]
    in_s, src_dur = c["in"] / fr, c["dur"] / fr * sp
    tr = track_points(project, c["asset"], follow, fps, in_s, src_dur)
    W, H = p["width"], p["height"]
    sc = min(W / a["w"], H / a["h"])                       # the clip is fitted inside the frame (letterboxed if the shapes differ)
    ox, oy = (W - a["w"] * sc) / 2, (H - a["h"] * sc) / 2
    pts, last = [], None
    for tt, x, y in tr["anchor"]:
        if x is not None:
            last = (x, y)
        if last:
            pts.append((tt, ox + last[0] * a["w"] * sc, oy + last[1] * a["h"] * sc))
    if not pts:
        raise ValueError(f"no {follow} was found in {clip}; nothing to follow")
    k = smooth // 2
    sm = [(pts[i][0], sum(q[1] for q in pts[max(0, i - k):i + k + 1]) / len(pts[max(0, i - k):i + k + 1]),
           sum(q[2] for q in pts[max(0, i - k):i + k + 1]) / len(pts[max(0, i - k):i + k + 1])) for i in range(len(pts))]
    bw, bh = W * 0.42, max(size * 1.6, H * 0.06)            # the caption box, centred on the frame before it is moved
    g = gap_pct / 100 * W
    dx = {"right": g + bw / 2, "left": -(g + bw / 2), "above": 0, "below": 0}[side]
    dy = {"right": 0, "left": 0, "above": -(gap_pct / 100 * H + bh / 2), "below": gap_pct / 100 * H + bh / 2}[side]
    kfs, seen = [], set()
    for tt, x, y in sm:
        f = max(0, min(c["dur"] - 1, round((tt - in_s) / sp * fr)))
        if f in seen:
            continue
        seen.add(f)
        cx = min(max(x + dx, bw / 2), W - bw / 2)              # keep the whole caption on screen
        cy = min(max(y + dy, bh / 2), H - bh / 2)
        kfs.append(f"{f}={_rect(W, H, cx - W / 2, cy - H / 2, W, H)}")
    if not kfs[0].startswith("0="):
        kfs.insert(0, "0=" + kfs[0].split("=", 1)[1])
    geom = f"{(W - bw) / 2 / W * 100:.2f}%/{(H - bh) / 2 / H * 100:.2f}%:{bw / W * 100:.2f}%x{bh / H * 100:.2f}%"
    n = int(track[1:]) if track else int(t["name"][1:]) + 1
    while True:
        try:
            cap = add_text(project, text, secs(p, c["start"]), secs(p, c["dur"]), f"V{n}", size, color, geom, max(3, size // 12), "#000000", 800, font)["clip"]
            break
        except ValueError as e:
            if track or "overlaps" not in str(e) or n > 30:
                raise
            n += 1
    p = load(project)
    _, cc = find_clip(p, cap)
    cc["filters"].append(_affine(";".join(kfs)))
    save(p)
    return {"clip": cap, "track": f"V{n}", "follow": follow, "coverage": tr["coverage"], "keyframes": len(kfs),
            **({"note": tr["note"]} if "note" in tr else {})}


# ============================================================ karaoke captions (EffectCraft)
@mcp.tool()
def karaoke_captions(project: str, words: list[dict], offset_s: float = 0, words_per_line: int = 4, size: int = 88, y_pct: float = 68,
                     base_color: str = "#ffffff", active_color: str = "#ffe600", outline_color: str = "#000000", pop: float = 1.14, upper: bool = True,
                     place_clip: bool = True) -> dict:
    """Karaoke-style captions: a short line shows, and the word being spoken lights up (colour change + a small pop) inside the line while the other
    words stay white. words = output of `transcribe` ([{w, s, e}] seconds). offset_s = where the speech starts on the timeline. Rendered with
    EffectCraft as one transparent clip on top of the picture (so it is a single clip you can move or delete)."""
    ws = [w for w in words if w.get("w")]
    if not ws:
        raise ValueError("no words")
    groups, cur = [], []
    for w in ws:
        if cur and (len(cur) >= words_per_line or w["s"] - cur[-1]["e"] > 0.7 or cur[-1]["w"].endswith((".", "?", "!"))):
            groups.append(cur)
            cur = []
        cur.append(w)
    groups.append(cur)
    data = [[[(x["w"].upper() if upper else x["w"]), round(x["s"], 3), round(x["e"], 3)] for x in g] for g in groups]
    dur = ws[-1]["e"] + 0.4
    jsx = """
var comp=app.project.items.addComp("G",P.W,P.H,1,P.dur,P.fps);
var DATA=%s, SIZE=%d, Y=P.H*%s/100, BASE=%s, ACT=%s, OUT=%s, POP=%s;
function mk(t,col,sz){var l=comp.layers.addText(t);var p=l.property("ADBE Text Properties").property("ADBE Text Document");var d=p.value;
 d.fontSize=sz;d.font="Helvetica-Bold";d.fillColor=ecC(col);d.applyStroke=true;d.strokeColor=ecC(OUT);d.strokeWidth=Math.max(4,Math.round(sz/9));d.strokeOverFill=false;
 d.justification=ParagraphJustification.CENTER_JUSTIFY;p.setValue(d);return l;}
function wid(l){return l.sourceRectAtTime(0,false).width;}
function setSz(l,sz){var p=l.property("ADBE Text Properties").property("ADBE Text Document");var d=p.value;d.fontSize=sz;d.strokeWidth=Math.max(4,Math.round(sz/9));p.setValue(d);}
function vis(l,a,b){var dt=1/P.fps,o=l.property("ADBE Transform Group").property("ADBE Opacity");o.setValueAtTime(0,0);if(a>dt*1.5)o.setValueAtTime(a-dt,0);o.setValueAtTime(a,100);o.setValueAtTime(b,100);o.setValueAtTime(b+dt,0);}
for(var g=0;g<DATA.length;g++){
 var G=DATA[g],gs=G[0][1],ge=G[G.length-1][2]+0.12,bases=[],acts=[],i,sz=SIZE;
 for(i=0;i<G.length;i++){bases.push(mk(G[i][0],BASE,sz));}
 var gap=sz*0.28,tot=0;for(i=0;i<G.length;i++)tot+=wid(bases[i]);tot+=gap*(G.length-1);
 var f=Math.min(1,P.W*0.9/tot);if(f<1){sz=Math.floor(SIZE*f);gap=sz*0.28;tot=0;for(i=0;i<G.length;i++){setSz(bases[i],sz);tot+=wid(bases[i]);}tot+=gap*(G.length-1);}
 var x=(P.W-tot)/2;
 for(i=0;i<G.length;i++){
  var w=wid(bases[i]),cx=x+w/2;x+=w+gap;
  var a=mk(G[i][0],ACT,sz);if(sz!=SIZE)setSz(a,sz);
  bases[i].property("ADBE Transform Group").property("ADBE Position").setValue([cx,Y]);
  a.property("ADBE Transform Group").property("ADBE Position").setValue([cx,Y]);
  var gs0=Math.max(0,gs-0.05);vis(bases[i],gs0,ge);
  var ws=G[i][1],we=(i<G.length-1)?G[i+1][1]:G[i][2]+0.1;vis(a,ws,we);
  var sc=a.property("ADBE Transform Group").property("ADBE Scale");sc.setValueAtTime(ws,[100,100]);sc.setValueAtTime(ws+0.07,[POP*100,POP*100]);sc.setValueAtTime(Math.min(we,ws+0.22),[100,100]);
 }
}
ecSave();
""" % (json.dumps(data), size, y_pct, json.dumps(base_color), json.dumps(active_color), json.dumps(outline_color), pop)
    r = ec_script(project, jsx, dur, at_s=offset_s, name="karaoke", place_clip=place_clip)
    return {**r, "lines": len(groups), "words": len(ws)}


# ============================================================ render QC
@mcp.tool()
def qc_render(path: str, target_lufs: float | None = None, expect_w: int | None = None, expect_h: int | None = None, max_silence_s: float = 1.0) -> dict:
    """Check a finished video before you hand it over: black frames in the middle, frozen picture, silent gaps, clipping / true peak, loudness vs a
    target, audio-vs-picture length mismatch, wrong size. Returns ok + a list of issues, each with the fix to try. Run it after every render and fix
    until it is clean (the QC loop)."""
    src = str(Path(path).expanduser())
    pr = probe(src)
    if pr["kind"] != "video":
        raise ValueError("qc_render needs a video file")
    d = pr["dur"]
    vf, af = "blackdetect=d=0.12:pix_th=0.12,freezedetect=n=0.004:d=0.8", "silencedetect=n=-48dB:d=0.5,ebur128=peak=true"
    r = run([exe("ffmpeg"), "-hide_banner", "-i", src, "-vf", vf] + (["-af", af] if pr["has_audio"] else []) + ["-f", "null", "-"], 1800)
    e = r.stderr
    issues = []
    for a, b in re.findall(r"black_start:([\d.]+).*?black_end:([\d.]+)", e):
        a, b = float(a), float(b)
        if a > 0.6 and b < d - 0.6:
            issues.append({"type": "black_frames", "at_s": [a, b], "fix": "a clip is missing or a fade stuck: check that span's clips and fades"})
    fs = [float(x) for x in re.findall(r"freeze_start: ([\d.]+)", e)]
    fe = [float(x) for x in re.findall(r"freeze_end: ([\d.]+)", e)]
    for i, a in enumerate(fs):
        b = fe[i] if i < len(fe) else d
        if b - a >= 1.0 and not (a < 0.3 and pr["dur"] < 3):
            issues.append({"type": "frozen_picture", "at_s": [a, round(b, 2)], "fix": "that span repeats one frame: a clip ended early or a still is too long"})
    st = [float(x) for x in re.findall(r"silence_start: ([\d.]+)", e)]
    se = [float(x) for x in re.findall(r"silence_end: ([\d.]+)", e)]
    for i, a in enumerate(st):
        b = se[i] if i < len(se) else d
        if b - a >= max_silence_s:
            issues.append({"type": "silence", "at_s": [a, round(b, 2)], "fix": "dead air: add music/sfx there, or trim the gap (remove_silence)"})
    stats = {"dur_s": round(d, 2), "size": f"{pr['w']}x{pr['h']}", "fps": pr["fps"]}
    if pr["has_audio"]:
        m = e.rsplit("Summary:", 1)[-1]
        g = lambda k: (re.search(k + r":\s+(-?[\d.]+)", m) or [None, None])[1]
        lufs, peak = g("I"), g("Peak")
        stats["lufs"], stats["true_peak_dbfs"] = float(lufs) if lufs else None, float(peak) if peak else None
        if peak and float(peak) > -0.3:
            issues.append({"type": "clipping", "value_dbfs": float(peak), "fix": "set_target_loudness(project, -14) or lower music volume; peak must stay under -1 dBFS"})
        if target_lufs is not None and lufs and abs(float(lufs) - target_lufs) > 1.5:
            issues.append({"type": "loudness", "value_lufs": float(lufs), "target": target_lufs, "fix": f"set_target_loudness(project, {target_lufs}) and re-render"})
        ad = run([exe("ffprobe"), "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "csv=p=0", src]).stdout.strip()
        try:
            if abs(float(ad) - d) > 0.3:
                issues.append({"type": "av_length_mismatch", "audio_s": round(float(ad), 2), "video_s": round(d, 2), "fix": "audio and picture end at different times: trim the longer track"})
        except ValueError:
            pass
    else:
        issues.append({"type": "no_audio", "fix": "the video has no sound: add music or voice if that is not intended"})
    if expect_w and expect_h and (pr["w"], pr["h"]) != (expect_w, expect_h):
        issues.append({"type": "wrong_size", "got": f"{pr['w']}x{pr['h']}", "want": f"{expect_w}x{expect_h}", "fix": "new_project with the right width/height, or export_media preset"})
    return {"ok": not issues, "issues": issues, "stats": stats}


# ============================================================ style profiles
@mcp.tool()
def extract_style(path: str, name: str) -> dict:
    """Study a reference video once and SAVE its style under `name` (~/.10xeditor/styles). Stores shot rhythm (average / shortest shot, cuts per minute,
    the actual shot-length pattern), look (brightness, saturation), fades, loudness and aspect. Later: apply_style(project, name) to reuse it on any
    new footage, so you can make many videos in one proven style without the reference around."""
    a = _analyze(str(Path(path).expanduser()), 0.3)
    lens = [round(s["end"] - s["start"], 2) for s in a["shots"] if s["end"] - s["start"] >= 0.15]   # sub-0.15s "shots" are flashes / effects, not cuts
    n = max(1, len(lens))
    st = {"name": name, "source": str(path), "aspect": round(a["width"] / a["height"], 3), "fps": a["fps"], "dur_s": a["dur_s"], "avg_shot_s": round(sum(lens) / n, 2),
          "min_shot_s": min(lens, default=0), "cuts_per_min": round(n * 60 / a["dur_s"], 1) if a["dur_s"] else 0, "shot_pattern_s": lens, "brightness": a["brightness_0_255"], "saturation": a["saturation"],
          "fade_in": a["fades_in_from_black"], "fade_out": a["fades_out_to_black"], "lufs": (a.get("loudness") or {}).get("lufs")}
    STYLES.mkdir(parents=True, exist_ok=True)
    (STYLES / f"{re.sub(r'[^A-Za-z0-9_-]', '_', name)}.json").write_text(json.dumps(st, indent=1))
    return st


@mcp.tool()
def list_styles() -> dict:
    """Saved style profiles (from extract_style) with their headline numbers."""
    out = []
    for f in sorted(STYLES.glob("*.json")) if STYLES.exists() else []:
        s = json.loads(f.read_text())
        out.append({k: s[k] for k in ("name", "avg_shot_s", "cuts_per_min", "brightness", "saturation", "lufs", "aspect")})
    return {"styles": out}


@mcp.tool()
def apply_style(project: str, name: str) -> dict:
    """Apply a saved style to the project's existing clips: match its look (brightness / saturation) per clip, its fades, and its loudness target. It does
    NOT recut: use the returned `cut_every_s` (and `shot_pattern_s`) with beat_montage or when splitting, so the rhythm matches too."""
    f = STYLES / f"{re.sub(r'[^A-Za-z0-9_-]', '_', name)}.json"
    if not f.exists():
        raise ValueError(f"no style '{name}'. Saved: {[x.stem for x in STYLES.glob('*.json')]}")
    s = json.loads(f.read_text())
    p = load(project)
    n = 0
    for t in p["tracks"]:
        if t["kind"] != "video":
            continue
        for c in t["clips"]:
            a = p["assets"].get(c.get("asset"))
            if not a or a["kind"] != "video" or not s["brightness"]:
                continue
            m = _analyze(a["path"], 0.3)
            if m["brightness_0_255"] and m["saturation"] and s["saturation"]:
                c["filters"].append({"service": "avfilter.eq", "kid": "avfilter.eq", "params": {
                    "av.brightness": fnum(max(-0.25, min(0.25, (s["brightness"] - m["brightness_0_255"]) / 255))),
                    "av.saturation": fnum(max(0.5, min(1.8, s["saturation"] / max(m["saturation"], 1))))}})
                n += 1
    save(p)
    if s.get("lufs"):
        set_target_loudness(project, s["lufs"])
    return {"graded_clips": n, "loudness_target": s.get("lufs"), "cut_every_s": s["avg_shot_s"], "shot_pattern_s": s["shot_pattern_s"], "fade_in": s["fade_in"], "fade_out": s["fade_out"]}


# ============================================================ highlights / cut by transcript
@mcp.tool()
def find_highlights(path: str, count: int = 5, min_s: float = 8, max_s: float = 45, use_apple_llm: bool = True) -> dict:
    """Find the best moments in a long talking video (podcast, lecture, vlog). Transcribes locally (Parakeet), splits into sentence-aligned segments of
    min_s..max_s, and scores each: how loud and lively the voice is, speaking pace, hook words, and (free, on-device) Apple's model rating of how
    quotable it is. Returns the top `count` as {start, end, text, score}. Turn them into clips with highlight_reel."""
    tr = transcribe(path)
    ws = tr["words"]
    if not ws:
        raise ValueError("no speech found")
    segs, cur = [], []
    for w in ws:
        cur.append(w)
        dur = cur[-1]["e"] - cur[0]["s"]
        if (dur >= min_s and w["w"].endswith((".", "?", "!"))) or dur >= max_s:
            segs.append(cur)
            cur = []
    if cur and cur[-1]["e"] - cur[0]["s"] >= min_s * 0.6:
        segs.append(cur)
    src = str(Path(path).expanduser())
    hook = re.compile(r"\b(secret|never|always|mistake|biggest|best|worst|how|why|nobody|everyone|truth|stop|learn|money|free|new)\b", re.I)
    rows = []
    for g in segs:
        s, e = g[0]["s"], g[-1]["e"]
        txt = " ".join(x["w"] for x in g)
        r = run([exe("ffmpeg"), "-hide_banner", "-ss", str(s), "-t", str(e - s), "-i", src, "-vn", "-af", "ebur128", "-f", "null", "-"], 300)
        m = r.stderr.rsplit("Summary:", 1)[-1]
        lra = float((re.search(r"LRA:\s+(-?[\d.]+)", m) or [0, 0])[1])
        lufs = float((re.search(r"I:\s+(-?[\d.]+)", m) or [0, -40])[1])
        pace = len(g) / max(e - s, 1)
        sc = min(lufs + 40, 30) / 30 * 2 + min(lra, 12) / 12 + min(abs(pace - 2.6), 2) * -0.3 + 0.35 * len(hook.findall(txt)) + (0.4 if txt.rstrip().endswith("?") else 0)
        rows.append({"start": round(s, 2), "end": round(e, 2), "text": txt, "score": round(sc, 2)})
    if use_apple_llm and APPLE.is_file():
        try:
            tmp = ROOT / "_av" / "rate.json"
            tmp.write_text(json.dumps([r["text"][:400] for r in rows]))
            for r, v in zip(rows, _apple("rate", tmp, timeout=900)):
                if v >= 0:
                    r["apple_rating"] = v
                    r["score"] = round(r["score"] + v / 10 * 2, 2)
        except Exception:
            pass
    rows.sort(key=lambda r: -r["score"])
    return {"highlights": rows[:count], "segments_considered": len(rows)}


@mcp.tool()
def highlight_reel(project: str, path: str, count: int = 5, min_s: float = 8, max_s: float = 40, track: str = "V1") -> dict:
    """One call: find_highlights then lay the best segments on the timeline back to back (in time order), ready for captions, music and render."""
    h = find_highlights(path, count, min_s, max_s)["highlights"]
    a = ingest(project, path)
    if a["kind"] == "audio" and track.startswith("V"):
        track = "A1"   # audio-only source: no picture track
    placed = []
    for x in sorted(h, key=lambda r: r["start"]):
        placed.append(add_clip(project, a["asset"], track, in_s=x["start"], dur_s=round(x["end"] - x["start"], 2)))
    return {"asset": a["asset"], "segments": [{"start": x["start"], "end": x["end"], "text": x["text"][:80]} for x in sorted(h, key=lambda r: r["start"])]}


@mcp.tool()
def cut_by_text(project: str, path: str, remove: list[str], pad_s: float = 0.05, track: str = "V1") -> dict:
    """Edit video by editing its transcript: remove every spoken occurrence of the given words/phrases (fillers like "um", "you know", or a sentence that
    should go) and place the remaining speech on the timeline as continuous clips. Transcribes locally. Returns what was cut."""
    tr = transcribe(path)
    ws = tr["words"]
    norm = lambda s: re.sub(r"[^a-z0-9' ]", "", s.lower()).strip()
    toks = [norm(w["w"]) for w in ws]
    kill = [False] * len(ws)
    for ph in remove:
        parts = norm(ph).split()
        for i in range(len(ws) - len(parts) + 1):
            if toks[i:i + len(parts)] == parts:
                for j in range(i, i + len(parts)):
                    kill[j] = True
    a = ingest(project, path)
    if a["kind"] == "audio" and track.startswith("V"):
        track = "A1"   # audio-only source: no picture track
    pr = probe(str(Path(path).expanduser()))
    keep, st, cut = [], 0.0, []
    for i, w in enumerate(ws):
        if kill[i]:
            keep.append((st, max(st, w["s"] - pad_s)))
            st = w["e"] + pad_s
            cut.append(w["w"])
    keep.append((st, pr["dur"]))
    n = 0
    for s, e in keep:
        if e - s > 0.15:
            add_clip(project, a["asset"], track, in_s=round(s, 3), dur_s=round(e - s, 3))
            n += 1
    return {"asset": a["asset"], "clips": n, "removed_words": cut}


# ============================================================ multicam sync, colour match
@mcp.tool()
def sync_offset(ref: str, other: str, max_s: float = 90) -> dict:
    """How far `other` is shifted from `ref`, found by matching their audio (works for two cameras or a camera + a separate recorder filming the same
    event). offset_s > 0 means other starts that many seconds AFTER ref's start: put it at start_s=offset_s on the timeline. confidence is 0..1;
    below about 0.5 treat the result as unreliable (nothing shared to match)."""
    import numpy as np

    def load_audio(p):
        r = subprocess.run([exe("ffmpeg"), "-v", "error", "-i", str(Path(p).expanduser()), "-t", str(max_s), "-vn", "-ac", "1", "-ar", "8000", "-f", "f32le", "-"], capture_output=True, timeout=300)
        x = np.frombuffer(r.stdout, dtype=np.float32)
        if x.size < 8000:
            raise ValueError(f"no usable audio in {p}")
        x = np.abs(np.diff(x, prepend=0))   # emphasise transients, less sensitive to level and hum
        return x - x.mean()
    a, b = load_audio(ref), load_audio(other)
    n = 1 << (len(a) + len(b)).bit_length()
    cc = np.fft.irfft(np.fft.rfft(a, n) * np.conj(np.fft.rfft(b, n)), n)
    cc = np.concatenate([cc[-(len(b) - 1):], cc[:len(a)]])
    k = int(np.argmax(cc))
    lag = k - (len(b) - 1)
    z = float((cc[k] - cc.mean()) / (cc.std() + 1e-9))   # how far the best match stands above the noise of all other shifts
    return {"offset_s": round(lag / 8000, 3), "confidence": round(min(1.0, max(0.0, (z - 8) / 25)), 2), "peak_sigma": round(z, 1)}


@mcp.tool()
def match_color(project: str, clip: str, reference: str, ref_at_s: float = 1.0) -> dict:
    """Make a clip's look match a reference shot (a photo, or a frame of a video): adjusts brightness, contrast and saturation so the two read as the same
    scene. Use it so shots from different cameras or times of day cut together."""
    p = load(project)
    _, c = find_clip(p, clip)
    a = p["assets"][c["asset"]]

    def stats(path, t):
        pr = probe(path)
        o = _frames_at(path, [0.0 if pr["kind"] == "image" else t], 640)[0]
        r = run([exe("ffmpeg"), "-hide_banner", "-i", o, "-vf", "signalstats,metadata=print:file=-", "-f", "null", "-"])
        g = lambda k: float((re.search(k + r"=([\d.]+)", r.stdout) or [0, 0])[1])
        return g("YAVG"), g("YHIGH") - g("YLOW"), g("SATAVG")
    ry, rc, rs = stats(str(Path(reference).expanduser()), ref_at_s)
    cy, cc_, cs = stats(a["path"], secs(p, c.get("in", 0)) + 0.5)
    br = max(-0.25, min(0.25, (ry - cy) / 255))
    ct = max(0.6, min(1.6, rc / max(cc_, 1)))
    sa = max(0.5, min(1.8, rs / max(cs, 1)))
    c["filters"].append({"service": "avfilter.eq", "kid": "avfilter.eq", "params": {"av.brightness": fnum(br), "av.contrast": fnum(ct), "av.saturation": fnum(sa)}})
    save(p)
    return {"brightness": round(br, 3), "contrast": round(ct, 2), "saturation": round(sa, 2)}


# ============================================================ HyperFrames bridge (HTML/CSS/GSAP motion graphics)
HF_CLI = Path.home() / ".claude" / "skills" / "hyperframes" / "scripts" / "plugin-cli.mjs"


@mcp.tool()
def hf_overlay(project: str, html: str, dur_s: float, at_s: float = 0, name: str = "hf", fps: int = 30, place_clip: bool = True) -> dict:
    """Render an HTML/CSS/GSAP motion graphic with HyperFrames into a TRANSPARENT clip and place it on the timeline. Best for typography, titles with real
    fonts and gradients, UI cards, charts, stat count-ups, maps, lower thirds: anything a web page does well. (EffectCraft is better for light, glow,
    flares, masks and effects ON footage; this is better for text and data graphics.) `html` is a full HyperFrames composition (root element with
    data-composition-id, data-width/height/duration, a paused GSAP timeline in window.__timelines; see the hyperframes-core skill). Keep the root
    background transparent. Needs node and the hyperframes skills installed; the page loads GSAP from a CDN, so it needs internet."""
    if not HF_CLI.is_file():
        raise RuntimeError("HyperFrames skills not installed (~/.claude/skills/hyperframes). Install them, or use ec_script instead.")
    p = load(project)
    d = pdir(project) / "hf" / re.sub(r"[^A-Za-z0-9_-]", "_", name)
    d.mkdir(parents=True, exist_ok=True)
    (d / "index.html").write_text(html)
    for f, body in (("hyperframes.json", '{"$schema":"https://hyperframes.heygen.com/schema/hyperframes.json"}'), ("meta.json", json.dumps({"id": name, "name": name}))):
        if not (d / f).exists():
            (d / f).write_text(body)
    out = d / f"{name}.mov"
    env = {**os.environ, "HYPERFRAMES_NO_TELEMETRY": "1", "DO_NOT_TRACK": "1"}
    r = subprocess.run(["node", str(HF_CLI), "render", "--format", "mov", "-o", str(out), "--quiet", "--fps", str(fps)], cwd=d, capture_output=True, text=True, timeout=900, env=env)
    if r.returncode or not out.exists():
        raise RuntimeError("hyperframes render failed: " + (r.stderr or r.stdout)[-500:])
    a = ingest(project, str(out), name)
    res = {"asset": a["asset"], "file": str(out)}
    if place_clip:
        res["clip"] = _ec_place(project, a["asset"], at_s, dur_s)
    return res



# ============================================================ version control for timelines (git for video projects)
import copy
import sqlite3
import time as _time

TENX = Path(os.environ.get("TENX_HOME", Path.home() / ".10xeditor"))


def _vcd(project: str) -> Path:
    d = pdir(project) / "_vc" / "objects"
    d.mkdir(parents=True, exist_ok=True)
    return d.parent


def _canon(p: dict) -> str:
    return json.dumps({k: v for k, v in p.items() if k != "rev"}, sort_keys=True)


def _vc_state(project: str) -> dict:
    f = _vcd(project) / "state.json"
    return json.loads(f.read_text()) if f.exists() else {"head": "main", "branches": {}, "commits": {}}


def _vc_save(project: str, st: dict) -> None:
    (_vcd(project) / "state.json").write_text(json.dumps(st, indent=1))


def _vc_cid(st: dict, ref: str) -> str:
    if ref == "HEAD":
        ref = st["head"]
    if ref in st["branches"]:
        return st["branches"][ref]
    m = [c for c in st["commits"] if c.startswith(ref)]
    if len(m) == 1:
        return m[0]
    raise ValueError(f"unknown ref '{ref}'. Branches: {list(st['branches']) or 'none (vc_commit first)'}")


def _vc_get(project: str, st: dict, ref: str) -> dict:
    if ref == "working":
        return load(project)
    h = st["commits"][_vc_cid(st, ref)]["hash"]
    return json.loads((_vcd(project) / "objects" / f"{h}.json").read_text())


def _vc_commit_obj(project: str, st: dict, p: dict, message: str, parents: list, branch: str) -> str:
    c = _canon(p)
    h = hashlib.sha1(c.encode()).hexdigest()[:16]
    (_vcd(project) / "objects" / f"{h}.json").write_text(c)
    cid = hashlib.sha1((h + str(parents) + str(_time.time())).encode()).hexdigest()[:8]
    st["commits"][cid] = {"hash": h, "parents": parents, "branch": branch, "message": message, "time": int(_time.time())}
    st["branches"][branch] = cid
    _vc_save(project, st)
    return cid


@mcp.tool()
def vc_commit(project: str, message: str) -> dict:
    """Save a named snapshot of the whole timeline (like git commit). Do it before a risky change and after each finished stage, so you can compare,
    branch, restore or merge later. Cheap: a snapshot is one small JSON file."""
    p = load(project)
    st = _vc_state(project)
    br = st["head"]
    parent = st["branches"].get(br)
    if parent and st["commits"][parent]["hash"] == hashlib.sha1(_canon(p).encode()).hexdigest()[:16]:
        return {"commit": parent, "branch": br, "note": "nothing changed since the last commit"}
    return {"commit": _vc_commit_obj(project, st, p, message, [parent] if parent else [], br), "branch": br, "message": message}


@mcp.tool()
def vc_log(project: str, limit: int = 15) -> dict:
    """History of the current branch (newest first), plus all branches and whether there are uncommitted changes."""
    st = _vc_state(project)
    cid = st["branches"].get(st["head"])
    out = []
    while cid and len(out) < limit:
        c = st["commits"][cid]
        out.append({"commit": cid, "message": c["message"], "when": _time.strftime("%Y-%m-%d %H:%M", _time.localtime(c["time"])), "merge": len(c["parents"]) > 1})
        cid = c["parents"][0] if c["parents"] else None
    dirty = None
    if st["branches"].get(st["head"]):
        dirty = hashlib.sha1(_canon(load(project)).encode()).hexdigest()[:16] != st["commits"][st["branches"][st["head"]]]["hash"]
    return {"branch": st["head"], "branches": {b: c for b, c in st["branches"].items()}, "uncommitted_changes": dirty, "log": out}


def _flat(p: dict) -> dict:
    clips = {}
    for t in p["tracks"]:
        for c in t["clips"]:
            clips[c["id"]] = {**c, "track": t["name"]}
    meta = {k: v for k, v in p.items() if k not in ("tracks", "assets", "rev")}
    return {"clips": clips, "assets": p["assets"], "tracks": {t["name"]: t["kind"] for t in p["tracks"]}, "meta": meta}


def _same(a, b) -> bool:
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def _describe(p: dict, a: dict | None, b: dict | None, cid: str) -> list[str]:
    S = lambda fr: f"{secs(p, fr)}s"
    if a is None:
        return [f"{cid} added on {b['track']} at {S(b['start'])} for {S(b['dur'])}" + (f" ({p['assets'].get(b.get('asset'), {}).get('name', b.get('asset'))})" if b.get("asset") else " (text/graphic)")]
    if b is None:
        return [f"{cid} removed (was on {a['track']} at {S(a['start'])})"]
    out = []
    if a["track"] != b["track"]:
        out.append(f"{cid} moved to track {b['track']}")
    if a["start"] != b["start"]:
        out.append(f"{cid} moved {S(a['start'])} -> {S(b['start'])}")
    if a["dur"] != b["dur"]:
        out.append(f"{cid} length {S(a['dur'])} -> {S(b['dur'])}")
    if a.get("in") != b.get("in"):
        out.append(f"{cid} in-point {S(a.get('in', 0))} -> {S(b.get('in', 0))}")
    if a.get("asset") != b.get("asset"):
        out.append(f"{cid} source {a.get('asset')} -> {b.get('asset')}")
    fa, fb = [f.get("kid") or f["service"] for f in a["filters"]], [f.get("kid") or f["service"] for f in b["filters"]]
    if not _same(a["filters"], b["filters"]):
        add, rem = [x for x in fb if x not in fa], [x for x in fa if x not in fb]
        out.append(f"{cid} effects" + (f" +{'+'.join(add)}" if add else "") + (f" -{'-'.join(rem)}" if rem else "") + ("" if add or rem else " settings changed"))
    for k in sorted(set(a) | set(b)):
        if k not in ("track", "start", "dur", "in", "asset", "filters", "id") and a.get(k) != b.get(k):
            out.append(f"{cid} {k} changed")
    return out


@mcp.tool()
def vc_diff(project: str, a: str = "HEAD", b: str = "working") -> dict:
    """What changed between two versions of the timeline, in plain words: clips added, removed, moved, retimed, re-sourced, effects changed, plus project
    settings. a and b can be a commit id, a branch name, "HEAD" or "working" (the current state)."""
    st = _vc_state(project)
    pa, pb = _vc_get(project, st, a), _vc_get(project, st, b)
    fa, fb = _flat(pa), _flat(pb)
    ch = []
    for cid in sorted(set(fa["clips"]) | set(fb["clips"]), key=lambda x: (len(x), x)):
        ca, cb = fa["clips"].get(cid), fb["clips"].get(cid)
        if not _same(ca, cb):
            ch += _describe(pb, ca, cb, cid)
    for aid in sorted(set(fa["assets"]) | set(fb["assets"])):
        if aid not in fa["assets"]:
            ch.append(f"asset {aid} added ({fb['assets'][aid].get('name')})")
        elif aid not in fb["assets"]:
            ch.append(f"asset {aid} removed")
    for k in sorted(set(fa["meta"]) | set(fb["meta"])):
        if k != "next" and fa["meta"].get(k) != fb["meta"].get(k):
            ch.append(f"{k}: {fa['meta'].get(k)} -> {fb['meta'].get(k)}")
    return {"from": a, "to": b, "changes": ch, "identical": not ch}


@mcp.tool()
def vc_branch(project: str, name: str, from_ref: str = "HEAD") -> dict:
    """Create a branch (a parallel version of the edit) from a commit or branch. Try a different cut, grade or music on a branch without touching the
    main one. Switch with vc_checkout, bring it back with vc_merge."""
    st = _vc_state(project)
    if name in st["branches"]:
        raise ValueError(f"branch '{name}' exists")
    st["branches"][name] = _vc_cid(st, from_ref)
    _vc_save(project, st)
    return {"branch": name, "at": st["branches"][name]}


@mcp.tool()
def vc_checkout(project: str, ref: str, force: bool = False) -> dict:
    """Switch to a branch (or restore an old commit as the working timeline). Refuses to overwrite uncommitted changes unless force=True, so commit first."""
    st = _vc_state(project)
    cur = load(project)
    tip = st["branches"].get(st["head"])
    if tip and not force and hashlib.sha1(_canon(cur).encode()).hexdigest()[:16] != st["commits"][tip]["hash"]:
        raise ValueError("uncommitted changes: vc_commit first, or force=True to discard them")
    snap = _vc_get(project, st, ref)
    if ref in st["branches"]:
        st["head"] = ref
        _vc_save(project, st)
    snap["rev"] = cur["rev"]
    save(snap)
    return {"on": st["head"], "restored": ref}


def _vc_ancestors(st: dict, cid: str) -> list:
    seen, q = [], [cid]
    while q:
        c = q.pop(0)
        if c and c not in seen:
            seen.append(c)
            q += st["commits"][c]["parents"]
    return seen


@mcp.tool()
def vc_merge(project: str, other: str, message: str | None = None, prefer: str = "ours") -> dict:
    """Merge another branch into the current one (three-way, per clip and per field, like git). Changes made on only one side are kept; edits to
    DIFFERENT parts of the same clip combine (e.g. you moved it, they added an effect); the same field changed both ways is a conflict, resolved
    with prefer="ours" or "theirs" and listed so you can review it. New clips on both sides are all kept (ids renumbered). Clips that end up
    overlapping on one track are reported, not silently fixed. Commit your work first."""
    st = _vc_state(project)
    cur = load(project)
    ours_id, theirs_id = st["branches"][st["head"]], _vc_cid(st, other)
    if hashlib.sha1(_canon(cur).encode()).hexdigest()[:16] != st["commits"][ours_id]["hash"]:
        raise ValueError("uncommitted changes: vc_commit first")
    anc = _vc_ancestors(st, ours_id)
    if theirs_id in anc:
        return {"merged": False, "note": "already up to date"}
    base_id = next((c for c in _vc_ancestors(st, theirs_id) if c in anc), None)
    if base_id == ours_id:   # fast-forward
        snap = _vc_get(project, st, other)
        snap["rev"] = cur["rev"]
        save(snap)
        st["branches"][st["head"]] = theirs_id
        _vc_save(project, st)
        return {"merged": True, "fast_forward": True, "now_at": theirs_id}
    if base_id is None:
        raise ValueError("branches share no history")
    PB, PO, PT = (_vc_get(project, st, x) for x in (base_id, ours_id, theirs_id))
    B, O, T = _flat(PB), _flat(PO), _flat(PT)
    nxt = max(PO.get("next", 1), PT.get("next", 1))
    counter = [nxt]

    def new_id(pre):
        counter[0] += 1
        return f"{pre}{counter[0]}"
    conflicts, remap = [], {}
    # ids created independently on both sides (same id, different content) -> renumber theirs
    for cid, c in list(T["clips"].items()):
        if cid not in B["clips"] and cid in O["clips"] and not _same(c, O["clips"][cid]):
            remap[cid] = new_id("c")
    for aid, a in T["assets"].items():
        if aid not in B["assets"] and aid in O["assets"] and not _same(a, O["assets"][aid]):
            remap[aid] = new_id("a")
    grp_t = {c.get("group") for i, c in T["clips"].items() if i not in B["clips"] and c.get("group")}
    grp_o = {c.get("group") for c in O["clips"].values() if c.get("group")}
    for g in grp_t & grp_o:
        remap[g] = new_id("g")
    if remap:
        def rm(x):
            if isinstance(x, str):
                return remap.get(x, x)
            if isinstance(x, list):
                return [rm(i) for i in x]
            if isinstance(x, dict):
                return {k: rm(v) for k, v in x.items()}
            return x
        T = {"clips": {remap.get(i, i): rm(c) for i, c in T["clips"].items()},
             "assets": {remap.get(i, i): a for i, a in T["assets"].items()}, "tracks": T["tracks"], "meta": T["meta"]}
        for i in list(T["clips"]):
            T["clips"][i]["id"] = i
    merged = {}
    for cid in set(B["clips"]) | set(O["clips"]) | set(T["clips"]):
        b, o, t = B["clips"].get(cid), O["clips"].get(cid), T["clips"].get(cid)
        if _same(o, t):
            res = o
        elif _same(b, o):
            res = t
        elif _same(b, t):
            res = o
        elif o is None or t is None:
            res = (o if prefer != "theirs" else t)
            conflicts.append({"clip": cid, "what": "deleted on one side, edited on the other", "kept": "ours" if prefer != "theirs" else "theirs"})
        else:
            res = dict(o)
            for k in set(o) | set(t) | set(b or {}):
                ov, tv, bv = o.get(k), t.get(k), (b or {}).get(k)
                if _same(ov, tv) or _same(bv, tv):
                    continue
                if _same(bv, ov):
                    res[k] = tv
                else:
                    conflicts.append({"clip": cid, "field": k, "ours": ov if k != "filters" else "effects", "theirs": tv if k != "filters" else "effects", "kept": prefer if prefer == "theirs" else "ours"})
                    if prefer == "theirs":
                        res[k] = tv
        if res is not None:
            merged[cid] = res
    out = copy.deepcopy(PO)
    for k in set(O["meta"]) | set(T["meta"]):
        if k in ("next",):
            continue
        b, o, t = B["meta"].get(k), O["meta"].get(k), T["meta"].get(k)
        if not _same(o, t) and not _same(b, t):
            if _same(b, o):
                out[k] = t
            else:
                conflicts.append({"setting": k, "ours": o, "theirs": t, "kept": prefer})
                if prefer == "theirs":
                    out[k] = t
    out["next"] = counter[0] + 1
    assets = dict(PO["assets"])
    for aid, a in T["assets"].items():
        assets.setdefault(aid, a)
    out["assets"] = assets
    tr = {t["name"]: {"name": t["name"], "kind": t["kind"], "clips": []} for t in PO["tracks"]}
    for name, kind in T["tracks"].items():
        tr.setdefault(name, {**next(t for t in PT["tracks"] if t["name"] == name), "clips": []})
    for cid, c in merged.items():
        c = dict(c)
        tn = c.pop("track")
        tr.setdefault(tn, {"name": tn, "kind": "video", "clips": []})["clips"].append(c)
    overlaps = []
    for t in tr.values():
        t["clips"].sort(key=lambda c: c["start"])
        for x, y in zip(t["clips"], t["clips"][1:]):
            if y["start"] < x["start"] + x["dur"] and t["kind"] == "video":
                overlaps.append({"track": t["name"], "clips": [x["id"], y["id"]], "at_s": secs(out, y["start"])})
    out["tracks"] = list(tr.values())
    out["rev"] = cur["rev"]
    save(out)
    cid = _vc_commit_obj(project, st, load(project), message or f"merge {other} into {st['head']}", [ours_id, theirs_id], st["head"])
    return {"merged": True, "commit": cid, "conflicts": conflicts, "overlaps": overlaps, "renumbered": remap,
            "note": "overlapping clips on one track need a manual fix (move_clip)" if overlaps else None}


# ============================================================ searchable footage ("grep for video")
IDX = TENX / "media_index.db"
_MEDIA_EXT = {".mp4", ".mov", ".mkv", ".webm", ".m4v", ".jpg", ".jpeg", ".png", ".heic", ".webp"}


def _idb():
    IDX.parent.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(IDX)
    con.execute("create virtual table if not exists docs using fts5(path unindexed, t0 unindexed, t1 unindexed, text, tokenize='porter')")
    con.execute("create table if not exists files(path text primary key, mtime real, dur real, w int, h int)")
    return con


@mcp.tool()
def index_media(paths: list[str], every_s: float = 3.0, max_frames: int = 12, transcribe_speech: bool = True, force: bool = False) -> dict:
    """Build a searchable index of your footage so you can find a shot by describing it (see search_footage). For each clip it records, per few seconds:
    what Apple Vision sees (objects, scene, people, faces), any on-screen text (OCR), the sound class (speech / music / laughter ...) and, where
    someone speaks, the words. All on-device and free; stored in ~/.10xeditor/media_index.db. Re-running skips files that have not changed.
    paths = files or folders."""
    files = []
    for p in paths:
        q = Path(p).expanduser()
        files += [f for f in (sorted(q.rglob("*")) if q.is_dir() else [q]) if f.suffix.lower() in _MEDIA_EXT]
    con = _idb()
    done = skipped = 0
    for f in files:
        mt = f.stat().st_mtime
        row = con.execute("select mtime from files where path=?", (str(f),)).fetchone()
        if row and row[0] == mt and not force:
            skipped += 1
            continue
        try:
            pr = probe(str(f))
        except Exception:
            continue
        con.execute("delete from docs where path=?", (str(f),))
        orient = "vertical portrait" if pr["h"] > pr["w"] else "landscape wide"
        if pr["kind"] == "image":
            times, win = [0.0], 0.0
        else:
            n = max(1, min(max_frames, int(pr["dur"] / every_s) or 1))
            times = [round(pr["dur"] * (i + 0.5) / n, 2) for i in range(n)]
            win = pr["dur"] / n / 2
        frs = _frames_at(str(f), times, 640) if pr["kind"] != "image" else [str(f)]
        an = _apple("analyze", *frs) if frs else []
        for t, fr, a in zip(times, frs, an):
            bits = list(a.get("labels", []))
            if a.get("people"):
                bits += ["person", "people"] * 1 + ([f"{len(a['people'])} people"] if len(a["people"]) > 1 else [])
            if a.get("faces"):
                bits += ["face", "closeup" if max(b[2] for b in a["faces"]) > 0.25 else "faces"]
            try:
                ocr = " ".join(o["text"] for o in _apple("ocr", fr))[:200]
            except Exception:
                ocr = ""
            txt = f"{' '.join(bits)} {orient} {'text: ' + ocr if ocr else ''}"
            con.execute("insert into docs values (?,?,?,?)", (str(f), max(0, t - win), t + win, txt))
        if pr["kind"] == "video" and pr["has_audio"]:
            try:
                snd = apple_sound(str(f))
                con.execute("insert into docs values (?,?,?,?)", (str(f), 0, pr["dur"], "sound: " + " ".join(snd["seconds_by_class"])))
                if transcribe_speech and snd["seconds_by_class"].get("speech", 0) >= 3:
                    ws = transcribe(str(f))["words"]
                    for i in range(0, len(ws), 24):
                        g = ws[i:i + 24]
                        con.execute("insert into docs values (?,?,?,?)", (str(f), g[0]["s"], g[-1]["e"], "said: " + " ".join(w["w"] for w in g)))
            except Exception:
                pass
        con.execute("insert or replace into files values (?,?,?,?,?)", (str(f), mt, pr["dur"], pr["w"], pr["h"]))
        con.commit()
        done += 1
    n = con.execute("select count(*) from files").fetchone()[0]
    con.close()
    return {"indexed_now": done, "unchanged": skipped, "total_files_in_index": n}


@mcp.tool()
def search_footage(query: str, limit: int = 8, expand: bool = True) -> dict:
    """Find shots by describing them: "people laughing", "red car outdoors", "someone says secret", "vertical closeup with text". Searches what was seen, read
    on screen, heard and said (needs index_media first). expand=True also asks Apple's on-device model for related words, so "automobile" finds "car".
    Returns file, start/end seconds and why it matched; feed straight to add_clip(in_s=start_s)."""
    words = re.findall(r"[A-Za-z0-9']+", query.lower())
    if not words:
        raise ValueError("empty query")
    extra = []
    if expand and APPLE.is_file():
        try:
            t = _apple("ask", f"Give 6 short single-word synonyms or visually related words for: {query}. Reply with only the words separated by commas.", timeout=60)["text"]
            extra = [w for w in re.findall(r"[a-z]{3,}", t.lower()) if w not in words][:6]
        except Exception:
            pass
    extra = list(dict.fromkeys(extra))
    con = _idb()
    total = con.execute("select count(*) from files").fetchone()[0]
    out, seen = [], set()

    def run_q(terms, tag):
        q = " OR ".join(f'"{w}"*' if tag == "match" else f'"{w}"' for w in terms)
        for path, t0, t1, text, sc in con.execute("select path, t0, t1, text, bm25(docs) from docs where docs match ? order by 5 limit ?", (q, limit * 4)):
            k = (path, int(float(t0) // 3))
            if k in seen or len(out) >= limit:
                continue
            seen.add(k)
            out.append({"file": path, "start_s": round(float(t0), 2), "end_s": round(float(t1), 2), "why": text.strip()[:140], "score": round(-sc, 2), "via": tag})
    run_q(words, "match")
    if extra and len(out) < limit:
        run_q(extra, "synonym")
    con.close()
    return {"query": query, "also_tried": extra, "results": out, "files_in_index": total}


# ============================================================ style references: decompose, choose what to borrow
@mcp.tool()
def decompose_style(path: str, name: str | None = None) -> dict:
    """Break a reference video into separate, individually reusable attributes so you can borrow some and ignore others: pacing (shot lengths, cuts/min),
    beat_sync (does it cut on the music's beat), transitions (hard cut vs flash), look (brightness, saturation, contrast), audio (loudness, what is
    heard), text (how much on-screen text, where, how big, example strings) and fades. Give `name` to save it (then apply_style(project, name,
    attrs=[...]) uses only what you pick). Not detected: camera moves, exact fonts (the report says what to substitute)."""
    src = str(Path(path).expanduser())
    st = extract_style(src, name or "_tmp_style")
    a = _analyze(src, 0.3)
    cuts = [s["start"] for s in a["shots"][1:] if s["end"] - s["start"] >= 0.15]
    ff = exe("ffmpeg")
    kinds = {"hard": 0, "flash": 0}
    for c in cuts[:60]:
        r = run([ff, "-hide_banner", "-ss", str(max(0, c - 0.15)), "-t", "0.3", "-i", src, "-vf", "fps=30,scale=160:-2,signalstats,metadata=print:file=-", "-an", "-f", "null", "-"], 60)
        y = [float(v) for v in re.findall(r"YAVG=([\d.]+)", r.stdout)]
        if len(y) >= 5 and max(y) - sorted(y)[len(y) // 2] > 28:
            kinds["flash"] += 1
        else:
            kinds["hard"] += 1
    beat = None
    if a["has_audio"]:
        try:
            b = _beats(src, 0, None)
            bt = b["beats_s"]
            if bt and cuts:
                near = sum(1 for c in cuts if min(abs(c - x) for x in bt) <= 0.07)
                beat = {"bpm": b.get("bpm"), "cuts_on_beat_pct": round(100 * near / len(cuts))}
        except Exception:
            pass
    sounds = None
    try:
        sounds = apple_sound(src)["seconds_by_class"] if a["has_audio"] else None
    except Exception:
        pass
    n = max(1, min(18, int(a["dur_s"])))
    tm = [round(a["dur_s"] * (i + 0.5) / n, 2) for i in range(n)]
    boxes, hits, strings = [], 0, []
    for f in _frames_at(src, tm, 720):
        try:
            o = _apple("ocr", f)
        except Exception:
            o = []
        if o:
            hits += 1
            boxes += [x["box"] for x in o]
            strings += [x["text"] for x in o]
    text = {"frames_with_text_pct": round(100 * hits / n), "typical_height_pct": round(100 * sorted(b[3] for b in boxes)[len(boxes) // 2], 1) if boxes else None,
            "vertical_position": (lambda y: "top" if y < 0.33 else "middle" if y < 0.66 else "bottom")(sorted(b[1] for b in boxes)[len(boxes) // 2]) if boxes else None,
            "examples": [x for x in dict.fromkeys(strings) if len(re.sub(r"[^A-Za-z]", "", x)) >= 4 and sum(c.isalpha() for c in x) >= 0.7 * len(x)][:5], "font": "not identifiable: pick the closest installed bold sans, or add_title styles" if boxes else None}
    d = {"pacing": {"avg_shot_s": st["avg_shot_s"], "cuts_per_min": st["cuts_per_min"], "shot_pattern_s": st["shot_pattern_s"][:40]},
         "beat_sync": beat, "transitions": kinds, "look": {"brightness": st["brightness"], "saturation": st["saturation"]},
         "audio": {"lufs": st["lufs"], "heard": sounds}, "text": text, "fades": {"in": st["fade_in"], "out": st["fade_out"]},
         "not_detected": ["camera movement", "exact font"]}
    if name:
        f = STYLES / f"{re.sub(r'[^A-Za-z0-9_-]', '_', name)}.json"
        s = json.loads(f.read_text())
        s["decomposed"] = d
        f.write_text(json.dumps(s, indent=1))
    else:
        (STYLES / "_tmp_style.json").unlink(missing_ok=True)
    return d


# ============================================================ memory: explicit preferences, learned taste, brands
MEMF = TENX / "memory.json"


def _mem() -> dict:
    return json.loads(MEMF.read_text()) if MEMF.exists() else {"prefs": {}, "events": [], "brands": {}}


def _memsave(m: dict) -> None:
    MEMF.parent.mkdir(parents=True, exist_ok=True)
    MEMF.write_text(json.dumps(m, indent=1))


def _auto_log(cat: str, val) -> None:
    try:
        m = _mem()
        m["events"].append({"t": int(_time.time()), "cat": cat, "val": str(val), "scope": "me"})
        _memsave({**m, "events": m["events"][-3000:]})
    except Exception:
        pass


@mcp.tool()
def remember(key: str, value: str, scope: str = "me") -> dict:
    """Store an explicit preference ("captions: bold yellow active word", "never use glitch transitions", "always -14 LUFS"). scope = "me" (default), or a
    team/brand name such as "brand:acme" or "team". recall() merges scopes; earlier scopes win."""
    m = _mem()
    m["prefs"].setdefault(scope, {})[key] = {"value": value, "t": int(_time.time())}
    _memsave(m)
    return {"saved": f"{scope}/{key}"}


@mcp.tool()
def recall(scopes: list[str] | None = None) -> dict:
    """All remembered preferences, merged across scopes (list order = precedence, first wins, e.g. ["brand:acme", "team", "me"]). Where scopes disagree,
    the conflict is listed so you can tell the user which won. Check this at the start of every edit."""
    m = _mem()
    scopes = scopes or list(m["prefs"])
    merged, conflicts = {}, []
    for sc in scopes:
        for k, v in m["prefs"].get(sc, {}).items():
            if k in merged and merged[k]["value"] != v["value"]:
                conflicts.append({"key": k, "used": f"{merged[k]['scope']}: {merged[k]['value']}", "overridden": f"{sc}: {v['value']}"})
            merged.setdefault(k, {"value": v["value"], "scope": sc})
    return {"preferences": merged, "conflicts": conflicts, "scopes": scopes}


@mcp.tool()
def log_choice(category: str, value: str, scope: str = "me") -> dict:
    """Record a style choice that was kept (category like transition, caption_style, grade, cut_density, music_genre). Some tools log automatically;
    call this for the rest after an edit the user accepted. taste_profile() learns from these."""
    m = _mem()
    m["events"].append({"t": int(_time.time()), "cat": category, "val": value, "scope": scope})
    _memsave(m)
    return {"logged": f"{category}={value}"}


@mcp.tool()
def taste_profile(scope: str = "me", half_life_days: float = 45, min_events: int = 4) -> dict:
    """What this creator actually favours, learned from logged choices with recent ones weighing more (half-life 45 days, so old habits fade). Per
    category: the top value and its share, the runner-up, whether the latest choices drift away from it, and whether to apply it silently ("use") or
    still ask ("ask")."""
    m = _mem()
    now = _time.time()
    cats: dict = {}
    for e in m["events"]:
        if e["scope"] == scope:
            cats.setdefault(e["cat"], []).append(e)
    out = {}
    for c, ev in cats.items():
        w: dict = {}
        for e in ev:
            w[e["val"]] = w.get(e["val"], 0) + 0.5 ** ((now - e["t"]) / 86400 / half_life_days)
        tot = sum(w.values())
        ranked = sorted(w.items(), key=lambda kv: -kv[1])
        top = ranked[0][0]
        last = [e["val"] for e in ev[-3:]]
        share = ranked[0][1] / tot
        out[c] = {"top": top, "share": round(share, 2), "runner_up": ranked[1][0] if len(ranked) > 1 else None, "n": len(ev),
                  "drifting": len(ev) >= 4 and last.count(top) == 0, "action": "use" if share >= 0.6 and len(ev) >= min_events and last.count(top) > 0 else "ask"}
    return {"scope": scope, "profile": out}


@mcp.tool()
def set_brand(name: str, colors: list[str] | None = None, fonts: list[str] | None = None, caption_style: str | None = None, music_mood: str | None = None,
              logo: str | None = None, notes: str | None = None) -> dict:
    """Save a brand kit (palette hex codes, fonts, caption style, music mood, logo file, free-form rules). Use scope "brand:<name>" with remember/recall so
    it outranks personal taste. get_brand returns it for any edit made for that brand."""
    m = _mem()
    m["brands"][name] = {k: v for k, v in dict(colors=colors, fonts=fonts, caption_style=caption_style, music_mood=music_mood, logo=logo, notes=notes).items() if v}
    _memsave(m)
    return {"brand": name, "saved": m["brands"][name]}


@mcp.tool()
def get_brand(name: str | None = None) -> dict:
    """One brand kit, or the list of saved brands."""
    m = _mem()
    return {"brand": m["brands"].get(name)} if name else {"brands": list(m["brands"])}


# ============================================================ verification: an editor's review, beyond technical QC
@mcp.tool()
def review_edit(path: str, brand: str | None = None) -> dict:
    """Review a finished video like an editor would, not just technically (use qc_render for glitches). Scores 0-100 and lists findings, each with the
    fix: HOOK (is something happening in the first 2 s: a person, motion, text, a good frame), PACING (shot lengths, long dead shots, variety),
    BEAT (cuts on the music's beat), TEXT (captions in UI-covered zones, too small), LOOK (frames that dip in quality), ENDING (abrupt or clean) and,
    when brand=<name> is given, whether the brand's rules are visible. Heuristics from on-device analysis: it cannot judge story or humour, and it
    is not trained on engagement data."""
    src = str(Path(path).expanduser())
    pr = probe(src)
    if pr["kind"] != "video":
        raise ValueError("review_edit needs a video")
    d = pr["dur"]
    a = _analyze(src, 0.3)
    lens = [s["end"] - s["start"] for s in a["shots"] if s["end"] - s["start"] >= 0.15]
    cuts = [s["start"] for s in a["shots"][1:] if s["end"] - s["start"] >= 0.15]
    n = max(4, min(24, int(d)))
    tm = [round(d * (i + 0.5) / n, 2) for i in range(n)]
    fr = _frames_at(src, tm, 720)
    an = _apple("analyze", *fr)
    F, scores = [], {}
    # HOOK
    early = [(t, x) for t, x in zip(tm, an) if t <= 2.0] or list(zip(tm, an))[:1]
    t_pers = any(x.get("faces") or x.get("people") for _, x in early)
    first_cut = cuts[0] if cuts else d
    ocr0 = []
    for f_, t in zip(fr, tm):
        if t <= 2.0:
            try:
                ocr0 += _apple("ocr", f_)
            except Exception:
                pass
    aes0 = max((x.get("aesthetic", 0) for _, x in early), default=0)
    hook = 25 * (first_cut <= 2.0) + 30 * t_pers + 20 * bool(ocr0) + 25 * min(1, aes0 / 0.45)
    scores["hook"] = round(hook)
    if hook < 50:
        F.append({"severity": "high", "what": "weak hook: nothing grabs in the first 2 s" + ("" if t_pers else " (no person in shot)") + ("" if ocr0 else ", no text") + ("" if first_cut <= 2 else f", first cut only at {first_cut:.1f}s"),
                  "fix": "open on the strongest shot (rank_shots), cut within 1-2 s, or add a punchy title"})
    # PACING
    if lens:
        avg = sum(lens) / len(lens)
        cv = (sum((x - avg) ** 2 for x in lens) / len(lens)) ** 0.5 / avg
        pace = 100
        if d < 60:
            pace -= min(40, abs(avg - 1.4) * 25)
            if max(lens[:-1] or lens) > 4.0:
                pace -= 20
                F.append({"severity": "med", "what": f"a {max(lens[:-1] or lens):.1f}s shot drags in a short video", "fix": "trim_clip it, speed it up, or cut away to another shot"})
        pace -= 20 if cv < 0.25 else 0
        if cv < 0.25 and len(lens) > 6:
            F.append({"severity": "low", "what": "every shot is nearly the same length: feels mechanical", "fix": "vary the rhythm: hold the hero shots longer, snap the rest"})
        scores["pacing"] = max(0, round(pace))
    # BEAT
    if a["has_audio"] and len(cuts) >= 5:
        try:
            bt = _beats(src, 0, None)["beats_s"]
            pct = round(100 * sum(1 for c in cuts if min(abs(c - x) for x in bt) <= 0.07) / len(cuts))
            scores["beat"] = min(100, pct + 20)
            if pct < 40:
                F.append({"severity": "med", "what": f"only {pct}% of cuts land on the beat", "fix": "beat_montage, or nudge cut points to detect_beats times"})
        except Exception:
            pass
    # TEXT (safe zones and size), portrait only. Only text that persists in the same place on 2+ sampled frames counts (captions persist; most
    # random OCR noise does not). Signage in the footage can also persist, so findings are worded as "could be signage".
    tx = 100
    if pr["h"] > pr["w"]:
        seen_t: dict = {}
        for f_, t in zip(fr, tm):
            try:
                for o in _apple("ocr", f_):
                    key = re.sub(r"[^a-z0-9]", "", o["text"].lower())
                    if len(key) >= 4 and sum(ch.isalpha() for ch in key) >= 0.7 * len(key):
                        x, y, w, h = o["box"]
                        seen_t.setdefault(key, []).append((t, y, h, o["text"]))
            except Exception:
                pass
        zone, tiny, persist = [], [], []
        for key, hits in seen_t.items():
            if len(hits) < 2 or max(h[0] for h in hits) - min(h[0] for h in hits) < 0.5:
                continue
            ys = [h[1] for h in hits]
            hs = [h[2] for h in hits]
            if max(ys) - min(ys) > 0.08:      # it moved around: scenery, not an overlay
                continue
            y, hh, txt, t0 = sum(ys) / len(ys), sum(hs) / len(hs), hits[0][3], hits[0][0]
            persist.append((y, t0, txt))
            if y + hh > 0.84 or y < 0.07:
                zone.append((t0, txt))
            elif hh < 0.022:
                tiny.append((t0, txt))
        if len(persist) >= 3 and max(p_[0] for p_ in persist) - min(p_[0] for p_ in persist) > 0.15:
            tx -= 12
            F.append({"severity": "med", "what": "on-screen text jumps between positions (" + ", ".join(f"{p_[2][:12]}@{round(p_[0] * 100)}%" for p_ in sorted(persist)[:3]) + "), unless it is signage in the footage", "fix": "captions and lower-thirds should hold ONE position for the whole video; pick it once and keep it"})
        for t0, txt in sorted(zone)[:3]:
            tx -= 15
            F.append({"severity": "med", "at_s": t0, "what": f"text '{txt[:24]}' sits in the zone the app UI covers (or it is signage in the footage)", "fix": "if it is your caption/title, move it into the middle 70% (y_pct 25-70)"})
        for t0, txt in sorted(tiny)[:2]:
            tx -= 8
            F.append({"severity": "low", "at_s": t0, "what": f"text '{txt[:24]}' is tiny on a phone (or it is signage in the footage)", "fix": "if it is your text, raise the font size"})
        scores["text"] = max(0, tx)
    # LOOK
    aes = [(t, x["aesthetic"]) for t, x in zip(tm, an) if "aesthetic" in x]
    if aes:
        m_ = sum(v for _, v in aes) / len(aes)
        low = [t for t, v in aes if v < m_ - 0.18]
        scores["look"] = max(0, round(100 - 12 * len(low)))
        if low:
            F.append({"severity": "low", "at_s": low[:4], "what": "weaker-looking frames than the rest of the edit", "fix": "swap those shots for better ones (rank_shots) or grade them to match"})
    # ENDING
    last = lens[-1] if lens else d
    fade = bool(a["fades_out_to_black"])
    scores["ending"] = 100 if fade or last >= 0.8 else 55
    if scores["ending"] < 100:
        F.append({"severity": "low", "what": "ends abruptly on a very short shot with no fade", "fix": "hold the last shot 1 s or fade(out)"})
    # BRAND
    if brand:
        b = _mem()["brands"].get(brand)
        if not b:
            F.append({"severity": "low", "what": f"no brand kit named '{brand}'", "fix": "set_brand first"})
        else:
            F.append({"severity": "info", "what": f"brand '{brand}' rules to check by eye: " + ", ".join(f"{k}={v}" for k, v in b.items() if k != "logo"), "fix": "compare against the storyboard"})
    # TECHNICAL
    try:
        q = qc_render(src)
        scores["technical"] = 100 if q["ok"] else max(0, 100 - 25 * len(q["issues"]))
        for i in q["issues"]:
            F.append({"severity": "high" if i["type"] in ("black_frames", "frozen_picture", "clipping") else "med", "at_s": i.get("at_s"), "what": i["type"].replace("_", " "), "fix": i["fix"]})
    except Exception:
        pass
    w = {"hook": 3, "pacing": 2, "beat": 1, "text": 1.5, "look": 1, "ending": 0.5, "technical": 2}
    tot = sum(w[k] for k in scores)
    overall = round(sum(scores[k] * w[k] for k in scores) / tot) if tot else None
    F.sort(key=lambda f: {"high": 0, "med": 1, "low": 2, "info": 3}[f["severity"]])
    return {"score": overall, "scores": scores, "findings": F, "stats": {"shots": len(lens), "avg_shot_s": round(sum(lens) / len(lens), 2) if lens else None, "dur_s": round(d, 1)},
            "note": "heuristic review from on-device analysis; it cannot judge story or humour"}


# ============================================================ context + next actions
@mcp.tool()
def project_context(project: str) -> dict:
    """Everything worth knowing about a project in ONE call, so you don't poke at it piece by piece: size, length, sources, per-track summary, gaps and
    overlaps, what is missing (music, voice, captions, loudness target, fades), version history state, the creator's learned taste and, last, a short
    list of sensible next actions with the tool to use."""
    p = load(project)
    S = lambda fr: round(secs(p, fr), 2)
    tracks, end, gaps, over = [], 0, [], []
    for t in p["tracks"]:
        cl = sorted(t["clips"], key=lambda c: c["start"])
        if cl:
            end = max(end, cl[-1]["start"] + cl[-1]["dur"])
        for x, y in zip(cl, cl[1:]):
            if y["start"] < x["start"] + x["dur"]:
                over.append({"track": t["name"], "clips": [x["id"], y["id"]]})
            elif t["name"] == "V1" and y["start"] > x["start"] + x["dur"]:
                gaps.append({"track": "V1", "at_s": S(x["start"] + x["dur"]), "len_s": S(y["start"] - x["start"] - x["dur"])})
        tracks.append({"track": t["name"], "kind": t["kind"], "clips": len(cl), "span_s": [S(cl[0]["start"]), S(cl[-1]["start"] + cl[-1]["dur"])] if cl else None})
    names = {t["name"] for t in p["tracks"] if t["clips"]}
    has = lambda pre: any(n.startswith(pre) for n in names)
    allf = [f.get("kid") or f["service"] for t in p["tracks"] for c in t["clips"] for f in c["filters"]]
    texts = sum(1 for t in p["tracks"] for c in t["clips"] if not c.get("asset"))
    st = _vc_state(project)
    miss = []
    if not has("A"):
        miss.append("no audio at all")
    if p["target_lufs"] is None:
        miss.append("no loudness target")
    if not any("fade_to_black" in k or "fade" in k for k in allf):
        miss.append("no fade at the end")
    sug = []
    if not has("A"):
        sug.append({"do": "add music", "tool": "garageband-pro score_for_video, then ingest + add_clip on A2"})
    if p["target_lufs"] is None:
        sug.append({"do": "set the loudness target", "tool": "set_target_loudness(project, -14)"})
    if has("A") and not texts:
        sug.append({"do": "add captions if there is speech", "tool": "transcribe + karaoke_captions"})
    if gaps:
        sug.append({"do": "close the gaps on V1", "tool": "move_clip"})
    if over:
        sug.append({"do": "fix overlapping clips", "tool": "move_clip / trim_clip"})
    if end and not st["branches"].get(st["head"]):
        sug.append({"do": "save a first snapshot", "tool": "vc_commit"})
    if end:
        sug.append({"do": "render and check", "tool": "render, qc_render, review_edit"})
    try:
        taste = {c: v["top"] for c, v in taste_profile()["profile"].items() if v["action"] == "use"}
    except Exception:
        taste = {}
    return {"size": f"{p['width']}x{p['height']}", "fps": p["fps"], "length_s": S(end), "assets": {k: {"name": v.get("name"), "kind": v["kind"], "dur_s": v.get("dur")} for k, v in p["assets"].items()},
            "tracks": tracks, "gaps": gaps, "overlaps": over, "text_clips": texts, "missing": miss, "target_lufs": p["target_lufs"],
            "version": {"branch": st["head"], "branches": list(st["branches"]), "commits": len(st["commits"])}, "learned_taste_to_apply": taste, "next_actions": sug}



# ============================================================ timeline linter, layouts, teachable skills, brand from a website, music map
@mcp.tool()
def verify_timeline(project: str) -> dict:
    """Lint the timeline BEFORE rendering (like a code linter): missing source files, clips that run past the end of their source, overlapping clips on one
    track, gaps (black) on V1, text outside the frame or in the phone-UI zone, flash-frame slivers, the same source moment used twice on V1, empty tracks.
    Each issue has severity, where, and the fix. Run it after every batch of edits."""
    p = load(project)
    S = lambda fr: round(secs(p, fr), 2)
    I = []
    add = lambda sev, where, what, fix: I.append({"severity": sev, "where": where, "what": what, "fix": fix})
    portrait = p["height"] > p["width"]
    used = []
    for t in p["tracks"]:
        cl = sorted(t["clips"], key=lambda c: c["start"])
        if not cl:
            continue
        for c in cl:
            a = p["assets"].get(c.get("asset")) if c.get("asset") else None
            nm = (a or {}).get("name", "text") if a else "text"
            if a:
                if not Path(a["path"]).exists():
                    add("high", f"{t['name']} {c['id']} at {S(c['start'])}s", f"source file missing: {a['path']}", "restore the file or re-ingest and replace the clip")
                elif a.get("dur") and a["kind"] != "image" and secs(p, c.get("in", 0) + c["dur"]) > a["dur"] + 0.06:
                    add("high", f"{t['name']} {c['id']} ({nm})", f"runs {round(secs(p, c.get('in', 0) + c['dur']) - a['dur'], 2)}s past the end of its source", "trim_clip shorter or pick an earlier in-point")
            if c["dur"] < max(2, round(p["fps"][0] / p["fps"][1] * 0.1)):
                add("med", f"{t['name']} {c['id']} at {S(c['start'])}s", f"sliver: {c['dur']} frame(s) long, shows as a flash", "remove it or extend it")
            tx = c.get("text")
            if tx:
                m = re.match(r"([\d.-]+)%/([\d.-]+)%:([\d.]+)%x([\d.]+)%", str(tx.get("geometry", "")))
                if m:
                    x, y, w, h = map(float, m.groups())
                    if x < 0 or y < 0 or x + w > 100.5 or y + h > 100.5:
                        add("high", f"{t['name']} {c['id']} '{str(tx.get('text'))[:20]}'", "text box extends outside the frame", "geometry must stay inside 0-100%")
                    elif portrait and (y + h > 84 or y < 7):
                        add("med", f"{t['name']} {c['id']} '{str(tx.get('text'))[:20]}' at {S(c['start'])}s", "text sits where the phone UI covers it", "keep text in the middle 70% (y 25-70)")
            if a and t["name"] == "V1" and a["kind"] == "video":
                used.append((c.get("asset"), c.get("in", 0), c.get("in", 0) + c["dur"], c["id"]))
        for x, y in zip(cl, cl[1:]):
            if y["start"] < x["start"] + x["dur"] and t["kind"] == "video" and t["name"] != "V1" or (t["name"] == "V1" and y["start"] < x["start"] + x["dur"]):
                add("high", f"{t['name']} {x['id']}+{y['id']} at {S(y['start'])}s", "clips overlap on one track", "move_clip, or put one on another track on purpose")
            elif t["name"] == "V1" and y["start"] > x["start"] + x["dur"]:
                add("med", f"V1 at {S(x['start'] + x['dur'])}s", f"{S(y['start'] - x['start'] - x['dur'])}s gap: black frames", "close the gap with move_clip or fill it")
    for i, a in enumerate(used):
        for b in used[i + 1:]:
            if a[0] == b[0] and min(a[2], b[2]) - max(a[1], b[1]) > 0.5 * p["fps"][0] / p["fps"][1]:
                add("low", f"V1 {a[3]} and {b[3]}", "the same moment of the same source is used twice", "vary the in-point or use another shot")
    ends = [c["start"] + c["dur"] for t in p["tracks"] for c in t["clips"]]
    order = {"high": 0, "med": 1, "low": 2}
    I.sort(key=lambda i: order[i["severity"]])
    return {"ok": not any(i["severity"] == "high" for i in I), "issues": I, "length_s": S(max(ends)) if ends else 0,
            "note": "static checks on the timeline; use render + qc_render + review_edit for the picture itself"}


_LAYOUTS = {
    "side_by_side": [(0, 0, 50, 100), (50, 0, 50, 100)],
    "stack": [(0, 0, 100, 50), (0, 50, 100, 50)],
    "three_columns": [(0, 0, 33.3, 100), (33.3, 0, 33.4, 100), (66.7, 0, 33.3, 100)],
    "four_columns": [(0, 0, 25, 100), (25, 0, 25, 100), (50, 0, 25, 100), (75, 0, 25, 100)],
    "grid_2x2": [(0, 0, 50, 50), (50, 0, 50, 50), (0, 50, 50, 50), (50, 50, 50, 50)],
    "grid_3x3": [(c * 100 / 3, r * 100 / 3, 100 / 3, 100 / 3) for r in range(3) for c in range(3)],
    "hero_left": [(0, 0, 62, 100), (62, 0, 38, 50), (62, 50, 38, 50)],
    "hero_right": [(38, 0, 62, 100), (0, 0, 38, 50), (0, 50, 38, 50)],
    "pip_bottom_right": [(0, 0, 100, 100), (62, 62, 35, 35)],
    "pip_top_right": [(0, 0, 100, 100), (62, 3, 35, 35)],
}


@mcp.tool()
def layout(project: str, assets: list[str], preset: str = "side_by_side", start_s: float = 0, dur_s: float = 5, fit: str = "fill") -> dict:
    """Show several clips at once in a preset layout : side_by_side | stack | three_columns | four_columns | grid_2x2 |
    hero_left | hero_right | pip_bottom_right | pip_top_right. assets = asset ids in slot order (slot 1 = the big/first one). fit="fill" crops each clip to
    fill its cell (nobody is stretched), fit="contain" shows the whole clip inside its cell. Each clip goes on its own track (V1, V2, ...), muted except slot 1."""
    cells = _LAYOUTS.get(preset)
    if not cells:
        raise ValueError(f"preset must be one of {sorted(_LAYOUTS)}")
    if len(assets) > len(cells):
        raise ValueError(f"{preset} has {len(cells)} slots, got {len(assets)} assets")
    out = []
    P0 = load(project)
    W, H = P0["width"], P0["height"]
    d = pdir(project) / "cells"
    d.mkdir(exist_ok=True)
    for i, (aid, (x, y, w, h)) in enumerate(zip(assets, cells)):
        cw, ch = int(W * w / 100) // 2 * 2, int(H * h / 100) // 2 * 2
        a = load(project)["assets"][aid]
        use = aid
        if fit == "fill" and (w, h) != (100, 100) or (fit == "fill" and a["kind"] != "video"):
            # pre-crop the source to the cell's shape with ffmpeg (centred), so MLT only has to place it
            o = d / f"{aid}_{preset}_{i}.mp4"
            vf = f"crop='min(iw,ih*{cw}/{ch})':'min(ih,iw*{ch}/{cw})',scale={cw}:{ch},setsar=1,fps={P0['fps'][0]}/{P0['fps'][1]},format=yuv420p"
            cmd = [exe("ffmpeg"), "-y", "-v", "error"] + (["-loop", "1"] if a["kind"] == "image" else []) + ["-t", str(dur_s), "-i", a["path"], "-vf", vf]
            cmd += (["-c:a", "aac", "-b:a", "160k"] if i == 0 and a["kind"] == "video" and a.get("has_audio") else ["-an"]) + ["-c:v", "libx264", "-crf", "18", str(o)]
            run(cmd, 600)
            use = ingest(project, str(o))["asset"]
        r = add_clip(project, use, f"V{i + 1}", start_s=start_s, dur_s=dur_s, with_audio=(i == 0))
        cid = r["clips"][0] if isinstance(r["clips"][0], str) else r["clips"][0]["id"]
        p = load(project)
        t, c = find_clip(p, cid)
        c["filters"].append(_affine(f"0={_rect(W, H, W * x / 100, H * y / 100, W * w / 100, H * h / 100, 1.0)}"))
        save(p)
        out.append({"slot": i + 1, "clip": cid, "cell_pct": [x, y, w, h]})
    return {"preset": preset, "slots": out, "fit": fit}


SKILLS_DIR = TENX / "skills"


@mcp.tool()
def teach_skill(name: str, instructions: str, description: str = "") -> dict:
    """Teach the editor a reusable way of working ("whenever I cut an interview, remove ums and pauses over 0.4s, keep captions at the bottom third").
    Saved as a named skill in ~/.10xeditor/skills. Later: list_skills, get_skill(name) and follow it. Write instructions as steps using the tools."""
    n = re.sub(r"[^A-Za-z0-9_-]", "-", name.strip().lstrip("/"))[:48] or "skill"
    SKILLS_DIR.mkdir(parents=True, exist_ok=True)
    (SKILLS_DIR / f"{n}.md").write_text(f"# /{n}\n{description}\n\n{instructions.strip()}\n")
    return {"saved": f"/{n}", "path": str(SKILLS_DIR / f"{n}.md")}


@mcp.tool()
def list_skills() -> dict:
    """The skills you taught with teach_skill: name and first line of each."""
    out = []
    for f in sorted(SKILLS_DIR.glob("*.md")) if SKILLS_DIR.exists() else []:
        lines = [l for l in f.read_text().splitlines() if l.strip()]
        out.append({"skill": "/" + f.stem, "about": (lines[1] if len(lines) > 1 else "")[:100]})
    return {"skills": out}


@mcp.tool()
def get_skill(name: str) -> dict:
    """The full text of a taught skill. When the user types /name or names it, call this first and follow it for the edit."""
    f = SKILLS_DIR / f"{re.sub(r'[^A-Za-z0-9_-]', '-', name.strip().lstrip('/'))}.md"
    if not f.exists():
        raise ValueError(f"no skill '{name}'. Taught skills: {[x.stem for x in SKILLS_DIR.glob('*.md')] if SKILLS_DIR.exists() else []}")
    return {"skill": name, "text": f.read_text()}


@mcp.tool()
def brand_from_url(url: str, name: str | None = None) -> dict:
    """Build a brand kit from a website (paste the URL): palette (most-used real colours in its CSS, plus its theme colour), fonts, site name, logo
    (saved locally) and tagline. Saves it with set_brand so edits can follow it (remember scope "brand:<name>"). Public sites only. It reads the page's
    HTML and first stylesheets: a site that paints everything with JavaScript may give a thin result, and the report says so."""
    _public_https(url)
    UA = {"User-Agent": "Mozilla/5.0 (10xeditor brand reader)"}

    def get(u, limit=400_000):
        _public_https(u)
        with urllib.request.urlopen(urllib.request.Request(u, headers=UA), timeout=20) as r:
            return r.read(limit)
    html = get(url).decode("utf-8", "ignore")
    base = url
    meta = lambda k: (re.search(r'<meta[^>]+(?:property|name)=["\']%s["\'][^>]+content=["\']([^"\']+)' % k, html, re.I) or re.search(r'<meta[^>]+content=["\']([^"\']+)["\'][^>]+(?:property|name)=["\']%s["\']' % k, html, re.I) or [None, None])[1]
    site = meta("og:site_name") or (re.search(r"<title>([^<]+)", html, re.I) or [None, ""])[1].strip()[:60]
    css = "".join(re.findall(r"<style[^>]*>(.*?)</style>", html, re.S | re.I)) + " ".join(re.findall(r'style=["\']([^"\']+)', html))
    for href in re.findall(r'<link[^>]+rel=["\']stylesheet["\'][^>]+href=["\']([^"\']+)', html, re.I)[:3]:
        try:
            css += get(urllib.parse.urljoin(base, href), 300_000).decode("utf-8", "ignore")
        except Exception:
            pass
    cnt: dict = {}
    for h in re.findall(r"#([0-9a-fA-F]{6}|[0-9a-fA-F]{3})\b", css):
        h = h.lower() if len(h) == 6 else "".join(c * 2 for c in h.lower())
        r_, g_, b_ = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
        if max(r_, g_, b_) - min(r_, g_, b_) < 24:      # skip white / black / greys
            continue
        cnt[h] = cnt.get(h, 0) + 1
    palette = ["#" + h for h, _ in sorted(cnt.items(), key=lambda kv: -kv[1])[:5]]
    theme = meta("theme-color")
    if theme and theme.startswith("#") and theme.lower() not in palette:
        palette.insert(0, theme.lower())
    fonts = []
    for f in re.findall(r"font-family\s*:\s*([^;}{]+)", css, re.I):
        for fam in f.split(","):
            fam = html_.unescape(fam).strip().strip("\"'&;")
            if fam and not fam.lower().endswith("fallback") and re.fullmatch(r"[A-Za-z0-9 _.-]{2,40}", fam) and fam.lower() not in ("inherit", "sans-serif", "serif", "monospace", "system-ui", "-apple-system", "ui-sans-serif", "ui-serif", "ui-monospace", "initial", "unset") and not fam.startswith("var(") and fam not in fonts:
                fonts.append(fam)
    for gf in re.findall(r"fonts\.googleapis\.com/css2?\?family=([^&\"']+)", html + css):
        fam = urllib.parse.unquote(gf).split(":")[0].replace("+", " ")
        if fam not in fonts:
            fonts.insert(0, fam)
    nm = re.sub(r"[^A-Za-z0-9_-]", "-", name or site or urllib.parse.urlparse(url).hostname)[:40]
    logo = None
    cand = re.findall(r'<link[^>]+rel=["\'](?:apple-touch-icon|icon|shortcut icon)["\'][^>]*href=["\']([^"\']+)', html, re.I) + ([meta("og:image")] if meta("og:image") else [])
    for c in cand[:3]:
        try:
            data = get(urllib.parse.urljoin(base, c), 3_000_000)
            ext = ".svg" if data[:200].lstrip().startswith(b"<") else (".png" if data[:4] == b"\x89PNG" else ".jpg")
            d = TENX / "brands" / nm
            d.mkdir(parents=True, exist_ok=True)
            (d / f"logo{ext}").write_bytes(data)
            logo = str(d / f"logo{ext}")
            break
        except Exception:
            continue
    kit = set_brand(nm, colors=palette or None, fonts=fonts[:3] or None, logo=logo, notes=(meta("og:description") or meta("description") or "")[:200] or None)
    kit["source"] = url
    kit["thin"] = not palette or not fonts
    if kit["thin"]:
        kit["note"] = "little found: this site probably paints its styles with JavaScript. Fix the palette and fonts by hand with set_brand."
    return kit


@mcp.tool()
def music_map(project: str) -> dict:
    """Read the finished picture and say what the music should do, part by part (like a composer's spotting notes): the cut points, where people speak
    (so the music stays under them) and where nobody does (the music can lead), how the cutting pace changes, and ~5 segments each with lead (voice|music|none),
    energy (low|medium|high) and the cue moments. Heuristic, from cuts and sound classes. Feed it to garageband-pro score_for_video, or use it to pick a track."""
    p = load(project)
    fps = p["fps"][0] / p["fps"][1]
    v1 = sorted([c for t in p["tracks"] if t["name"] == "V1" for c in t["clips"]], key=lambda c: c["start"])
    if not v1:
        raise ValueError("no clips on V1")
    end = max(c["start"] + c["dur"] for t in p["tracks"] for c in t["clips"]) / fps
    cuts = [round(c["start"] / fps, 2) for c in v1[1:]]
    speech = []
    for c in v1:
        a = p["assets"].get(c.get("asset"))
        if not a or a["kind"] != "video":
            continue
        try:
            s = apple_sound(a["path"], c.get("in", 0) / fps, c["dur"] / fps)
        except Exception:
            continue
        for r in s["ranges"].get("speech", []):
            t0 = c["start"] / fps + max(0, r[0]); t1 = c["start"] / fps + min(c["dur"] / fps, r[1])
            if t1 - t0 >= 0.8:
                speech.append([round(t0, 2), round(t1, 2)])
    win = 5.0
    pace = [{"t": round(i * win, 1), "cuts_per_min": round(sum(1 for x in cuts if i * win <= x < (i + 1) * win) * 60 / win)} for i in range(int(end // win) + 1)]
    med = sorted(x["cuts_per_min"] for x in pace)[len(pace) // 2] or 1
    bounds = [0.0]
    cand = sorted(set([r[0] for r in speech] + [r[1] for r in speech] + [pace[i]["t"] for i in range(1, len(pace)) if abs(pace[i]["cuts_per_min"] - pace[i - 1]["cuts_per_min"]) > max(15, 0.6 * med)]))
    for t in cand:
        if t - bounds[-1] >= 3 and end - t >= 3:
            bounds.append(round(t, 1))
    bounds = bounds[:5] if len(bounds) > 5 else bounds
    bounds.append(round(end, 1))
    segs = []
    for a_, b_ in zip(bounds, bounds[1:]):
        sp = sum(max(0, min(b_, r[1]) - max(a_, r[0])) for r in speech) / max(0.1, b_ - a_)
        cpm = sum(1 for x in cuts if a_ <= x < b_) * 60 / max(0.1, b_ - a_)
        lead = "voice" if sp > 0.35 else ("music" if sp < 0.05 else "none")
        energy = "high" if cpm > 1.4 * med else ("low" if cpm < 0.6 * med or lead == "voice" else "medium")
        segs.append({"from_s": a_, "to_s": b_, "lead": lead, "energy": energy, "cuts_per_min": round(cpm)})
    return {"duration_s": round(end, 1), "speech": "throughout" if sum(r[1] - r[0] for r in speech) > 0.6 * end else ("some" if speech else "none"),
            "speech_regions": speech[:20], "cuts": cuts[:60], "pace": pace, "segments": segs,
            "ending": "fade" if any("fade" in str(f) for c in v1[-1:] for f in c["filters"]) else "hit",
            "next": "garageband-pro score_for_video(...) with these segments, or pick a track whose energy follows them"}



def _yt_id(v: str) -> str:
    m = re.search(r"(?:v=|youtu\.be/|shorts/|embed/)([A-Za-z0-9_-]{11})", v) or re.fullmatch(r"([A-Za-z0-9_-]{11})", v.strip())
    if not m:
        raise ValueError("give a YouTube link or an 11-character video id")
    return m.group(1)


@mcp.tool()
def youtube_lyrics(video: str, languages: list[str] | None = None, keep_sound_tags: bool = False) -> dict:
    """Get a YouTube song's lyrics/captions WITH TIMINGS (youtube-transcript-api, no key). video = link or id (search_media's youtube results have the link).
    Prefers uploaded captions over auto-generated ones and says which it got. Returns lines=[{text, start_s, dur_s}] plus the plain text. Only works when
    the video has captions: many official music videos do not, and auto-captions of singing can be wrong, so check the text before putting it on screen.
    languages = preference order (default English, Hindi); if none match it uses whatever captions exist and reports the language."""
    from youtube_transcript_api import YouTubeTranscriptApi
    vid = _yt_id(video)
    api = YouTubeTranscriptApi()
    langs = languages or ["en", "en-US", "en-GB", "hi"]
    try:
        tl = api.list(vid)
    except Exception as e:
        raise ValueError(f"no captions available for {vid} ({type(e).__name__}); YouTube may also be blocking this network. Try another upload of the song") from e
    tr = None
    for finder in (tl.find_manually_created_transcript, tl.find_generated_transcript):
        try:
            tr = finder(langs)
            break
        except Exception:
            continue
    if tr is None:      # a song's lyrics are usually in its own language: take what exists (uploaded first) and say which
        avail = list(tl)
        if not avail:
            raise ValueError("this video has no captions")
        tr = next((t for t in avail if not t.is_generated), avail[0])
    got = tr.fetch()
    lines = []
    for sn in got:
        t = re.sub(r"\s+", " ", sn.text.replace("\n", " ")).strip()
        if not keep_sound_tags and re.fullmatch(r"[\[(♪\s].*[\])♪\s]?", t) and re.search(r"\[.*\]|\(.*\)|^♪+$", t):
            continue
        if sum(ch.isalpha() for ch in t) >= 2:        # drops stray marks and empty auto-caption noise
            lines.append({"text": t, "start_s": round(sn.start, 2), "dur_s": round(sn.duration, 2)})
    lines.sort(key=lambda l: l["start_s"])
    for i, l in enumerate(lines[:-1]):          # YouTube lets a caption run past the next one's start: end it where the next begins
        l["dur_s"] = round(max(0.3, min(l["dur_s"], lines[i + 1]["start_s"] - l["start_s"])), 2)
    return {"video_id": vid, "language": tr.language_code, "auto_generated": bool(tr.is_generated), "n_lines": len(lines), "lines": lines,
            "text": "\n".join(l["text"] for l in lines),
            "warning": "auto-generated: singing is often mis-heard, proofread before showing it" if tr.is_generated else None}


@mcp.tool()
def add_lyrics(project: str, video: str, song_start_s: float = 0, song_in_s: float = 0, dur_s: float | None = None, track: str = "V3", size: int = 64,
               geometry: str = "5%/52%:90%x14%", color: str = "#ffffff", languages: list[str] | None = None, font: str = "Helvetica Neue") -> dict:
    """Put a YouTube song's lyrics on the timeline as timed text, one line per caption, in sync with the song. song_in_s = where in the SONG your music clip
    starts (its in-point); song_start_s = where that music begins on the timeline; dur_s = how much timeline to cover (default: to the end of the project).
    Lines outside that window are skipped. Holds ONE position for every line (set geometry once). For non-Latin lyrics pass a font that has the script (Punjabi: "Gurmukhi MN", Hindi: "Devanagari Sangam MN"). Proofread auto-generated captions first with youtube_lyrics."""
    r = youtube_lyrics(video, languages)
    p = load(project)
    end = max((c["start"] + c["dur"] for t in p["tracks"] for c in t["clips"]), default=0) / (p["fps"][0] / p["fps"][1])
    lim = (song_start_s + dur_s) if dur_s else end
    n = 0
    for ln in r["lines"]:
        t0 = song_start_s + ln["start_s"] - song_in_s
        t1 = t0 + ln["dur_s"]
        if t1 <= max(0, song_start_s) or t0 >= lim:
            continue
        t0 = max(t0, song_start_s)
        t1 = min(t1, lim)
        if t1 - t0 < 0.3:
            continue
        add_text(project, ln["text"], t0, t1 - t0 - 0.05, track=track, size=size, color=color, geometry=geometry, outline_px=3, font=font)
        n += 1
    return {"lines_placed": n, "of": r["n_lines"], "auto_generated": r["auto_generated"], "language": r["language"], "warning": r["warning"]}



# ============================================================ recipe building blocks: moving cut-outs, stylised looks, web capture
@mcp.tool()
def subject_matte(project: str, asset: str, start_s: float = 0, dur_s: float = 4, fps: int = 12) -> dict:
    """Cut the main subject (a person, car, product) out of a VIDEO as a transparent clip, free and on-device (Apple Vision, frame by frame). Returns a new
    asset (alpha .mov) that is the subject on transparency. This is what text BEHIND a person, double exposure, subject isolation, a subject stepping out of a
    card, copies of the subject and "show something inside the silhouette" are built from. Cost ~0.3 s per frame: keep dur_s short (max 12) and fps 10-15
    (it is played back at the project rate, so motion looks slightly stepped; fine for a silhouette, fps 20+ for a hero shot). Edges are Apple's, so
    fast motion and hair can look rough: check one frame first."""
    p = load(project)
    a = p["assets"][asset]
    if a["kind"] != "video":
        raise ValueError("pick a video asset (for a photo use apple_cutout)")
    dur_s = min(float(dur_s), 12.0)
    fps = max(6, min(int(fps), 30))
    if not APPLE.is_file():
        raise RuntimeError("apple-vision helper missing: run `10x repair`")
    d = pdir(project) / "matte" / uuid.uuid4().hex[:8]
    d.mkdir(parents=True, exist_ok=True)
    run([exe("ffmpeg"), "-y", "-v", "error", "-ss", str(start_s), "-t", str(dur_s), "-i", a["path"], "-vf", f"fps={fps},scale=720:-2", str(d / "f%04d.png")], 300)
    frames = sorted(d.glob("f*.png"))
    if not frames:
        raise RuntimeError("no frames read from the source")
    for f in frames:
        _apple("mask", str(f), str(d / ("m" + f.name[1:])))
    n = len(list(d.glob("m*.png")))
    out = d / "cutout.mov"
    run([exe("ffmpeg"), "-y", "-v", "error", "-framerate", str(fps), "-i", str(d / "m%04d.png"), "-c:v", "qtrle", "-pix_fmt", "argb", str(out)], 300)
    for f in d.glob("*.png"):
        f.unlink()
    r = ingest(project, str(out))
    return {"asset": r["asset"], "file": str(out), "frames": n, "fps": fps, "dur_s": round(n / fps, 2),
            "use": "place it on a track ABOVE your text/graphics (add_clip) with the same start and in-point as the shot it was cut from"}


@mcp.tool()
def behind_subject(project: str, clip: str, text: str, size: int = 150, geometry: str = "0%/30%:100%x24%", color: str = "#ffffff", fps: int = 12,
                   text_track: str = "V2", cutout_track: str = "V3", font: str = "Helvetica Neue", weight: int = 900) -> dict:
    """Text BEHIND the person/object in a video clip: the subject walks in front of the lettering. Give the V1 clip id and the words; it cuts the subject out
    of that clip's footage (subject_matte), puts your text on text_track and the cut-out on top on cutout_track, same timing as the clip. Short clips
    only (<= 12 s per call). The cut-out takes the clip's own position/crop so it lines up. Check one frame with extract_frame after a render."""
    p = load(project)
    t, c = find_clip(p, clip)
    if not c.get("asset"):
        raise ValueError("pick a video clip, not a text clip")
    fr = p["fps"][0] / p["fps"][1]
    m = subject_matte(project, c["asset"], c.get("in", 0) / fr, min(12.0, c["dur"] / fr), fps)
    add_text(project, text, c["start"] / fr, min(12.0, c["dur"] / fr), track=text_track, size=size, color=color, geometry=geometry, weight=weight, font=font, outline_px=0)
    r = add_clip(project, m["asset"], cutout_track, start_s=c["start"] / fr, dur_s=m["dur_s"], with_audio=False)
    cid = r["clips"][0] if isinstance(r["clips"][0], str) else r["clips"][0]["id"]
    p = load(project)
    t2, c2 = find_clip(p, cid)
    c2["filters"] = [f for f in copy.deepcopy(c["filters"]) if f["service"] in ("affine", "crop")] + c2["filters"]    # same geometry as the shot it was cut from
    save(p)
    return {"text_clip_track": text_track, "cutout_clip": cid, "cutout_track": cutout_track, "covers_s": m["dur_s"]}


_LOOKS = {
    "thermal": "format=gray,eq=contrast=1.3,pseudocolor=preset=heat,eq=saturation=1.2",
    "sketch": "format=gray,edgedetect=low=0.08:high=0.25,negate,eq=contrast=1.2",
    "neon_edges": "split[a][b];[a]edgedetect=low=0.06:high=0.2,hue=h=200:s=4,gblur=sigma=2[e];[b]eq=brightness=-0.35[d];[d][e]blend=all_mode=addition",
    "echo": "split[a][b];[b]lagfun=decay=0.96[l];[a][l]blend=all_mode=lighten:all_opacity=0.8",
    "light_trails": "eq=brightness=-0.15:contrast=1.2,lagfun=decay=0.985,eq=saturation=1.4",
    "posterize": "lutyuv=y='floor(val/48)*48':u='floor(val/48)*48':v='floor(val/48)*48',eq=saturation=1.5",
    "vhs": "noise=alls=18:allf=t,chromashift=crh=3:cbh=-3,eq=saturation=1.3:contrast=1.1,gblur=sigma=0.6",
    "dreamy": "gblur=sigma=3,eq=brightness=0.04:saturation=1.3",
    "ghost": "tmix=frames=6,eq=saturation=0.8",
    "invert": "negate",
    "duotone": "format=gray,curves=r='0/0.1 1/1':b='0/0.35 1/0.6',eq=contrast=1.1",
}


@mcp.tool()
def stylize(project: str, asset: str, look: str, start_s: float = 0, dur_s: float = 5) -> dict:
    """Render a stylised copy of a video/photo as a new asset (pre-rendered, so it is exact): look = thermal | sketch | neon_edges | echo (ghost trails of motion)
    | light_trails (bright lights smear) | posterize | vhs | dreamy | ghost | invert | duotone. Use it for the per-pixel looks recipes ask for (Thermal Vision,
    Sketch, Echo Print, Light Trails...). Combine with subject_matte to keep the subject sharp over a stylised background. Returns the new asset id."""
    f = _LOOKS.get(look)
    if not f:
        raise ValueError(f"look must be one of {sorted(_LOOKS)}")
    p = load(project)
    a = p["assets"][asset]
    d = pdir(project) / "looks"
    d.mkdir(exist_ok=True)
    o = d / f"{asset}_{look}_{uuid.uuid4().hex[:5]}.mp4"
    vf = f"scale=trunc(iw/2)*2:trunc(ih/2)*2,{f},format=yuv420p" if "[" not in f else f"scale=trunc(iw/2)*2:trunc(ih/2)*2,{f},format=yuv420p"
    if a["kind"] == "image":
        cmd = [exe("ffmpeg"), "-y", "-v", "error", "-loop", "1", "-t", str(dur_s), "-i", a["path"]]
    else:
        cmd = [exe("ffmpeg"), "-y", "-v", "error", "-ss", str(start_s), "-t", str(dur_s), "-i", a["path"]]
    run(cmd + ["-vf", vf, "-an", "-c:v", "libx264", "-crf", "17", str(o)], 600)
    r = ingest(project, str(o))
    return {"asset": r["asset"], "look": look, "file": str(o)}


@mcp.tool()
def capture_webpage(project: str, url: str, full_page: bool = False, width: int = 1440, height: int = 900, mobile: bool = False) -> dict:
    """Screenshot a public web page (headless Chrome) and add it to the project as an image: for product walkthroughs, app/website launch videos and
    explainers that show a page. First screen by default; full_page=True captures a tall page (about 3.5 screens). mobile=True uses a phone-sized window.
    Public https pages only. Pair it with overlay/transform for a phone-frame look, or animate for a scroll."""
    _public_https(url)
    chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    if not Path(chrome).exists():
        raise RuntimeError("Google Chrome is not installed (needed for page capture)")
    w, h = (430, 932) if mobile else (width, height)
    if full_page:
        h = h * 3 + 400 if not mobile else h * 3
    d = pdir(project) / "captures"
    d.mkdir(exist_ok=True)
    o = d / f"page_{uuid.uuid4().hex[:6]}.png"
    run([chrome, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run", f"--window-size={w},{h}", "--virtual-time-budget=6000",
         f"--screenshot={o}"] + (["--user-agent=Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148"] if mobile else []) + [url], 90)
    if not o.exists():
        raise RuntimeError("Chrome did not produce a screenshot (the page may block headless browsers)")
    r = ingest(project, str(o))
    return {"asset": r["asset"], "file": str(o), "size": f"{w}x{h}"}


# ============================================================ multi-camera: sync N angles by audio and cut between them
def _mc_cuts_beats(beats: list[float], t0: float, t1: float, n: int, min_s: float) -> list[tuple[float, int]]:
    """Cut on the first beat at least min_s after the previous cut, rotating through the angles; the last shot is also at least min_s long."""
    cuts, cur = [(t0, 0)], 0
    for b in beats:
        if b - cuts[-1][0] >= min_s and t1 - b >= min_s:
            cur = (cur + 1) % n
            cuts.append((b, cur))
    return cuts


@mcp.tool()
def multicam(project: str, assets: list[str], switch: str = "beats", cuts: list[dict] | None = None, start_s: float = 0, min_shot_s: float = 1.5,
             dur_s: float | None = None) -> dict:
    """Multi-camera edit of one event: align every angle to the first by audio (sync_offset), then cut between them on V1.
    assets = asset ids, the first is the reference (its sound becomes the audio bed on an audio track). Angles that do not sync with confidence >= 0.5
    are rejected and listed. switch = "beats" (cut on the beat of the reference audio, rotating angles) | "manual" (cuts=[{"at_s": 0, "angle": 0},
    {"at_s": 4.2, "angle": 2}, ...], at_s counted from start_s, angle = index into assets) | "speaker" (needs speaker detection, not available yet).
    No shot is shorter than min_shot_s; an event shorter than 3 s is one shot (too short to find a beat). Each synced angle is also laid on its own
    hidden track above V1, trimmed to the same shared window, so you can re-cut later by moving or splitting V1 clips. Covers only the time all
    accepted angles share; dur_s limits it further. Returned cut angles are indexes into assets."""
    if switch not in ("beats", "manual", "speaker"):
        raise ValueError('switch: "beats" | "manual" | "speaker"')
    if switch == "speaker":
        raise ValueError('switch="speaker" needs speaker detection, which is not available yet; use "beats" or "manual"')
    if len(assets) < 2:
        raise ValueError("give at least two angles (asset ids)")
    if min_shot_s <= 0:
        raise ValueError("min_shot_s must be > 0")
    if start_s < 0:
        raise ValueError("start_s must be >= 0")
    if dur_s is not None and dur_s <= 0:
        raise ValueError("dur_s must be > 0 (or leave it out for the whole shared time)")
    p = load(project)
    A = []
    for aid in assets:
        a = p["assets"].get(aid) or (_ for _ in ()).throw(ValueError(f"unknown asset {aid}"))
        if a["kind"] != "video":
            raise ValueError(f"{aid} ({a['name']}) is not a video")
        if not a.get("has_audio"):
            raise ValueError(f"{aid} ({a['name']}) has no audio track to sync by")
        A.append(aid)
    angles, rejected = [{"asset": A[0], "offset_s": 0.0, "confidence": 1.0}], []
    for aid in A[1:]:
        r = sync_offset(p["assets"][A[0]]["path"], p["assets"][aid]["path"], max_s=max(90.0, max(p["assets"][x]["dur"] for x in A) + 5))
        if r["confidence"] < 0.5:
            rejected.append({"asset": aid, "name": p["assets"][aid]["name"], "confidence": r["confidence"], "why": "audio does not match the reference"})
        else:
            angles.append({"asset": aid, "offset_s": r["offset_s"], "confidence": r["confidence"]})
    if len(angles) < 2:
        raise ValueError("no angle synced with the reference (confidence < 0.5): " + ", ".join(f"{x['name']} {x['confidence']}" for x in rejected))
    # event time e: the reference starts at e=0, angle i covers [offset_i, offset_i + dur_i]
    e0 = max(x["offset_s"] for x in angles)
    e1 = min(x["offset_s"] + p["assets"][x["asset"]]["dur"] for x in angles)
    if dur_s is not None:
        e1 = min(e1, e0 + dur_s)
    if e1 - e0 < min_shot_s:
        raise ValueError(f"the angles share only {round(max(0, e1 - e0), 2)}s, less than min_shot_s")
    span = e1 - e0
    if switch == "manual":
        if not cuts:
            raise ValueError('switch="manual" needs cuts=[{"at_s": 0, "angle": 0}, ...]')
        idx = {x["asset"]: i for i, x in enumerate(angles)}
        want, dropped = [], []
        for c in sorted(cuts, key=lambda c: float(c["at_s"])):
            ang = c["angle"]
            k = idx.get(A[ang] if isinstance(ang, int) and 0 <= ang < len(A) else ang)
            if k is None:
                raise ValueError(f"cut at {c['at_s']}s: angle {ang} is not one of the synced angles")
            want.append((float(c["at_s"]), k))
        for at, _ in want:
            if at < 0:
                dropped.append({"at_s": at, "why": "outside the shared time"})
        lead = want[0][1]
        want = [w for w in want if w[0] >= 0]
        if not want or want[0][0] > 0:
            want.insert(0, (0.0, lead))
        plan = []
        for at, k in want:
            if at >= span:
                dropped.append({"at_s": at, "why": "outside the shared time"})
            elif plan and plan[-1][1] == k:
                continue
            elif plan and (at - plan[-1][0] < min_shot_s or span - at < min_shot_s):
                dropped.append({"at_s": at, "why": f"closer than min_shot_s ({min_shot_s}s)"})
            else:
                plan.append((at, k))
    elif span < 3:
        plan, dropped = [(0.0, 0)], []
    else:
        bt = _beats(p["assets"][A[0]]["path"], e0, span)["beats_s"]
        plan = [(t - e0, k) for t, k in _mc_cuts_beats(bt, e0, e1, len(angles), min_shot_s)]
        plan[0] = (0.0, plan[0][1])
        dropped = []
    T0 = frames(p, start_s)
    v1 = ensure_track(p, "V1")
    edges = [frames(p, at) for at, _ in plan] + [frames(p, span)]
    clash = [c["id"] for c in v1["clips"] if c["start"] < T0 + edges[-1] and T0 < c["start"] + c["dur"]]
    if clash:
        raise ValueError(f"V1 already has clips there ({', '.join(clash)}); pick another start_s or clear V1")
    made = []
    grp = f"mc{p['next']}"
    for (at, k), f0, f1 in zip(plan, edges, edges[1:]):
        x = angles[k]
        src = frames(p, e0 - x["offset_s"] + secs(p, f0))
        made.append(place(p, v1, {"asset": x["asset"], "in": src, "dur": f1 - f0, "start": T0 + f0, "filters": [], "multicam": grp})["id"])
    top = max([int(t["name"][1:]) for t in p["tracks"] if t["kind"] == "video"] + [1])
    for i, x in enumerate(angles):
        t = ensure_track(p, f"V{top + 1 + i}")
        t["hidden"] = True
        x["track"] = t["name"]
        place(p, t, {"asset": x["asset"], "in": frames(p, e0 - x["offset_s"]), "dur": edges[-1], "start": T0, "filters": [], "multicam": grp})
    an = 1
    while any(c["start"] < T0 + edges[-1] and T0 < c["start"] + c["dur"] for c in next((t for t in p["tracks"] if t["name"] == f"A{an}"), {"clips": []})["clips"]):
        an += 1
    bed = place(p, ensure_track(p, f"A{an}"), {"asset": A[0], "in": frames(p, e0), "dur": edges[-1], "start": T0, "filters": [], "multicam": grp})
    save(p)
    return {"angles": angles, "rejected": rejected, "cuts": [{"at_s": round(start_s + secs(p, f), 3), "angle": A.index(angles[k]["asset"]), "asset": angles[k]["asset"]} for (_, k), f in zip(plan, edges)],
            "dropped_cuts": dropped, "v1_clips": made, "audio": {"clip": bed["id"], "track": f"A{an}", "from": A[0]},
            "range_s": [round(start_s, 3), round(start_s + secs(p, edges[-1]), 3)], "event_window_s": [round(e0, 3), round(e1, 3)],
            "hidden_tracks": {"tracks": [x["track"] for x in angles], "cover": "the shared window only, same range as V1"}}

# ============================================================ timeline export: EDL, FCPXML, OTIO (finish the edit in another editor)
from fractions import Fraction as _Fr

_FADE_KIDS = {"fade_from_black": "in", "fadein": "in", "fade_to_black": "out", "fadeout": "out"}


def _kf(v) -> list[tuple[int, str]]:
    """'0=0;15=1' -> [(0, '0'), (15, '1')]; a static value '1.4' -> [(0, '1.4')]."""
    out = []
    for part in str(v).split(";"):
        if "=" in part:
            k, x = part.split("=", 1)
            out.append((int(float(k)), x.strip()))
        elif part.strip():
            out.append((0, part.strip()))
    return out


def _tl_filters(p: dict, c: dict) -> dict:
    """Sort a clip's filters into what other editors understand (fades, a static transform/opacity, a static volume) and the rest."""
    res = {"fade_in": 0, "fade_out": 0, "rect": None, "rect_animated": False, "gain_db": None, "other": []}
    W, H = p["width"], p["height"]
    for f in c["filters"]:
        kid, prm = f.get("kid") or f["service"], f["params"]
        if kid in _FADE_KIDS and prm:
            pts = _kf(next(iter(prm.values())))
            if len(pts) >= 2:
                res["fade_" + _FADE_KIDS[kid]] = max(1, pts[-1][0] - pts[0][0])
                continue
        if f["service"] == "affine" and "transition.rect" in prm and not prm.get("transition.fix_rotate_x"):
            pts = _kf(prm["transition.rect"])
            nums = [x for x in re.split(r"\s+", pts[0][1]) if x]
            if len(nums) >= 4:
                vals = [float(x.rstrip("%")) * ((W if i % 2 == 0 else H) / 100 if x.endswith("%") else 1) for i, x in enumerate(nums[:4])]
                res["rect"] = (*vals, float(nums[4]) if len(nums) > 4 else 1.0)
                res["rect_animated"] = len(pts) > 1
                continue
        if f["service"] == "volume" and set(prm) == {"gain"} and "=" not in str(prm["gain"]) and res["gain_db"] is None:
            g = float(prm["gain"])
            res["gain_db"] = round(20 * __import__("math").log10(g), 2) if g > 0.0003 else -96.0
            continue
        res["other"].append(f)
    return res


def _tl_items(p: dict, t: dict, notes: list) -> list[dict]:
    """The clips of one track in time order, with any overlap trimmed off the later clip (and noted): other editors need one clip at a time per track."""
    items, cur = [], 0
    for c in sorted(t["clips"], key=lambda c: c["start"]):
        st, du, src = c["start"], c["dur"], c.get("in", 0)
        if st < cur:
            cut = cur - st
            if cut >= du:
                notes.append(f"{c['id']} on {t['name']}: fully under the clip before it, not exported")
                continue
            notes.append(f"{c['id']} on {t['name']}: overlaps the clip before it, its first {secs(p, cut)}s were trimmed in the export")
            st, du, src = cur, du - cut, src + round(cut * abs(c.get("speed") or 1))
        items.append({"c": c, "start": st, "dur": du, "in": src, "speed": c.get("speed") or 1, "fx": _tl_filters(p, c)})
        cur = st + du
    return items


def _tl_tracks(p: dict) -> list[dict]:
    """Video tracks bottom-up (V1 first), then audio tracks (A1 first)."""
    key = lambda t: (t["kind"] == "audio", int(t["name"][1:]))
    return sorted([t for t in p["tracks"] if t["clips"]], key=key)


def _tl_name(p: dict, c: dict) -> str:
    return c["text"]["text"].replace("\n", " ")[:60] if c.get("text") else p["assets"][c["asset"]]["name"]


def _edl_tc(fr: int, base: int) -> str:
    return f"{fr // (3600 * base):02d}:{fr // (60 * base) % 60:02d}:{fr // base % 60:02d}:{fr % base:02d}"


def _export_edl(p: dict, out_dir: Path) -> tuple[list[str], list[str]]:
    """CMX3600, one file per track. Source timecode counts from the start of each file (00:00:00:00); the file name and path are in comments for relinking."""
    notes, files = [], []
    base = max(1, round(p["fps"][0] / p["fps"][1]))
    if p["fps"][1] != 1:
        notes.append(f"EDL timecode uses {base} fps non-drop for the {p['fps'][0]}/{p['fps'][1]} project")
    for t in _tl_tracks(p):
        aud = t["kind"] == "audio"
        lines = [f"TITLE: {p['name']} {t['name']}", "FCM: NON-DROP FRAME", ""]
        n = 0
        for it in _tl_items(p, t, notes):
            c = it["c"]
            if c.get("text"):
                notes.append(f"{c['id']} on {t['name']}: text '{_tl_name(p, c)[:30]}' (EDL has no titles)")
                continue
            a = p["assets"][c["asset"]]
            n += 1
            reel = re.sub(r"[^A-Za-z0-9]", "", Path(a["path"]).stem).upper()[:8] or "AX"
            si, ri = it["in"], it["start"]
            lines.append(f"{n:03d}  {reel:<8} {'A' if aud else 'V':<5} C        {_edl_tc(si, base)} {_edl_tc(si + it['dur'], base)} "
                         f"{_edl_tc(ri, base)} {_edl_tc(ri + it['dur'], base)}")
            if it["speed"] != 1:
                lines.append(f"M2   {reel:<8} {base * it['speed']:05.1f}                {_edl_tc(si, base)}")
            lines += [f"* FROM CLIP NAME: {a['name']}", f"* SOURCE FILE: {a['path']}", ""]
            fx = it["fx"]
            lost = [x.get("kid") or x["service"] for x in fx["other"]]
            lost += [f"fade in {secs(p, fx['fade_in'])}s"] * bool(fx["fade_in"]) + [f"fade out {secs(p, fx['fade_out'])}s"] * bool(fx["fade_out"])
            lost += ["transform/opacity"] * bool(fx["rect"]) + [f"volume {fx['gain_db']} dB"] * (fx["gain_db"] is not None)
            if lost:
                notes.append(f"{c['id']} on {t['name']}: {', '.join(lost)} (EDL keeps cuts only)")
        if n:
            f = out_dir / f"{p['name']}_{t['name']}.edl"
            f.write_text("\n".join(lines) + "\n", encoding="utf-8")
            files.append(str(f))
    return files, notes


def _fcp_t(p: dict, fr: int) -> str:
    x = _Fr(fr * p["fps"][1], p["fps"][0])
    return f"{x.numerator}s" if x.denominator == 1 else f"{x.numerator}/{x.denominator}s"


def _fcp_color(c: str) -> str:
    h = c.lstrip("#")[:8] if c.startswith("#") else c[2:][:8] if c.lower().startswith("0x") else "ffffff"
    h = (h + "ff")[:8] if len(h) == 6 else h.ljust(8, "f")
    return " ".join(fnum(int(h[i:i + 2], 16) / 255) for i in (0, 2, 4, 6))


def _xa(s) -> str:
    """Escape for an XML attribute value (quotes too, which xml.sax.saxutils.escape leaves alone)."""
    return escape(str(s), {'"': "&quot;"})


def _export_fcpxml(p: dict, out_dir: Path) -> tuple[list[str], list[str]]:
    """FCPXML 1.10: V1 is the primary storyline (gaps where V1 is empty), V2+ are connected clips on lanes 1, 2, ..., audio tracks on lanes -1, -2, ...
    Video clips carry their picture only (srcEnable="video"); the sound comes from the audio-track clips, like the Kdenlive timeline."""
    notes = []
    W, H = p["width"], p["height"]
    fd = _fcp_t(p, 1)
    tracks = _tl_tracks(p)
    total = max([1] + [c["start"] + c["dur"] for t in tracks for c in t["clips"]])
    used = sorted({c["asset"] for t in tracks for c in t["clips"] if c.get("asset")}, key=lambda a: int(a[1:]))
    res = [f'    <format id="r1" frameDuration="{fd}" width="{W}" height="{H}" colorSpace="1-1-1 (Rec. 709)"/>']
    for aid in used:
        a = p["assets"][aid]
        img = a["kind"] == "image"
        dur = "0s" if img else _fcp_t(p, max(1, round(a["dur"] * p["fps"][0] / p["fps"][1])))
        hv = int(a["kind"] != "audio")
        ha = int(bool(a.get("has_audio")) or a["kind"] == "audio")
        res.append(f'    <asset id="r_{aid}" name="{_xa(a["name"])}" start="0s" duration="{dur}" hasVideo="{hv}" hasAudio="{ha}"'
                   + (' format="r1" videoSources="1"' if hv else "") + (' audioSources="1" audioChannels="2"' if ha else "") + ">\n"
                   f'      <media-rep kind="original-media" src="{_xa(Path(a["path"]).as_uri())}"/>\n    </asset>')
    if any(c.get("text") for t in tracks for c in t["clips"]):
        res.append('    <effect id="r_title" name="Basic Title" uid=".../Titles.localized/Bumper:Opener.localized/Basic Title.localized/Basic Title.moti"/>')
    ts_n = [0]

    def clip_xml(it: dict, lane: int | None, offset: int, start_attr: int | None, kind: str, children: str = "", ind: str = "        ") -> str:
        c, fx = it["c"], it["fx"]
        L = f' lane="{lane}"' if lane else ""
        adj = ""
        if kind != "audio":
            if fx["rect"]:
                x, y, w, h, o = fx["rect"]
                cx, cy = (x + w / 2 - W / 2) / H * 100, -(y + h / 2 - H / 2) / H * 100
                if (round(x), round(y), round(w), round(h)) != (0, 0, W, H):
                    adj += f'{ind}  <adjust-transform position="{fnum(cx)} {fnum(cy)}" scale="{fnum(w / W)} {fnum(h / H)}"/>\n'
                if fx["rect_animated"]:
                    notes.append(f"{c['id']}: animated position/scale exported as its first keyframe only")
            op = fx["rect"][4] if fx["rect"] else 1.0
            if fx["fade_in"] or fx["fade_out"] or op != 1:
                fades = (f'<fadeIn type="easeIn" duration="{_fcp_t(p, fx["fade_in"])}"/>' if fx["fade_in"] else "") + \
                        (f'<fadeOut type="easeOut" duration="{_fcp_t(p, fx["fade_out"])}"/>' if fx["fade_out"] else "")
                adj += f'{ind}  <adjust-blend amount="{fnum(op)}">' + (f'<param name="amount">{fades}</param>' if fades else "") + "</adjust-blend>\n"
        else:
            if fx["fade_in"] or fx["fade_out"] or fx["gain_db"] is not None:
                fades = (f'<fadeIn type="easeIn" duration="{_fcp_t(p, fx["fade_in"])}"/>' if fx["fade_in"] else "") + \
                        (f'<fadeOut type="easeOut" duration="{_fcp_t(p, fx["fade_out"])}"/>' if fx["fade_out"] else "")
                adj += f'{ind}  <adjust-volume amount="{fnum(fx["gain_db"] or 0)}dB">' + (f'<param name="amount">{fades}</param>' if fades else "") + "</adjust-volume>\n"
        lost = [x.get("kid") or x["service"] for x in fx["other"]]
        if lost:
            notes.append(f"{c['id']}: {', '.join(lost)} (no FCPXML equivalent)")
        retime = ""
        if it["speed"] != 1 and not c.get("text"):
            if it["speed"] > 0 and p["assets"][c["asset"]]["kind"] != "image":
                s0, s1 = it["in"], it["in"] + it["dur"]
                retime = (f'{ind}  <timeMap><timept time="{_fcp_t(p, s0)}" value="{_fcp_t(p, s0)}" interp="linear"/>'
                          f'<timept time="{_fcp_t(p, s1)}" value="{_fcp_t(p, s0 + round(it["dur"] * it["speed"]))}" interp="linear"/></timeMap>\n')
            else:
                notes.append(f"{c['id']}: reverse speed {it['speed']:g}x exported forward at normal speed (same length, from the in-point)")
        timing = f'offset="{_fcp_t(p, offset)}" duration="{_fcp_t(p, it["dur"])}"'
        if c.get("text"):
            x = c["text"]
            ts_n[0] += 1
            sid = f"ts{ts_n[0]}"
            st = f' start="{_fcp_t(p, start_attr)}"' if start_attr is not None else ""
            g = re.fullmatch(r"\s*(-?[\d.]+)%/(-?[\d.]+)%:([\d.]+)%x([\d.]+)%\s*", str(x.get("geometry", "")))
            if g and not fx["rect"]:
                gx, gy, gw, gh = map(float, g.groups())
                px, py = (gx + gw / 2 - 50) * W / H, -(gy + gh / 2 - 50)
                if abs(px) > 0.01 or abs(py) > 0.01:
                    adj += f'{ind}  <adjust-transform position="{fnum(px)} {fnum(py)}"/>\n'
            elif not g:
                notes.append(f"{c['id']}: text box {x.get('geometry')!r} not understood, title exported centred")
            extra = [f"background {x['bg']}"] * (str(x.get("bg", "0x00000000")).lower() not in ("", "0x00000000", "#00000000")) + \
                    [f"{x['outline']}px outline"] * bool(int(x.get("outline") or 0))
            if extra:
                notes.append(f"{c['id']}: title {', '.join(extra)} not carried (Basic Title has no such setting here); position and size are")
            return (f'{ind}<title ref="r_title"{L} name="{_xa(_tl_name(p, c))}" {timing}{st}>\n{adj}'
                    f'{ind}  <text><text-style ref="{sid}">{_xa(x["text"])}</text-style></text>\n'
                    f'{ind}  <text-style-def id="{sid}"><text-style font="{_xa(x.get("family", "Helvetica"))}" fontSize="{x["size"]}" '
                    f'fontColor="{_fcp_color(x["color"])}"' + (' bold="1"' if int(x.get("weight", 400)) >= 600 else "") + ' alignment="center"/></text-style-def>\n'
                    f'{children}{ind}</title>\n')
        a = p["assets"][c["asset"]]
        if a["kind"] == "image":
            return f'{ind}<video ref="r_{c["asset"]}"{L} name="{_xa(a["name"])}" {timing}>\n{adj}{children}{ind}</video>\n'
        src = ' srcEnable="audio"' if kind == "audio" else ' srcEnable="video"' if a.get("has_audio") else ""
        return (f'{ind}<asset-clip ref="r_{c["asset"]}"{L} name="{_xa(a["name"])}" {timing} start="{_fcp_t(p, it["in"])}"{src}>\n'
                f'{retime}{adj}{children}{ind}</asset-clip>\n')

    v1 = next((t for t in tracks if t["name"] == "V1"), None)
    spine, cur = [], 0   # (offset, dur, local_start, item or None)
    for it in (_tl_items(p, v1, notes) if v1 else []):
        if it["start"] > cur:
            spine.append((cur, it["start"] - cur, cur, None))
        spine.append((it["start"], it["dur"], 0 if it["c"].get("text") else it["in"], it))
        cur = it["start"] + it["dur"]
    if cur < total:
        spine.append((cur, total - cur, cur, None))
    attached = {i: [] for i in range(len(spine))}
    for t in tracks:
        if t is v1:
            continue
        lane = int(t["name"][1:]) - 1 if t["kind"] == "video" else -int(t["name"][1:])
        if t["kind"] == "video" and lane == 0:
            lane = 1
        for it in _tl_items(p, t, notes):
            k = next(i for i, (o, d, _, _) in enumerate(spine) if o <= it["start"] < o + d)
            o, _, ls, _ = spine[k]
            attached[k].append(clip_xml(it, lane, ls + it["start"] - o, 0 if it["c"].get("text") else None, t["kind"], ind="          "))
    body = []
    for k, (o, d, ls, it) in enumerate(spine):
        ch = "".join(attached[k])
        if it is None:
            body.append(f'        <gap name="Gap" offset="{_fcp_t(p, o)}" start="{_fcp_t(p, ls)}" duration="{_fcp_t(p, d)}">\n{ch}        </gap>\n'
                        if ch else f'        <gap name="Gap" offset="{_fcp_t(p, o)}" start="{_fcp_t(p, ls)}" duration="{_fcp_t(p, d)}"/>\n')
        else:
            body.append(clip_xml(it, None, o, 0 if it["c"].get("text") else None, "video", ch))
    doc = ('<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE fcpxml>\n<fcpxml version="1.10">\n  <resources>\n' + "\n".join(res) + "\n  </resources>\n"
           f'  <library>\n    <event name="{_xa(p["name"])}">\n      <project name="{_xa(p["name"])}">\n'
           f'        <sequence format="r1" duration="{_fcp_t(p, total)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">\n'
           '          <spine>\n' + "".join("    " + line + "\n" for b in body for line in b.rstrip("\n").split("\n")) +
           '          </spine>\n        </sequence>\n      </project>\n    </event>\n  </library>\n</fcpxml>\n')
    f = out_dir / f"{p['name']}.fcpxml"
    f.write_text(doc, encoding="utf-8")
    return [str(f)], notes


def _otio_rt(p: dict, fr: float) -> dict:
    return {"OTIO_SCHEMA": "RationalTime.1", "rate": p["fps"][0] / p["fps"][1], "value": float(fr)}


def _otio_range(p: dict, start: float, dur: float) -> dict:
    return {"OTIO_SCHEMA": "TimeRange.1", "duration": _otio_rt(p, dur), "start_time": _otio_rt(p, start)}


def _otio_item(schema: str, name: str, rng: dict, **kw) -> dict:
    return {"OTIO_SCHEMA": schema, "metadata": kw.pop("metadata", {}), "name": name, "source_range": rng, "effects": kw.pop("effects", []),
            "markers": [], "enabled": True, "color": None, **kw}


def _export_otio(p: dict, out_dir: Path) -> tuple[list[str], list[str]]:
    """OpenTimelineIO JSON: every track, clip, gap and title; fades, transforms, speed and every other filter travel as effects with their parameters."""
    notes, children = [], []
    for t in _tl_tracks(p):
        kids, cur = [], 0
        for it in _tl_items(p, t, notes):
            c = it["c"]
            if it["start"] > cur:
                kids.append(_otio_item("Gap.1", "", _otio_range(p, 0, it["start"] - cur)))
            fx = [{"OTIO_SCHEMA": "Effect.1", "metadata": {"service": f["service"], "params": f["params"]}, "name": "", "effect_name": f.get("kid") or f["service"],
                   "enabled": True} for f in c["filters"]]
            if it["speed"] != 1:
                fx.insert(0, {"OTIO_SCHEMA": "LinearTimeWarp.1", "metadata": {}, "name": "", "effect_name": "LinearTimeWarp", "enabled": True, "time_scalar": float(it["speed"])})
            if c.get("text"):
                ref = {"OTIO_SCHEMA": "GeneratorReference.1", "metadata": {}, "name": "", "available_range": None, "available_image_bounds": None,
                       "generator_kind": "title", "parameters": {k: c["text"].get(k) for k in ("text", "size", "color", "geometry", "family", "weight", "outline", "olcolour", "bg")}}
                rng = _otio_range(p, 0, it["dur"])
            else:
                a = p["assets"][c["asset"]]
                avail = None if a["kind"] == "image" else _otio_range(p, 0, max(1, round(a["dur"] * p["fps"][0] / p["fps"][1])))
                ref = {"OTIO_SCHEMA": "ExternalReference.1", "metadata": {}, "name": a["name"], "available_range": avail, "available_image_bounds": None,
                       "target_url": Path(a["path"]).as_uri()}
                rng = _otio_range(p, it["in"], it["dur"])
            kids.append(_otio_item("Clip.2", _tl_name(p, c), rng, effects=fx, metadata={"10xeditor": {"clip": c["id"], "group": c.get("group")}},
                                   media_references={"DEFAULT_MEDIA": ref}, active_media_reference_key="DEFAULT_MEDIA"))
            cur = it["start"] + it["dur"]
        children.append(_otio_item("Track.1", t["name"], None, children=kids, kind="Audio" if t["kind"] == "audio" else "Video"))
    tl = {"OTIO_SCHEMA": "Timeline.1", "metadata": {"10xeditor": {"width": p["width"], "height": p["height"], "fps": p["fps"]}}, "name": p["name"],
          "global_start_time": None, "tracks": _otio_item("Stack.1", "tracks", None, children=children)}
    f = out_dir / f"{p['name']}.otio"
    f.write_text(json.dumps(tl, indent=1), encoding="utf-8")
    return [str(f)], notes


@mcp.tool()
def export_timeline(project: str, format: str = "otio") -> dict:
    """Export the timeline to finish the edit in another editor. format = otio (OpenTimelineIO: everything, effects kept as metadata) | fcpxml
    (Final Cut Pro / DaVinci Resolve: clips, in/out points, audio, titles, fades, opacity and static position/scale) | edl (CMX3600 cuts, one file per
    track) | all. Files go to <project>/exports; media paths are absolute so the other app can relink them. Anything the format cannot carry is listed
    in `dropped`, never silently skipped."""
    fmts = {"otio": _export_otio, "fcpxml": _export_fcpxml, "edl": _export_edl}
    want = list(fmts) if format == "all" else [format]
    if any(f not in fmts for f in want):
        raise ValueError("format: otio | fcpxml | edl | all")
    p = load(project)
    if not any(t["clips"] for t in p["tracks"]):
        raise ValueError("the timeline is empty")
    out_dir = pdir(project) / "exports"
    out_dir.mkdir(exist_ok=True)
    missing = sorted({p["assets"][c["asset"]]["path"] for t in p["tracks"] for c in t["clips"] if c.get("asset") and not Path(p["assets"][c["asset"]]["path"]).exists()})
    files, dropped = [], {}
    for f in want:
        fs, notes = fmts[f](p, out_dir)
        files += fs
        dropped[f] = list(dict.fromkeys(notes))
    res = {"format": format, "files": files, "dropped": dropped[want[0]] if len(want) == 1 else dropped}
    if missing:
        res["missing_media"] = missing
    return res



def main():
    if len(sys.argv) == 3 and sys.argv[1] == "--set-key":  # python server.py --set-key NAME=value
        k, v = sys.argv[2].split("=", 1)
        KEYS_FILE.parent.mkdir(exist_ok=True)
        kv = dict(l.split("=", 1) for l in KEYS_FILE.read_text().splitlines() if "=" in l) if KEYS_FILE.exists() else {}
        kv[k] = v
        KEYS_FILE.write_text("".join(f"{a}={b}\n" for a, b in kv.items()))
        KEYS_FILE.chmod(0o600)
        print("saved", k, "->", KEYS_FILE)
        sys.exit(0)
    mcp.run()


if __name__ == "__main__":
    main()

