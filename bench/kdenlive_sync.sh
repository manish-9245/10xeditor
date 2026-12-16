#!/usr/bin/env bash
# Issue #6: run sync_to_kdenlive against a real Kdenlive window.
set -uo pipefail
APP="$1"; O="$PWD/out"; mkdir -p "$O"
brew install --cask kdenlive >/dev/null 2>&1; brew install coreutils >/dev/null 2>&1
T() { local s="$1"; shift; gtimeout -k 5 "$s" "$@"; }
K=/Applications/kdenlive.app; M="$K/Contents/MacOS"
xattr -dr com.apple.quarantine "$K" 2>/dev/null
echo "== version: $(defaults read "$K/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null)"
python3 -m venv v >/dev/null && v/bin/pip install -q -r "$APP/requirements.txt"
export KDENLIVE_PRO_ROOT="$O/projects" TENX_HOME="$O/tenx"; mkdir -p "$TENX_HOME"
PYS() { T 120 v/bin/python - "$APP" "$@"; }
AS() { T 25 osascript -e "$1" 2>&1; }
P='(first process whose name contains "denlive")'
shot() { T 20 screencapture -x "$O/$1.png" 2>&1 && sips -Z 1400 -s format jpeg "$O/$1.png" --out "$O/$1.jpg" >/dev/null && echo "screenshot $1"; }
wins() { echo "-- windows: $(AS "tell application \"System Events\" to get name of every window of $P")"; echo "-- undo: $(AS "tell application \"System Events\" to tell $P to get {name, enabled} of (first menu item of menu 1 of menu bar item \"Edit\" of menu bar 1 whose name starts with \"Undo\")")"; }
PYS <<'PY'
import sys; sys.path.insert(0, sys.argv[1] + "/mcp/kdenlive-pro"); import server as s
s.new_project("live", 1280, 720, "25/1"); s.add_text("live", "FIRST", 0, 4, size=90); print(s.export_kdenlive("live"))
PY
"$M/kdenlive" "$O/projects/live/live.kdenlive" > "$O/kdenlive.log" 2>&1 &
sleep 45; AS "tell application \"System Events\" to set frontmost of $P to true" >/dev/null
echo "== after open (expect one window, no Clip Problems):"; wins; shot 1-opened
dlg() { echo "-- dialog parts: $(AS "tell application \"System Events\" to tell $P to get {class, name, description} of entire contents of (first window whose name contains \"Revert\")" | head -c 1500)"; }
echo "== add SECOND from outside, then sync_to_kdenlive:"
PYS <<'PY'
import sys, json; sys.path.insert(0, sys.argv[1] + "/mcp/kdenlive-pro"); import server as s
s.add_text("live", "SECOND", 4, 4, size=90, geometry="10%/60%:80%x20%")
try:
    print("SYNC", json.dumps(s.sync_to_kdenlive("live")))
except Exception as e:
    print("SYNC FAILED", repr(e))
PY
sleep 3; wins; shot 2-after-sync
echo "== an edit in the window (Markers > Add/Remove Timeline Marker), then sync again (expect a refusal):"
AS "tell application \"System Events\" to tell $P to click menu item \"Add/Remove Timeline Marker\" of menu 1 of menu bar item \"Markers\" of menu bar 1"
sleep 2; AS "tell application \"System Events\" to tell $P to keystroke return"   # OK in the Edit Marker dialog adds the marker
sleep 3; wins
PYS <<'PY'
import sys, json; sys.path.insert(0, sys.argv[1] + "/mcp/kdenlive-pro"); import server as s
s.add_text("live", "THIRD", 0, 4, track="V3", size=60, geometry="10%/10%:80%x15%")
try:
    print("SYNC2", json.dumps(s.sync_to_kdenlive("live")))
except Exception as e:
    print("SYNC2 REFUSED", repr(e))
PY
wins; shot 3-refused
echo "== file still has SECOND and not THIRD: $(grep -c SECOND "$O/projects/live/live.kdenlive") / $(grep -c THIRD "$O/projects/live/live.kdenlive")"
# 184412
# 184818
# 185201
# 174126
