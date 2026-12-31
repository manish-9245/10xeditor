# Working on 10xeditor (for coding agents and contributors)

10xeditor lets Claude Code edit video in Kdenlive and make music in GarageBand through two MCP servers, plus two skills. It is **local-first and personal-use**
(Apache-2.0: contributions are welcome under that license). Read the issue you were given, then this file.

## Layout
| Path | What |
|---|---|
| `mcp/kdenlive-pro/server.py` | the video MCP server (FastMCP, one file, ~120 tools). New tools go before `def main():` |
| `mcp/kdenlive-pro/apple/main.swift` | on-device Apple Vision / sound / speech helper (macOS only) |
| `mcp/garageband-pro/server.py` | the music MCP server |
| `skills/*/SKILL.md` | the skills Claude reads; every new tool needs a line here |
| `install.sh`, `bin/10x` | installer and the `10x` command (`doctor`, `repair`, `update`) |
| `site/` | the website (static, `index.html`); `docs/GAPS.md` is the status table |

## Run and check
```bash
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
export KDENLIVE_PRO_ROOT=$PWD/.scratch/projects TENX_HOME=$PWD/.scratch/tenx   # never touch the user's real projects
.venv/bin/python -c "import sys; sys.path.insert(0,'mcp/kdenlive-pro'); import asyncio, server as s; print(len(asyncio.run(s.mcp.list_tools())), 'tools load')"
```
- Rendering needs Kdenlive's bundled `melt` and `ffmpeg` (macOS app at `/Applications/kdenlive.app`) or any `melt` + `ffmpeg` on PATH (`KDENLIVE_BIN` overrides). Where an issue says **needs-mac**, do the work you can test and say exactly what you could not run.
- A project is `$KDENLIVE_PRO_ROOT/<name>/project.json`; tools load it, change it and `save()` it. Helpers to reuse: `load`, `save`, `place`, `ensure_track`, `find_clip`, `run`, `exe`, `probe`, `ingest`, `_frames_at`, `_public_https`.
- Run the smoke tests with `python3 tests/run_all.py` (or `python3 tests/run_all.py layout` for one group). CI (`.github/workflows/ci.yml`) runs them and the secret scan on every push and PR.
- Test by calling the tool function directly on a small generated clip (`ffmpeg -f lavfi -i testsrc ...`), then render and look at one frame (`extract_frame`). Add a runnable check for each new tool under `tests/` (plain `python tests/test_x.py` asserts; no framework needed).

## Rules (a PR that breaks these is sent back)
1. **Local and free.** No paid API, no required key. An optional key is fine if the tool works or skips cleanly without it.
2. **Validate at the edge.** URLs must pass `_public_https`; file names go through `safe()`; never run user text in a shell.
3. **Say what was not verified.** The PR description lists what you ran and what you could not (for example "not run on Apple Silicon").
4. **No secrets, no personal paths, no competitor names** in code, docs, issues or the site. Scan before you push:
   `grep -rIlE "AIza[0-9A-Za-z_-]{30}|/Users/[a-z]+" . --exclude-dir=.git` must print nothing.
5. **Keep counts honest.** If you add or remove a tool, update the tool count in `README.md`, `llms.txt`, `site/llms.txt`, `site/llms-full.txt` and `site/index.html` (grep for the old number), and add the tool to `skills/kdenlive-pro/SKILL.md`.
6. **Do not edit** `site/10xeditor-kit.tar.gz` or `site/kit.sha256` (the maintainer rebuilds and deploys the site). Do not change `LICENSE` without maintainer approval.
7. One focused PR per issue, small commits, no unrelated reformatting.
8. **DCO sign-off on every commit** (`git commit -s`); inbound = outbound under Apache-2.0, no CLA. See `docs/licensing.md`.

## PR checklist
- [ ] commits signed off (`git commit -s`, DCO)
- [ ] tool loads; new test passes
- [ ] SKILL.md updated; counts updated if tools changed
- [ ] secrets / competitor-name scan clean
- [ ] PR body: what changed, what you ran, what you could not run
