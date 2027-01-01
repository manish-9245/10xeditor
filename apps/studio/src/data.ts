import type { Pack, ProviderInfo, StudioMode, Track } from './types'

export const DURATION = 30

export const MODES: { id: StudioMode; label: string; icon: string; hint: string }[] = [
  { id: 'video', label: 'Video', icon: '▶', hint: 'Cut, caption & ship' },
  { id: 'photo', label: 'Photo', icon: '◧', hint: 'Edit & retouch' },
  { id: 'colour', label: 'Colour', icon: '◐', hint: 'Grade like film' },
  { id: 'music', label: 'Music', icon: '♫', hint: 'Create & remix' },
]

/** Demo provider placeholders — replaced by daemon /providers when it is
 *  reachable. The mock: ids are never sent to the daemon as a brain. */
export const MOCK_PROVIDERS: ProviderInfo[] = [
  { id: 'mock:coding-tool', kind: 'coding-tool', label: 'Coding tool', detail: 'Claude Code / Codex / Cursor / OpenCode CLI on this machine', status: 'detected', statusLabel: 'Detected · demo data' },
  { id: 'mock:api-key', kind: 'api-key', label: 'API key', detail: 'OpenAI / Anthropic / Gemini — optional, bring your own', status: 'not-configured', statusLabel: 'Not set · optional' },
  { id: 'mock:local-model', kind: 'local-model', label: 'Local model', detail: 'Ollama / LM Studio — fully offline, private', status: 'ready', statusLabel: 'Ready · demo data' },
]

/** Synthetic demo timeline: shown (labelled) only until real media is
 *  imported, at which point the imported clip replaces it wholesale. */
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
  photo: ['Warm this up like golden hour', 'Brighten shadows, keep skin tones', 'Make a carousel cover'],
  colour: ['Teal shadows, warm skin', 'Match this still to my reference', 'Add 35mm grain + halation'],
  music: ['Lo-fi loop in A minor, 92 BPM', 'Remix this into a trailer pulse', 'Chop the vocal on the beat'],
}

import type { TranscriptWord } from './types'
/** Demo transcript: fillers + silences are first-class so they can be cut. */
const w = (id: string, text: string, start: number, end: number, kind: TranscriptWord['kind'] = 'word'): TranscriptWord =>
  ({ id, text, start, end, kind })
export const TRANSCRIPT: TranscriptWord[] = [
  w('w1', 'This', 0.2, 0.6), w('w2', 'edits', 0.6, 1.1), w('w3', 'itself', 1.1, 1.7), w('w4', 'um,', 1.7, 2.1, 'filler'),
  w('w5', 'watch', 2.1, 2.7), w('s1', '[silence 1.3s]', 2.7, 4.0, 'silence'),
  w('w6', 'Shot', 4.0, 4.4), w('w7', 'on', 4.4, 4.7), w('w8', 'my', 4.7, 5.0), w('w9', 'desk,', 5.0, 5.6),
  w('w10', 'uh,', 5.6, 6.0, 'filler'), w('w11', 'cut', 6.0, 6.4), w('w12', 'by', 6.4, 6.7), w('w13', 'an', 6.7, 7.0),
  w('w14', 'agent.', 7.0, 7.8), w('s2', '[silence 0.9s]', 7.8, 8.7, 'silence'),
  w('w15', 'No', 8.7, 9.1), w('w16', 'API', 9.1, 9.7), w('w17', 'key', 9.7, 10.2), w('w18', 'required.', 10.2, 11.1),
  w('w19', 'like,', 11.1, 11.5, 'filler'), w('w20', 'ever.', 11.5, 12.2), w('s3', '[silence 1.6s]', 12.2, 13.8, 'silence'),
  w('w21', 'Your', 13.8, 14.2), w('w22', 'coding', 14.2, 14.9), w('w23', 'tool', 14.9, 15.4), w('w24', 'is', 15.4, 15.7),
  w('w25', 'the', 15.7, 16.0), w('w26', 'brain,', 16.0, 16.7), w('w27', 'you', 16.7, 17.0, 'filler'), w('w28', 'know?', 17.0, 17.6, 'filler'),
  w('w29', 'Or', 18.2, 18.5), w('w30', 'run', 18.5, 18.9), w('w31', 'a', 18.9, 19.1), w('w32', 'local', 19.1, 19.7),
  w('w33', 'model,', 19.7, 20.4), w('w34', 'fully', 20.4, 21.0), w('w35', 'offline.', 21.0, 22.0),
  w('s4', '[silence 1.1s]', 22.0, 23.1, 'silence'),
  w('w36', '10xeditor.', 23.1, 24.2), w('w37', 'Open', 24.2, 24.8), w('w38', 'source.', 24.8, 25.6),
  w('w39', 'Yours.', 25.6, 26.4),
]
export const LUTS = [
  { id: 'none', name: 'None · Rec.709', blurb: 'Clean technical base' },
  { id: 'teal-ember', name: 'Teal & Ember', blurb: 'Split-tone blockbuster' },
  { id: 'kodak-sunday', name: 'Kodak Sunday', blurb: 'Warm film, lifted blacks' },
  { id: 'noir', name: 'Noir Mono', blurb: 'Silver-gelatin B&W' },
  { id: 'pastel-pop', name: 'Pastel Pop', blurb: 'Soft social colour' },
  { id: 'golden', name: 'Golden Hour', blurb: 'Sunset glow + halation feel' },
]
