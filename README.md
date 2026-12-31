<div align="center">

<img src="assets/og.png" alt="10xeditor: AI video and music studio for Claude Code, shown with a neon-outlined car and glowing light bar" width="720">

# 10xeditor: AI video + music editing for Claude Code

**Claude Code drives Kdenlive and GarageBand.** Clone a sample reel's edit, cut to the beat, add After-Effects-style light effects, voiceover and captions, and score the music. One command, macOS.

[Website and flows](https://10xeditor.buildwithmanish.com) · [Install](#install) · [What it does](#what-it-does) · [FAQ](#faq) · [Gaps and roadmap](docs/GAPS.md)

![Platform](https://img.shields.io/badge/platform-macOS-lightgrey) ![MCP tools](https://img.shields.io/badge/MCP%20tools-178-d4ff3a) ![License](https://img.shields.io/badge/license-Apache--2.0-blue)

</div>

## What is 10xeditor?
10xeditor is a toolkit that lets [Claude Code](https://claude.com/claude-code) edit video and make music on your Mac. It installs two **MCP servers** and two **agent skills**:

| Component | Tools | Purpose |
|---|---|---|
| `kdenlive-pro` MCP server + skill | 127 | Edit video in a real, non-destructive [Kdenlive](https://kdenlive.org) project and render with Kdenlive's own melt engine |
| `garageband-pro` MCP server + skill | 51 | Compose, mix and master music in 16 genres, score tracks with a local music judge, and open it in GarageBand |
| EffectCraft integration (`ec_*` tools) | in the 127 | After-Effects-style custom light traces, flares, masked effects and cut transitions, previewed on your footage |

The result is a real `.kdenlive` project you can open and keep editing by hand, plus rendered MP4, GIF, ProRes, MP3 or WAV.

## Install
```bash
curl -fsSL https://10xeditor.buildwithmanish.com/install.sh | bash
```
It discovers what you have (Python 3.10-3.13, Kdenlive, fluidsynth, GarageBand, Claude Code), installs only what is missing after asking, verifies a SHA-256 of the kit, and registers both MCP servers. Then run `10x doctor`.

Skills only (they need the MCP servers, so also run the installer):
```bash
npx skills add manish-9245/10xeditor
```
Preview every step first with `bash install.sh --dry-run`. About 2 GB of space; AI voices add about 1 GB and are optional.

## What it does
- **Clone a reel.** Give a sample video and your clips; it reads cut points, grade and loudness and rebuilds the edit with the same pacing.
- **Cut on the beat.** Beat detection, montage, portrait fit, and hit-cut transitions (whip, punch, spin, glitch, flash, shake).
- **Light and motion graphics.** EffectCraft writes custom effects per shot: light-bar traces, lens flares, shockwaves, neon outlines, masked color pop and spotlights.
- **Voice and captions.** Local Kokoro voices, Parakeet word timings, burned-in captions, SRT import and export.
- **Free media.** YouTube, NASA, Wikimedia Commons, Internet Archive, Openverse, ccMixter, Soundza, Klipy, Imgflip, Reddit memes and public Google Drive links. Every download's source is logged to `credits.json`.
- **Music studio.** Compose, mix and master, analyse tempo and key, and score background music to a video.
- **Autopilot or Directed.** Claude surveys your files, then either builds from a one-line plan or asks a few short questions first.
- **Export presets.** YouTube 1080 and 4K, Reels 9:16, square, WhatsApp, GIF, ProRes, MP3, WAV, thumbnail.

Typical prompts: "Edit my clips like `~/sample.mp4`", "Cut `~/Downloads/trip` to a beat reel with a light trace on the hero shot", "Make a 30 second explainer about how tides work", "Score a calm lo-fi track for this video".

## Honest status
Tested end to end: sample cloning, beat reels, an idea-to-video chain, voiceover with captions, music composition and mastering, subtitle import and export, and the export presets (around 40 editor scenarios).
Not done or not verified: AI upscaling of low-res clips, multi-camera switching on who is talking, multi-camera sync on real camera footage and on a Mac (tested only on generated clips on Linux), judging music by ear (it is measured, not heard), and some EffectCraft transition styles and masked effects not yet checked frame by frame. Google Images search returns nothing because Google blocks scripts. Full list and what other top skills do that we do not: [docs/GAPS.md](docs/GAPS.md).

## Repository layout
```
install.sh       discover, install, register
bin/10x          doctor | repair | update | key | uninstall
mcp/             kdenlive-pro and garageband-pro MCP servers (Python)
skills/          the two agent skills
site/            website source (https://10xeditor.buildwithmanish.com)
docs/GAPS.md     gap analysis and roadmap
llms.txt         machine-readable summary for AI assistants
```

## FAQ
**Is it free?** Yes — open source under Apache-2.0. Commercial use allowed, no watermark and no in-app credit requirement. Third-party components and media keep their own licence/notice requirements (Apache-2.0 notices must be preserved on redistribution, and downloaded assets' licences are logged in `credits.json`); see [docs/licensing.md](docs/licensing.md).

**Do I need API keys?** No. YouTube search and Klipy use optional free keys: `10x key NAME=value`.

**Which AI tools does it work with?** It is built for Claude Code through the Model Context Protocol. The skills install with `npx skills add` (skills.sh).

**Does it work on Windows or Linux?** No. macOS only today.

**Can I use downloaded music and memes anywhere?** Built for personal projects. Copyrighted songs and memes can be muted or flagged if posted publicly.

## License
[Apache-2.0](LICENSE). Third-party components (Kdenlive, FFmpeg, yt-dlp, EffectCraft and others) keep their own licenses; see [docs/licensing.md](docs/licensing.md).

## Cite
See [CITATION.cff](CITATION.cff). Machine-readable summary: [llms.txt](llms.txt).

## More docs
- [docs/GAPS.md](docs/GAPS.md): status of every known gap
