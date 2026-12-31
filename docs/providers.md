# Providers — choose your AI brain

No API key is required. Ever. Pick the brain that fits; switch any time,
mid-project included.

## 1. Your existing coding tool (MCP)
Claude Code, Codex, Cursor, or any MCP client drives 10xeditor through the
local MCP server: ~12–20 semantic tools (`inspect_project`, `search_media`,
`get_transcript`, `propose_plan`, `apply_ops`, `cleanup_speech`,
`style_captions`, `reframe`, `grade`, `add_music`, `apply_recipe`,
`render_preview`, `critique_frames`, `export`, `checkpoint`/`undo`).
Diffs appear in the studio for approval; destructive batches dry-run first.
Install the bundled `SKILL.md` so your agent knows the taste rules
(`docs/prompts.md`). Example client configs ship with the MCP package.

## 2. Optional API key
Bring your own key for a frontier model (directing judgment, vision QC,
translation, optional generation adapters). Keys live in the OS
keychain/daemon secret store — never in project files, exports, logs or op
provenance. The studio shows an estimated cost before a run. No markup, no
credits, no account with us.

## 3. Local models (no key, no network)
Deterministic ops + whisper.cpp transcription/captions/cuts + rules-based
cleanup complete the hero workflow fully offline. Optional local adapters
(vision, stems, music generation) are licence-verified per model before
bundling; noncommercial weights are never bundled silently — if offered at
all, they're user-installed and labelled.

## Capability / degradation matrix

| Capability | Coding tool | API key | Local |
|---|---|---|---|
| Cleanup, captions, reframe, grade, music bed, export | ✅ | ✅ | ✅ |
| Highlight/story judgment | ✅ (your agent) | ✅ | ⚠️ rules-based, review diff |
| Vision QC (frame critique) | depends on agent | ✅ | ⚠️ deterministic QC only |
| Translation | ✅ | ✅ | ❌ (bring a brain) |
| Generative assets | via agent's tools | optional adapters | optional local adapters |

The UI always says which brain a feature needs and what changed when one is
unavailable — graceful degradation, never a silent quality drop. The same
recipe is eval-tested on ≥2 brains; scores ship in release notes.
