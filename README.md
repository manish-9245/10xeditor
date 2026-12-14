# ⚡ 10xeditor

AI video + music studio for **Claude Code**. Wires Claude to **Kdenlive** and **GarageBand**: clone a sample reel's edit, cut on the beat, add lens flares and light traces, voiceover, score the music, render.

**One command** (macOS) discovers what you have and installs only what's missing:

```bash
curl -fsSL https://10xeditor.buildwithmanish.com/install.sh | bash
```

Site, flow diagrams and honest tested/untested status: https://10xeditor.buildwithmanish.com

## Skills (skills.sh)

```bash
npx skills add manish-9245/10xeditor
```

| Skill | What it does |
|---|---|
| `kdenlive-pro` | Edit video through the `kdenlive-pro` MCP (58 tools): sample cloning, beat-synced reels, hit-cut transitions, lights and flares, captions, voiceover, free media search, render |
| `garageband-pro` | Compose, mix and master music through the `garageband-pro` MCP (50 tools): 16 genres, score to video length |

The skills call MCP servers, so use the installer above (it registers both servers and checks Kdenlive, fluidsynth, soundfont).

## Layout

```
install.sh         discover + install + register
bin/10x            doctor | repair | update | key | uninstall
mcp/               kdenlive-pro and garageband-pro MCP servers (Python)
skills/            the two skills
site/              the website source
```

## Notes
- Personal-use focus: media sources log licenses to `credits.json`; copyrighted music/memes can be flagged if you post publicly.
- Optional keys (YouTube search, Klipy) live in `~/.kdenlive-pro/keys.env`; set with `10x key NAME=value`.
- Not yet verified: opening exported `.kdenlive` files in the Kdenlive window, GarageBand menu automation, judging music by ear.

**License: free for personal and noncommercial use, paid for commercial use.** Licensed under [PolyForm Noncommercial 1.0.0](LICENSE). Using it in a business, for client work, or in anything that earns money needs a paid commercial license from the author: open an issue to arrange one.

## Third-party components

EffectCraft (motion graphics engine, Apache-2.0 / MIT, https://github.com/storytold/effectcraft) is downloaded by the installer with a pinned SHA-256 and kept under its own license in `~/.10xeditor/effectcraft/licenses/`. It is not part of this repository.
