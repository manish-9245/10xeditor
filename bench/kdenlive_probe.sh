#!/usr/bin/env bash
# Issue #6 investigation, take 3. Take 2 found no D-Bus service and no reload option, but System Events could read Kdenlive's windows.
# This run: dismiss the Clip Problems dialog, edit the project from outside, reload with File > Revert through System Events,
# then make an edit inside the window and look for a signal that it is unsaved (window attributes, undo menu, autosave files).
set -uo pipefail
APP="$1"; O="$PWD/out"; mkdir -p "$O"
brew install --cask kdenlive >/dev/null 2>&1; brew install coreutils >/dev/null 2>&1
T() { local s="$1"; shift; gtimeout -k 5 "$s" "$@"; }
K=/Applications/kdenlive.app; M="$K/Contents/MacOS"
xattr -dr com.apple.quarantine "$K" 2>/dev/null
echo "== version: $(defaults read "$K/Contents/Info.plist" CFBundleShortVersionString 2>/dev/null)"
python3 -m venv v >/dev/null && v/bin/pip install -q -r "$APP/requirements.txt"
export KDENLIVE_PRO_ROOT="$O/projects" TENX_HOME="$O/tenx"; mkdir -p "$TENX_HOME"
PYS() { v/bin/python - "$APP" "$@"; }
PYS <<'PY'
import sys; sys.path.insert(0, sys.argv[1] + "/mcp/kdenlive-pro"); import server as s
s.new_project("live", 1280, 720, "25/1"); s.add_text("live", "FIRST", 0, 4, size=90); print(s.export_kdenlive("live"))
PY
F="$O/projects/live/live.kdenlive"
AS() { T 25 osascript -e "$1" 2>&1; }
P='(first process whose name contains "denlive")'
shot() { T 20 screencapture -x "$O/$1.png" 2>&1 && sips -Z 1400 -s format jpeg "$O/$1.png" --out "$O/$1.jpg" >/dev/null && echo "screenshot $1"; }
stale() { find "$HOME/Library" -path "*stalefiles*" -type f 2>/dev/null | sed "s#$HOME#HOME#" | head; }
winfo() {
  echo "-- windows: $(AS "tell application \"System Events\" to get name of every window of $P")"
  echo "-- window 1 attributes:"; AS "tell application \"System Events\" to tell $P to get name of every attribute of window 1" | head -c 600; echo
  for a in AXTitle AXDocument AXModified AXEdited; do echo "   $a = $(AS "tell application \"System Events\" to tell $P to get value of attribute \"$a\" of window 1" | head -c 200)"; done
  echo "-- undo item: $(AS "tell application \"System Events\" to tell $P to get {name, enabled} of menu item 1 of menu 1 of menu bar item \"Edit\" of menu bar 1")"
  echo "-- stale files:"; stale
}
dismiss() {   # close any Kdenlive dialog in front, printing its text and buttons first
  for i in 1 2 3; do
    local n; n=$(AS "tell application \"System Events\" to get name of window 1 of $P")
    case "$n" in *.kdenlive*|*Kdenlive*|"") return;; esac
    echo "-- dialog '$n': $(AS "tell application \"System Events\" to get value of every static text of window 1 of $P" | head -c 400)"
    echo "   buttons: $(AS "tell application \"System Events\" to get name of every button of window 1 of $P")"
    AS "tell application \"System Events\" to tell $P to click (first button of window 1 whose name is in {\"OK\", \"Close\", \"Continue\", \"Yes\"})" >/dev/null
    sleep 3
  done
}
"$M/kdenlive" "$F" > "$O/kdenlive.log" 2>&1 &
KPID=$!; echo "== started kdenlive pid $KPID"; sleep 45
AS "tell application \"System Events\" to set frontmost of $P to true" >/dev/null
echo "== after open:"; winfo; dismiss; winfo
echo "== menus: $(AS "tell application \"System Events\" to get name of every menu bar item of menu bar 1 of $P")"
echo "== File menu: $(AS "tell application \"System Events\" to get name of every menu item of menu 1 of menu bar item \"File\" of menu bar 1 of $P")"
echo "== Edit menu: $(AS "tell application \"System Events\" to get name of every menu item of menu 1 of menu bar item \"Edit\" of menu bar 1 of $P")"
shot 1-opened
# 1. edit from outside, then reload with File > Revert
PYS <<'PY'
import sys; sys.path.insert(0, sys.argv[1] + "/mcp/kdenlive-pro"); import server as s
s.add_text("live", "SECOND", 4, 4, size=90); print(s.export_kdenlive("live"))
PY
sleep 3; echo "== revert (clean window): $(AS "tell application \"System Events\" to tell $P to click menu item \"Revert\" of menu 1 of menu bar item \"File\" of menu bar 1")"
sleep 4; dismiss; sleep 8; winfo; shot 2-after-revert
# 2. an edit inside the window: select all, delete, then look for the unsaved signal
AS "tell application \"System Events\" to set frontmost of $P to true" >/dev/null
echo "== select all: $(AS "tell application \"System Events\" to tell $P to click menu item \"Select All\" of menu 1 of menu bar item \"Edit\" of menu bar 1")"
sleep 1; AS "tell application \"System Events\" to key code 117" >/dev/null; sleep 1; AS "tell application \"System Events\" to key code 51" >/dev/null
sleep 8; echo "== after a window edit:"; winfo
sleep 40; echo "== 40 s later (autosave):"; stale
shot 3-window-edit
echo "== revert with unsaved edits (expect a warning dialog): $(AS "tell application \"System Events\" to tell $P to click menu item \"Revert\" of menu 1 of menu bar item \"File\" of menu bar 1")"
sleep 4
echo "-- dialog: $(AS "tell application \"System Events\" to get {name, value of every static text, name of every button} of window 1 of $P" | head -c 600)"
shot 4-revert-warning
AS "tell application \"System Events\" to tell $P to click (first button of window 1 whose name is in {\"Cancel\"})" >/dev/null; sleep 3; winfo
echo "== kdenlive log:"; tail -20 "$O/kdenlive.log" | sed "s#$O#OUT#g"
kill $KPID 2>/dev/null; true
