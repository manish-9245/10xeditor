import { create } from 'zustand'
import type {
  AgentOp, AspectRatio, BatchItem, CaptionStyle, ChatMessage, Grade, MusicNote,
  ProviderInfo, RenderJob, StudioMode, Track, TranscriptWord,
} from './types'
import { CAPTIONS, DURATION, MOCK_PROVIDERS, TRACKS, TRANSCRIPT } from './data'
import { registerClipAsset, registerImportedAsset, type DaemonProject, type ImportedAsset } from './api'

export type { ImportedAsset }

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
export const MUSIC_ROOTS: Record<string, number> = {
  'A minor': 57, 'C major': 60, 'F major': 53, 'G major': 55, 'D minor': 50,
}
export const GENRE_BPM: Record<string, number> = { 'Lo-fi': 92, House: 124, Trailer: 76, Ambient: 72 }
export const lofiNotes = (root = 57): MusicNote[] => {
  // Am7 – Fmaj7 – Cmaj7 – G6 arpeggio, transposed from A (MIDI 57):
  // Am7=A C E G, Fmaj7=F A C E, Cmaj7=C E G B, G6=G B D E (intervals from A).
  const chords = [[0, 3, 7, 10], [-4, 0, 3, 7], [-9, -5, -2, 2], [-2, 2, 5, 7]]
  const notes: MusicNote[] = []
  chords.forEach((chord, bar) => chord.forEach((iv, i) => {
    notes.push({ id: `n-${bar}-${i}`, pitch: root + 12 + iv, step: bar * 4 + i })
    if (i === 0) notes.push({ id: `bass-${bar}`, pitch: root - 12 + chord[0], step: bar * 4 })
  }))
  return notes
}

interface StudioState {
  mode: StudioMode; /** Selected provider id (ProviderInfo.id), not its kind. */ provider: string; providers: ProviderInfo[]
  daemonOnline: boolean; daemonLabel: string
  playing: boolean; playhead: number; zoom: number; selectedClip: string | null
  captionsOn: boolean; safeAreas: boolean; paletteOpen: boolean
  grade: Grade; showBefore: boolean; appliedPacks: string[]
  messages: ChatMessage[]; toast: string | null
  tracks: Record<StudioMode, Track[]>
  /** Video timeline length (s); shrinks as ripple cuts remove media. */
  duration: number
  /** Caption cues [start,end,text], shifted with ripple cuts. */
  captions: [number, number, string][]
  aspect: AspectRatio; captionStyle: CaptionStyle; transcript: TranscriptWord[]
  photo: PhotoGrade; photoPreset: string; photoSplit: number; batch: BatchItem[]; selectedPhoto: string
  notes: MusicNote[]; bpm: number; musicKey: string; genre: string; musicStep: number; musicPlaying: boolean
  renderJobs: RenderJob[]; qc: Record<string, boolean>
  /** Real imported media (daemon asset store or local-only object URL).
   *  Empty = synthetic demo scene, labelled as such in Preview. */
  mediaAssets: ImportedAsset[]
  activeAssetId: string | null
  daemonProjectId: string | null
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
  importMediaAsset: (asset: ImportedAsset) => void
  setMediaDuration: (assetId: string, durationSec: number) => void
  setTranscriptFromWhisper: (
    cues: { startMs: number; endMs: number; text: string }[],
    words: { text: string; startMs: number; endMs: number }[],
  ) => void
  applyDaemonProject: (project: DaemonProject) => void
  toggleNote: (pitch: number, step: number) => void
  generateMusic: () => void
  upsertJob: (job: RenderJob) => void
}

let nextId = 100
let toastTimer: ReturnType<typeof setTimeout> | undefined
const uid = (p: string) => `${p}-${nextId++}`

export interface RippleResult {
  tracks: Record<StudioMode, Track[]>
  transcript: TranscriptWord[]
  captions: [number, number, string][]
  duration: number
  playhead: number
  removedSeconds: number
}

/**
 * Proper ripple edit: delete [start,end) intervals from the video timeline
 * and pull everything after each cut earlier by the cut length. Every video
 * track (titles, picture, captions, audio) is remapped through the same
 * intervals — clips spanning a cut shrink, clips inside a cut vanish — and
 * transcript words, caption cues, playhead and total duration shift with
 * them, so nothing desynchronises. Other studios' timelines are untouched.
 */
export function rippleRemove(
  state: Pick<StudioState, 'tracks' | 'transcript' | 'captions' | 'duration' | 'playhead'>,
  rawIntervals: [number, number][],
): RippleResult {
  const intervals = rawIntervals
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0])
    .reduce<[number, number][]>((acc, iv) => {
      const last = acc[acc.length - 1]
      if (last && iv[0] <= last[1]) last[1] = Math.max(last[1], iv[1])
      else acc.push([...iv])
      return acc
    }, [])
  const removedSeconds = intervals.reduce((a, [x, y]) => a + (y - x), 0)
  // Map a timeline instant to its post-cut position (instants inside a cut
  // land on the splice point).
  const mapTime = (time: number) => {
    let shift = 0
    for (const [a, b] of intervals) {
      if (time <= a) break
      shift += Math.min(time, b) - a
    }
    return Math.max(0, +(time - shift).toFixed(3))
  }
  const tracks = JSON.parse(JSON.stringify(state.tracks)) as Record<StudioMode, Track[]>
  if (removedSeconds > 0) {
    for (const track of tracks.video) {
      track.clips = track.clips.flatMap((clip) => {
        const start = mapTime(clip.start)
        const end = mapTime(clip.start + clip.duration)
        return end - start > 0.01 ? [{ ...clip, start, duration: +(end - start).toFixed(3) }] : []
      })
    }
  }
  const duration = Math.max(0, +(state.duration - removedSeconds).toFixed(3))
  return {
    tracks,
    transcript: state.transcript.map((w) => ({ ...w, start: mapTime(w.start), end: Math.max(mapTime(w.start), mapTime(w.end)) })),
    captions: state.captions.flatMap(([a, b, text]) => {
      const start = mapTime(a); const end = mapTime(b)
      return end - start > 0.01 ? [[start, end, text] as [number, number, string]] : []
    }),
    duration,
    playhead: Math.min(duration, mapTime(state.playhead)),
    removedSeconds,
  }
}

export const useStudio = create<StudioState>((set, get) => ({
  mode: 'video', provider: 'mock:coding-tool', providers: MOCK_PROVIDERS,
  daemonOnline: false, daemonLabel: 'Probing daemon…',
  playing: false, playhead: 4.2, zoom: 1, selectedClip: 'v1a',
  captionsOn: true, safeAreas: true, paletteOpen: false,
  grade: DEFAULT_GRADE, showBefore: false, appliedPacks: [],
  messages: [], // empty-state Dex greeting renders until the first prompt
  toast: null,
  tracks: cloneTracks(), duration: DURATION, captions: CAPTIONS.map((c) => [...c] as [number, number, string]),
  aspect: '16:9', captionStyle: 'kinetic',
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
  mediaAssets: [], activeAssetId: null, daemonProjectId: null,
  qc: { captions: true, safe: true, loudness: false, colour: false, spelling: false, thumbnail: false },
  set: (p) => set(p),
  setMode: (mode) => set({ mode, selectedClip: null }),
  // Pressing play at the end is an explicit replay from the start.
  togglePlay: () => set((s) => {
    const limit = s.mode === 'video' ? s.duration : DURATION
    return !s.playing && s.playhead >= limit ? { playhead: 0, playing: true } : { playing: !s.playing }
  }),
  seek: (t) => set((s) => ({ playhead: Math.min(s.mode === 'video' ? s.duration : DURATION, Math.max(0, t)) })),
  tick: (dt) => {
    const { playing, playhead, mode } = get()
    const duration = mode === 'video' ? get().duration : DURATION
    if (!playing) return
    const next = playhead + dt
    set(next >= duration ? { playhead: duration, playing: false } : { playhead: next })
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
    // Working copy threaded through ops so sequential ops compose.
    let work: Pick<StudioState, 'tracks' | 'transcript' | 'captions' | 'duration' | 'playhead'> = {
      tracks: s.tracks, transcript: s.transcript, captions: s.captions,
      duration: s.duration, playhead: s.playhead,
    }
    const patch: Partial<StudioState> = {}
    for (const op of ops) {
      if (op.kind === 'trim-silence') {
        // Derive the cut from the actual unremoved filler/silence targets —
        // never a planner-supplied fixed number — and ripple every track,
        // the transcript and the captions through the same intervals.
        const targets = work.transcript.filter((w) => !w.removed && w.kind !== 'word')
        if (targets.length) {
          const cut = rippleRemove(work, targets.map((w) => [w.start, w.end] as [number, number]))
          const ids = new Set(targets.map((w) => w.id))
          work = { ...cut, transcript: cut.transcript.map((w) => (ids.has(w.id) ? { ...w, removed: true } : w)) }
        }
      } else if (op.kind === 'add-clip' && op.trackId) {
        const next = JSON.parse(JSON.stringify(work.tracks)) as Record<StudioMode, Track[]>
        for (const mode of Object.keys(next) as StudioMode[]) {
          const track = next[mode].find((tr) => tr.id === op.trackId)
          if (track) {
            const limit = mode === 'video' ? work.duration : DURATION
            const start = Math.min(Math.max(0, limit - 4), Math.max(0, work.playhead))
            track.clips.push({
              id: uid('clip'), label: op.clipLabel ?? op.label, start, duration: 4,
              hue: op.hue ?? 265,
              kind: op.trackId === 'cc' ? 'caption' : op.trackId === 'a1' || op.trackId === 'vox' ? 'audio'
                : op.trackId === 'lead' ? 'midi' : op.trackId === 'ov' || op.trackId === 'v2' ? 'title' : 'grade',
            })
            track.clips.sort((a, b) => a.start - b.start)
          }
        }
        work = { ...work, tracks: next }
      } else if (op.kind === 'grade' || op.kind === 'lut') {
        patch.grade = { ...(patch.grade ?? s.grade), ...op.grade }
      } else if (op.kind === 'photo-grade') {
        // Photo preview/export read `photo`/`photoPreset`, not `grade`.
        if (op.photo) patch.photo = { ...(patch.photo ?? s.photo), ...op.photo }
        if (op.photoPreset) patch.photoPreset = op.photoPreset
      } else if (op.kind === 'aspect' && op.aspect) patch.aspect = op.aspect
      else if (op.kind === 'captions') { patch.captionsOn = true; if (op.captionStyle) patch.captionStyle = op.captionStyle }
      else if (op.kind === 'music') {
        // Preserve the requested genre/key/tempo; fall back to current state
        // (never silently reset a chosen key to A minor / 92 BPM lo-fi).
        const genre = op.genre ?? patch.genre ?? s.genre
        const musicKey = op.musicKey ?? patch.musicKey ?? s.musicKey
        patch.genre = genre
        patch.musicKey = musicKey
        patch.bpm = op.bpm ?? GENRE_BPM[genre] ?? s.bpm
        patch.notes = lofiNotes(MUSIC_ROOTS[musicKey] ?? 57)
      }
    }
    set({ ...patch, tracks: work.tracks, transcript: work.transcript, captions: work.captions,
      duration: work.duration, playhead: work.playhead })
  },
  removeTranscript: (kind) => {
    const s = get()
    const targets = s.transcript.filter((w) => !w.removed && (kind === 'all' ? w.kind !== 'word' : w.kind === kind))
    if (!targets.length) return 0
    const cut = rippleRemove(s, targets.map((w) => [w.start, w.end] as [number, number]))
    const ids = new Set(targets.map((w) => w.id))
    set({
      tracks: cut.tracks, captions: cut.captions, duration: cut.duration, playhead: cut.playhead,
      transcript: cut.transcript.map((w) => (ids.has(w.id) ? { ...w, removed: true } : w)),
    })
    return targets.length
  },
  importMediaAsset: (asset) => {
    registerImportedAsset(asset)
    const s = get()
    const durationSec = asset.durationMs ? Math.max(0.1, asset.durationMs / 1000) : s.duration
    const tracks = JSON.parse(JSON.stringify(s.tracks)) as Record<StudioMode, Track[]>
    const clipId = `clip-${asset.id}`
    registerClipAsset(clipId, asset.id, 0)
    const patch: Partial<StudioState> = {
      mediaAssets: [...s.mediaAssets.filter((a) => a.id !== asset.id), asset],
      activeAssetId: asset.id,
      playhead: 0, playing: false, selectedClip: clipId,
    }
    if (asset.kind === 'video') {
      // Real picture replaces the synthetic demo timeline wholesale:
      // demo titles/captions/music must not ride along on real footage.
      const setClips = (trackId: string, clips: Track['clips']) => {
        const track = tracks.video.find((tr) => tr.id === trackId)
        if (track) track.clips = clips
      }
      setClips('v1', [{ id: clipId, label: asset.name, start: 0, duration: durationSec, hue: 222, kind: 'video' }])
      setClips('v2', [])
      setClips('cc', [])
      setClips('a1', [])
      patch.tracks = tracks
      patch.duration = durationSec
      patch.captions = []
      patch.transcript = []
    } else if (asset.kind === 'audio') {
      const track = tracks.video.find((tr) => tr.id === 'a1')
      if (track) track.clips = [{ id: clipId, label: asset.name, start: 0, duration: durationSec, hue: 330, kind: 'audio' }]
      patch.tracks = tracks
      patch.duration = durationSec
    } else {
      const track = tracks.photo.find((tr) => tr.id === 'img')
      if (track) track.clips = [{ id: clipId, label: asset.name, start: 0, duration: DURATION, hue: 210, kind: 'photo' }]
      patch.tracks = tracks
    }
    set(patch)
  },
  setMediaDuration: (assetId, durationSec) => {
    // Browser metadata for local-only imports (daemon probe normally
    // supplies durationMs at upload). Only ever refines the active clip.
    if (!Number.isFinite(durationSec) || durationSec <= 0) return
    const s = get()
    const asset = s.mediaAssets.find((a) => a.id === assetId)
    if (!asset || (asset.durationMs && Math.abs(asset.durationMs / 1000 - durationSec) < 0.05)) return
    const updated = { ...asset, durationMs: Math.round(durationSec * 1000) }
    registerImportedAsset(updated)
    const tracks = JSON.parse(JSON.stringify(s.tracks)) as Record<StudioMode, Track[]>
    for (const track of tracks.video) {
      for (const clip of track.clips) {
        if (clip.id === `clip-${assetId}`) clip.duration = durationSec
      }
    }
    set({
      mediaAssets: s.mediaAssets.map((a) => (a.id === assetId ? updated : a)),
      tracks,
      duration: s.activeAssetId === assetId && asset.kind !== 'image' ? durationSec : s.duration,
    })
  },
  setTranscriptFromWhisper: (cues, words) => set({
    captions: cues.map((c) => [c.startMs / 1000, c.endMs / 1000, c.text] as [number, number, string]),
    transcript: words.map((w, i) => ({
      id: `whisper-${i}`, text: w.text, start: w.startMs / 1000, end: w.endMs / 1000, kind: 'word' as const,
    })),
    captionsOn: true,
  }),
  applyDaemonProject: (project) => {
    // Mirror an approved daemon plan back into the studio timeline.
    const s = get()
    const tracks = JSON.parse(JSON.stringify(s.tracks)) as Record<StudioMode, Track[]>
    const trackMap: Record<string, string> = {
      track_v1: 'v1', track_a1: 'a1', track_captions: 'cc',
      v1: 'v1', a1: 'a1', cc: 'cc', v2: 'v2',
    }
    const kindMap: Record<string, Track['clips'][number]['kind']> = {
      video: 'video', audio: 'audio', caption: 'caption', effect: 'title',
    }
    let endSec = 0
    for (const daemonTrack of project.timeline.tracks) {
      const studioId = trackMap[daemonTrack.id]
      if (!studioId) continue
      const track = tracks.video.find((tr) => tr.id === studioId)
      if (!track) continue
      track.clips = daemonTrack.clips.map((clip) => {
        if (clip.assetId) registerClipAsset(clip.id, clip.assetId, (clip.inMs ?? 0) / 1000)
        endSec = Math.max(endSec, (clip.startMs + clip.durationMs) / 1000)
        return {
          id: clip.id,
          label: clip.caption?.text ?? clip.label ?? clip.id,
          start: clip.startMs / 1000,
          duration: Math.max(0.01, clip.durationMs / 1000),
          hue: daemonTrack.kind === 'caption' ? 45 : daemonTrack.kind === 'audio' ? 330 : 222,
          kind: kindMap[daemonTrack.kind] ?? 'video',
        }
      })
    }
    const captionTrack = project.timeline.tracks.find((tr) => tr.kind === 'caption')
    set({
      tracks,
      daemonProjectId: project.id,
      duration: endSec > 0 ? endSec : s.duration,
      playhead: Math.min(s.playhead, endSec > 0 ? endSec : s.duration),
      ...(captionTrack ? {
        captions: captionTrack.clips
          .filter((c) => c.caption?.text)
          .map((c) => [c.startMs / 1000, (c.startMs + c.durationMs) / 1000, c.caption!.text] as [number, number, string]),
      } : {}),
    })
  },
  toggleNote: (pitch, step) => set((s) => ({
    notes: s.notes.some((n) => n.pitch === pitch && n.step === step)
      ? s.notes.filter((n) => !(n.pitch === pitch && n.step === step))
      : [...s.notes, { id: uid('note'), pitch, step }],
  })),
  generateMusic: () => {
    const s = get()
    set({ notes: lofiNotes(MUSIC_ROOTS[s.musicKey] ?? 57), bpm: GENRE_BPM[s.genre] ?? s.bpm })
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
