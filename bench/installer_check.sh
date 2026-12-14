#!/usr/bin/env bash
# Runs the 10xeditor installer as a brand-new macOS user, the way a first-time user would.
set -uo pipefail
APP="$1"; U=tenxfresh; L=/tmp/tenx-logs; mkdir -p "$L"; chmod 777 "$L"
echo "== machine"; sw_vers; uname -m
# A fresh account with an empty home: no ~/.10xeditor, no ~/.claude, no skills.
sudo sysadminctl -addUser "$U" -fullName "Tenx Fresh" -password "$(openssl rand -hex 12)" -home "/Users/$U" >/dev/null 2>&1
sudo createhomedir -c -u "$U" >/dev/null 2>&1 || true
sudo ls -la "/Users/$U"
# Prerequisites the issue assumes are on the machine: Homebrew (runner's), Kdenlive and the brew tools.
brew install --cask kdenlive >/dev/null 2>&1; ls -d /Applications/kdenlive.app && echo "kdenlive cask installed"
brew install fluid-synth python@3.12 >/dev/null 2>&1; echo "fluidsynth: $(command -v fluidsynth)"
# Claude Code CLI for the fresh user, from npm, on a PATH every user sees.
npm install -g @anthropic-ai/claude-code >/dev/null 2>&1; CL="$(command -v claude)"; echo "claude: $CL $($CL --version)"
sudo ln -sf "$CL" /usr/local/bin/claude 2>/dev/null || true
cp -R "$APP" /tmp/tenx-src && chmod -R a+rX /tmp/tenx-src
as() { sudo -u "$U" -H env -i HOME="/Users/$U" USER="$U" PATH="/Users/$U/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin" TERM=dumb bash -c "$1"; }
clean() { sed -e "s#/Users/$U#~#g" -e "s#/Users/runner#~runner#g"; }
t() { local n="$1"; shift; echo; echo "############ $n"; local s=$SECONDS; as "$*" 2>&1 | clean | tee "$L/$n.txt"; echo "## exit ${PIPESTATUS[0]}  ($((SECONDS-s)) s)" | tee -a "$L/$n.txt"; }
t 1-dry-run      "bash /tmp/tenx-src/install.sh --dry-run"
t 2-defaults     "bash /tmp/tenx-src/install.sh"
t 3-all          "bash /tmp/tenx-src/install.sh --all --yes"
touch /tmp/tenx-marker; sleep 1
t 4-second-run   "bash /tmp/tenx-src/install.sh --all --yes"
t 5-doctor       "10x doctor"
# claude mcp list only checks servers in a folder the user trusted (normally answered in claude's first-run prompt);
# record that answer for the folder the check runs in, the way the prompt would.
as "mkdir -p ~/work && python3 - <<'PY'
import json, os
p = os.path.expanduser('~/.claude.json')
d = json.load(open(p)) if os.path.exists(p) else {}
d.setdefault('projects', {}).setdefault(os.path.realpath(os.path.expanduser('~/work')), {})['hasTrustDialogAccepted'] = True
json.dump(d, open(p, 'w'))
PY"
t 6-mcp-list     "cd ~/work && claude mcp list"
cat > /tmp/handshake.py <<'PY'
import asyncio, json, subprocess, sys
from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client
async def main(name):
    out = subprocess.run(["claude", "mcp", "get", name], capture_output=True, text=True).stdout
    cmd = next(l.split(":", 1)[1].strip() for l in out.splitlines() if l.strip().startswith("Command:"))
    args = next((l.split(":", 1)[1].strip() for l in out.splitlines() if l.strip().startswith("Args:")), "").split()
    async with stdio_client(StdioServerParameters(command=cmd, args=args)) as (r, w):
        async with ClientSession(r, w) as s:
            await s.initialize()
            tools = (await s.list_tools()).tools
            print(json.dumps({"server": name, "tools": len(tools)}))
for n in sys.argv[1:]:
    asyncio.run(main(n))
PY
chmod a+r /tmp/handshake.py
t 6b-handshake   "cd ~/work && ~/.10xeditor/venv/bin/python /tmp/handshake.py kdenlive-pro garageband-pro"
t 7-live-site    "curl -fsSL https://10xeditor.buildwithmanish.com/install.sh | bash -s -- --dry-run"
echo; echo "== files changed by the second run"; as "cd ~ && find .10xeditor .claude .local claude-animation-skills rea-video -newer /tmp/tenx-marker -type f 2>/dev/null | grep -v '/__pycache__/' | head -40" | clean
echo "== second run, lines that did something instead of finding it installed:"; grep "✓\|!" "$L/4-second-run.txt" | grep -v "already\|Darwin\|python \|Kdenlive\|fluidsynth\|GarageBand\|git$\|Claude Code\|local checkout\|on your PATH\|All good\|soundfont" || echo none
echo "== personal paths left in logs:"; grep -rlE "/Users/[A-Za-z0-9._-]+" "$L" || echo none
# run 1921
