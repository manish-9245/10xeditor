export type StudioMode = 'video' | 'photo' | 'colour' | 'music'
export type ProviderKind = 'coding-tool' | 'api-key' | 'local-model'

export interface ProviderInfo {
  kind: ProviderKind
  label: string
  detail: string
  status: 'detected' | 'ready' | 'not-configured' | 'offline'
  statusLabel: string
}

export interface Clip {
  id: string
  label: string
  start: number // seconds
  duration: number
  hue: number
  kind: 'video' | 'audio' | 'title' | 'caption' | 'photo' | 'grade' | 'midi'
}

export interface Track {
  id: string
  label: string
  icon: string
  clips: Clip[]
}

export interface Pack {
  id: string
  name: string
  category: 'Recipe' | 'Grade' | 'Titles' | 'Music'
  mode: StudioMode
  blurb: string
  gradient: string
  downloads: string
}

export interface ChatMessage {
  id: number
  role: 'user' | 'agent' | 'system'
  text: string
  plan?: string[]
  diff?: { sign: '+' | '-' | '~'; text: string }[]
  state?: 'planned' | 'approved' | 'rejected'
}
