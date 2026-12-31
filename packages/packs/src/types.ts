import type { ColourIR } from "../../core-ir/src/index.ts";

export type PackKind = "recipe" | "grade" | "caption-style" | "genre";

export interface RecipeStep {
  id: string;
  title: string;
  /** Semantic action a brain/daemon performs, e.g. "asr.transcribe", "timeline.removeSilence". */
  action: string;
  params?: Record<string, unknown>;
}

export interface RecipePayload {
  steps: RecipeStep[];
}

export interface GradePayload {
  grade: ColourIR;
}

export interface CaptionStylePayload {
  fontFamily: string;
  fontSizePx: number;
  color: string;
  highlightColor: string;
  backgroundColor?: string;
  position: "bottom" | "center" | "top";
  maxWordsPerLine: number;
  animation: "none" | "karaoke" | "pop" | "fade";
  uppercase?: boolean;
}

export interface GenrePayload {
  bpm: { min: number; max: number; default: number };
  key?: string;
  mood: string[];
  instruments: string[];
  chordProgression: string[];
}

export type PackPayload = RecipePayload | GradePayload | CaptionStylePayload | GenrePayload;

interface PackBase {
  /** Kebab-case id, unique per kind. */
  id: string;
  name: string;
  /** Semver, e.g. "1.0.0". */
  version: string;
  description: string;
  author?: string;
  license?: string;
  tags: string[];
  /** Capabilities a brain must provide to run this pack, e.g. ["asr", "director"]. */
  requires?: string[];
}

export type Pack =
  | (PackBase & { kind: "recipe"; payload: RecipePayload })
  | (PackBase & { kind: "grade"; payload: GradePayload })
  | (PackBase & { kind: "caption-style"; payload: CaptionStylePayload })
  | (PackBase & { kind: "genre"; payload: GenrePayload });
