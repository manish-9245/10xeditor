/**
 * Typed intermediate representations for every medium 10xeditor edits.
 * All times are milliseconds unless a field says otherwise (MIDI uses beats).
 * Erasable TypeScript only: this file runs directly under Node type stripping.
 */

export type Id = string;

export interface Asset {
  id: Id;
  kind: "video" | "audio" | "image" | "lut" | "font" | "other";
  name: string;
  /** Local path or file:// URI. Never a remote URL the daemon fetches implicitly. */
  uri: string;
  durationMs?: number;
  width?: number;
  height?: number;
  sampleRate?: number;
  /** Content hash (e.g. sha256 hex) for cache keys and dedupe. */
  hash?: string;
}

export interface CaptionWord {
  text: string;
  startMs: number;
  endMs: number;
}

export interface Keyframe {
  /** Clip-relative time. */
  atMs: number;
  property: string;
  value: number | string;
  easing?: "linear" | "ease-in" | "ease-out" | "ease-in-out" | "hold";
}

export interface Clip {
  id: Id;
  assetId?: Id;
  startMs: number;
  durationMs: number;
  /** Offset into the source asset. */
  inMs?: number;
  label?: string;
  opacity?: number;
  gainDb?: number;
  gradeId?: Id | null;
  caption?: { text: string; words?: CaptionWord[] };
  keyframes?: Keyframe[];
}

export type TrackKind = "video" | "audio" | "caption" | "effect";

export interface Track {
  id: Id;
  kind: TrackKind;
  name: string;
  muted?: boolean;
  locked?: boolean;
  clips: Clip[];
}

export interface TimelineIR {
  fps: number;
  width: number;
  height: number;
  tracks: Track[];
}

export type Rgb = [number, number, number];

/** Colour grade: ASC CDL + lift/gamma/gain wheels + optional LUT. */
export interface ColourIR {
  id: Id;
  name: string;
  cdl: { slope: Rgb; offset: Rgb; power: Rgb; saturation: number };
  wheels?: { lift: Rgb; gamma: Rgb; gain: Rgb };
  lut?: { name: string; assetId?: Id; intensity: number };
  temperature?: number;
  tint?: number;
}

export interface PhotoLayer {
  id: Id;
  name: string;
  kind: "image" | "adjustment" | "text" | "mask";
  assetId?: Id;
  visible: boolean;
  opacity: number;
  blendMode?: string;
  text?: string;
  adjustment?: {
    exposure?: number;
    contrast?: number;
    saturation?: number;
    temperature?: number;
    gradeId?: Id;
  };
}

export interface PhotoNode {
  id: Id;
  type: string;
  inputs: Id[];
  params?: Record<string, unknown>;
}

export interface PhotoIR {
  width: number;
  height: number;
  layers: PhotoLayer[];
  nodes?: PhotoNode[];
}

export interface MidiNote {
  /** MIDI pitch 0-127 (60 = middle C). */
  pitch: number;
  startBeat: number;
  durationBeats: number;
  velocity?: number;
}

export interface MusicTrack {
  id: Id;
  name: string;
  kind: "midi" | "audio" | "stem";
  instrument?: string;
  stemAssetId?: Id;
  gainDb?: number;
  pan?: number;
  notes: MidiNote[];
}

export interface MusicIR {
  bpm: number;
  key?: string;
  timeSignature?: [number, number];
  tracks: MusicTrack[];
}

/**
 * Every mutation to a project is an Op. Ops are JSON-serialisable so the
 * studio UI, an MCP coding tool, or a pack recipe can all submit them.
 * Each op has an exact inverse (computed at apply time), which powers undo.
 */
export type Op =
  | { type: "project.rename"; name: string }
  | { type: "asset.add"; asset: Asset; index?: number }
  | { type: "asset.remove"; assetId: Id }
  | { type: "timeline.addTrack"; track: Track; index?: number }
  | { type: "timeline.removeTrack"; trackId: Id }
  | { type: "timeline.addClip"; trackId: Id; clip: Clip }
  | { type: "timeline.removeClip"; trackId: Id; clipId: Id }
  | { type: "timeline.moveClip"; trackId: Id; clipId: Id; startMs: number; toTrackId?: Id }
  /** inMs: null clears the optional source offset (preserves its absence on undo). */
  | { type: "timeline.trimClip"; trackId: Id; clipId: Id; startMs?: number; durationMs?: number; inMs?: number | null }
  | { type: "timeline.setCaption"; trackId: Id; clipId: Id; text: string; words?: CaptionWord[] }
  | { type: "timeline.clearCaption"; trackId: Id; clipId: Id }
  | { type: "timeline.addKeyframe"; trackId: Id; clipId: Id; keyframe: Keyframe }
  | { type: "timeline.removeKeyframe"; trackId: Id; clipId: Id; index: number }
  | { type: "colour.upsertGrade"; grade: ColourIR; index?: number }
  | { type: "colour.removeGrade"; gradeId: Id }
  | { type: "colour.applyToClip"; trackId: Id; clipId: Id; gradeId: Id | null | undefined }
  | { type: "photo.set"; photo: PhotoIR }
  | { type: "photo.clear" }
  | { type: "photo.addLayer"; layer: PhotoLayer; index?: number }
  | { type: "photo.updateLayer"; layerId: Id; patch: Partial<PhotoLayer> }
  | { type: "photo.removeLayer"; layerId: Id }
  | { type: "music.set"; music: MusicIR }
  | { type: "music.clear" }
  | { type: "music.addTrack"; track: MusicTrack; index?: number }
  | { type: "music.removeTrack"; trackId: Id }
  | { type: "music.addNote"; trackId: Id; note: MidiNote }
  | { type: "music.removeNote"; trackId: Id; index: number }
  | { type: "music.setTempo"; bpm: number };

export type OpType = Op["type"];

export interface OpRecord {
  seq: number;
  at: string;
  /** Who submitted the op: "studio", "claude-code", "pack:talking-head-cleanup", ... */
  actor: string;
  op: Op;
  /** Ops that exactly undo `op`, captured before it was applied. */
  inverse: Op[];
  summary: string;
}

export interface Project {
  id: Id;
  name: string;
  version: 1;
  createdAt: string;
  updatedAt: string;
  assets: Asset[];
  timeline: TimelineIR;
  photo?: PhotoIR;
  music?: MusicIR;
  colourGrades: ColourIR[];
  opLog: OpRecord[];
}
