import { create } from 'zustand'
import type {
  AgentOp, AspectRatio, BatchItem, CaptionStyle, ChatMessage, Grade, MusicNote,
  ProviderInfo, RenderJob, StudioMode, Track, TranscriptWord,
} from './types'
import { DURATION, MOCK_PROVIDERS, TRACKS, TRANSCRIPT } from './data'

export type { Grade }
export const DEFAULT_GRADE: Grade = {
  exposure: 8, contrast: 14, saturation: 22, temperature: 10, tint: 0, vignette: 28,
  lift: { x: -0.18, y: 0.1 }, gamma: { x: 0.08, y: -0.05 }, gain: { x: 0.22, y: 0.12 },
  curves: [{ x: 0, y: 0.06 }, { x: 0.25, y: 0.2 }, { x: 0.5, y: 0.52 }, { x: 0.75, y: 0.8 }, { x: 1, y: 0.97 }],
  lut: 'teal-ember',
}
const LUT_FILTER: Record<string, string> = {
  none: '', 'teal-ember': 'hue-rotate(-8deg) saturate(1.12)',
  'kodak-sunday': 'sepia(.32) saturate(1.08) brightness(1.04)', noir: 'grayscale(1) contrast(1.18)',
  'pastel-pop': 'saturate(.82) brightness(1.09) contrast(.92)', golden: 'sepia(.45) saturate(1.25) brightness(1.06)',
}
/** CSS filter approximating the full grade (wheels/curves/LUT) for preview. */
export function gradeFilter(g: Grade, before = false): string {
  if (before) return 'none'
  const wheelHue = (g.lift.x + g.gamma.x + g.gain.x) * 14
  const wheelSat = 1 + (Math.abs(g.lift.y) + Math.abs(g.gamma.y) + Math.abs(g.gain.y)) * 0.18
  const curveLift = (g.curves[0].y + (1 - g.curves[g.curves.length - 1].y)) * 0.35
  const curveContrast = 0.82 + (g.curves[3].y - g.curves[1].y) * 0.45
  return [
    `brightness(${(1 + g.exposure / 220 + curveLift).toFixed(3)})`,
    `contrast(${((1 + g.contrast / 180) * curveContrast).toFixed(3)})`,
    `saturate(${((1 + g.saturation / 110) * wheelSat).toFixed(3)})`,
    `sepia(${(Math.max(0, g.temperature) / 160).toFixed(3)})`,
    `hue-rotate(${(-g.temperature / 6 + g.tint / 3 + wheelHue).toFixed(1)}deg)`,
    LUT_FILTER[g.lut] ?? '',
  ].filter(Boolean).join(' ')
}

export interface PhotoGrade { exposure: number; contrast: number; saturation: number }
const cloneTracks = (): Record<StudioMode, Track[]> =>
  JSON.parse(JSON.stringify(TRACKS)) as Record<StudioMode, Track[]>
export const lofiNotes = (root = 57): MusicNote[] => {
  // Am7 – Fmaj7 – Cmaj7 – G6 arpeggio, transposed from A (MIDI 57)
  const chords = [[0, 3, 7, 10], [-4, 0, 4, 7], [-9, -5, 0, 4], [-2, 2, 5, 9]]
  const notes: MusicNote[] = []
  chords.forEach((chord, bar) => chord.forEach((iv, i) => {
    notes.push({ id: `n-${bar}-${i}`, pitch: root + 12 + iv, step: bar * 4 + i })
    if (i === 0) notes.push({ id: `bass-${bar}`, pitch: root - 12 + chord[0], step: bar * 4 })
  }))
  return notes
}

/** First bottom-panel tab per mode (Grade is a tab inside Photo/Video). */
export const DEFAULT_PANEL_TAB: Record<StudioMode, string> = {
  video: 'transcript', photo: 'photo', music: 'studio',
}

interface StudioState {
  mode: StudioMode; provider: string; providers: ProviderInfo[]
  /** Active bottom panel tab (transcript/grade/reference/render/photo/studio/lyrics/packs). */
  panelTab: string
  daemonOnline: boolean; daemonLabel: string
  playing: boolean; playhead: number; zoom: number; selectedClip: string | null
  captionsOn: boolean; safeAreas: boolean; paletteOpen: boolean
  grade: Grade; showBefore: boolean; appliedPacks: string[]
  messages: ChatMessage[]; toast: string | null
  tracks: Record<StudioMode, Track[]>
  aspect: AspectRatio; captionStyle: CaptionStyle; transcript: TranscriptWord[]
  photo: PhotoGrade; photoPreset: string; photoSplit: number; batch: BatchItem[]; selectedPhoto: string
  notes: MusicNote[]; bpm: number; musicKey: string; genre: string; musicStep: number; musicPlaying: boolean
  renderJobs: RenderJob[]; qc: Record<string, boolean>
  set: (p: Partial<StudioState>) => void
  setMode: (m: StudioMode) => void; togglePlay: () => void
  seek: (t: number) => void; tick: (dt: number) => void
  setGrade: (p: Partial<Grade>) => void
  applyPack: (id: string, name: string) => void
  pushMessage: (m: Omit<ChatMessage, 'id'>) => number
  resolveMessage: (id: number, state: 'approved' | 'rejected') => void
  showToast: (t: string) => void
  applyOps: (ops: AgentOp[]) => void
  removeTranscript: (kind: 'filler' | 'silence' | 'all') => number
  toggleNote: (pitch: number, step: number) => void
  generateMusic: () => void
  upsertJob: (job: RenderJob) => void
}

let nextId = 100
let toastTimer: ReturnType<typeof setTimeout> | undefined
const uid = (p: string) => `${p}-${nextId++}`

/** Ripple-trim the video track: shorten clips and pull later clips earlier. */
function rippleTrim(tracks: Record<StudioMode, Track[]>, seconds: number) {
  const next = JSON.parse(JSON.stringify(tracks)) as Record<StudioMode, Track[]>
  const v = next.video.find((t) => t.id === 'v1')
  if (v && seconds > 0) {
    let cursor = 0
    v.clips = v.clips.map((clip) => {
      const duration = Math.max(1.2, clip.duration - seconds / v.clips.length)
      const out = { ...clip, start: cursor, duration }
      cursor += duration
      return out
    })
  }
  return next
}

export const useStudio = create<StudioState>((set, get) => ({
  mode: 'video', provider: 'coding-tool', providers: MOCK_PROVIDERS, panelTab: 'transcript',
  daemonOnline: false, daemonLabel: 'Probing daemon…',
  playing: false, playhead: 4.2, zoom: 1, selectedClip: 'v1a',
  captionsOn: true, safeAreas: true, paletteOpen: false,
  grade: DEFAULT_GRADE, showBefore: false, appliedPacks: [],
  messages: [{ id: 1, role: 'agent', text: 'Hey — I can cut, grade, caption and score this project. I run through your coding tool by default, so no API key is needed. Try a prompt below, or press ⌘K.' }],
  toast: null,
  tracks: cloneTracks(), aspect: '16:9', captionStyle: 'kinetic',
  transcript: TRANSCRIPT.map((w) => ({ ...w })),
  photo: { exposure: 12, contrast: 10, saturation: 18 }, photoPreset: 'golden', photoSplit: 50,
  batch: [
    { id: 'b1', name: 'IMG_2041.RAW', hue: 32, selected: true, status: 'edited' },
    { id: 'b2', name: 'IMG_2042.RAW', hue: 200, selected: true, status: 'ready' },
    { id: 'b3', name: 'IMG_2057.RAW', hue: 280, selected: false, status: 'ready' },
    { id: 'b4', name: 'IMG_2063.RAW', hue: 140, selected: true, status: 'ready' },
  ],
  selectedPhoto: 'b1',
  notes: lofiNotes(), bpm: 92, musicKey: 'A minor', genre: 'Lo-fi', musicStep: -1, musicPlaying: false,
  renderJobs: [],
  qc: { captions: true, safe: true, loudness: false, colour: false, spelling: false, thumbnail: false },
  set: (p) => set(p),
  setMode: (mode) => set({ mode, selectedClip: null, panelTab: DEFAULT_PANEL_TAB[mode] }),
  togglePlay: () => set((s) => ({ playing: !s.playing })),
  seek: (t) => set({ playhead: Math.min(DURATION, Math.max(0, t)) }),
  tick: (dt) => {
    const { playing, playhead } = get()
    if (!playing) return
    const next = playhead + dt
    set(next >= DURATION ? { playhead: 0, playing: false } : { playhead: next })
  },
  setGrade: (p) => set((s) => ({ grade: { ...s.grade, ...p } })),
  applyPack: (id, name) => {
    if (get().appliedPacks.includes(id)) { get().showToast(`${name} is already applied`); return }
    set((s) => ({ appliedPacks: [...s.appliedPacks, id] }))
    get().showToast(`Applied pack · ${name} (demo)`)
  },
  pushMessage: (m) => { const id = nextId++; set((s) => ({ messages: [...s.messages, { ...m, id }] })); return id },
  resolveMessage: (id, state) =>
    set((s) => ({ messages: s.messages.map((m) => (m.id === id ? { ...m, state } : m)) })),
  showToast: (toast) => {
    clearTimeout(toastTimer); set({ toast })
    toastTimer = setTimeout(() => set({ toast: null }), 3400)
  },
  applyOps: (ops) => {
    const s = get()
    let tracks = s.tracks
    const patch: Partial<StudioState> = {}
    for (const op of ops) {
      if (op.kind === 'trim-silence') {
        tracks = rippleTrim(tracks, op.seconds ?? 2.4)
        patch.transcript = s.transcript.map((w) => (w.kind !== 'word' ? { ...w, removed: true } : w))
      } else if (op.kind === 'add-clip' && op.trackId) {
        const next = JSON.parse(JSON.stringify(tracks)) as Record<StudioMode, Track[]>
        for (const mode of Object.keys(next) as StudioMode[]) {
          const track = next[mode].find((t) => t.id === op.trackId)
          if (track) {
            const start = Math.min(24, Math.max(0, s.playhead))
            track.clips.push({
              id: uid('clip'), label: op.clipLabel ?? op.label, start, duration: 4,
              hue: op.hue ?? 265, kind: op.trackId === 'cc' ? 'caption' : op.trackId === 'a1' ? 'audio' : 'title',
            })
            track.clips.sort((a, b) => a.start - b.start)
          }
        }
        tracks = next
      } else if (op.kind === 'grade' || op.kind === 'lut') {
        patch.grade = { ...(patch.grade ?? s.grade), ...op.grade }
      } else if (op.kind === 'aspect' && op.aspect) patch.aspect = op.aspect
      else if (op.kind === 'captions') { patch.captionsOn = true; if (op.captionStyle) patch.captionStyle = op.captionStyle }
      else if (op.kind === 'music') { patch.notes = lofiNotes(); patch.bpm = 92; patch.genre = 'Lo-fi' }
    }
    set({ ...patch, tracks })
  },
  removeTranscript: (kind) => {
    const s = get()
    const targets = s.transcript.filter((w) => !w.removed && (kind === 'all' ? w.kind !== 'word' : w.kind === kind))
    if (!targets.length) return 0
    const seconds = targets.reduce((a, w) => a + (w.end - w.start), 0)
    set({
      transcript: s.transcript.map((w) => (targets.some((t) => t.id === w.id) ? { ...w, removed: true } : w)),
      tracks: rippleTrim(s.tracks, seconds),
    })
    return targets.length
  },
  toggleNote: (pitch, step) => set((s) => ({
    notes: s.notes.some((n) => n.pitch === pitch && n.step === step)
      ? s.notes.filter((n) => !(n.pitch === pitch && n.step === step))
      : [...s.notes, { id: uid('note'), pitch, step }],
  })),
  generateMusic: () => {
    const roots: Record<string, number> = { 'A minor': 57, 'C major': 60, 'F major': 53, 'G major': 55, 'D minor': 50 }
    const s = get()
    set({ notes: lofiNotes(roots[s.musicKey] ?? 57), bpm: s.genre === 'Trailer' ? 76 : s.genre === 'House' ? 124 : 92 })
  },
  upsertJob: (job) => set((s) => ({
    renderJobs: s.renderJobs.some((j) => j.id === job.id)
      ? s.renderJobs.map((j) => (j.id === job.id ? job : j)) : [job, ...s.renderJobs],
  })),
}))

export const fmtTime = (t: number) => {
  const m = Math.floor(t / 60)
  const s = t - m * 60
  return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`
}
