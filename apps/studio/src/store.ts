import { create } from 'zustand'
import type { ChatMessage, ProviderKind, StudioMode } from './types'
import { DURATION, MOCK_PROVIDERS } from './data'
import type { ProviderInfo } from './types'

export interface Grade { exposure: number; contrast: number; saturation: number; temperature: number; vignette: number }

interface StudioState {
  mode: StudioMode
  provider: ProviderKind
  providers: ProviderInfo[]
  daemonOnline: boolean
  daemonLabel: string
  playing: boolean
  playhead: number
  zoom: number
  selectedClip: string | null
  captionsOn: boolean
  safeAreas: boolean
  paletteOpen: boolean
  grade: Grade
  appliedPacks: string[]
  messages: ChatMessage[]
  toast: string | null
  set: (p: Partial<StudioState>) => void
  setMode: (m: StudioMode) => void
  togglePlay: () => void
  seek: (t: number) => void
  tick: (dt: number) => void
  setGrade: (p: Partial<Grade>) => void
  applyPack: (id: string, name: string) => void
  pushMessage: (m: Omit<ChatMessage, 'id'>) => number
  resolveMessage: (id: number, state: 'approved' | 'rejected') => void
  showToast: (t: string) => void
}

let nextId = 100
let toastTimer: ReturnType<typeof setTimeout> | undefined

export const useStudio = create<StudioState>((set, get) => ({
  mode: 'video',
  provider: 'coding-tool',
  providers: MOCK_PROVIDERS,
  daemonOnline: false,
  daemonLabel: 'Probing daemon…',
  playing: false,
  playhead: 4.2,
  zoom: 1,
  selectedClip: 'v1a',
  captionsOn: true,
  safeAreas: true,
  paletteOpen: false,
  grade: { exposure: 8, contrast: 14, saturation: 22, temperature: 10, vignette: 28 },
  appliedPacks: [],
  messages: [
    { id: 1, role: 'agent', text: 'Hey — I can cut, grade, caption and score this project. I run through your coding tool by default, so no API key is needed. Try a prompt below, or press ⌘K.' },
  ],
  toast: null,
  set: (p) => set(p),
  setMode: (mode) => set({ mode, selectedClip: null }),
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
    clearTimeout(toastTimer)
    set({ toast })
    toastTimer = setTimeout(() => set({ toast: null }), 3200)
  },
}))

export const fmtTime = (t: number) => {
  const m = Math.floor(t / 60)
  const s = t - m * 60
  return `${String(m).padStart(2, '0')}:${s.toFixed(1).padStart(4, '0')}`
}
