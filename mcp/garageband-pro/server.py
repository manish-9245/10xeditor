"""garageband-pro: an MCP server for music production on macOS.

Compose (theory-aware, genre presets) -> MIDI -> render with FluidSynth (local, free) -> mix/master with ffmpeg -> analyse,
and drive the real GarageBand app (open/import MIDI, transport, menus, export) through macOS automation.
Written from scratch; inspired by rafaqat/gb-in-Claude and extao15/garageband-llm-bridge (both MIT).
"""
from __future__ import annotations

import hashlib, json, math, os, plistlib, random, re, shutil, struct, subprocess, sys, time
from pathlib import Path

from mcp.server.fastmcp import FastMCP

ROOT = Path(os.environ.get("GBPRO_ROOT", Path.home() / "GarageBandProjects")).expanduser()
HERE = Path(__file__).resolve().parent
SF2 = Path(os.environ.get("GBPRO_SOUNDFONT", HERE / "soundfonts" / "GeneralUser-GS.sf2"))
FFMPEG_CANDIDATES = ["/Applications/kdenlive.app/Contents/MacOS/ffmpeg", "/opt/homebrew/bin/ffmpeg", "ffmpeg"]
mcp = FastMCP("garageband-pro")


# ------------------------------------------------------------------ helpers
def run(cmd, timeout=900, **kw):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, **kw)


def tool(name: str) -> str:
    for c in (FFMPEG_CANDIDATES if name == "ffmpeg" else [name, f"/opt/homebrew/bin/{name}"]):
        p = shutil.which(c) or (c if Path(c).exists() else None)
        if p:
            return p
    raise RuntimeError(f"{name} not found" + (": brew install fluid-synth" if name == "fluidsynth" else ""))


def safe(name: str) -> str:
    if not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", name) or name.startswith("."):
        raise ValueError("name must match [A-Za-z0-9_.-], max 64 chars")
    return name


def sdir(name: str) -> Path:
    return ROOT / safe(name)


def load(name: str) -> dict:
    f = sdir(name) / "song.json"
    if not f.exists():
        raise ValueError(f"no song '{name}'; call new_song first")
    return json.loads(f.read_text())


def save(s: dict) -> None:
    d = sdir(s["name"])
    f = d / "song.json"
    if f.exists():
        h = d / "_history"
        h.mkdir(exist_ok=True)
        (h / f"{s['rev']:06d}.json").write_text(f.read_text())
        for old in sorted(h.glob("*.json"))[:-40]:
            old.unlink()
    s["rev"] += 1
    f.write_text(json.dumps(s))


def track_of(s: dict, name: str) -> dict:
    t = next((t for t in s["tracks"] if t["name"] == name), None)
    if not t:
        raise ValueError(f"no track '{name}'; tracks: {[t['name'] for t in s['tracks']]}")
    return t


def bpb(s: dict) -> float:
    """beats (quarter notes) per bar"""
    return s["ts"][0] * 4 / s["ts"][1]


# ------------------------------------------------------------------ music theory
NOTE_PC = {"C": 0, "C#": 1, "DB": 1, "D": 2, "D#": 3, "EB": 3, "E": 4, "F": 5, "F#": 6, "GB": 6, "G": 7, "G#": 8, "AB": 8, "A": 9, "A#": 10, "BB": 10, "B": 11}
SCALES = {"major": [0, 2, 4, 5, 7, 9, 11], "minor": [0, 2, 3, 5, 7, 8, 10], "dorian": [0, 2, 3, 5, 7, 9, 10], "phrygian": [0, 1, 3, 5, 7, 8, 10],
          "lydian": [0, 2, 4, 6, 7, 9, 11], "mixolydian": [0, 2, 4, 5, 7, 9, 10], "harmonic_minor": [0, 2, 3, 5, 7, 8, 11], "melodic_minor": [0, 2, 3, 5, 7, 9, 11],
          "pentatonic_major": [0, 2, 4, 7, 9], "pentatonic_minor": [0, 3, 5, 7, 10], "blues": [0, 3, 5, 6, 7, 10], "locrian": [0, 1, 3, 5, 6, 8, 10],
          "phrygian_dominant": [0, 1, 4, 5, 7, 8, 10], "hungarian_minor": [0, 2, 3, 6, 7, 8, 11]}
MINORISH = {"minor", "dorian", "phrygian", "harmonic_minor", "melodic_minor", "locrian", "pentatonic_minor", "blues", "hungarian_minor"}
ROMAN = {"I": 0, "II": 1, "III": 2, "IV": 3, "V": 4, "VI": 5, "VII": 6}
NAMES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]


def key_pc(key: str) -> int:
    k = key.strip().upper().replace("♯", "#").replace("♭", "B")
    k = k[0] + k[1:].replace("B", "B") if len(k) > 1 else k
    if k not in NOTE_PC:
        raise ValueError(f"bad key '{key}' (try C, F#, Bb, Eb ...)")
    return NOTE_PC[k]


def parse_pitch(x) -> int:
    """MIDI number, or a name like 'C4', 'F#3', 'Bb2' (C4 = 60)"""
    if isinstance(x, (int, float)):
        return int(x)
    m = re.fullmatch(r"([A-Ga-g])([#b♯♭]?)(-?\d)", str(x).strip())
    if not m:
        raise ValueError(f"bad pitch '{x}'")
    pc = NOTE_PC[(m[1] + m[2].replace("♯", "#").replace("♭", "b")).upper()]
    return 12 * (int(m[3]) + 1) + pc


def scale_notes(s: dict, lo: int = 36, hi: int = 96) -> list[int]:
    base, iv = key_pc(s["key"]), SCALES[s["scale"]]
    return [n for n in range(lo, hi + 1) if (n - base) % 12 in iv]


CHORD_Q = {"": [0, 4, 7], "m": [0, 3, 7], "dim": [0, 3, 6], "aug": [0, 4, 8], "sus2": [0, 2, 7], "sus4": [0, 5, 7], "7": [0, 4, 7, 10], "m7": [0, 3, 7, 10],
           "maj7": [0, 4, 7, 11], "mmaj7": [0, 3, 7, 11], "m7b5": [0, 3, 6, 10], "dim7": [0, 3, 6, 9], "6": [0, 4, 7, 9], "m6": [0, 3, 7, 9], "add9": [0, 4, 7, 14],
           "madd9": [0, 3, 7, 14], "9": [0, 4, 7, 10, 14], "m9": [0, 3, 7, 10, 14], "maj9": [0, 4, 7, 11, 14], "5": [0, 7]}


def parse_chord(sym: str, s: dict) -> dict:
    """Roman numeral ('i', 'VI', 'bVII', 'iv7', 'V7', 'IVmaj7', 'ii7') or absolute ('Am7', 'F#m', 'Cmaj7', 'Bb/D') -> {root pc, intervals, name, bass}"""
    sym = sym.strip()
    bass = None
    if "/" in sym:
        sym, b = sym.split("/", 1)
        bass = NOTE_PC.get(b.upper().replace("♯", "#").replace("♭", "B"))
    m = re.fullmatch(r"([b#]?)(VII|VI|IV|V|III|II|I|vii|vi|iv|v|iii|ii|i)(.*)", sym)
    if m:  # roman numeral relative to the song key/scale
        acc, num, suf = m.groups()
        deg = ROMAN[num.upper()]
        scale = SCALES[s["scale"]] if len(SCALES[s["scale"]]) == 7 else SCALES["minor" if s["scale"] in MINORISH else "major"]
        root = (key_pc(s["key"]) + scale[deg] + (-1 if acc == "b" else 1 if acc == "#" else 0)) % 12
        lower = num.islower()
        q = suf or ""
        if q in ("", "7", "9") and lower:
            q = "m" + q
        elif q == "7" and not lower and deg != 4 and False:
            q = "maj7"
        iv = CHORD_Q.get(q) or CHORD_Q.get(q.replace("min", "m")) or CHORD_Q[""]
    else:  # absolute chord name
        m = re.fullmatch(r"([A-G][#b♯♭]?)(.*)", sym)
        if not m:
            raise ValueError(f"can't read chord '{sym}'")
        root = NOTE_PC[m[1].upper().replace("♯", "#").replace("♭", "B")]
        q = m[2].replace("min", "m").replace("M7", "maj7").replace("Δ", "maj7").replace("-", "m")
        iv = CHORD_Q.get(q)
        if iv is None:
            raise ValueError(f"unknown chord quality '{q}' in '{sym}'")
    return {"root": root, "iv": iv, "name": sym, "bass": bass}


def voice(ch: dict, octave: int = 4, spread: str = "close", inv: int = 0) -> list[int]:
    base = 12 * (octave + 1) + ch["root"]
    notes = [base + i for i in ch["iv"]]
    for _ in range(inv % len(notes)):
        notes.append(notes.pop(0) + 12)
    if spread == "open" and len(notes) >= 3:
        notes[1] += 12
    return notes


# ------------------------------------------------------------------ GM instruments
GM = ["Acoustic Grand Piano", "Bright Acoustic Piano", "Electric Grand Piano", "Honky-tonk Piano", "Electric Piano 1 (Rhodes)", "Electric Piano 2 (FM)", "Harpsichord", "Clavinet",
      "Celesta", "Glockenspiel", "Music Box", "Vibraphone", "Marimba", "Xylophone", "Tubular Bells", "Dulcimer", "Drawbar Organ", "Percussive Organ", "Rock Organ", "Church Organ",
      "Reed Organ", "Accordion", "Harmonica", "Tango Accordion", "Nylon Guitar", "Steel Guitar", "Jazz Guitar", "Clean Electric Guitar", "Muted Electric Guitar", "Overdriven Guitar",
      "Distortion Guitar", "Guitar Harmonics", "Acoustic Bass", "Fingered Bass", "Picked Bass", "Fretless Bass", "Slap Bass 1", "Slap Bass 2", "Synth Bass 1", "Synth Bass 2",
      "Violin", "Viola", "Cello", "Contrabass", "Tremolo Strings", "Pizzicato Strings", "Orchestral Harp", "Timpani", "String Ensemble 1", "String Ensemble 2", "Synth Strings 1",
      "Synth Strings 2", "Choir Aahs", "Voice Oohs", "Synth Voice", "Orchestra Hit", "Trumpet", "Trombone", "Tuba", "Muted Trumpet", "French Horn", "Brass Section", "Synth Brass 1",
      "Synth Brass 2", "Soprano Sax", "Alto Sax", "Tenor Sax", "Baritone Sax", "Oboe", "English Horn", "Bassoon", "Clarinet", "Piccolo", "Flute", "Recorder", "Pan Flute",
      "Blown Bottle", "Shakuhachi", "Whistle", "Ocarina", "Square Lead", "Saw Lead", "Calliope Lead", "Chiff Lead", "Charang Lead", "Voice Lead", "Fifths Lead", "Bass+Lead",
      "New Age Pad", "Warm Pad", "Polysynth Pad", "Choir Pad", "Bowed Pad", "Metallic Pad", "Halo Pad", "Sweep Pad", "Rain FX", "Soundtrack FX", "Crystal FX", "Atmosphere FX",
      "Brightness FX", "Goblins FX", "Echoes FX", "Sci-Fi FX", "Sitar", "Banjo", "Shamisen", "Koto", "Kalimba", "Bagpipe", "Fiddle", "Shanai", "Tinkle Bell", "Agogo",
      "Steel Drums", "Woodblock", "Taiko Drum", "Melodic Tom", "Synth Drum", "Reverse Cymbal", "Guitar Fret Noise", "Breath Noise", "Seashore", "Bird Tweet", "Telephone Ring",
      "Helicopter", "Applause", "Gunshot"]
ALIAS = {"piano": 0, "rhodes": 4, "epiano": 4, "electric piano": 4, "organ": 16, "church organ": 19, "nylon guitar": 24, "acoustic guitar": 25, "steel guitar": 25, "clean guitar": 27,
         "electric guitar": 27, "muted guitar": 28, "overdrive guitar": 29, "distortion guitar": 30, "bass": 33, "electric bass": 33, "finger bass": 33, "pick bass": 34, "fretless": 35,
         "slap bass": 36, "synth bass": 38, "acoustic bass": 32, "upright bass": 32, "violin": 40, "viola": 41, "cello": 42, "strings": 48, "string ensemble": 48, "harp": 46, "pizzicato": 45,
         "choir": 52, "voice": 54, "brass": 61, "trumpet": 56, "trombone": 57, "horn": 60, "french horn": 60, "sax": 65, "alto sax": 65, "tenor sax": 66, "clarinet": 71, "flute": 73,
         "pan flute": 75, "synth lead": 80, "saw lead": 81, "square lead": 80, "pad": 89, "warm pad": 89, "synth pad": 90, "choir pad": 91, "halo pad": 94, "sweep pad": 95, "bells": 14,
         "celesta": 8, "glockenspiel": 9, "music box": 10, "vibraphone": 11, "vibes": 11, "marimba": 12, "kalimba": 108, "sitar": 104, "koto": 107, "steel drums": 114, "taiko": 116,
         "atmosphere": 99, "crystal": 98, "fx": 97}


def program_of(x) -> int:
    if isinstance(x, int):
        return max(0, min(127, x))
    k = str(x).strip().lower()
    if k in ALIAS:
        return ALIAS[k]
    for i, n in enumerate(GM):
        if k == n.lower() or k in n.lower():
            return i
    raise ValueError(f"unknown instrument '{x}'; see list_instruments")


# ------------------------------------------------------------------ drums (GM map on channel 10)
D = {"kick": 36, "rim": 37, "snare": 38, "clap": 39, "hat": 42, "pedal_hat": 44, "open_hat": 46, "low_tom": 45, "mid_tom": 47, "hi_tom": 50, "crash": 49, "ride": 51,
     "cowbell": 56, "tambourine": 54, "shaker": 70, "conga_hi": 62, "conga_lo": 64, "clave": 75, "snap": 39, "kick2": 35, "bongo_hi": 60, "bongo_lo": 61, "cabasa": 69, "guiro": 73}
# 16-step patterns per bar: 'X' accent, 'x' hit, 'o' ghost (soft), '.' rest
DRUMS = {
    "four_on_floor": {"kick": "x...x...x...x...", "clap": "....x.......x...", "hat": "..x...x...x...x.", "open_hat": "..x...x...x...x.".replace("x", ".", 2) if False else "......x.......x.", "shaker": "xxxxxxxxxxxxxxxx"},
    "boom_bap": {"kick": "x.....x...x.....", "snare": "....x.......x...", "hat": "x.x.x.x.x.x.x.x.", "ghost": "...o.......o...."},
    "lofi": {"kick": "x.....x..x......", "snare": "....x.......x...", "hat": "x.x.xox.x.x.xox.", "rim": "...............o"},
    "trap": {"kick": "x.....x...x.....", "snare": "........x.......", "clap": "........x.......", "hat": "xxxxxxxxxxxxxxxx", "open_hat": "..............x."},
    "drill": {"kick": "x.......x.x.....", "snare": "..........x.....", "hat": "x.xxx.xxx.xxx.xx", "clap": "........x......."},
    "pop": {"kick": "x.......x.x.....", "snare": "....x.......x...", "hat": "x.x.x.x.x.x.x.x.", "clap": "....x.......x..."},
    "rock": {"kick": "x.......x.x.....", "snare": "....x.......x...", "hat": "x.x.x.x.x.x.x.x.", "crash": "x..............."},
    "punk": {"kick": "x.x.x.x.x.x.x.x.", "snare": "..x...x...x...x.", "hat": "xxxxxxxxxxxxxxxx"},
    "dnb": {"kick": "x.........x.....", "snare": "....x.......x...", "hat": "x.x.x.x.x.x.x.x.", "open_hat": "..x...x...x...x."},
    "reggaeton": {"kick": "x..x..x.x..x..x.", "snare": "...x..x....x..x.", "hat": "x.x.x.x.x.x.x.x."},
    "afrobeat": {"kick": "x..x..x...x.x...", "snare": "....x..o....x...", "hat": "x.xxx.xxx.xxx.xx", "shaker": "xxxxxxxxxxxxxxxx", "clave": "x..x..x...x.x..."},
    "house": {"kick": "x...x...x...x...", "clap": "....x.......x...", "hat": "..x...x...x...x.", "open_hat": "..x...x...x...x.", "shaker": "x.x.x.x.x.x.x.xx"},
    "techno": {"kick": "x...x...x...x...", "hat": "..x...x...x...x.", "open_hat": ".x...x...x...x..", "clap": "....x.......x..."},
    "disco": {"kick": "x...x...x...x...", "snare": "....x.......x...", "hat": "x.x.x.x.x.x.x.x.", "open_hat": "..x...x...x...x."},
    "funk": {"kick": "x..x..x...x.x...", "snare": "....x..o.o..x..o", "hat": "x.xxx.xxx.xxx.xx"},
    "halftime": {"kick": "x.......x.......", "snare": "........x.......", "hat": "x.x.x.x.x.x.x.x."},
    "shuffle": {"kick": "x.....x.x.....x.", "snare": "......x.......x.", "hat": "x.x.x.x.x.x.x.x."},
    "bossa": {"kick": "x..x..x...x..x..", "rim": "x..x..x...x..x..", "hat": "x.x.x.x.x.x.x.x."},
    "ambient": {"kick": "x...............", "hat": "..............x.", "shaker": "x...x...x...x..."},
    "cinematic": {"kick": "x...............", "low_tom": "........x.......", "crash": "x..............."},
    "breakbeat": {"kick": "x.........x.....", "snare": "....x.o.o..ox...", "hat": "x.x.x.x.x.x.x.x."},
    "waltz": {"kick": "x...............", "snare": "....x...x...", "hat": "x...x...x..."},
}
VEL = {"X": 118, "x": 96, "o": 50}


def drum_notes(pattern: str, bars: int, start_bar: int, s: dict, swing: float = 0.0, fill_every: int = 0, density: float = 1.0, seed: int = 1) -> list:
    if pattern not in DRUMS:
        raise ValueError("patterns: " + ", ".join(DRUMS))
    rnd = random.Random(seed)
    out, B = [], bpb(s)
    step = B / 16
    for bar in range(bars):
        t0 = (start_bar + bar) * B
        fill = fill_every and (bar + 1) % fill_every == 0
        for inst, pat in DRUMS[pattern].items():
            pitch = D.get(inst, D["snare"] if inst == "ghost" else 38)
            L = len(pat)
            for i, c in enumerate(pat):
                if c == ".":
                    continue
                if density < 1 and inst in ("hat", "shaker", "ghost", "rim") and rnd.random() > density:
                    continue
                if fill and i >= 12 and inst in ("kick", "hat", "open_hat", "clap", "crash"):
                    continue
                st = t0 + i * (B / L) + (swing * (B / L) * 0.5 if i % 2 else 0)
                v = max(30, min(127, VEL[c] + rnd.randint(-6, 6) - (14 if inst in ("hat", "shaker") and i % 4 else 0)))
                out.append([round(st, 4), round(step * 0.9, 4), pitch, v])
        if fill:  # tom/snare roll across the last 4 steps
            for j, p in enumerate([D["snare"], D["snare"], D["hi_tom"], D["low_tom"]]):
                out.append([round(t0 + (12 + j) * step, 4), round(step * 0.9, 4), p, 90 + j * 8])
    return out


# ------------------------------------------------------------------ the song model
@mcp.tool()
def new_song(name: str, bpm: float = 100, key: str = "C", scale: str = "minor", time_sig: str = "4/4") -> dict:
    """Start a song. key: C, F#, Bb ... scale: major minor dorian phrygian lydian mixolydian harmonic_minor melodic_minor pentatonic_major pentatonic_minor blues locrian.
    Everything (tracks, notes, chords) is stored in beats from the start; bars are counted from 1 in the tools."""
    d = sdir(name)
    if (d / "song.json").exists():
        raise ValueError(f"song '{name}' exists")
    if scale not in SCALES:
        raise ValueError("scales: " + ", ".join(SCALES))
    key_pc(key)
    n, den = (int(x) for x in time_sig.split("/"))
    d.mkdir(parents=True, exist_ok=True)
    s = {"name": name, "rev": 0, "bpm": bpm, "key": key, "scale": scale, "ts": [n, den], "tracks": [], "harmony": {}, "markers": []}
    save(s)
    return {"song": name, "dir": str(d), "bpm": bpm, "key": f"{key} {scale}"}


@mcp.tool()
def song_info(song: str) -> dict:
    """Summary: tempo, key, length in bars/seconds, tracks (instrument, note counts), chord per bar, markers."""
    s = load(song)
    end = max([n[0] + n[1] for t in s["tracks"] for n in t["notes"]] + [0])
    B = bpb(s)
    return {"bpm": s["bpm"], "key": f"{s['key']} {s['scale']}", "time_sig": s["ts"], "bars": math.ceil(end / B - 1e-9), "seconds": round(end * 60 / s["bpm"], 1),
            "tracks": [{"name": t["name"], "instrument": "drums" if t["drums"] else GM[t["program"]], "notes": len(t["notes"]), "vol": t["vol"], "pan": t["pan"],
                        "reverb": t["reverb"], "muted": t.get("mute", False)} for t in s["tracks"]],
            "chords": {str(b): c["name"] for b, c in sorted(s["harmony"].items(), key=lambda kv: int(kv[0]))}, "markers": s["markers"]}


@mcp.tool()
def set_song(song: str, bpm: float | None = None, key: str | None = None, scale: str | None = None) -> dict:
    """Change tempo / key / scale (notes already written are not transposed; use transpose)."""
    s = load(song)
    if bpm:
        s["bpm"] = bpm
    if key:
        key_pc(key)
        s["key"] = key
    if scale:
        if scale not in SCALES:
            raise ValueError("scales: " + ", ".join(SCALES))
        s["scale"] = scale
    save(s)
    return {"bpm": s["bpm"], "key": f"{s['key']} {s['scale']}"}


@mcp.tool()
def add_track(song: str, name: str, instrument: str | int = "piano", drums: bool = False, volume: int = 100, pan: int = 64, reverb: int = 30, chorus: int = 0) -> dict:
    """Add a track. instrument = General MIDI name/alias ('rhodes', 'warm pad', 'fingered bass', 'strings', 'synth lead', ...) or program 0-127; drums=True makes a drum kit.
    volume 0-127, pan 0 (L) - 64 (centre) - 127 (R), reverb/chorus sends 0-127."""
    s = load(song)
    if any(t["name"] == name for t in s["tracks"]):
        raise ValueError(f"track '{name}' exists")
    if len(s["tracks"]) >= 15:
        raise ValueError("max 15 tracks (MIDI has 16 channels, one is drums)")
    s["tracks"].append({"name": name, "program": 0 if drums else program_of(instrument), "drums": drums, "vol": volume, "pan": pan, "reverb": reverb, "chorus": chorus, "notes": []})
    save(s)
    return {"track": name, "instrument": "drums" if drums else GM[s["tracks"][-1]["program"]]}


@mcp.tool()
def set_track(song: str, track: str, instrument: str | int | None = None, volume: int | None = None, pan: int | None = None, reverb: int | None = None,
              chorus: int | None = None, mute: bool | None = None, rename: str | None = None) -> dict:
    """Change a track's instrument / mix settings."""
    s = load(song)
    t = track_of(s, track)
    if instrument is not None:
        t["program"] = program_of(instrument)
    for k, v in (("vol", volume), ("pan", pan), ("reverb", reverb), ("chorus", chorus), ("mute", mute)):
        if v is not None:
            t[k] = v
    if rename:
        t["name"] = rename
    save(s)
    return {"ok": True}


@mcp.tool()
def delete_track(song: str, track: str) -> dict:
    s = load(song)
    s["tracks"].remove(track_of(s, track))
    save(s)
    return {"deleted": track}


@mcp.tool()
def clear_track(song: str, track: str, from_bar: int | None = None, to_bar: int | None = None) -> dict:
    """Remove notes from a track (all, or only bars from_bar..to_bar inclusive, 1-based)."""
    s = load(song)
    t, B = track_of(s, track), bpb(s)
    lo = (from_bar - 1) * B if from_bar else -1
    hi = to_bar * B if to_bar else 1e12
    n0 = len(t["notes"])
    t["notes"] = [n for n in t["notes"] if not (lo <= n[0] < hi)]
    save(s)
    return {"removed": n0 - len(t["notes"])}


@mcp.tool()
def add_notes(song: str, track: str, notes: list[dict]) -> dict:
    """Write notes by hand. Each note: {pitch: 60 or 'C4' (or a list for a chord), bar: 1-based bar, beat: position inside the bar (0-based, in quarter notes, default 0),
    dur: length in beats (default 1), vel: 1-127 (default 90)}. Or use 'start' = absolute beats from song start instead of bar/beat."""
    s = load(song)
    t, B = track_of(s, track), bpb(s)
    n = 0
    for x in notes:
        st = x["start"] if "start" in x else (x.get("bar", 1) - 1) * B + x.get("beat", 0)
        for p in (x["pitch"] if isinstance(x["pitch"], list) else [x["pitch"]]):
            t["notes"].append([round(st, 4), round(x.get("dur", 1), 4), parse_pitch(p), int(x.get("vel", 90))])
            n += 1
    t["notes"].sort()
    save(s)
    return {"added": n}


@mcp.tool()
def add_chords(song: str, track: str, progression: str, start_bar: int = 1, bars: int | None = None, style: str = "block", octave: int = 3, vel: int = 85,
               beats_per_chord: float | None = None, voicing: str = "close", inversion_flow: bool = True, rhythm: str | None = None) -> dict:
    """Write a chord progression on a track and remember it as the song's harmony (bass/melody follow it).
    progression: space-separated, roman numerals relative to the key ('i VI III VII', 'ii7 V7 Imaj7', 'i bVII bVI V') or names ('Am F C G', 'Cmaj7 Dm7 G7').
    Each chord lasts one bar unless beats_per_chord is set; the list repeats to fill `bars`. style: block | pad (sustained, soft) | arp (up) | arp_updown | strum |
    stabs (off-beat hits) | piano (low root + chord hits) | broken | rhythm (use rhythm='x..x..x.x..x....' 16-step string)."""
    s = load(song)
    t, B = track_of(s, track), bpb(s)
    chords = [parse_chord(c, s) for c in progression.split()]
    per = beats_per_chord or B
    total = bars * B if bars else len(chords) * per
    n_ch = int(round(total / per))
    out, prev = [], None
    for i in range(n_ch):
        ch = chords[i % len(chords)]
        st = (start_bar - 1) * B + i * per
        inv = 0
        if inversion_flow and prev is not None:  # keep voices close to the previous chord
            best = min(range(len(ch["iv"])), key=lambda k: abs(sum(voice(ch, octave, voicing, k)) / len(ch["iv"]) - sum(prev) / len(prev)))
            inv = best
        v = voice(ch, octave, voicing, inv)
        prev = v
        if ch["bass"] is not None and style in ("block", "pad", "piano"):
            pass
        step = per / 8
        if style in ("block", "pad"):
            for p in v:
                out.append([st, per * (0.98 if style == "pad" else 0.92), p, vel - (14 if style == "pad" else 0)])
        elif style in ("arp", "arp_updown", "broken"):
            seq = v + [p + 12 for p in v[:1]]
            seq = (seq + seq[-2:0:-1]) if style == "arp_updown" else seq
            if style == "broken":
                seq = [v[0], v[2 % len(v)], v[1], v[2 % len(v)]]
            k = 0
            tt = 0.0
            while tt < per - 1e-6:
                out.append([st + tt, step * 0.95, seq[k % len(seq)], vel - (8 if k % 2 else 0)])
                tt += step
                k += 1
        elif style == "strum":
            for j, p in enumerate(v):
                out.append([st + j * 0.04, per * 0.9, p, vel - j * 3])
        elif style == "stabs":
            for off in (B * 0.375, B * 0.875) if per == B else (per * 0.375, per * 0.875):
                for p in v:
                    out.append([st + off, 0.3, p, vel + 8])
        elif style == "piano":
            out.append([st, per * 0.95, v[0] - 12, vel])
            for off in (B / 4, B / 2, B * 0.75):
                if off < per:
                    for p in v[1:]:
                        out.append([st + off, B / 4 * 0.9, p, vel - 12])
        elif style == "rhythm":
            pat = rhythm or "x..x..x.x..x...."
            for j, c in enumerate(pat):
                if c != ".":
                    for p in v:
                        out.append([st + j * per / len(pat), per / len(pat) * 0.9, p, vel + (10 if c == "X" else 0)])
        else:
            raise ValueError("style: block pad arp arp_updown broken strum stabs piano rhythm")
        s["harmony"].update({str(int(st // B) + 1 + k): ch for k in range(int(per // B) or 1)} if per >= B else {str(int(st // B) + 1): ch})
    t["notes"] += [[round(a, 4), round(b, 4), int(c), int(d)] for a, b, c, d in out]
    t["notes"].sort()
    save(s)
    return {"chords": [c["name"] for c in chords], "notes": len(out), "bars": int(total / B)}


@mcp.tool()
def add_drums(song: str, track: str, pattern: str = "pop", start_bar: int = 1, bars: int = 8, swing: float = 0.0, fill_every: int = 0, density: float = 1.0, seed: int = 1) -> dict:
    """Write a drum groove on a drum track. patterns: """ + ", ".join(DRUMS) + """. swing 0-1 pushes off-beat 16ths late (0.3 = lofi feel),
    fill_every=4 puts a tom/snare fill at the end of every 4th bar, density <1 thins hats/shakers."""
    s = load(song)
    t = track_of(s, track)
    if not t["drums"]:
        raise ValueError(f"'{track}' is not a drum track (add_track(..., drums=True))")
    t["notes"] += drum_notes(pattern, bars, start_bar - 1, s, swing, fill_every, density, seed)
    t["notes"].sort()
    save(s)
    return {"pattern": pattern, "bars": bars}


@mcp.tool()
def add_bassline(song: str, track: str, style: str = "root_8th", start_bar: int = 1, bars: int = 8, octave: int = 2, vel: int = 100, seed: int = 3) -> dict:
    """Bass that follows the chords written with add_chords (falls back to the key's tonic). style: root_8th | root_pulse (quarter notes) | octave (bouncing) |
    walking (stepwise to the next chord) | 808 (long sub notes, hits on the 1 and syncopations) | syncopated | whole (one note per bar)."""
    s = load(song)
    t, B = track_of(s, track), bpb(s)
    rnd = random.Random(seed)
    tonic = {"root": key_pc(s["key"]), "iv": [0, 7], "name": s["key"], "bass": None}
    out = []

    def root_of(bar):
        ch = s["harmony"].get(str(bar)) or tonic
        return 12 * (octave + 1) + (ch["bass"] if ch["bass"] is not None else ch["root"]), ch

    for bi in range(bars):
        bar = start_bar + bi
        r, ch = root_of(bar)
        nxt, _ = root_of(bar + 1)
        t0 = (bar - 1) * B
        if style == "whole":
            out.append([t0, B * 0.95, r, vel])
        elif style == "root_pulse":
            out += [[t0 + k, 0.9, r, vel - (10 if k % 2 else 0)] for k in range(int(B))]
        elif style == "root_8th":
            out += [[t0 + k * 0.5, 0.45, r, vel - (12 if k % 2 else 0)] for k in range(int(B * 2))]
        elif style == "octave":
            out += [[t0 + k * 0.5, 0.45, r + (12 if k % 2 else 0), vel - (10 if k % 2 else 0)] for k in range(int(B * 2))]
        elif style == "walking":
            sc = [n for n in scale_notes(s, 24, 60)]
            fifth = r + 7
            target = nxt
            steps = [r, r + ch["iv"][1 if len(ch["iv"]) > 1 else 0], fifth, target - (1 if target > r else -1) if target != r else r + 2]
            out += [[t0 + k, 0.95, min(sc, key=lambda x: abs(x - steps[k]) + (0 if (x - key_pc(s['key'])) % 12 in SCALES[s['scale']] else 99)) if k and k < 3 else steps[k], vel - (6 if k % 2 else 0)] for k in range(min(4, int(B)))]
        elif style == "808":
            out += [[t0, B * 0.7, r - 0, vel + 10]]
            if B >= 4:
                out += [[t0 + 2.75, 0.75, r, vel], [t0 + 3.5, 0.5, r + (12 if rnd.random() < 0.3 else 0), vel - 10]]
        elif style == "syncopated":
            for off, ln in ((0, 0.75), (0.75, 0.5), (1.5, 0.5), (2.5, 0.5), (3.25, 0.5)):
                if off < B:
                    out.append([t0 + off, ln, r + (12 if off in (1.5, 3.25) and rnd.random() < 0.4 else 0), vel - (8 if off else 0)])
        else:
            raise ValueError("style: root_8th root_pulse octave walking 808 syncopated whole")
    t["notes"] += [[round(a, 4), round(b, 4), int(c), int(d)] for a, b, c, d in out]
    t["notes"].sort()
    save(s)
    return {"style": style, "notes": len(out)}


@mcp.tool()
def add_melody(song: str, track: str, start_bar: int = 1, bars: int = 8, octave: int = 5, density: float = 0.6, contour: str = "arch", seed: int = 11, vel: int = 95,
               rest_chance: float = 0.15, motif_bars: int = 2) -> dict:
    """Generate a singable melody in the song's key. It lands on chord tones of the written harmony on strong beats, steps mostly stepwise, repeats a motif
    every `motif_bars` bars with variation (so it sounds composed, not random), and resolves to the tonic at the end. contour: arch | rise | fall | wave | flat.
    density 0.2 (sparse) - 1 (busy). Change `seed` for a different tune."""
    s = load(song)
    t, B = track_of(s, track), bpb(s)
    rnd = random.Random(seed)
    sc = scale_notes(s, 12 * (octave + 1) - 2, 12 * (octave + 1) + 14)
    if not sc:
        raise ValueError("no scale notes in range")
    tonic = key_pc(s["key"])
    rhythms = [[1, 1, 1, 1], [1.5, 0.5, 1, 1], [0.5, 0.5, 1, 0.5, 0.5, 1], [2, 1, 1], [1, 0.5, 0.5, 1, 1], [0.75, 0.75, 0.5, 1, 1], [0.5] * 8]
    if density < 0.4:
        rhythms = [[2, 2], [3, 1], [2, 1, 1], [1, 3]]
    elif density > 0.8:
        rhythms = [[0.5] * 8, [0.5, 0.5, 1, 0.5, 0.5, 0.5, 0.5], [0.5, 0.25, 0.25, 1, 0.5, 0.5, 1]]
    motif: list = []
    out, idx = [], len(sc) // 2
    for bi in range(bars):
        bar = start_bar + bi
        t0 = (bar - 1) * B
        frac = bi / max(1, bars - 1)
        goal = {"arch": math.sin(frac * math.pi), "rise": frac, "fall": 1 - frac, "wave": 0.5 + 0.5 * math.sin(frac * math.pi * 3), "flat": 0.5}[contour]
        center = int(len(sc) * (0.25 + 0.5 * goal))
        ch = s["harmony"].get(str(bar))
        tones = {(ch["root"] + i) % 12 for i in ch["iv"]} if ch else {tonic, (tonic + 7) % 12, (tonic + (3 if s["scale"] in MINORISH else 4)) % 12}
        if bi % motif_bars and len(motif) >= motif_bars and bi >= motif_bars:  # repeat the motif's rhythm, shift pitches a little
            base = motif[(bi % motif_bars)]
            rh = base
        else:
            rh = rnd.choice(rhythms)
            if bi < motif_bars:
                motif.append(rh)
        beat = 0.0
        for k, d in enumerate(rh):
            if beat >= B - 1e-6:
                break
            d = min(d, B - beat)
            if rnd.random() < rest_chance and k not in (0,):
                beat += d
                continue
            strong = beat % 2 == 0
            move = rnd.choice([-2, -1, -1, 0, 1, 1, 2, 3 if rnd.random() < 0.2 else 1])
            idx = int(max(0, min(len(sc) - 1, idx + move + (1 if idx < center - 2 else -1 if idx > center + 2 else 0))))
            if strong:  # snap to the nearest chord tone
                near = sorted(range(len(sc)), key=lambda j: (abs(j - idx), sc[j] % 12 not in tones))
                idx = next((j for j in near if sc[j] % 12 in tones and abs(j - idx) <= 3), idx)
            if bi == bars - 1 and k == len(rh) - 1:  # final note: tonic, held
                idx = min(range(len(sc)), key=lambda j: (sc[j] % 12 != tonic, abs(j - len(sc) // 2)))
                d = B - beat
            out.append([t0 + beat, d * 0.95, sc[idx], int(vel + (8 if strong else -4) + rnd.randint(-5, 5))])
            beat += d
    t["notes"] += [[round(a, 4), round(b, 4), int(c), int(d)] for a, b, c, d in out]
    t["notes"].sort()
    save(s)
    return {"notes": len(out), "contour": contour}


@mcp.tool()
def copy_bars(song: str, track: str, from_bar: int, bars: int, to_bar: int, times: int = 1) -> dict:
    """Copy bars of a track to another place (repeat a verse as a chorus, loop a groove). times=3 pastes 3 consecutive copies."""
    s = load(song)
    t, B = track_of(s, track), bpb(s)
    lo, hi = (from_bar - 1) * B, (from_bar - 1 + bars) * B
    src = [n for n in t["notes"] if lo <= n[0] < hi]
    for k in range(times):
        shift = (to_bar - from_bar + k * bars) * B
        t["notes"] += [[round(n[0] + shift, 4), n[1], n[2], n[3]] for n in src]
    t["notes"].sort()
    for b in range(bars * times):  # carry harmony along
        h = s["harmony"].get(str(from_bar + b % bars))
        if h:
            s["harmony"][str(to_bar + b)] = h
    save(s)
    return {"copied_notes": len(src) * times}


@mcp.tool()
def transpose(song: str, semitones: int, track: str | None = None, set_key: bool = True) -> dict:
    """Transpose a track (or the whole song, drums excluded) by semitones and (for the whole song) update the key."""
    s = load(song)
    for t in s["tracks"]:
        if (track is None or t["name"] == track) and not t["drums"]:
            for n in t["notes"]:
                n[2] = max(0, min(127, n[2] + semitones))
    if track is None and set_key:
        s["key"] = NAMES[(key_pc(s["key"]) + semitones) % 12]
        for h in s["harmony"].values():
            h["root"] = (h["root"] + semitones) % 12
    save(s)
    return {"key": s["key"]}


@mcp.tool()
def humanize(song: str, track: str | None = None, timing_ms: float = 12, velocity: int = 8, seed: int = 5) -> dict:
    """Make it feel played: random timing (± timing_ms) and velocity (± velocity) on a track or all tracks."""
    s = load(song)
    rnd = random.Random(seed)
    sec_per_beat = 60 / s["bpm"]
    n = 0
    for t in s["tracks"]:
        if track is None or t["name"] == track:
            for x in t["notes"]:
                x[0] = round(max(0, x[0] + rnd.uniform(-1, 1) * timing_ms / 1000 / sec_per_beat), 4)
                x[3] = max(1, min(127, x[3] + rnd.randint(-velocity, velocity)))
                n += 1
    save(s)
    return {"notes": n}


@mcp.tool()
def quantize(song: str, track: str, grid: float = 0.25, strength: float = 1.0) -> dict:
    """Snap note starts to a grid in beats (0.25 = 16th, 0.5 = 8th, 1 = quarter)."""
    s = load(song)
    for x in track_of(s, track)["notes"]:
        q = round(x[0] / grid) * grid
        x[0] = round(x[0] + (q - x[0]) * strength, 4)
    save(s)
    return {"ok": True}


@mcp.tool()
def mark(song: str, bar: int, label: str) -> dict:
    """Name a section (Intro, Verse, Chorus, Drop...) at a bar; markers are saved into the MIDI and shown in GarageBand."""
    s = load(song)
    s["markers"] = [m for m in s["markers"] if m["bar"] != bar] + [{"bar": bar, "label": label}]
    s["markers"].sort(key=lambda m: m["bar"])
    save(s)
    return {"markers": s["markers"]}


@mcp.tool()
def undo(song: str, steps: int = 1) -> dict:
    """Undo the last N edits of a song (last 40 versions kept)."""
    d, done = sdir(song) / "_history", 0
    for _ in range(steps):
        fs = sorted(d.glob("*.json")) if d.exists() else []
        if not fs:
            break
        cur = load(song)
        prev = json.loads(fs[-1].read_text())
        prev["rev"] = cur["rev"] + 1
        (sdir(song) / "song.json").write_text(json.dumps(prev))
        fs[-1].unlink()
        done += 1
    return {"undone": done}


@mcp.tool()
def list_instruments(query: str = "") -> dict:
    """General MIDI instruments (program numbers) + friendly aliases, filtered by `query`."""
    q = query.lower()
    return {"instruments": {i: n for i, n in enumerate(GM) if q in n.lower()}, "aliases": {k: v for k, v in ALIAS.items() if q in k},
            "drum_patterns": list(DRUMS), "scales": list(SCALES), "chord_qualities": list(CHORD_Q)}


# ------------------------------------------------------------------ MIDI file writer (Standard MIDI File, format 1)
def _vlq(n: int) -> bytes:
    b = [n & 0x7F]
    n >>= 7
    while n:
        b.append((n & 0x7F) | 0x80)
        n >>= 7
    return bytes(reversed(b))


def to_midi(s: dict, only: str | None = None, tail_beats: float = 0.0) -> bytes:
    PPQ = 480
    B = bpb(s)
    trks = []
    meta = bytearray()
    meta += b"\x00\xff\x03" + _vlq(len(s["name"])) + s["name"].encode()
    meta += b"\x00\xff\x51\x03" + int(60_000_000 / s["bpm"]).to_bytes(3, "big")
    meta += b"\x00\xff\x58\x04" + bytes([s["ts"][0], int(math.log2(s["ts"][1])), 24, 8])
    kp = key_pc(s["key"])
    sf = {0: 0, 7: 1, 2: 2, 9: 3, 4: 4, 11: 5, 6: 6, 1: -5, 8: -4, 3: -3, 10: -2, 5: -1}
    minor = s["scale"] in MINORISH
    mk = (kp + 3) % 12 if minor else kp  # relative major decides the key signature
    meta += b"\x00\xff\x59\x02" + struct.pack("b", sf.get(mk, 0)) + bytes([1 if minor else 0])
    last = 0
    for m in s["markers"]:
        t = int((m["bar"] - 1) * B * PPQ)
        meta += _vlq(t - last) + b"\xff\x06" + _vlq(len(m["label"])) + m["label"].encode()
        last = t
    meta += b"\x00\xff\x2f\x00"
    trks.append(bytes(meta))
    ch_i = 0
    for t in s["tracks"]:
        if (only and t["name"] != only) or t.get("mute"):
            if only is None and t.get("mute"):
                ch_i += 0 if t["drums"] else 1
            continue
        if t["drums"]:
            ch = 9
        else:
            ch = ch_i if ch_i < 9 else ch_i + 1
            ch_i += 1
        ev = []  # (tick, order, bytes)
        ev.append((0, 0, bytes([0xB0 | ch, 7, t["vol"]])))
        ev.append((0, 0, bytes([0xB0 | ch, 10, t["pan"]])))
        ev.append((0, 0, bytes([0xB0 | ch, 91, t["reverb"]])))
        ev.append((0, 0, bytes([0xB0 | ch, 93, t["chorus"]])))
        if not t["drums"]:
            ev.append((0, 1, bytes([0xC0 | ch, t["program"]])))
        for st, du, p, v in t["notes"]:
            a = max(0, int(round(st * PPQ)))
            b = a + max(1, int(round(du * PPQ)))
            ev.append((a, 3, bytes([0x90 | ch, max(0, min(127, p)), max(1, min(127, v))])))
            ev.append((b, 2, bytes([0x80 | ch, max(0, min(127, p)), 0])))
        ev.sort(key=lambda e: (e[0], e[1]))
        name = t["name"].encode()
        data = bytearray(b"\x00\xff\x03" + _vlq(len(name)) + name)
        last = 0
        for tick, _, b in ev:
            data += _vlq(tick - last) + b
            last = tick
        if tail_beats:
            data += _vlq(int(tail_beats * PPQ)) + b"\xff\x2f\x00"
        else:
            data += b"\x00\xff\x2f\x00"
        trks.append(bytes(data))
    out = b"MThd" + struct.pack(">IHHH", 6, 1, len(trks), PPQ)
    for d in trks:
        out += b"MTrk" + struct.pack(">I", len(d)) + d
    return out


@mcp.tool()
def export_midi(song: str, output: str | None = None) -> dict:
    """Write a .mid file (tracks, instruments, volume/pan/reverb, tempo, key, section markers). Drag it into GarageBand or use gb_import."""
    s = load(song)
    out = Path(output).expanduser() if output else sdir(song) / f"{song}.mid"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_bytes(to_midi(s))
    return {"file": str(out), "tracks": len(s["tracks"])}


# ------------------------------------------------------------------ render, mix, master
def _need_sf() -> Path:
    if not SF2.exists():
        raise RuntimeError(f"soundfont missing: {SF2}. Download GeneralUser-GS.sf2 into {SF2.parent} (https://github.com/mrbumpy409/GeneralUser-GS)")
    return SF2


def _fluid(mid: Path, wav: Path, sf: Path, gain: float = 0.8, rate: int = 44100) -> None:
    r = run([tool("fluidsynth"), "-ni", "-g", str(gain), "-r", str(rate), "-F", str(wav), str(sf), str(mid)], 900)
    if r.returncode or not wav.exists():
        raise RuntimeError("fluidsynth failed: " + (r.stderr or r.stdout)[-400:])


def _post(src: Path, out: Path, lufs: float | None, fade_out_s: float, trim_s: float | None) -> None:
    af = []
    if fade_out_s and trim_s:
        af.append(f"afade=t=out:st={max(0, trim_s - fade_out_s):.2f}:d={fade_out_s}")
    if lufs is not None:
        af.append(f"loudnorm=I={lufs}:TP=-1.0:LRA=9")
    cmd = [tool("ffmpeg"), "-y", "-v", "error", "-i", str(src)] + (["-t", f"{trim_s:.3f}"] if trim_s else []) + (["-af", ",".join(af)] if af else [])
    if out.suffix == ".mp3":
        cmd += ["-c:a", "libmp3lame", "-b:a", "256k"]
    elif out.suffix == ".m4a":
        cmd += ["-c:a", "aac", "-b:a", "256k"]
    elif out.suffix == ".flac":
        cmd += ["-c:a", "flac"]
    else:
        cmd += ["-c:a", "pcm_s16le"]
    r = run(cmd + [str(out)], 600)
    if r.returncode:
        raise RuntimeError("ffmpeg failed: " + r.stderr[-300:])


@mcp.tool()
def render_audio(song: str, format: str = "wav", lufs: float | None = -14, fade_out_s: float = 0, tail_s: float = 2.0, soundfont: str | None = None, output: str | None = None) -> dict:
    """Render the song to audio with FluidSynth (local, free). format: wav | mp3 | m4a | flac. lufs = loudness target (None = leave as is). tail_s keeps the reverb ringing out.
    Output goes to the song folder (or `output`) so it can be dropped straight into the video editor."""
    s = load(song)
    sf = Path(soundfont).expanduser() if soundfont else _need_sf()
    if not any(t["notes"] for t in s["tracks"]):
        raise ValueError("the song has no notes yet")
    d = sdir(song)
    mid, raw = d / "_render.mid", d / "_render.wav"
    mid.write_bytes(to_midi(s, tail_beats=tail_s * s["bpm"] / 60))
    _fluid(mid, raw, sf)
    end_s = max(n[0] + n[1] for t in s["tracks"] for n in t["notes"]) * 60 / s["bpm"]
    out = Path(output).expanduser() if output else d / f"{song}.{format}"
    _post(raw, out, lufs, fade_out_s, end_s + tail_s)
    raw.unlink(missing_ok=True)
    return {"file": str(out), **audio_stats(out)}


@mcp.tool()
def render_stems(song: str, format: str = "wav", soundfont: str | None = None) -> dict:
    """Render every track to its own audio file (for remixing, ducking, or importing as separate tracks in GarageBand/Kdenlive)."""
    s = load(song)
    sf = Path(soundfont).expanduser() if soundfont else _need_sf()
    d = sdir(song) / "stems"
    d.mkdir(exist_ok=True)
    out = {}
    for t in s["tracks"]:
        if not t["notes"]:
            continue
        mid = d / f"_{t['name']}.mid"
        raw = d / f"_{t['name']}.wav"
        mid.write_bytes(to_midi(s, only=t["name"], tail_beats=2 * s["bpm"] / 60))
        _fluid(mid, raw, sf)
        f = d / f"{t['name']}.{format}"
        _post(raw, f, None, 0, None)
        mid.unlink(missing_ok=True)
        raw.unlink(missing_ok=True)
        out[t["name"]] = str(f)
    return {"stems": out}


@mcp.tool()
def master(path: str, lufs: float = -14, output: str | None = None, eq: str = "none") -> dict:
    """Master any audio file: loudness-normalise to `lufs` (-14 streaming/social, -16 podcast, -9 club), true-peak limit, optional eq: none | warm | bright | bass_boost | vocal_presence."""
    src = Path(path).expanduser()
    EQ = {"none": "", "warm": "equalizer=f=120:t=q:w=1:g=2,equalizer=f=8000:t=q:w=1:g=-2,", "bright": "equalizer=f=9000:t=q:w=1:g=3,",
          "bass_boost": "equalizer=f=70:t=q:w=1:g=4,", "vocal_presence": "equalizer=f=3000:t=q:w=1:g=2.5,"}
    if eq not in EQ:
        raise ValueError("eq: " + ", ".join(EQ))
    out = Path(output).expanduser() if output else src.with_name(src.stem + "_master" + src.suffix)
    r = run([tool("ffmpeg"), "-y", "-v", "error", "-i", str(src), "-af", f"{EQ[eq]}acompressor=threshold=-18dB:ratio=2.5:attack=20:release=200,loudnorm=I={lufs}:TP=-1.0:LRA=9", str(out)], 900)
    if r.returncode:
        raise RuntimeError(r.stderr[-300:])
    return {"file": str(out), **audio_stats(out)}


@mcp.tool()
def mix_audio(files: list[str], gains_db: list[float] | None = None, output: str = "", lufs: float | None = -14, normalize_each: bool = False) -> dict:
    """Mix audio files (stems, voiceover + music, samples) into one file. gains_db per file (e.g. [0, -12] puts the second 12 dB under the first)."""
    if not files:
        raise ValueError("no files")
    gains = gains_db or [0] * len(files)
    out = Path(output).expanduser() if output else Path(files[0]).expanduser().with_name("mix.wav")
    cmd = [tool("ffmpeg"), "-y", "-v", "error"]
    for f in files:
        cmd += ["-i", str(Path(f).expanduser())]
    fc = "".join(f"[{i}:a]volume={g}dB[a{i}];" for i, g in enumerate(gains)) + "".join(f"[a{i}]" for i in range(len(files))) + f"amix=inputs={len(files)}:normalize=0:duration=longest"
    if lufs is not None:
        fc += f",loudnorm=I={lufs}:TP=-1.0:LRA=9"
    r = run(cmd + ["-filter_complex", fc + "[o]", "-map", "[o]", str(out)] if False else cmd + ["-filter_complex", fc, str(out)], 900)
    if r.returncode:
        raise RuntimeError(r.stderr[-300:])
    return {"file": str(out), **audio_stats(out)}


@mcp.tool()
def convert_audio(path: str, format: str = "mp3", output: str | None = None, trim_s: float | None = None, fade_out_s: float = 0, speed: float = 1.0, pitch_semitones: float = 0) -> dict:
    """Convert / trim / fade / change speed or pitch of an audio file (wav mp3 m4a flac). Pitch shifts keep the tempo."""
    src = Path(path).expanduser()
    out = Path(output).expanduser() if output else src.with_suffix(f".{format}")
    af = []
    if pitch_semitones:
        r_ = 2 ** (pitch_semitones / 12)
        af.append(f"asetrate=44100*{r_:.5f},aresample=44100,atempo={1 / r_:.5f}")
    if speed != 1:
        af.append(f"atempo={speed}")
    if fade_out_s and trim_s:
        af.append(f"afade=t=out:st={max(0, trim_s - fade_out_s)}:d={fade_out_s}")
    cmd = [tool("ffmpeg"), "-y", "-v", "error", "-i", str(src)] + (["-t", str(trim_s)] if trim_s else []) + (["-af", ",".join(af)] if af else []) + [str(out)]
    r = run(cmd, 600)
    if r.returncode:
        raise RuntimeError(r.stderr[-300:])
    return {"file": str(out)}


# ------------------------------------------------------------------ analysis (listen to the result)
def audio_stats(path: Path) -> dict:
    r = run([tool("ffmpeg"), "-hide_banner", "-nostats", "-i", str(path), "-af", "ebur128=peak=true", "-f", "null", "-"], 600)
    t = r.stderr
    def grab(pat):
        m = re.findall(pat, t)
        return float(m[-1]) if m else None
    dur = run([tool("ffmpeg"), "-hide_banner", "-i", str(path)], 60).stderr
    m = re.search(r"Duration: (\d+):(\d+):([\d.]+)", dur)
    return {"duration_s": round(int(m[1]) * 3600 + int(m[2]) * 60 + float(m[3]), 2) if m else None, "lufs": grab(r"\n\s+I:\s+(-?[\d.]+) LUFS"), "true_peak_db": grab(r"Peak:\s+(-?[\d.]+) dBFS")}


def _decode(path: str, start_s: float = 0, dur_s: float | None = None, sr: int = 22050):
    import numpy as np
    cmd = [tool("ffmpeg"), "-v", "error", "-ss", str(start_s)] + (["-t", str(dur_s)] if dur_s else []) + ["-i", str(Path(path).expanduser()), "-vn", "-ac", "1", "-ar", str(sr), "-f", "s16le", "-"]
    raw = subprocess.run(cmd, capture_output=True, timeout=600).stdout
    return np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768, sr


KRUM_MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88]
KRUM_MIN = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17]


@mcp.tool()
def analyze_audio(path: str, start_s: float = 0, dur_s: float | None = 90) -> dict:
    """Listen to any audio file: loudness (LUFS), peak, tempo (BPM) and beat times, musical key, brightness (spectral centroid), dynamics. Works on renders and on reference songs."""
    import numpy as np
    x, sr = _decode(path, start_s, dur_s)
    if len(x) < sr * 3:
        raise ValueError("audio too short")
    n, hop = 2048, 512
    fr = np.lib.stride_tricks.sliding_window_view(x, n)[::hop] * np.hanning(n)
    mag = np.abs(np.fft.rfft(fr, axis=1))
    freqs = np.fft.rfftfreq(n, 1 / sr)
    flux = np.maximum(0, np.diff(np.log1p(mag * 50), axis=0)).sum(axis=1)
    flux = np.maximum(flux - np.convolve(flux, np.ones(31) / 31, mode="same"), 0)
    fps = sr / hop
    ac = np.correlate(flux, flux, "full")[len(flux) - 1:]
    lo, hi = int(fps * 60 / 190), int(fps * 60 / 65)
    lags = np.arange(lo, hi)
    sc = ac[lo:hi] * (1 - 0.15 * np.abs(np.log2((60 * fps / lags) / 115)))
    k = int(np.argmax(sc)) + lo
    y0, y1, y2 = ac[k - 1], ac[k], ac[k + 1]
    lag = k + (0.5 * (y0 - y2) / (y0 - 2 * y1 + y2) if (y0 - 2 * y1 + y2) else 0)
    bpm = 60 * fps / lag
    # chroma -> key
    chroma = np.zeros(12)
    sel = (freqs > 65) & (freqs < 2000)
    midi = 69 + 12 * np.log2(np.maximum(freqs[sel], 1) / 440)
    pcs = np.round(midi).astype(int) % 12
    for pc in range(12):
        chroma[pc] = mag[:, sel][:, pcs == pc].sum()
    best = (-2, "", "")
    for pc in range(12):
        for prof, mode in ((KRUM_MAJ, "major"), (KRUM_MIN, "minor")):
            c = np.corrcoef(chroma, np.roll(prof, pc))[0, 1]
            if c > best[0]:
                best = (c, NAMES[pc], mode)
    rms = np.sqrt(np.mean(x ** 2))
    cent = float((mag * freqs).sum() / max(mag.sum(), 1e-9))
    st = audio_stats(Path(path).expanduser())
    env = np.sqrt(np.convolve(x ** 2, np.ones(sr // 10) / (sr // 10), mode="same"))
    return {**st, "bpm": round(float(bpm), 1), "bpm_note": "may be reported at half/double time", "key": f"{best[1]} {best[2]}", "key_confidence": round(float(best[0]), 2),
            "brightness_hz": round(cent), "rms_db": round(float(20 * np.log10(rms + 1e-9)), 1), "dynamic_range_db": round(float(20 * np.log10((np.percentile(env, 95) + 1e-9) / (np.percentile(env, 10) + 1e-9))), 1),
            "has_energy_below_60hz": bool(mag[:, freqs < 60].sum() > 0.02 * mag.sum())}


@mcp.tool()
def spectrogram(path: str, output: str | None = None) -> dict:
    """Render a spectrogram PNG of an audio file (then Read it to 'see' the mix: kicks, bass, hats, noise)."""
    out = Path(output).expanduser() if output else ROOT / "_spec" / f"{hashlib.md5(path.encode()).hexdigest()[:8]}.png"
    out.parent.mkdir(parents=True, exist_ok=True)
    r = run([tool("ffmpeg"), "-y", "-v", "error", "-i", str(Path(path).expanduser()), "-lavfi", "showspectrumpic=s=1200x500:legend=1:scale=log", str(out)], 300)
    if r.returncode:
        raise RuntimeError(r.stderr[-300:])
    return {"file": str(out)}


@mcp.tool()
def play_preview(path: str, stop: bool = False) -> dict:
    """Play a file through the speakers (afplay); stop=True stops all previews."""
    if stop:
        run(["pkill", "-x", "afplay"])
        return {"stopped": True}
    subprocess.Popen(["afplay", str(Path(path).expanduser())])
    return {"playing": path}


# ------------------------------------------------------------------ one-shot song generator by genre
GENRES = {
    "lofi": dict(bpm=78, scale="minor", prog="i7 iv7 bVII7 bIIImaj7", drums="lofi", swing=0.35, bass="root_pulse", chord="piano", chord_inst="rhodes", bass_inst="fingered bass", pad="warm pad", lead="vibraphone"),
    "trap": dict(bpm=140, scale="minor", prog="i bVI bIII bVII", drums="trap", swing=0.0, bass="808", chord="pad", chord_inst="warm pad", bass_inst="synth bass", pad="choir pad", lead="bells"),
    "house": dict(bpm=124, scale="minor", prog="i bVII bVI bVII", drums="house", swing=0.05, bass="syncopated", chord="stabs", chord_inst="synth pad", bass_inst="synth bass", pad="sweep pad", lead="saw lead"),
    "techno": dict(bpm=132, scale="minor", prog="i i bVII i", drums="techno", swing=0.0, bass="root_8th", chord="stabs", chord_inst="synth pad", bass_inst="synth bass", pad="atmosphere", lead="square lead"),
    "pop": dict(bpm=104, scale="major", prog="I V vi IV", drums="pop", swing=0.0, bass="root_8th", chord="block", chord_inst="piano", bass_inst="fingered bass", pad="strings", lead="synth lead"),
    "rock": dict(bpm=118, scale="minor", prog="i bVII bVI bVII", drums="rock", swing=0.0, bass="root_8th", chord="rhythm", chord_inst="overdrive guitar", bass_inst="pick bass", pad="organ", lead="distortion guitar"),
    "cinematic": dict(bpm=76, scale="minor", prog="i bVI bIII bVII", drums="cinematic", swing=0.0, bass="whole", chord="pad", chord_inst="strings", bass_inst="cello", pad="choir", lead="french horn"),
    "ambient": dict(bpm=66, scale="major", prog="Imaj7 IVmaj7 vi7 Imaj7", drums="ambient", swing=0.0, bass="whole", chord="pad", chord_inst="warm pad", bass_inst="synth bass", pad="halo pad", lead="celesta"),
    "synthwave": dict(bpm=100, scale="minor", prog="i bVI bIII bVII", drums="pop", swing=0.0, bass="octave", chord="arp", chord_inst="synth pad", bass_inst="synth bass", pad="sweep pad", lead="saw lead"),
    "jazz": dict(bpm=120, scale="major", prog="ii7 V7 Imaj7 vi7", drums="shuffle", swing=0.5, bass="walking", chord="piano", chord_inst="piano", bass_inst="acoustic bass", pad="vibraphone", lead="tenor sax"),
    "reggaeton": dict(bpm=95, scale="minor", prog="i bVII bVI V", drums="reggaeton", swing=0.0, bass="syncopated", chord="stabs", chord_inst="piano", bass_inst="synth bass", pad="warm pad", lead="pan flute"),
    "afrobeats": dict(bpm=104, scale="minor", prog="i iv bVII bIII", drums="afrobeat", swing=0.1, bass="syncopated", chord="stabs", chord_inst="clean guitar", bass_inst="fingered bass", pad="warm pad", lead="marimba"),
    "edm": dict(bpm=128, scale="minor", prog="i bVI bIII bVII", drums="house", swing=0.0, bass="octave", chord="block", chord_inst="saw lead", bass_inst="synth bass", pad="sweep pad", lead="square lead"),
    "rnb": dict(bpm=90, scale="minor", prog="i7 iv7 bVII7 v7", drums="halftime", swing=0.2, bass="syncopated", chord="piano", chord_inst="rhodes", bass_inst="fingered bass", pad="warm pad", lead="vibraphone"),
    "dnb": dict(bpm=172, scale="minor", prog="i bVI bVII i", drums="dnb", swing=0.0, bass="808", chord="pad", chord_inst="warm pad", bass_inst="synth bass", pad="atmosphere", lead="saw lead"),
    "acoustic": dict(bpm=96, scale="major", prog="I vi IV V", drums="bossa", swing=0.1, bass="root_pulse", chord="strum", chord_inst="steel guitar", bass_inst="acoustic bass", pad="strings", lead="flute"),
}
STRUCT = {"short": [("Intro", 2), ("Main", 4), ("Outro", 2)], "song": [("Intro", 4), ("Verse", 8), ("Chorus", 8), ("Verse", 8), ("Chorus", 8), ("Outro", 4)],
          "loop": [("Loop", 8)], "edm": [("Intro", 8), ("Build", 8), ("Drop", 16), ("Break", 8), ("Drop", 16), ("Outro", 8)]}


@mcp.tool()
def generate_song(name: str, genre: str = "lofi", key: str = "A", bpm: float | None = None, structure: str = "song", seed: int = 7, progression: str | None = None,
                  melody: bool = True, duration_s: float | None = None) -> dict:
    """One call: a full arrangement (drums, bass, chords, pad, lead melody, section markers, dynamics) in a genre. genres: """ + ", ".join(GENRES) + """.
    structure: short | song | loop | edm, or give duration_s to fit a target length (e.g. the length of your video) - bars are scaled to hit it and the piece ends cleanly.
    Then refine with the individual tools (set_track, add_melody with another seed, copy_bars, humanize...) and render_audio."""
    if genre not in GENRES:
        raise ValueError("genres: " + ", ".join(GENRES))
    g = GENRES[genre]
    bpm = bpm or g["bpm"]
    new_song(name, bpm, key, g["scale"])
    prog = progression or g["prog"]
    sections = list(STRUCT.get(structure, STRUCT["song"]))
    s = load(name)
    B = bpb(s)
    if duration_s:
        total = max(4, int(round(duration_s * bpm / 60 / B)))
        base = sum(n for _, n in sections)
        sections = [(l, max(1, round(n * total / base))) for l, n in sections]
        sections[-1] = (sections[-1][0], max(1, total - sum(n for _, n in sections[:-1])))
    add_track(name, "Drums", drums=True, volume=105)
    add_track(name, "Bass", g["bass_inst"], volume=100, reverb=10)
    add_track(name, "Chords", g["chord_inst"], volume=82, reverb=40, chorus=20)
    add_track(name, "Pad", g["pad"], volume=62, reverb=70, chorus=30)
    if melody:
        add_track(name, "Lead", g["lead"], volume=92, reverb=45)
    bar = 1
    chorus_idx = 0
    for label, n in sections:
        mark(name, bar, label)
        L = label.lower()
        full = L in ("chorus", "drop", "main", "loop")
        sparse = L in ("intro", "break", "outro", "build")
        add_chords(name, "Chords", prog, start_bar=bar, bars=n, style=g["chord"] if full or L == "verse" else "pad", octave=3, vel=80 if not full else 90)
        if L != "intro" or n <= 2:
            add_chords(name, "Pad", prog, start_bar=bar, bars=n, style="pad", octave=4, vel=60)
        if not (L == "intro" and n > 2):
            add_bassline(name, "Bass", g["bass"] if full or L == "verse" else "whole", start_bar=bar, bars=n, seed=seed + bar)
        if not (L in ("intro", "outro") and n >= 4 and structure != "short") or L == "outro":
            add_drums(name, "Drums", g["drums"] if not sparse else ("ambient" if L != "build" else g["drums"]), start_bar=bar, bars=n, swing=g["swing"], fill_every=4 if full or L == "build" else 0,
                      density=1.0 if full else 0.6, seed=seed + bar)
        if melody and (full or L == "verse"):
            add_melody(name, "Lead", start_bar=bar, bars=n, octave=5, density=0.55 if L == "verse" else 0.7, contour="arch" if full else "wave", seed=seed + (chorus_idx if full else 0) * 3 + (0 if full else 50))
            chorus_idx += 1 if full else 0
        bar += n
    humanize(name, timing_ms=8 if g["swing"] == 0 else 14, velocity=7)
    info = song_info(name)
    return {"song": name, "genre": genre, "bpm": bpm, "key": f"{key} {g['scale']}", "bars": info["bars"], "seconds": info["seconds"], "sections": sections, "tracks": [t["name"] for t in info["tracks"]],
            "next": "render_audio to hear it, gb_import to open it in GarageBand"}


# ------------------------------------------------------------------ learned quality score (optional, Audiobox Aesthetics)
TENX_HOME = Path(os.environ.get("TENX_HOME", Path.home() / ".10xeditor")).expanduser()
JUDGE_VENV = TENX_HOME / "judge-venv"
JUDGE_MODEL = TENX_HOME / "models" / "audiobox-aesthetics.pt"
JUDGE_AXES = {"PQ": "production_quality", "PC": "production_complexity", "CE": "content_enjoyment", "CU": "content_usefulness"}


_JUDGE_IMPORTS: dict = {}   # judge venv python -> whether audiobox_aesthetics imports (checked once per server run)


def _judge_ready() -> str | None:
    """None when the scorer is installed, otherwise why not."""
    py = JUDGE_VENV / "bin" / "python"
    if not os.access(py, os.X_OK):
        return "the music judge is not installed: run 10x repair --judge (Apple Silicon, about 1 GB)"
    if str(py) not in _JUDGE_IMPORTS:
        try:
            _JUDGE_IMPORTS[str(py)] = run([str(py), "-c", "import audiobox_aesthetics"], 120).returncode == 0
        except Exception:  # noqa: BLE001 - a broken venv is the same as no judge
            _JUDGE_IMPORTS[str(py)] = False
    if not _JUDGE_IMPORTS[str(py)]:
        return "the music judge is only partly installed (its packages do not import): run 10x repair --judge"
    if not JUDGE_MODEL.exists() or JUDGE_MODEL.stat().st_size == 0:
        return f"the music judge model is missing ({JUDGE_MODEL}): run 10x repair --judge"
    return None


def _judge(paths: list) -> list:
    why = _judge_ready()
    if why:
        raise RuntimeError(why)
    # every failure is a RuntimeError, so score_for_video can keep its first version whatever went wrong
    try:
        r = run([str(JUDGE_VENV / "bin" / "python"), str(HERE / "judge.py"), tool("ffmpeg"), str(JUDGE_MODEL)] + [str(x) for x in paths], 1800)
    except subprocess.TimeoutExpired:
        raise RuntimeError("music judge did not finish within 30 minutes") from None
    except OSError as e:
        raise RuntimeError(f"music judge could not start: {e}") from None
    if r.returncode:
        raise RuntimeError("music judge failed: " + r.stderr.strip()[-400:])
    try:
        out = json.loads(r.stdout.strip().splitlines()[-1])
        res = [{JUDGE_AXES[k]: v for k, v in s.items() if k in JUDGE_AXES} | {"device": out["device"]} for s in out["scores"]]
    except (ValueError, IndexError, KeyError, TypeError, AttributeError) as e:
        raise RuntimeError(f"music judge printed output it could not read ({type(e).__name__}): {r.stdout.strip()[-200:]}") from None
    if len(res) != len(paths) or any(not {"production_quality", "content_enjoyment"} <= set(s) for s in res):
        raise RuntimeError(f"music judge scored {len(res)} of {len(paths)} files, or left out an axis")
    return res


@mcp.tool()
def judge_music(path: str) -> dict:
    """Score a rendered track with Meta's Audiobox Aesthetics model (local, CC-BY-4.0 weights), each on a 1-10 scale:
    production_quality (clean, clear, no clipping or mud), production_complexity (how much is going on), content_enjoyment, content_usefulness.
    These are a learned proxy for taste, not taste: use them to compare versions of the same piece and to catch a muddy or clipped mix, then listen.
    Needs the optional judge: 10x repair --judge."""
    src = Path(path).expanduser()
    if not src.is_file():
        raise ValueError(f"no such file: {src}")
    s = _judge([src])[0]
    return {"file": str(src), **s, "note": "a learned proxy for taste, not taste; compare versions of the same piece and listen before you choose"}


def _suffixed(base: str, suffix: str) -> str:
    """base + suffix as a valid name, shortening base so the whole stays within the 64-character limit."""
    return safe(base[:64 - len(suffix)] + suffix)


@mcp.tool()
def score_for_video(name: str, duration_s: float, mood: str = "upbeat", genre: str | None = None, key: str = "C", render: bool = True, lufs: float = -16, variants: int = 3) -> dict:
    """Compose background music of EXACTLY the video's length (ends on a resolved final chord with a fade), in the mood you name, and render it. Returns the file for the editor.
    mood: upbeat | chill | epic | sad | tense | happy | dreamy | funny | dark | romantic (or pass genre explicitly).
    With the optional music judge installed (10x repair --judge), it renders `variants` versions (1-6, different seeds), scores each with judge_music
    and keeps the one with the best production quality plus enjoyment; all scores are returned. Without the judge it makes one version.
    If the judge fails after rendering, the first version is kept unscored (no `variants`, the reason in `judge`)."""
    M = {"upbeat": ("pop", "major"), "chill": ("lofi", None), "epic": ("cinematic", None), "sad": ("cinematic", None), "tense": ("techno", None), "happy": ("pop", "major"),
         "dreamy": ("ambient", None), "funny": ("jazz", None), "dark": ("trap", None), "romantic": ("rnb", None)}
    gen = genre or M.get(mood, ("pop", None))[0]
    bpm = GENRES[gen]["bpm"]
    s_name = safe(name)
    k = 1
    while (sdir(s_name) / "song.json").exists():   # re-scoring the same video: never fail on a used name
        k += 1
        s_name = _suffixed(name, f"_{k}")
    if not 1 <= int(variants) <= 6:
        raise ValueError("variants must be 1-6")
    why = _judge_ready() if render else "render is off"
    n = int(variants) if why is None else 1
    names = [s_name]
    for i in range(1, n):
        v, j = _suffixed(s_name, f"_v{i + 1}"), 1
        while (sdir(v) / "song.json").exists():
            j += 1
            v = _suffixed(s_name, f"_v{i + 1}_{j}")
        names.append(v)
    for i, nm in enumerate(names):
        generate_song(nm, gen, key, bpm, "short", seed=7 + 101 * i, duration_s=duration_s - 1.5)
    res = {"song": s_name, "genre": gen}
    if not render:
        return res
    files = [render_audio(nm, "mp3", lufs, fade_out_s=1.5, tail_s=1.5) for nm in names]
    if n == 1:
        res.update(files[0])
        if why and int(variants) > 1:
            res["judge"] = why + "; made one version"
        return res
    try:
        scores = _judge([f["file"] for f in files])
    except RuntimeError as e:   # the judge broke after the versions were rendered: keep the first one rather than fail the whole call
        res.update(files[0])
        res["judge"] = f"{e}; kept the first of {n} versions unscored"
        return res
    rank = [s["production_quality"] + s["content_enjoyment"] for s in scores]
    best = max(range(n), key=lambda i: rank[i])
    res.update(files[best])
    res["song"] = names[best]
    res["variants"] = [{"song": nm, "file": f["file"], **{k: v for k, v in s.items() if k != "device"}, "kept": i == best}
                       for i, (nm, f, s) in enumerate(zip(names, files, scores))]
    res["judge"] = "kept the highest production_quality + content_enjoyment; the scores are a learned proxy for taste, not taste"
    spread = max(rank) - min(rank)
    if spread < 0.3:
        res["judge"] += f"; the versions scored within {spread:.2f} of each other, which is a tie in practice: listen before you choose"
    return res


# ------------------------------------------------------------------ GarageBand app control (macOS automation)
def osa(script: str, timeout: int = 30) -> str:
    r = run(["osascript", "-e", script], timeout)
    if r.returncode:
        err = r.stderr.strip()
        if "not allowed" in err or "assistive" in err.lower() or "-1719" in err or "-25211" in err:
            raise RuntimeError("macOS Accessibility permission is missing. System Settings > Privacy & Security > Accessibility: enable the app that runs this MCP "
                               "(Claude / Terminal / your IDE), then retry. Original: " + err[:200])
        raise RuntimeError(err[:400])
    return r.stdout.strip()


def _gb_running() -> bool:
    return run(["pgrep", "-x", "GarageBand"]).returncode == 0


@mcp.tool()
def gb_status() -> dict:
    """Is GarageBand installed/running, its version, whether macOS Accessibility (needed for menus/keys) is granted, and what the engine can do."""
    app = Path("/Applications/GarageBand.app")
    ver = run(["defaults", "read", str(app / "Contents/Info"), "CFBundleShortVersionString"]).stdout.strip() if app.exists() else None
    try:
        ax = osa('tell application "System Events" to get UI elements enabled') == "true"
    except Exception:
        ax = False
    return {"installed": app.exists(), "version": ver, "running": _gb_running(), "accessibility_granted": ax,
            "render_engine": bool(shutil.which("fluidsynth")) and SF2.exists(), "soundfont": str(SF2) if SF2.exists() else None, "workspace": str(ROOT),
            "note": None if ax else "Menu/keyboard control needs Accessibility permission (System Settings > Privacy & Security > Accessibility). Composing, rendering, importing MIDI and opening files work without it."}


@mcp.tool()
def gb_launch(activate: bool = True) -> dict:
    """Start GarageBand (and bring it to the front)."""
    run(["open", "-a", "GarageBand"])
    for _ in range(40):
        if _gb_running():
            break
        time.sleep(0.5)
    if activate:
        osa('tell application "GarageBand" to activate')
    return {"running": _gb_running()}


@mcp.tool()
def gb_quit(save_first: bool = False) -> dict:
    """Quit GarageBand. Unsaved work prompts a dialog; save_first presses Cmd+S first."""
    if save_first:
        gb_key("s", ["command"])
    osa('tell application "GarageBand" to quit', 15)
    return {"running": _gb_running()}


@mcp.tool()
def gb_open(path: str) -> dict:
    """Open a file in GarageBand: a .band project, a .mid MIDI file (becomes software-instrument tracks), or an audio file (.wav .mp3 .aif .m4a)."""
    p = Path(path).expanduser()
    if not p.exists():
        raise ValueError(f"no such file: {p}")
    r = run(["open", "-a", "GarageBand", str(p)])
    if r.returncode:
        raise RuntimeError(r.stderr[:300])
    out = {"opened": str(p)}
    if p.suffix.lower() in (".mid", ".midi"):
        out["tempo_note"] = ("Verified in the GarageBand window: notes, key and instruments import correctly, but GarageBand keeps the OPEN project's tempo "
                             "(it showed 78 for a 100 BPM file). Check the tempo display and set it to the song's bpm, or the music plays too slow/fast.")
    return out


@mcp.tool()
def gb_import(song: str, open_app: bool = True) -> dict:
    """Send a composed song to GarageBand: writes the .mid (instruments, mix, tempo, key, markers) and opens it. In GarageBand each MIDI track becomes an editable
    software-instrument track - swap sounds from the GarageBand library, record over it, add Apple Loops, then Share > Export. (GarageBand maps the GM program
    to its own instrument; change patches in the Library pane.)"""
    f = export_midi(song)["file"]
    if open_app:
        gb_open(f)
    r = {"file": f, "opened": open_app}
    if open_app:
        r["tempo_note"] = "GarageBand may keep its open project's tempo instead of the MIDI's: set the tempo display to the song's bpm (song_info)."
    return r


def _keystroke(key: str, mods: list[str]) -> str:
    mm = {"command": "command down", "shift": "shift down", "option": "option down", "control": "control down"}
    using = ", ".join(mm[m] for m in mods)
    codes = {"return": 36, "space": 49, "tab": 48, "escape": 53, "delete": 51, "left": 123, "right": 124, "down": 125, "up": 126, "home": 115, "end": 119}
    act = f"key code {codes[key]}" if key in codes else f'keystroke "{key}"'
    return f'tell application "System Events" to tell process "GarageBand" to {act}' + (f" using {{{using}}}" if using else "")


@mcp.tool()
def gb_key(key: str, modifiers: list[str] | None = None, repeat: int = 1) -> dict:
    """Press a key in GarageBand (needs Accessibility). key: a character or return/space/tab/escape/delete/left/right/up/down/home/end. modifiers: command shift option control.
    Handy ones: space play/stop, return go to start, r record, c cycle, k metronome, cmd+s save, cmd+z undo, cmd+t new track, cmd+d duplicate, cmd+j join/loops browser (o), y library."""
    osa('tell application "GarageBand" to activate')
    for _ in range(repeat):
        osa(_keystroke(key, modifiers or []))
    return {"pressed": key, "modifiers": modifiers or []}


@mcp.tool()
def gb_type(text: str) -> dict:
    """Type text into the focused GarageBand field/dialog (track names, file names)."""
    osa('tell application "GarageBand" to activate')
    osa('tell application "System Events" to tell process "GarageBand" to keystroke ' + json.dumps(text))
    return {"typed": text}


@mcp.tool()
def gb_transport(action: str) -> dict:
    """Transport: play (toggle play/stop) | start (go to beginning) | record | cycle (loop on/off) | metronome | countin | goto_end."""
    keys = {"play": ("space", []), "start": ("return", []), "record": ("r", []), "cycle": ("c", []), "metronome": ("k", []), "countin": ("k", ["shift"]), "goto_end": ("end", [])}
    if action not in keys:
        raise ValueError("actions: " + ", ".join(keys))
    k, m = keys[action]
    return gb_key(k, m)


@mcp.tool()
def gb_menu(path: list[str]) -> dict:
    """Click a GarageBand menu item by path, e.g. ['Track','New Track...'], ['Share','Export Song to Disk...'], ['File','Save'], ['Edit','Undo'].
    Use gb_menus to see what exists/enabled."""
    if len(path) < 2:
        raise ValueError("path = [menu, item] or [menu, submenu, item]")
    ref = f'menu item {json.dumps(path[-1])} of menu 1'
    for sub in reversed(path[1:-1]):
        ref += f' of menu item {json.dumps(sub)} of menu 1'
    ref = ref.replace("menu 1 of menu item", "menu 1 of menu item")
    s = ref + f' of menu bar item {json.dumps(path[0])} of menu bar 1'
    osa('tell application "GarageBand" to activate')
    osa(f'tell application "System Events" to tell process "GarageBand" to click {s}')
    return {"clicked": " > ".join(path)}


@mcp.tool()
def gb_menus(menu: str | None = None, enabled_only: bool = False) -> dict:
    """List GarageBand's menu bar (or the items of one menu) with enabled state, so you can find the command you need."""
    osa('tell application "GarageBand" to activate')
    if menu is None:
        out = osa('tell application "System Events" to tell process "GarageBand" to get name of every menu bar item of menu bar 1')
        return {"menus": [x.strip() for x in out.split(",")]}
    names = osa(f'tell application "System Events" to tell process "GarageBand" to get name of every menu item of menu 1 of menu bar item {json.dumps(menu)} of menu bar 1')
    en = osa(f'tell application "System Events" to tell process "GarageBand" to get enabled of every menu item of menu 1 of menu bar item {json.dumps(menu)} of menu bar 1')
    items = [{"item": n.strip(), "enabled": e.strip() == "true"} for n, e in zip(names.split(", "), en.split(", ")) if n.strip() != "missing value"]
    return {"menu": menu, "items": [i for i in items if i["enabled"] or not enabled_only]}


@mcp.tool()
def gb_ui(search: str = "", role: str | None = None, max_items: int = 40) -> dict:
    """Find on-screen GarageBand controls (buttons, sliders, checkboxes, text fields) whose name/description contains `search`. Returns role + name + value so you can
    act on them with gb_ui_action. Slow on big windows; narrow with `role` (AXButton, AXSlider, AXCheckBox, AXTextField, AXPopUpButton)."""
    osa('tell application "GarageBand" to activate')
    script = f'''tell application "System Events" to tell process "GarageBand"
set out to {{}}
repeat with e in (entire contents of window 1)
 try
  set r to role of e
  set n to ""
  try
   set n to name of e
  end try
  if n is missing value or n is "" then
   try
    set n to description of e
   end try
  end if
  if n is not missing value and n is not "" and n contains {json.dumps(search)} {"and r is " + json.dumps(role) if role else ""} then
   set v to ""
   try
    set v to value of e as text
   end try
   set end of out to r & "|" & n & "|" & v
  end if
 end try
 if (count of out) > {max_items} then exit repeat
end repeat
return out
end tell'''
    out = osa(script, 120)
    items = [dict(zip(("role", "name", "value"), x.split("|", 2))) for x in out.split(", ") if "|" in x]
    return {"controls": items[:max_items]}


@mcp.tool()
def gb_ui_action(name: str, action: str = "click", role: str | None = None, value: str | None = None) -> dict:
    """Operate a control found with gb_ui. action: click | increment | decrement | set (sets `value`, for sliders/text fields e.g. tempo, volume)."""
    osa('tell application "GarageBand" to activate')
    cond = f'(name of e is {json.dumps(name)} or description of e is {json.dumps(name)})' + (f' and role of e is {json.dumps(role)}' if role else "")
    act = {"click": "click e", "increment": 'perform action "AXIncrement" of e', "decrement": 'perform action "AXDecrement" of e',
           "set": f"set value of e to {json.dumps(value) if not str(value).replace('.', '', 1).isdigit() else value}"}[action]
    script = f'''tell application "System Events" to tell process "GarageBand"
repeat with e in (entire contents of window 1)
 try
  if {cond} then
   {act}
   return "ok"
  end if
 end try
end repeat
return "not found"
end tell'''
    res = osa(script, 120)
    if res != "ok":
        raise ValueError(f"control '{name}' not found (use gb_ui to list controls)")
    return {"done": action, "control": name}


@mcp.tool()
def gb_export(output: str, wait_s: int = 90) -> dict:
    """Bounce the open GarageBand project to an audio file via Share > Export Song to Disk (best effort UI automation; needs Accessibility). Returns when the file appears."""
    out = Path(output).expanduser()
    out.parent.mkdir(parents=True, exist_ok=True)
    gb_menu(["Share", "Export Song to Disk…"])
    time.sleep(1.5)
    gb_key("return")  # accept the default format/quality sheet
    time.sleep(1.5)
    osa('tell application "System Events" to tell process "GarageBand" to keystroke "a" using {command down}')
    osa('tell application "System Events" to tell process "GarageBand" to keystroke ' + json.dumps(str(out.with_suffix("")))
        .replace('"', '"', 1))
    osa('tell application "System Events" to tell process "GarageBand" to key code 36')
    for _ in range(wait_s * 2):
        cand = [f for f in out.parent.glob(out.stem + ".*") if f.suffix.lower() in (".m4a", ".mp3", ".wav", ".aif", ".aiff")]
        if cand:
            return {"file": str(cand[0])}
        time.sleep(0.5)
    raise RuntimeError("export did not produce a file; do it manually: Share > Export Song to Disk (GarageBand UI may differ by version). Use render_audio for a no-GUI bounce.")


@mcp.tool()
def gb_screenshot(output: str | None = None) -> dict:
    """Screenshot of the screen (Read the PNG to see GarageBand). Needs Screen Recording permission for the host app."""
    out = Path(output).expanduser() if output else ROOT / "_shots" / f"gb_{int(time.time())}.png"
    out.parent.mkdir(parents=True, exist_ok=True)
    r = run(["screencapture", "-x", str(out)])
    if r.returncode or not out.exists():
        raise RuntimeError("screencapture failed (grant Screen Recording permission)")
    return {"file": str(out)}


@mcp.tool()
def gb_apple_script(script: str) -> dict:
    """Run raw AppleScript (advanced). GarageBand's own scripting dictionary is tiny (it has `renderPreview`), so most control goes through System Events."""
    return {"result": osa(script, 120)}


@mcp.tool()
def gb_band_info(path: str) -> dict:
    """Read a GarageBand .band project package: tempo, key, sample rate, track count (from its metadata) and the audio/media files inside (usable as stems)."""
    p = Path(path).expanduser()
    if p.suffix == ".zip":
        raise ValueError("unzip it first")
    if not p.is_dir():
        raise ValueError("a .band project is a folder package")
    info: dict = {"path": str(p)}
    for cand in list(p.glob("**/MetaData.plist")) + list(p.glob("**/Info.plist")):
        try:
            d = plistlib.loads(cand.read_bytes())
            info[cand.name] = {k: v for k, v in d.items() if isinstance(v, (int, float, str, bool))}
        except Exception:
            pass
    media = [f for f in p.rglob("*") if f.suffix.lower() in (".wav", ".aif", ".aiff", ".caf", ".m4a", ".mp3", ".mid")]
    info["media"] = [str(f) for f in media][:100]
    info["size_mb"] = round(sum(f.stat().st_size for f in p.rglob("*") if f.is_file()) / 1e6, 1)
    return info


@mcp.tool()
def find_loops(query: str = "", limit: int = 40) -> dict:
    """Search installed Apple Loops (GarageBand content) and your own sample folders (~/Music) for audio loops by filename; returns paths you can mix or import.
    If none are found, download content in GarageBand > Sound Library."""
    roots = [Path("/Library/Audio/Apple Loops"), Path.home() / "Library/Audio/Apple Loops", Path.home() / "Music"]
    q, out = query.lower(), []
    for r in roots:
        if not r.exists():
            continue
        for f in r.rglob("*"):
            if f.suffix.lower() in (".caf", ".aif", ".aiff", ".wav", ".mp3", ".m4a") and q in f.name.lower():
                out.append(str(f))
                if len(out) >= limit:
                    return {"loops": out}
    return {"loops": out, "note": "" if out else "no loops found - open GarageBand > Sound Library > Download All Available Sounds for Apple Loops"}


@mcp.tool()
def gb_sound_library() -> dict:
    """List GarageBand's installed instrument patches / sound packs on disk (what you can pick in the Library pane)."""
    roots = [Path("/Library/Application Support/GarageBand"), Path("/Library/Audio/Apple Loops"), Path("/Library/Audio/Sounds/Banks"), Path.home() / "Library/Audio/Sounds"]
    found = {}
    for r in roots:
        if r.exists():
            found[str(r)] = sorted(x.name for x in r.iterdir())[:80]
    return {"installed": found, "tip": "Download more via GarageBand > Sound Library. For rendering without the GUI this MCP uses the GeneralUser GS soundfont (128 GM instruments + drum kits)."}


@mcp.tool()
def send_to_video(song_or_file: str, kdenlive_project: str | None = None) -> dict:
    """Copy a rendered song/audio file into a Kdenlive project's assets folder (~/KdenliveProjects/<project>/assets) so the video editor can `ingest` it.
    Without kdenlive_project it just returns the file path to ingest."""
    p = Path(song_or_file).expanduser()
    if not p.exists():
        cand = sdir(song_or_file) / f"{song_or_file}.mp3"
        cand = cand if cand.exists() else sdir(song_or_file) / f"{song_or_file}.wav"
        if not cand.exists():
            raise ValueError("render_audio the song first (or pass a file path)")
        p = cand
    if kdenlive_project:
        dest = Path.home() / "KdenliveProjects" / safe(kdenlive_project) / "assets"
        dest.mkdir(parents=True, exist_ok=True)
        shutil.copy2(p, dest / p.name)
        p = dest / p.name
    return {"file": str(p), "next": "kdenlive-pro: ingest(project, path) then add_clip on track A2"}


@mcp.tool()
def doctor() -> dict:
    """Check the whole music rig: ffmpeg, FluidSynth, soundfont, GarageBand, Accessibility."""
    out = {}
    for n in ("ffmpeg", "fluidsynth"):
        try:
            out[n] = tool(n)
        except RuntimeError as e:
            out[n] = f"MISSING: {e}"
    out["soundfont"] = str(SF2) if SF2.exists() else f"MISSING ({SF2})"
    out.update(gb_status())
    return out


def main():
    mcp.run()


if __name__ == "__main__":
    main()
