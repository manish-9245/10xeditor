#!/usr/bin/env bash
# Issue #6 investigation, take 2: every step has a time limit, Kdenlive is started directly (not through `open`, which hung the first run),
# and a private D-Bus session bus is started first so Kdenlive can register on it.
set -uo pipefail
APP="$1"; O="$PWD/out"; mkdir -p "$O"
brew install --cask kdenlive >/dev/null 2>&1; brew install coreutils dbus >/dev/null 2>&1
T() { local s="$1"; shift; gtimeout -k 5 "$s" "$@"; }
K=/Applications/kdenlive.app; M="$K/Contents/MacOS"
xattr -dr com.apple.quarantine "$K" 2>/dev/null
echo "== version: $(defaults read "$K/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null)"
echo "== kdenlive --help:"; T 30 "$M/kdenlive" --help 2>&1 | head -40
echo "== strings: dbus object paths and revert"; strings "$M/kdenlive" | grep -E "^/[A-Za-z]+(/|$)|org\.kde\.kdenlive|file_revert|MainWindow_1|reloadProject|slotRevert" | sort -u | head -30
# Homebrew's session config listens on launchd's socket, which a CI shell does not have: give it a plain socket instead
eval "$(dbus-daemon --session --address="unix:path=$O/bus" --nofork --print-address=1 --print-pid=1 >"$O/bus.txt" 2>"$O/bus.err" & sleep 3; awk 'NR==1{print "export DBUS_SESSION_BUS_ADDRESS="$0} NR==2{print "DBUSPID="$0}' "$O/bus.txt")"
export DBUS_SESSION_BUS_ADDRESS="${DBUS_SESSION_BUS_ADDRESS:-unix:path=$O/bus}"; cat "$O/bus.err" 2>/dev/null | head -3
echo "== bus: $DBUS_SESSION_BUS_ADDRESS"
python3 -m venv v >/dev/null && v/bin/pip install -q -r "$APP/requirements.txt"
export KDENLIVE_PRO_ROOT="$O/projects" TENX_HOME="$O/tenx"; mkdir -p "$TENX_HOME"
v/bin/python - "$APP" <<'PY'
import sys; sys.path.insert(0, sys.argv[1] + "/mcp/kdenlive-pro"); import server as s
s.new_project("live", 1280, 720, "25/1"); s.add_text("live", "FIRST", 0, 4, size=90); print(s.export_kdenlive("live"))
PY
F="$O/projects/live/live.kdenlive"
"$M/kdenlive" "$F" > "$O/kdenlive.log" 2>&1 &
KPID=$!; echo "== started kdenlive pid $KPID"; sleep 50
shot() { T 20 screencapture -x "$O/$1.png" 2>&1 && sips -Z 1200 -s format jpeg "$O/$1.png" --out "$O/$1.jpg" >/dev/null && echo "screenshot $1"; }
names() { T 10 dbus-send --session --print-reply --dest=org.freedesktop.DBus / org.freedesktop.DBus.ListNames 2>&1 | grep -o '"[^"]*"' | grep -vi '^":' | tr '\n' ' '; }
intro() { T 10 dbus-send --session --print-reply --dest="$1" "$2" org.freedesktop.DBus.Introspectable.Introspect 2>&1 | grep -oE '<(node|interface|method) name="[^"]*"' | head -${3:-40}; }
echo "== alive: $(kill -0 $KPID 2>/dev/null && echo yes || echo no)"
echo "== names on the bus: $(names)"
SVC=$(names | tr ' ' '\n' | tr -d '"' | grep -i kdenlive | head -1); echo "== kdenlive service: ${SVC:-none}"
if [ -n "$SVC" ]; then
  echo "-- /"; intro "$SVC" /
  for p in /kdenlive /MainWindow /kdenlive/MainWindow_1 /kdenlive/MainWindow_1/actions; do echo "-- $p"; intro "$SVC" "$p" 60; done
  echo "-- file actions:"; intro "$SVC" /kdenlive/MainWindow_1/actions 400 | grep -iE "file|revert|save|open" | head
fi
echo "== window titles (CoreGraphics):"
T 20 v/bin/python - <<'PY' 2>&1 | head
import subprocess, json
code = 'import Quartz,json;print(json.dumps([(w.get("kCGWindowOwnerName"),w.get("kCGWindowName")) for w in Quartz.CGWindowListCopyWindowInfo(Quartz.kCGWindowListOptionOnScreenOnly,0) if "denlive" in str(w.get("kCGWindowOwnerName"))]))'
print(subprocess.run(["/usr/bin/python3", "-c", code], capture_output=True, text=True).stdout or "pyobjc not available")
PY
echo "== window titles (System Events): $(T 20 osascript -e 'tell application "System Events" to get name of every window of (every process whose name contains "denlive")' 2>&1)"
shot 1-opened
# edit from outside and export again
v/bin/python - "$APP" <<'PY'
import sys; sys.path.insert(0, sys.argv[1] + "/mcp/kdenlive-pro"); import server as s
s.add_text("live", "SECOND", 4, 4, size=90); print(s.export_kdenlive("live"))
PY
sleep 15; shot 2-after-external-change
if [ -n "${SVC:-}" ]; then
  echo "== trigger file_revert over D-Bus:"; T 15 dbus-send --session --print-reply --dest="$SVC" /kdenlive/MainWindow_1/actions/file_revert org.qtproject.Qt.QAction.trigger 2>&1 | head -5
  sleep 10; shot 3-after-revert
  echo "== windows after revert: $(T 20 osascript -e 'tell application "System Events" to get name of every window of (every process whose name contains "denlive")' 2>&1)"
fi
echo "== second launch with the same file:"; T 30 "$M/kdenlive" "$F" > "$O/kdenlive2.log" 2>&1 & sleep 20; shot 4-second-launch
echo "== processes: $(pgrep -lf kdenlive | wc -l)"
echo "== kdenlive log:"; tail -30 "$O/kdenlive.log" | sed "s#$O#OUT#g"
kill $KPID 2>/dev/null; kill "${DBUSPID:-0}" 2>/dev/null; true
