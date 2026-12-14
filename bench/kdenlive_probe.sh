#!/usr/bin/env bash
# Issue #6 investigation: what does Kdenlive on macOS offer for reloading a project from outside?
set -uo pipefail
APP="$1"; O="$PWD/out"; mkdir -p "$O"
brew install --cask kdenlive >/dev/null 2>&1
K=/Applications/kdenlive.app; M="$K/Contents/MacOS"
echo "== version: $(defaults read "$K/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null)"
echo "== NSAppleScriptEnabled: $(defaults read "$K/Contents/Info.plist" NSAppleScriptEnabled 2>&1)"
echo "== binaries:"; ls "$M" | tr '\n' ' '; echo
echo "== dbus pieces in the bundle:"; find "$K" -iname '*dbus*' -maxdepth 4 | sed "s#$K#APP#" | head -20
echo "== kdenlive --help:"; timeout 30 "$M/kdenlive" --help 2>&1 | head -40
python3 -m venv v >/dev/null && v/bin/pip install -q -r "$APP/requirements.txt"
export KDENLIVE_PRO_ROOT="$O/projects" TENX_HOME="$O/tenx"; mkdir -p "$TENX_HOME"
v/bin/python - "$APP" <<'PY'
import sys; sys.path.insert(0, sys.argv[1] + "/mcp/kdenlive-pro"); import server as s
s.new_project("live", 1280, 720, "25/1"); s.add_text("live", "FIRST", 0, 4, size=90); print(s.export_kdenlive("live"))
PY
F="$O/projects/live/live.kdenlive"
open -a "$K" "$F"; sleep 45
shot() { screencapture -x "$O/$1.png" 2>&1 && sips -Z 1200 -s format jpeg "$O/$1.png" --out "$O/$1.jpg" >/dev/null && echo "screenshot $1"; }
wins() { osascript -e 'tell application "System Events" to get name of every window of (every process whose name contains "kdenlive")' 2>&1; }
echo "== process:"; pgrep -lf kdenlive | sed "s#$O#OUT#g"
echo "== windows: $(wins)"
shot 1-opened
echo "== dbus services visible:"; for q in "$M/qdbus" "$M/qdbus6" "$(command -v qdbus || true)"; do [ -x "$q" ] && { echo "using $q"; "$q" 2>&1 | head -20; }; done
echo "== DBUS env of the app: $(ps eww -p "$(pgrep -n kdenlive)" 2>/dev/null | tr ' ' '\n' | grep -i dbus | head -3)"
# edit from outside and export again: does the open window notice?
v/bin/python - "$APP" <<'PY'
import sys; sys.path.insert(0, sys.argv[1] + "/mcp/kdenlive-pro"); import server as s
s.add_text("live", "SECOND", 4, 4, size=90); print(s.export_kdenlive("live"))
PY
sleep 20; echo "== windows after the file changed: $(wins)"; shot 2-after-external-change
# opening the same file again while it is open
open -a "$K" "$F"; sleep 15; echo "== windows after open again: $(wins)"; shot 3-open-again
# keyboard: File > Revert through System Events (needs accessibility permission)
osascript -e 'tell application "System Events" to tell (first process whose name contains "kdenlive") to get name of every menu item of menu 1 of menu bar item "File" of menu bar 1' 2>&1 | head -5
sleep 2; shot 4-end
echo "== app log tail:"; ls ~/Library/Logs 2>/dev/null | head
