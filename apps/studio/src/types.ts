/** Colour grading lives inside Photo/Video (Grade tab), not as a mode. */
export type StudioMode = 'video' | 'photo' | 'music'
export type ProviderKind = 'coding-tool' | 'api-key' | 'local-model'
export type AspectRatio = '16:9' | '9:16' | '1:1' | '4:5'
export type CaptionStyle = 'classic' | 'kinetic' | 'karaoke' | 'minimal'

export interface ProviderInfo {
  /** Unique per provider (daemon id, e.g. "claude"); kind groups families. */
  id: string
  kind: ProviderKind; label: string; detail: string
  status: 'detected' | 'ready' | 'not-configured' | 'offline'; statusLabel: string
}
export interface Clip {
  id: string; label: string; start: number; duration: number; hue: number
  kind: 'video' | 'audio' | 'title' | 'caption' | 'photo' | 'grade' | 'midi'
}
export interface Track { id: string; label: string; icon: string; clips: Clip[] }
export interface Pack {
  id: string; name: string; category: 'Recipe' | 'Grade' | 'Titles' | 'Music'
  mode: StudioMode; blurb: string; gradient: string; downloads: string
}
export interface Wheel { x: number; y: number }
export interface Grade {
  exposure: number; contrast: number; saturation: number; temperature: number
  tint: number; vignette: number; lift: Wheel; gamma: Wheel; gain: Wheel
  curves: { x: number; y: number }[]; lut: string
}
export interface AgentOp {
  kind: 'add-clip' | 'trim-silence' | 'grade' | 'aspect' | 'captions' | 'music' | 'lut'
  label: string; trackId?: string; clipLabel?: string; hue?: number
  seconds?: number; grade?: Partial<Grade>; aspect?: AspectRatio; captionStyle?: CaptionStyle
}
export interface ChatMessage {
  id: number; role: 'user' | 'agent' | 'system'; text: string
  plan?: string[]; diff?: { sign: '+' | '-' | '~'; text: string }[]
  ops?: AgentOp[]; state?: 'planned' | 'approved' | 'rejected'
}
export interface TranscriptWord {
  id: string; text: string; start: number; end: number
  kind: 'word' | 'filler' | 'silence'; removed?: boolean
}
export interface MusicNote { id: string; pitch: number; step: number }
export interface BatchItem { id: string; name: string; hue: number; selected: boolean; status: 'ready' | 'edited' | 'exported' }
export interface RenderJob {
  id: string; label: string; format: string; aspect: AspectRatio
  progress: number; status: 'queued' | 'rendering' | 'done' | 'cancelled' | 'failed'
  via: 'daemon' | 'demo'; detail: string
}
