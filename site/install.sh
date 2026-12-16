#!/usr/bin/env bash
# 10xeditor installer: discovers what you already have, installs only what is missing.
#   curl -fsSL https://10xeditor.buildwithmanish.com/install.sh | bash
#   flags: --yes  --voice  --animation  --all  --judge  --stems  --upscale  --no-claude  --dry-run  --help
set -euo pipefail

SITE="${TENX_SITE:-https://10xeditor.buildwithmanish.com}"
TENX_HOME="${TENX_HOME:-$HOME/.10xeditor}"
SF2_URL="https://github.com/mrbumpy409/GeneralUser-GS/raw/main/GeneralUser-GS.sf2"
YES=0; VOICE=0; ANIM=0; JUDGE=0; STEMS=0; UPSCALE=0; NOCLAUDE=0; DRY=0; ASKED_EXTRAS=1

usage() { sed -n '2,5p' "$0" 2>/dev/null || echo "see https://10xeditor.buildwithmanish.com"; }
for a in "$@"; do case "$a" in
  --yes|-y) YES=1;; --voice) VOICE=1; ASKED_EXTRAS=0;; --animation) ANIM=1; ASKED_EXTRAS=0;; --all) VOICE=1; ANIM=1; ASKED_EXTRAS=0;;
  --judge) JUDGE=1; ASKED_EXTRAS=0;; --upscale) UPSCALE=1; ASKED_EXTRAS=0;; --stems) STEMS=1; ASKED_EXTRAS=0;; --no-claude) NOCLAUDE=1;; --dry-run) DRY=1;; --help|-h) usage; exit 0;;
  *) echo "unknown flag: $a"; exit 2;; esac; done

if [ -t 1 ]; then B=$'\033[1m'; G=$'\033[32m'; Y=$'\033[33m'; R=$'\033[31m'; C=$'\033[36m'; D=$'\033[2m'; N=$'\033[0m'; else B=; G=; Y=; R=; C=; D=; N=; fi
say()  { printf "%s\n" "$*"; }
step() { printf "\n${B}${C}▸ %s${N}\n" "$*"; }
ok()   { printf "  ${G}✓${N} %s\n" "$*"; }
warn() { printf "  ${Y}!${N} %s\n" "$*"; }
bad()  { printf "  ${R}✗${N} %s\n" "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }
run()  { if [ "$DRY" = 1 ]; then printf "  ${D}[dry-run] %s${N}\n" "$*"; else "$@"; fi; }
installed() { if [ "$DRY" = 1 ]; then ok "would install $1"; else ok "$1 installed${2:+ ($2)}"; fi; }   # a dry run creates nothing, so it never says "installed"
ask()  { # ask "question" -> 0 yes / 1 no. --yes answers yes; no terminal answers no.
  [ "$YES" = 1 ] && return 0
  if { : </dev/tty; } 2>/dev/null; then printf "  ${B}?${N} %s [y/N] " "$1" >/dev/tty; read -r ans </dev/tty || ans=n; case "$ans" in y|Y|yes) return 0;; esac; fi
  return 1; }

cat <<'EOF'

   ⚡ 10xeditor  ·  AI video + music studio for Claude Code
EOF
[ "$DRY" = 1 ] && warn "dry run: nothing will be changed"

# ------------------------------------------------------------------ 1. platform
step "Checking your machine"
OS="$(uname -s)"; ARCH="$(uname -m)"
if [ "$OS" != "Darwin" ] && [ "${TENX_FORCE:-0}" != 1 ]; then
  bad "10xeditor targets macOS (Kdenlive + GarageBand). Found $OS. Set TENX_FORCE=1 to try anyway."; exit 1
fi
ok "$OS $ARCH"

# ------------------------------------------------------------------ 2. discover
step "Discovering what is already installed"
PY=""
for v in 3.12 3.13 3.11 3.10; do
  for p in "python$v" "/opt/homebrew/bin/python$v" "/usr/local/bin/python$v"; do have "$p" && { PY="$(command -v "$p")"; break 2; }; done
done
MISSING=(); CASKS=()
if [ -n "$PY" ]; then ok "python  $($PY --version 2>&1 | cut -d' ' -f2)  ($PY)"; else bad "python 3.10-3.13 not found"; MISSING+=("python@3.12"); fi
KD_APP=""; for d in /Applications "$HOME/Applications"; do [ -x "$d/kdenlive.app/Contents/MacOS/melt" ] && KD_APP="$d/kdenlive.app/Contents/MacOS" && break; done
if [ -n "$KD_APP" ]; then ok "Kdenlive (melt + ffmpeg)  $KD_APP"; else bad "Kdenlive not found"; CASKS+=("kdenlive"); fi
FS="$(command -v fluidsynth || true)"; if [ -n "$FS" ]; then ok "fluidsynth  $FS"; else bad "fluidsynth not found (renders GarageBand-style music)"; MISSING+=("fluid-synth"); fi
[ -d /Applications/GarageBand.app ] && ok "GarageBand  (optional, opens the MIDI we write)" || warn "GarageBand not found (optional: music still renders to wav/mp3 without it)"
have git && ok "git" || { bad "git not found (xcode-select --install)"; }
CLAUDE=""; if have claude; then CLAUDE="$(command -v claude)"; ok "Claude Code  $(claude --version 2>/dev/null | head -1)"; else warn "Claude Code CLI not found: tools install, but you need it to use them (https://claude.com/claude-code)"; fi
[ "$NOCLAUDE" = 1 ] && CLAUDE=""

# ------------------------------------------------------------------ 3. install missing tools
if [ ${#MISSING[@]} -gt 0 ] || [ ${#CASKS[@]} -gt 0 ]; then
  step "Installing what is missing"
  if ! have brew && [ "$DRY" = 1 ]; then
    warn "Homebrew is not installed; a real run needs it (https://brew.sh). It would run:"
    [ ${#MISSING[@]} -gt 0 ] && run brew install "${MISSING[@]}"
    [ ${#CASKS[@]} -gt 0 ] && run brew install --cask "${CASKS[@]}"
  elif ! have brew; then
    bad "Homebrew is needed to install: ${MISSING[*]:-} ${CASKS[*]:-}"; say "  Install it from https://brew.sh then run this again."; exit 1
  elif [ "$DRY" = 1 ] || ask "Install with Homebrew: ${MISSING[*]:-} ${CASKS[*]:+(cask: ${CASKS[*]})}?"; then   # a dry run only prints, so it asks nothing
    [ ${#MISSING[@]} -gt 0 ] && run brew install "${MISSING[@]}"
    [ ${#CASKS[@]} -gt 0 ] && run brew install --cask "${CASKS[@]}"
  else
    bad "Skipped. Run: brew install ${MISSING[*]:-} ${CASKS[*]:+&& brew install --cask ${CASKS[*]}}  then re-run, or pass --yes."; exit 1
  fi
  [ -z "$PY" ] && for p in /opt/homebrew/bin/python3.12 /usr/local/bin/python3.12; do [ -x "$p" ] && PY="$p" && break
  done
  if [ -z "$KD_APP" ]; then for d in /Applications "$HOME/Applications"; do [ -x "$d/kdenlive.app/Contents/MacOS/melt" ] && KD_APP="$d/kdenlive.app/Contents/MacOS" && break; done; fi
  [ -z "$FS" ] && FS="$(command -v fluidsynth || true)"
fi
if [ "$DRY" != 1 ]; then
  [ -n "$PY" ] || { bad "python still missing"; exit 1; }
fi

# ------------------------------------------------------------------ 4. get the kit
step "Fetching the kit"
KIT="$TENX_HOME/kit"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
run mkdir -p "$TENX_HOME"
if [ -L "$KIT" ] || { [ -e "$KIT" ] && [ ! -d "$KIT" ]; }; then run rm -f "$KIT"; fi
if [ -n "$HERE" ] && [ -f "$HERE/mcp/kdenlive-pro/server.py" ]; then
  ok "using local checkout $HERE"
  RS=(-a --delete --exclude .git --exclude site --exclude '*.tar.gz' --exclude '__pycache__' --exclude .venv)
  if [ -d "$KIT" ]; then
    if ! RSYNC_DIFF="$(rsync "${RS[@]}" --dry-run --itemize-changes "$HERE/" "$KIT/")"; then
      bad "could not compare local kit; refusing to skip synchronization"; exit 1
    fi
  else RSYNC_DIFF="new kit"; fi
  if [ -z "$RSYNC_DIFF" ]; then KIT_STATE="already installed, unchanged"
  else run mkdir -p "$KIT"; run rsync "${RS[@]}" "$HERE/" "$KIT/"; KIT_STATE="copied"; fi
else
  WANT=""
  if [ "$DRY" != 1 ]; then
    if ! WANT="$(curl -fsSL "$SITE/kit.sha256" | awk '{print $1}')"; then
      bad "could not fetch kit checksum"; exit 1
    fi
    [ -n "$WANT" ] || { bad "kit checksum response was empty"; exit 1; }
  fi
  KIT_VALID=1
  for f in requirements.txt bin/10x mcp/kdenlive-pro/server.py mcp/garageband-pro/server.py \
           skills/kdenlive-pro/SKILL.md skills/garageband-pro/SKILL.md; do
    [ -s "$KIT/$f" ] || KIT_VALID=0
  done
  [ -x "$KIT/bin/10x" ] || KIT_VALID=0
  if [ "$DRY" != 1 ] && [ "$KIT_VALID" = 1 ] && [ -f "$KIT/.kit.sha256" ] \
     && [ "$(cat "$KIT/.kit.sha256")" = "$WANT" ]; then KIT_STATE="already installed, unchanged"
  else
    TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
    run curl -fsSL "$SITE/10xeditor-kit.tar.gz" -o "$TMP/kit.tgz"
    if [ "$DRY" != 1 ]; then
      GOT="$(shasum -a 256 "$TMP/kit.tgz" | awk '{print $1}')"
      [ -n "$WANT" ] && [ "$WANT" = "$GOT" ] || { bad "checksum mismatch, refusing to install"; exit 1; }
      ok "checksum verified"
    fi
    run rm -rf "$KIT"; run mkdir -p "$KIT"; run tar -xzf "$TMP/kit.tgz" -C "$KIT"
    [ "$DRY" = 1 ] || echo "$WANT" > "$KIT/.kit.sha256"
    KIT_STATE="downloaded"
  fi
fi
ok "kit at $KIT ($KIT_STATE)"

# ------------------------------------------------------------------ 5. python env
step "Setting up the Python environment"
VENV="$TENX_HOME/venv"
REQ_SHA="$(shasum -a 256 "$KIT/requirements.txt" 2>/dev/null | awk '{print $1}' || true)"   # no kit yet in a dry run on a fresh machine
if [ -x "$VENV/bin/python" ] && [ -n "$REQ_SHA" ] && [ "$(cat "$VENV/.10x-requirements.sha256" 2>/dev/null)" = "$REQ_SHA" ] \
   && "$VENV/bin/python" -c "import mcp, numpy, yt_dlp, gdown, youtube_transcript_api" 2>/dev/null; then
  ok "mcp · numpy · yt-dlp · gdown · youtube-transcript-api already installed in $VENV"
else
  if [ ! -x "$VENV/bin/python" ]; then run "$PY" -m venv "$VENV"; fi
  run "$VENV/bin/python" -m pip install -q --upgrade pip
  run "$VENV/bin/python" -m pip install -q -r "$KIT/requirements.txt"
  if [ "$DRY" = 1 ]; then ok "would install mcp · numpy · yt-dlp · gdown · youtube-transcript-api in $VENV"
  else echo "$REQ_SHA" > "$VENV/.10x-requirements.sha256"; ok "mcp · numpy · yt-dlp · gdown · youtube-transcript-api installed in $VENV"; fi
fi

# ------------------------------------------------------------------ 6. soundfont
step "Instrument sounds for the music studio"
SF2="$TENX_HOME/soundfonts/GeneralUser-GS.sf2"
if [ -s "$SF2" ]; then ok "GeneralUser GS soundfont already there"
else run mkdir -p "$TENX_HOME/soundfonts"; if [ -t 1 ]; then run curl -fL --progress-bar "$SF2_URL" -o "$SF2"; else run curl -fsSL "$SF2_URL" -o "$SF2"; fi; [ "$DRY" = 1 ] || ok "downloaded GeneralUser GS (32 MB, free license)"; fi

# ------------------------------------------------------------------ 6b. EffectCraft (motion graphics engine)
step "EffectCraft: After-Effects-style motion graphics (third party, Apache-2.0 / MIT)"
EC_VER="0.26.0"; EC_DIR="$TENX_HOME/effectcraft"; EC_BIN="$EC_DIR/effectcraft-cli"
EC_SHA="07bab56824ada3801cefee396beb901b275196fcbe9da80dc967744dc1703a90"
EC_URL="https://github.com/storytold/effectcraft/releases/download/v$EC_VER/effectcraft-cli-$EC_VER-macos-universal.zip"
if [ -x "$EC_BIN" ] && "$EC_BIN" --version 2>/dev/null | grep -q "$EC_VER"; then ok "EffectCraft $EC_VER already installed"
elif [ "$(uname -s)" != Darwin ]; then warn "EffectCraft binary here is macOS-only; skipped"
elif [ "$DRY" = 1 ] || ask "Download EffectCraft $EC_VER (92 MB, from github.com/storytold/effectcraft)? It powers lights, flares and motion graphics."; then
  ECT="$(mktemp -d)"; if [ -t 1 ]; then run curl -fL --progress-bar "$EC_URL" -o "$ECT/ec.zip"; else run curl -fsSL "$EC_URL" -o "$ECT/ec.zip"; fi
  if [ "$DRY" != 1 ]; then
    [ "$(shasum -a 256 "$ECT/ec.zip" | awk '{print $1}')" = "$EC_SHA" ] || { bad "EffectCraft checksum mismatch, not installing"; rm -rf "$ECT"; exit 1; }
    mkdir -p "$EC_DIR/licenses"; unzip -qo "$ECT/ec.zip" -d "$ECT/x"; cp "$ECT"/x/*/effectcraft-cli "$EC_BIN"; chmod +x "$EC_BIN"
    cp "$ECT"/x/*/LICENSE-* "$ECT"/x/*/NOTICE "$EC_DIR/licenses/" 2>/dev/null; echo "$EC_VER" > "$EC_DIR/VERSION"; rm -rf "$ECT"
    ok "EffectCraft $EC_VER installed (checksum verified)"
  fi
else warn "skipped EffectCraft: lights and motion graphics tools will be unavailable (10x repair adds it later)"
fi

# ------------------------------------------------------------------ 7. skills + MCP
# ------------------------------------------------------------------ 6c. Apple on-device analysis (free, no AI credits)
step "Apple on-device analysis: faces, cut-outs, sound, free model (compiled locally from the kit)"
AV="$TENX_HOME/apple-vision"
if [ "$(uname -s)" != Darwin ]; then warn "Apple helpers are macOS-only; skipped"
elif [ -x "$AV" ] && "$AV" avail >/dev/null 2>&1 && [ "$(cat "$AV.src-sha256" 2>/dev/null)" = "$(shasum -a 256 "$KIT/mcp/kdenlive-pro/apple/main.swift" | awk '{print $1}')" ]; then ok "apple-vision already built"
elif ! command -v swiftc >/dev/null 2>&1 || ! xcrun --show-sdk-path >/dev/null 2>&1; then
  if [ -x "$AV" ] && "$AV" avail >/dev/null 2>&1; then warn "apple-vision is older than this kit and Xcode command line tools are missing (xcode-select --install): the current helper stays in use, only tracking needs the rebuild"
  else warn "needs Xcode command line tools (xcode-select --install); free analysis tools stay off, 10x repair retries"; fi
elif [ "$DRY" = 1 ]; then ok "would compile apple/main.swift"
else
  # rebuilt when the kit's main.swift changes (new commands such as `track`), tracked by the source hash kept beside the binary
  SDKROOT="$(xcrun --show-sdk-path)" /usr/bin/swiftc -O -swift-version 5 "$KIT/mcp/kdenlive-pro/apple/main.swift" -o "$AV" >/dev/null 2>&1 \
    && shasum -a 256 "$KIT/mcp/kdenlive-pro/apple/main.swift" | awk '{print $1}' > "$AV.src-sha256" \
    && ok "apple-vision built ($("$AV" avail 2>/dev/null))" || warn "could not compile apple-vision; the rest works without it"
fi

step "Teaching Claude (skills + MCP servers)"
if [ -n "$CLAUDE" ]; then
  SK="$HOME/.claude/skills"; run mkdir -p "$SK"
  SKSRC="$KIT/skills"; [ -d "$SKSRC" ] || SKSRC="${HERE:-}/skills"
  for d in "$SKSRC"/*/; do
    [ -d "$d" ] || continue
    n="$(basename "$d")"
    if [ -d "$SK/$n" ] && diff -rq "$d" "$SK/$n" >/dev/null 2>&1; then ok "skill  $n (already installed)"; continue; fi
    if [ -d "$SK/$n" ]; then run mkdir -p "$SK/.10x-backup"; run mv "$SK/$n" "$SK/.10x-backup/$n-$(date +%s)"; warn "backed up your existing $n skill"; fi
    run cp -R "$d" "$SK/$n"
    ok "skill  $n"
  done
  reg() { # reg name script [env...]
    local name="$1" script="$2"; shift 2
    # keep an existing entry only when it runs this script with the same environment (a changed TENX_HOME or soundfont re-registers it)
    local cur same=0 a; cur="$("$CLAUDE" mcp get "$name" 2>/dev/null || true)"
    printf '%s' "$cur" | grep -qF "$script" && same=1
    for a in "$@"; do [ "$a" = -e ] || printf '%s' "$cur" | grep -qF "$a" || same=0; done
    if [ "$same" = 1 ]; then ok "mcp    $name (already registered)"; return; fi
    "$CLAUDE" mcp get "$name" >/dev/null 2>&1 && run "$CLAUDE" mcp remove "$name" -s user >/dev/null 2>&1 || true
    run "$CLAUDE" mcp add "$name" -s user "$@" -- "$VENV/bin/python" "$script" >/dev/null
    ok "mcp    $name"
  }
  KENV=(-e "TENX_HOME=$TENX_HOME"); [ -n "$KD_APP" ] && KENV+=(-e "KDENLIVE_BIN=$KD_APP"); [ -x "${EC_BIN:-}" ] && KENV+=(-e "EFFECTCRAFT_BIN=$EC_BIN")
  reg kdenlive-pro "$KIT/mcp/kdenlive-pro/server.py" ${KENV[@]+"${KENV[@]}"}
  reg garageband-pro "$KIT/mcp/garageband-pro/server.py" -e "GBPRO_SOUNDFONT=$SF2" -e "TENX_HOME=$TENX_HOME"
  if [ -x "$EC_BIN" ]; then
    run mkdir -p "$HOME/EffectCraftProjects" "$HOME/KdenliveProjects"
    ECROOTS=(); for d in Downloads Movies Pictures KdenliveProjects; do [ -d "$HOME/$d" ] && ECROOTS+=(--automation-read-root "$HOME/$d"); done
    ECARGS=(mcp --autosave ${ECROOTS[@]+"${ECROOTS[@]}"} --automation-write-root "$HOME/EffectCraftProjects")
    ECSTAMP="$EC_BIN ${ECARGS[*]}"
    if [ "$(cat "$EC_DIR/.mcp-registered" 2>/dev/null)" = "$ECSTAMP" ] && "$CLAUDE" mcp get effectcraft 2>/dev/null | grep -q "$EC_BIN"; then
      ok "mcp    effectcraft (already registered)"
    else   # the command or the allowed folders changed: register again
      "$CLAUDE" mcp get effectcraft >/dev/null 2>&1 && run "$CLAUDE" mcp remove effectcraft -s user >/dev/null 2>&1 || true
      run "$CLAUDE" mcp add effectcraft -s user -- "$EC_BIN" "${ECARGS[@]}" >/dev/null
      [ "$DRY" = 1 ] || echo "$ECSTAMP" > "$EC_DIR/.mcp-registered"
      ok "mcp    effectcraft (reads Downloads/Movies/Pictures/KdenliveProjects, writes ~/EffectCraftProjects)"
    fi
  fi
else
  warn "Claude Code not available, so skills and MCP were not registered. After installing it, run:  10x repair"
fi

# ------------------------------------------------------------------ 8. optional extras
if [ "$ASKED_EXTRAS" = 1 ] && [ "$YES" != 1 ]; then
  ask "Also install the animation skill pack (15 motion-graphics styles)?" && ANIM=1
  ask "Also install local AI voices for explainers (Kokoro + Parakeet, ~1 GB)?" && { VOICE=1; ANIM=1; }
fi
if [ "$ANIM" = 1 ]; then
  step "Animation skill pack (third party: artemnovitckii/claude-animation-skills)"
  AD="$HOME/claude-animation-skills"
  [ -d "$AD" ] || have git || warn "git not found (xcode-select --install); skipping the animation skill pack"
  [ -d "$AD" ] || ! have git || run git clone --depth 1 https://github.com/artemnovitckii/claude-animation-skills "$AD"
  if [ -f "$AD/.10x-installed" ] && { [ "$VOICE" != 1 ] || [ -f "$AD/kit/models/kokoro-v1.0.onnx" ]; }; then ok "animation skills already installed"
  elif [ "$DRY" != 1 ] && [ -d "$AD" ]; then
    FFD="$(mktemp -d)"   # their installer looks for ffmpeg on PATH; Kdenlive's own copy is enough
    if ! have ffmpeg && [ -n "$KD_APP" ]; then for b in ffmpeg ffprobe; do [ -x "$KD_APP/$b" ] && ln -sf "$KD_APP/$b" "$FFD/$b"; done; fi
    ( cd "$AD" && PATH="$FFD:$(dirname "$PY"):$PATH" ./install.sh $([ "$VOICE" = 1 ] && echo --voice) ) && { touch "$AD/.10x-installed"; ok "animation skills ready"; } || warn "their installer reported a problem, see output above"
    rm -rf "$FFD"
  fi
fi
if [ "$ANIM" = 1 ]; then
  step "rea-video: shot-by-shot video breakdown (third party: JuneYaooo/rea-video)"
  RD="$HOME/rea-video"
  [ -d "$RD" ] || have git || warn "git not found (xcode-select --install); skipping rea-video"
  [ -d "$RD" ] || ! have git || run git clone --depth 1 https://github.com/JuneYaooo/rea-video "$RD"
  if [ -f "$RD/.10x-installed" ]; then ok "rea-video already installed"
  elif [ "$DRY" != 1 ] && [ -d "$RD" ]; then ( cd "$RD" && PYTHON_BIN="$PY" bash scripts/install_skill.sh ) >/dev/null 2>&1 && { touch "$RD/.10x-installed"; ok "rea-video ready"; } || warn "rea-video install failed; the editor works without it"; fi
fi

if [ "$JUDGE" = 1 ]; then
  step "Music judge (Meta Audiobox Aesthetics, CC-BY-4.0 weights; PyTorch in its own venv, about 1 GB)"
  JV="$TENX_HOME/judge-venv"; JM="$TENX_HOME/models/audiobox-aesthetics.pt"
  JM_URL="https://dl.fbaipublicfiles.com/audiobox-aesthetics/checkpoint.pt"
  JM_SHA="a4931a7a01c3e6733352e9d85371835f03bf9135f8b31e1583c23538811d4a32"
  jm_ok() { [ -s "$JM" ] && [ "$(shasum -a 256 "$JM" | awk '{print $1}')" = "$JM_SHA" ]; }   # a truncated or stale checkpoint is downloaded again
  if [ "$OS" = Darwin ] && [ "$ARCH" != arm64 ]; then warn "the music judge needs an Apple Silicon Mac (PyTorch has no Intel Mac build for this version); skipped"
  elif [ ! -f "$KIT/requirements-judge.txt" ] || [ ! -f "$KIT/mcp/garageband-pro/judge.py" ]; then warn "this kit does not include the music judge yet; skipped (install from a checkout, or wait for the next kit release)"
  elif [ -x "$JV/bin/python" ] && "$JV/bin/python" -c "import audiobox_aesthetics" >/dev/null 2>&1 && jm_ok; then ok "music judge already installed"
  else
    { [ -x "$JV/bin/python" ] || run "$PY" -m venv "$JV"; } \
      && run "$JV/bin/python" -m pip install -q --upgrade pip \
      && run "$JV/bin/python" -m pip install -q -r "$KIT/requirements-judge.txt" \
      && run mkdir -p "$TENX_HOME/models" \
      && { jm_ok || { run curl -fsSL "$JM_URL" -o "$JM.part" && { [ "$DRY" = 1 ] || [ "$(shasum -a 256 "$JM.part" | awk '{print $1}')" = "$JM_SHA" ]; } && run mv "$JM.part" "$JM"; }; } \
      && installed "music judge" \
      || { rm -f "$JM.part"; warn "music judge not installed (music still renders without it); retry with: 10x repair --judge"; }
  fi
fi
if [ "$UPSCALE" = 1 ]; then
  step "AI upscaling for low-res clips (Real-ESRGAN compact, BSD-3-Clause, 4.9 MB model; PyTorch in its own venv)"
  UV="$TENX_HOME/upscale-venv"; UM="$TENX_HOME/models/realesr-general-x4v3.pth"
  UM_URL="https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesr-general-x4v3.pth"
  UM_SHA="8dc7edb9ac80ccdc30c3a5dca6616509367f05fbc184ad95b731f05bece96292"
  um_ok() { [ -s "$UM" ] && [ "$(shasum -a 256 "$UM" | awk '{print $1}')" = "$UM_SHA" ]; }   # a truncated or stale model is downloaded again
  if [ "$OS" = Darwin ] && [ "$ARCH" != arm64 ]; then warn "AI upscaling needs an Apple Silicon Mac (PyTorch has no Intel Mac build for this version); skipped"
  elif [ ! -f "$KIT/requirements-upscale.txt" ] || [ ! -f "$KIT/mcp/kdenlive-pro/upscale.py" ]; then warn "this kit does not include AI upscaling yet; skipped (install from a checkout, or wait for the next kit release)"
  elif [ -x "$UV/bin/python" ] && "$UV/bin/python" -c "import torch" >/dev/null 2>&1 && um_ok; then ok "AI upscaling already installed"
  else
    { [ -x "$UV/bin/python" ] || run "$PY" -m venv "$UV"; } \
      && run "$UV/bin/python" -m pip install -q --upgrade pip \
      && run "$UV/bin/python" -m pip install -q -r "$KIT/requirements-upscale.txt" \
      && run mkdir -p "$TENX_HOME/models" \
      && { um_ok || { run curl -fsSL "$UM_URL" -o "$UM.part" && { [ "$DRY" = 1 ] || [ "$(shasum -a 256 "$UM.part" | awk '{print $1}')" = "$UM_SHA" ]; } && run mv "$UM.part" "$UM"; }; } \
      && installed "AI upscaling" \
      || { rm -f "$UM.part"; warn "AI upscaling not installed (the rest works without it); retry with: 10x repair --upscale"; }
  fi
fi
if [ "$STEMS" = 1 ]; then
  step "Stem separation: vocals / instrumental / drums (Demucs, MIT; PyTorch is a large download, in its own venv)"
  SV="$TENX_HOME/stems-venv"
  if [ "$OS" = Darwin ] && [ "$ARCH" != arm64 ]; then warn "stem separation needs an Apple Silicon Mac (PyTorch has no Intel Mac build for this version); skipped"
  elif [ ! -f "$KIT/requirements-stems.txt" ] || [ ! -f "$KIT/mcp/kdenlive-pro/stems.py" ]; then warn "this kit does not include stem separation yet; skipped (install from a checkout, or wait for the next kit release)"
  elif [ -x "$SV/bin/python" ] && "$SV/bin/python" -c "import demucs, torch" >/dev/null 2>&1; then ok "stem separation already installed"
  else
    { [ -x "$SV/bin/python" ] || run "$PY" -m venv "$SV"; } \
      && run "$SV/bin/python" -m pip install -q --upgrade pip \
      && run "$SV/bin/python" -m pip install -q -r "$KIT/requirements-stems.txt" \
      && run "$SV/bin/python" -c "from demucs.pretrained import get_model; get_model('htdemucs')" && installed "stem separation" "htdemucs model cached" \
      || warn "stem separation not installed (the rest works without it); retry with: 10x repair --stems"
  fi
fi

# ------------------------------------------------------------------ 9. the 10x command
step "Installing the 10x command"
if cmp -s "$KIT/bin/10x" "$TENX_HOME/bin/10x" && [ -x "$TENX_HOME/bin/10x" ] \
   && [ -L "$HOME/.local/bin/10x" ] && [ "$(readlink "$HOME/.local/bin/10x" 2>/dev/null)" = "$TENX_HOME/bin/10x" ] \
   && [ -x "$HOME/.local/bin/10x" ]; then ok "10x command already installed"
else
  run mkdir -p "$TENX_HOME/bin" "$HOME/.local/bin"
  run cp "$KIT/bin/10x" "$TENX_HOME/bin/10x"; run chmod +x "$TENX_HOME/bin/10x"
  run ln -sf "$TENX_HOME/bin/10x" "$HOME/.local/bin/10x"
fi
case ":$PATH:" in *":$HOME/.local/bin:"*) ok "10x on your PATH";; *) warn "add this to your shell profile:  export PATH=\"\$HOME/.local/bin:\$PATH\"";; esac

# ------------------------------------------------------------------ 10. verify
step "Verifying"
if [ "$DRY" != 1 ]; then TENX_HOME="$TENX_HOME" "$TENX_HOME/bin/10x" doctor || true; fi
cat <<EOF

${B}${G}Done.${N} Restart your Claude Code session, then try:
  ${B}"Make a 20s vertical reel from the clips in ~/Downloads/trip, beat-synced to a lofi track"${N}
Add optional keys later:  ${B}10x key KLIPY_API_KEY=...${N}      Health check any time:  ${B}10x doctor${N}
EOF
