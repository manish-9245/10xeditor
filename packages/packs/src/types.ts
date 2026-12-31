import type { ColourIR } from "../../core-ir/src/index.ts";

export const PACK_KINDS = ["recipe", "grade", "caption-style", "genre"] as const;
export type PackKind = (typeof PACK_KINDS)[number];
/** Pack ids (and only ids) must be kebab-case. Shared by validator + SDK. */
export const PACK_ID_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** Shared pack layout constants (validator, SDK, CLI and loader agree). */
export const PACK_MANIFEST_FILENAME = "pack.json";
export const PACK_EVAL_FILENAME = "eval.json";
export const PACK_README_FILENAME = "README.md";
export const PACK_MAX_FILES = 500;
export const PACK_MAX_BYTES = 100 * 1024 * 1024;
export const PACK_SKIP_DIRS: ReadonlySet<string> = new Set([".git", "node_modules"]);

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
