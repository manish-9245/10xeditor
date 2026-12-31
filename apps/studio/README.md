# @10xeditor/studio

The local web UI for **10xeditor** — an open-source, local-first AI media
studio for **video, photo, colour and music**: an agent-first editor that is
yours — it runs on your machine, your media never leaves it, and **no API
key is required**.

## AI brain — your choice

Pick in the top bar:

1. **Coding tool** (default) — a coding-agent CLI you already have installed.
2. **API key** — optional, bring your own key for a hosted model provider.
3. **Local model** — a model server running on this machine, fully offline
   and private.

> **Not connected yet:** picking a brain currently only records the selection
> (and shows daemon detection status when available). The agent panel runs a
> hard-coded demo planner; no provider is called until the daemon's
> plan/approve endpoints are wired into the studio.

Detection status comes from the optional local daemon at
`http://127.0.0.1:4317` (`GET /health`, `GET /providers`). If the daemon is
not running the UI still works end-to-end in **demo mode** with clearly
labelled mock provider statuses — nothing blocks, nothing phones home.

## What's in the foundation UI

- Dark, fancy studio shell with aurora backdrop and glass panels
- Studio switcher: **Video / Photo / Colour / Music** (workspace, timeline,
  suggestions and relevant packs all change)
- Canvas program monitor: animated synthetic scene (zero assets, zero
  network), live grade filters, captions overlay, 9:16/16:9 safe areas,
  play/pause + scrub transport (Space toggles play)
- Timeline: labelled tracks, gradient clips (waveforms on audio/MIDI),
  click-to-select, **draggable playhead** (drag ruler/lanes), zoom
- Agent chat with the core loop: **prompt → plan → diff → approve/reject**
  (mock planner until the daemon streams real plans)
- Packs gallery: recipe / grade / title / music packs — **demo only for now**:
  applying a pack records an applied state and shows a toast; it does not yet
  change the project's recipe, grade, titles or music
- Inspector: selected-clip metadata + exposure/contrast/saturation/
  temperature/vignette sliders wired live to the preview, scopes strip
- Command palette: **Cmd/Ctrl+K** (studios, transport, captions, packs, export)
- Toasts, status bar with daemon/demo state, reduced-motion + focus support,
  responsive single-column layout under 1080px

## Stack & decisions

- **React 19 + TypeScript + Vite 6**, **Zustand** for state (tiny, no boilerplate).
- **Hand-written CSS instead of Tailwind** (`src/styles.css`): one less
  build-time dependency chain, faster cold start/install, and full control of
  the look. Fancy first, framework second. Tailwind v4 can be layered in
  later without touching component structure if the project wants it.
- Runtime deps are only `react`, `react-dom`, `zustand`. No webfonts, no CDN,
  no analytics — the built app works fully offline.
- Preview is a `<canvas>` scene today; swap the draw loop in
  `src/components/Preview.tsx` for a `<video>`/WebGPU surface when real media
  rendering lands. Timeline is DOM (accessible, draggable); move to canvas
  only if clip counts demand it.

## Develop

```bash
cd apps/studio
npm install
npm run dev        # http://127.0.0.1:5173
npm run typecheck  # tsc --noEmit
npm run build      # typecheck + vite build → dist/
npm run preview    # serve the production build locally
```

## Layout

```
apps/studio/
  index.html  package.json  vite.config.ts  tsconfig.json
  src/
    main.tsx  App.tsx  styles.css
    types.ts  data.ts        # demo tracks, packs, captions, mock providers
    api.ts                   # daemon probe (127.0.0.1:4317) + demo fallback
    store.ts                 # Zustand store (mode, provider, playhead, grade…)
    components/
      TopBar.tsx             # logo, studio tabs, AI-brain picker, export
      Preview.tsx            # canvas monitor, captions, safe areas, transport
      Timeline.tsx           # tracks/clips, draggable playhead, zoom
      AgentChat.tsx          # plan → diff → approve mock flow
      SidePanels.tsx         # Inspector + Packs gallery
      CommandPalette.tsx     # Cmd/Ctrl+K
```
