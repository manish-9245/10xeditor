import type { Pack, ProviderInfo, StudioMode, Track } from './types'

export const DURATION = 30

export const MODES: { id: StudioMode; label: string; icon: string; hint: string }[] = [
  { id: 'video', label: 'Video', icon: '▶', hint: 'Cut, caption & ship' },
  { id: 'photo', label: 'Photo', icon: '◧', hint: 'Edit & retouch' },
  { id: 'colour', label: 'Colour', icon: '◐', hint: 'Grade like film' },
  { id: 'music', label: 'Music', icon: '♫', hint: 'Create & remix' },
]

/** Mock detection results — replaced by daemon /providers when it is reachable. */
export const MOCK_PROVIDERS: ProviderInfo[] = [
  { kind: 'coding-tool', label: 'Coding tool', detail: 'Claude Code / Codex / Cursor CLI on this machine', status: 'detected', statusLabel: 'Detected · demo data' },
  { kind: 'api-key', label: 'API key', detail: 'OpenAI / Anthropic / Gemini — optional, bring your own', status: 'not-configured', statusLabel: 'Not set · optional' },
  { kind: 'local-model', label: 'Local model', detail: 'Ollama / LM Studio — fully offline, private', status: 'ready', statusLabel: 'Ready · demo data' },
]

const c = (id: string, label: string, start: number, duration: number, hue: number, kind: Track['clips'][number]['kind']) =>
  ({ id, label, start, duration, hue, kind })

export const TRACKS: Record<StudioMode, Track[]> = {
  video: [
    { id: 'v2', label: 'Titles', icon: 'T', clips: [c('t1', 'HOOK — “I rebuilt it in a weekend”', 0.4, 3.2, 265, 'title'), c('t2', 'Lower third', 9, 4, 265, 'title')] },
    { id: 'v1', label: 'Video', icon: '▶', clips: [c('v1a', 'A-roll · talking head', 0, 8, 222, 'video'), c('v1b', 'B-roll · desk setup', 8, 7, 190, 'video'), c('v1c', 'Screen demo', 15, 9, 160, 'video'), c('v1d', 'Outro', 24, 6, 280, 'video')] },
    { id: 'cc', label: 'Captions', icon: 'CC', clips: [c('cc1', '“this edits itself…”', 0.4, 3.4, 45, 'caption'), c('cc2', '“no API key needed”', 8.2, 4, 45, 'caption'), c('cc3', '“watch the timeline”', 15.4, 4.4, 45, 'caption')] },
    { id: 'a1', label: 'Music', icon: '♫', clips: [c('a1a', 'Lo-fi loop · 92 BPM', 0, 30, 330, 'audio')] },
  ],
  photo: [
    { id: 'adj', label: 'Adjust', icon: '◐', clips: [c('p1', 'Exposure +0.4', 0, 10, 45, 'grade'), c('p2', 'Skin retouch', 10, 10, 330, 'grade'), c('p3', 'Sky replace', 20, 10, 200, 'grade')] },
    { id: 'img', label: 'Photo', icon: '◧', clips: [c('ph1', 'IMG_2041 · RAW', 0, 30, 210, 'photo')] },
    { id: 'ov', label: 'Overlay', icon: 'T', clips: [c('po1', 'Caption card', 2, 8, 265, 'title')] },
  ],
  colour: [
    { id: 'node', label: 'Nodes', icon: '⬢', clips: [c('g1', '01 · Balance', 0, 7.5, 160, 'grade'), c('g2', '02 · Teal shadows', 7.5, 7.5, 190, 'grade'), c('g3', '03 · Halation', 15, 7.5, 20, 'grade'), c('g4', '04 · Grain 35mm', 22.5, 7.5, 280, 'grade')] },
    { id: 'ref', label: 'Reference', icon: '◧', clips: [c('gr1', 'Still · golden hour', 0, 30, 35, 'photo')] },
    { id: 'scope', label: 'Scopes', icon: '∿', clips: [c('gs1', 'Waveform + vectorscope', 0, 30, 120, 'caption')] },
  ],
  music: [
    { id: 'lead', label: 'Lead', icon: '♫', clips: [c('m1', 'Synth arp · Am', 0, 12, 265, 'midi'), c('m2', 'Hook melody', 12, 12, 300, 'midi')] },
    { id: 'drums', label: 'Drums', icon: '◉', clips: [c('m3', 'Kick + hats 92 BPM', 0, 24, 20, 'audio'), c('m4', 'Fill', 24, 6, 20, 'audio')] },
    { id: 'bass', label: 'Bass', icon: '≋', clips: [c('m5', 'Sub bass · sidechain', 4, 20, 160, 'midi')] },
    { id: 'vox', label: 'Vocals', icon: '🎙', clips: [c('m6', 'Vocal chop', 8, 8, 330, 'audio')] },
  ],
}

export const PACKS: Pack[] = [
  { id: 'viral-short', name: 'Viral Short', category: 'Recipe', mode: 'video', blurb: 'Hook, jump-cuts, captions, punch-ins — one prompt.', gradient: 'linear-gradient(135deg,#7c3aed,#ec4899)', downloads: '48k' },
  { id: 'podcast-cut', name: 'Podcast → Clips', category: 'Recipe', mode: 'video', blurb: 'Finds the best 30 seconds and reframes 9:16.', gradient: 'linear-gradient(135deg,#0ea5e9,#22c55e)', downloads: '31k' },
  { id: 'teal-orange', name: 'Teal & Ember', category: 'Grade', mode: 'colour', blurb: 'Blockbuster split-tone with soft halation.', gradient: 'linear-gradient(135deg,#0f766e,#f97316)', downloads: '92k' },
  { id: 'kodak', name: 'Kodak Sunday', category: 'Grade', mode: 'photo', blurb: 'Warm film stills, lifted blacks, gentle grain.', gradient: 'linear-gradient(135deg,#f59e0b,#ef4444)', downloads: '67k' },
  { id: 'kinetic', name: 'Kinetic Titles', category: 'Titles', mode: 'video', blurb: 'Word-by-word captions that bounce on the beat.', gradient: 'linear-gradient(135deg,#8b5cf6,#06b6d4)', downloads: '54k' },
  { id: 'lofi', name: 'Lo-fi Bedroom', category: 'Music', mode: 'music', blurb: 'Dusty chords, vinyl crackle, lazy drums.', gradient: 'linear-gradient(135deg,#db2777,#7c3aed)', downloads: '39k' },
  { id: 'trailer', name: 'Trailer Pulse', category: 'Music', mode: 'music', blurb: 'Risers, hits and a heartbeat sub for edits.', gradient: 'linear-gradient(135deg,#111827,#dc2626)', downloads: '22k' },
  { id: 'portrait', name: 'Portrait Glow', category: 'Grade', mode: 'photo', blurb: 'Skin-true retouch that keeps texture real.', gradient: 'linear-gradient(135deg,#f9a8d4,#a78bfa)', downloads: '44k' },
]

export const CAPTIONS: [number, number, string][] = [
  [0, 3.8, 'This edits itself — watch.'],
  [3.8, 8, 'Shot on my desk, cut by an agent.'],
  [8, 13, 'No API key required. Ever.'],
  [13, 19, 'Your coding tool is the brain.'],
  [19, 25, 'Or run a local model, fully offline.'],
  [25, 30, '10xeditor. Open source. Yours.'],
]

export const SUGGESTIONS: Record<StudioMode, string[]> = {
  video: ['Make a 30s viral cut with captions', 'Remove silences & add punch-ins', 'Reframe to 9:16 for Shorts'],
  photo: ['Warm this up like golden hour', 'Remove the background clutter', 'Make a carousel cover'],
  colour: ['Teal shadows, warm skin', 'Match this still to my reference', 'Add 35mm grain + halation'],
  music: ['Lo-fi loop in A minor, 92 BPM', 'Remix this into a trailer pulse', 'Chop the vocal on the beat'],
}
