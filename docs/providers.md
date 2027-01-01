# Providers — choose your AI brain

<!-- dex-doc-header -->
<p><img src="../assets/dex-animated-wave.svg" width="48" height="43" style="max-width:100%;height:auto" alt="Dex waving hello" /></p>

> **Purpose:** Choose your AI brain — coding tool, optional API key, or local — and what actually ships today.
>
> [← Docs index](README.md) · [Project README](../README.md)


No API key is required. Ever. But be precise about what ships today:
the **builtin rule-based brain is the only brain the Director invokes**.
Coding tools direct 10xeditor through MCP; API-key and local-model
providers are **detected and routed, not yet invoked** from the Director
(their status reports `invoked: false`). Provider invocation adapters
are the next layer — nothing below should be read as "all three brains
complete the hero workflow today".

Privacy: 10xeditor itself sends nothing anywhere. In builtin/local mode
your footage, transcripts and projects never leave your machine. If you
use an API-key or coding-tool brain, that provider receives whatever you
or your agent send it — prompts, transcript excerpts, frames for vision
QC — under that provider's terms.

## 1. Your existing coding tool (MCP) — shipped
Claude Code, Codex, Cursor, Gemini CLI, OpenCode, or any MCP client drives
10xeditor through the local MCP server. The bundled server exposes exactly these 12 tools today:
`list_projects`, `create_project`, `get_project`, `apply_ops`, `undo`,
`list_packs`, `list_providers`, `render`, `qc`, `analyse`, `preview`,
`get_job`. Of those, `render`/`qc`/`analyse` queue **stub jobs** (real
lifecycle, stub result — use the daemon's `/render`, `/qc`, `/probe`
engine routes for real media work) and `preview` returns a structured
not-implemented error. There are no `inspect_project`, `propose_plan`,
`cleanup_speech` etc. tools; semantic editing happens by submitting ops
via `apply_ops`.

`apply_ops` does **not** dry-run and there is no approval gate in the MCP
path: a batch is validated atomically (an invalid batch changes nothing),
then applied immediately, and the resulting diff is returned. Review the
diff and use `undo` to revert the most recent op. (The Director's
plan → diff → approve flow is a separate, daemon-side path.)

### OpenCode

[OpenCode](https://opencode.ai) works both ways: as an MCP client driving
10xeditor, and as a Director brain the daemon invokes directly
(`opencode run`, sandboxed cwd, scrubbed env, timeout + output cap — same
treatment as every coding tool). Install it, run `opencode auth login`,
and check `opencode models` for the `provider/model` ids you can use.

MCP config — in a project `opencode.json` or
`~/.config/opencode/opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "10xeditor": {
      "type": "local",
      "command": ["node", "/path/to/10xeditor/packages/mcp-server/src/server.ts"],
      "enabled": true
    }
  }
}
```

Director invocation defaults to OpenCode's read-only-ish `plan` agent and
whatever model your OpenCode config selects. Override per daemon
environment: `TENX_OPENCODE_MODEL=provider/model` and
`TENX_OPENCODE_AGENT=plan|build|<custom agent>` (an explicit model in the
request wins over the env var). Model/agent values are validated —
flag-like or malformed values are rejected, never passed through. Because
OpenCode is model-agnostic, vision depends on the model you configure, so
10xeditor advertises OpenCode as **director-only**; pick a vision-capable
model in OpenCode if you want frame critique from it directly.

## 2. Optional API key — detection shipped, invocation planned
Bring your own key for a frontier model (directing judgment, vision QC,
translation, optional generation adapters). Today 10xeditor only detects
key presence (env vars; values are never read into provider objects,
returned or logged) and ranks providers with privacy/cost/latency badges.
Keys in the OS keychain, actual provider calls, and a studio cost
estimate before a run are **planned** — the studio currently shows only
coarse cost badges (free / subscription / metered), not an estimated
price. No markup and no 10xeditor credit system, ever.

## 3. Local / builtin (no key, no network) — partially shipped
The builtin rule-based Director (talking-head cleanup, captions from an
existing transcript, punch-ins, grade, music, loudness target), the
deterministic craft QC, and the ffmpeg engine run fully offline.
Transcription needs the optional whisper.cpp binary + model (detected,
graceful when absent); local-model brains (Ollama etc.) are detected and
routed but not invoked yet. So the offline hero workflow works end to
end on the demo path (`scripts/demo-hero.mjs`), but the polished M1
hero MVP is still planned. Optional local adapters (vision, stems, music
generation) are licence-verified per model before bundling;
noncommercial weights are never bundled silently — if offered at all,
they're user-installed and labelled.

## Capability / degradation matrix (today)

| Capability | Coding tool (MCP) | API key | Builtin/local |
|---|---|---|---|
| Project list/create/read, op editing, undo | ✅ | — (not invoked) | ✅ via daemon/studio |
| Cleanup/captions/grade/music plan + diff | via ops you submit | planned | ✅ builtin Director |
| Transcription | bring your own | planned | ⚠️ whisper.cpp adapter if installed |
| Render / export QC | ⚠️ stub job (use daemon `/render`, `/qc`) | planned | ✅ ffmpeg engine via daemon |
| Highlight/story judgment | ✅ (your agent) | planned | ⚠️ rules-based, review diff |
| Vision QC (frame critique) | depends on agent | planned | ⚠️ deterministic QC only |
| Translation | ✅ (your agent) | planned | ❌ (bring a brain) |
| Generative assets | via agent's tools | planned adapters | planned local adapters |

Planned, not shipped: the studio explaining per-feature brain
requirements and what degraded when a brain is unavailable (today it
shows a generic provider picker with badges), cross-brain recipe evals,
and published eval scores in release notes. Those land with provider
invocation; until then, degradation is described here and in provider
status (`invoked: false`), never silently.

---

<!-- dex-doc-footer -->
<p><img src="../assets/dex-animated-celebrate.svg" width="48" height="48" style="max-width:100%;height:auto" alt="Dex celebrating" /></p>

10xeditor is open source under [Apache-2.0](../LICENSE) — preserve copyright/licence notices and any `NOTICE` file contents on redistribution; third-party media and components keep their own terms ([licensing](licensing.md)). Contributions welcome: [CONTRIBUTING](../CONTRIBUTING.md) · [Docs index](README.md) · [Project README](../README.md). Your agent does the edit — you approve every diff.
