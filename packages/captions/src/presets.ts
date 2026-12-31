/**
 * Karaoke caption presets as plain serialisable data, plus resolving a
 * preset to pixels for a frame size and computing per-word state at a time.
 * Sizes are authored against a 1080px-tall reference frame and scaled.
 */
import type { CaptionWord } from "../../core-ir/src/index.ts";

export type CaptionAnchor =
  | "top-center" | "center" | "bottom-center" | "bottom-left" | "bottom-right";
export type KaraokeAnimation = "word-highlight" | "karaoke-fill" | "pop" | "none";

export interface SafeArea {
  /** Percent of frame width/height kept clear on each side. */
  top: number; right: number; bottom: number; left: number;
}

export interface KaraokePreset {
  id: string;
  name: string;
  fontFamily: string;
  /** Font size at 1080px frame height. */
  fontSizePx: number;
  fontWeight: number;
  uppercase: boolean;
  letterSpacingEm: number;
  textColor: string;
  highlightColor: string;
  /** Colour of words already spoken (karaoke-fill). */
  spokenColor: string;
  backgroundColor: string;
  outlineColor: string;
  outlineWidthPx: number;
  anchor: CaptionAnchor;
  /** Anchor point as percent of frame, before safe-area clamping. */
  position: { xPercent: number; yPercent: number };
  safeArea: SafeArea;
  align: "left" | "center" | "right";
  maxWordsPerLine: number;
  animation: KaraokeAnimation;
  /** Scale applied to the active word for "pop". */
  activeScale: number;
}

const base = {
  fontFamily: "Inter, system-ui, sans-serif",
  letterSpacingEm: 0,
  spokenColor: "#ffffff",
  backgroundColor: "transparent",
  outlineColor: "#000000",
  align: "center" as const,
  activeScale: 1,
};

export const KARAOKE_PRESETS: readonly KaraokePreset[] = [
  {
    ...base, id: "bold-pop", name: "Bold Pop",
    fontSizePx: 72, fontWeight: 800, uppercase: true,
    textColor: "#ffffff", highlightColor: "#ffd60a", spokenColor: "#ffffff",
    outlineWidthPx: 8, anchor: "bottom-center",
    position: { xPercent: 50, yPercent: 78 },
    safeArea: { top: 6, right: 8, bottom: 14, left: 8 },
    maxWordsPerLine: 4, animation: "pop", activeScale: 1.18,
  },
  {
    ...base, id: "karaoke-fill", name: "Karaoke Fill",
    fontSizePx: 56, fontWeight: 700, uppercase: false,
    textColor: "#9aa4b2", highlightColor: "#22d3ee", spokenColor: "#ffffff",
    backgroundColor: "rgba(0,0,0,0.55)", outlineWidthPx: 0,
    anchor: "bottom-center", position: { xPercent: 50, yPercent: 86 },
    safeArea: { top: 5, right: 6, bottom: 8, left: 6 },
    maxWordsPerLine: 7, animation: "karaoke-fill",
  },
  {
    ...base, id: "minimal-subtitle", name: "Minimal Subtitle",
    fontSizePx: 40, fontWeight: 500, uppercase: false,
    textColor: "#f5f5f4", highlightColor: "#f5f5f4", spokenColor: "#f5f5f4",
    backgroundColor: "rgba(0,0,0,0.65)", outlineWidthPx: 0,
    anchor: "bottom-center", position: { xPercent: 50, yPercent: 92 },
    safeArea: { top: 5, right: 10, bottom: 5, left: 10 },
    maxWordsPerLine: 9, animation: "none",
  },
  {
    ...base, id: "top-hook", name: "Top Hook",
    fontSizePx: 64, fontWeight: 800, uppercase: true,
    textColor: "#ffffff", highlightColor: "#ff4d6d", spokenColor: "#ffffff",
    outlineWidthPx: 6, anchor: "top-center",
    position: { xPercent: 50, yPercent: 14 },
    safeArea: { top: 8, right: 8, bottom: 20, left: 8 },
    maxWordsPerLine: 5, animation: "word-highlight",
  },
];

export function getKaraokePreset(id: string): KaraokePreset {
  const preset = KARAOKE_PRESETS.find((p) => p.id === id);
  if (!preset) throw new Error(`unknown karaoke preset "${id}" (have: ${KARAOKE_PRESETS.map((p) => p.id).join(", ")})`);
  return preset;
}

export interface ResolvedKaraokeStyle {
  presetId: string;
  fontFamily: string;
  fontSizePx: number;
  fontWeight: number;
  uppercase: boolean;
  letterSpacingEm: number;
  textColor: string;
  highlightColor: string;
  spokenColor: string;
  backgroundColor: string;
  outlineColor: string;
  outlineWidthPx: number;
  anchor: CaptionAnchor;
  align: "left" | "center" | "right";
  animation: KaraokeAnimation;
  activeScale: number;
  maxWordsPerLine: number;
  /** Anchor point in px, clamped inside the safe area. */
  xPx: number;
  yPx: number;
  safeAreaPx: { top: number; right: number; bottom: number; left: number };
  /** Usable caption box width in px (frame minus left/right safe area). */
  maxWidthPx: number;
}

export function resolveKaraokeStyle(preset: KaraokePreset, frameWidth: number, frameHeight: number): ResolvedKaraokeStyle {
  if (!Number.isFinite(frameWidth) || !Number.isFinite(frameHeight) || frameWidth <= 0 || frameHeight <= 0) throw new RangeError("frame size must be finite and positive");
  const scale = frameHeight / 1080;
  const safeAreaPx = {
    top: (preset.safeArea.top / 100) * frameHeight,
    bottom: (preset.safeArea.bottom / 100) * frameHeight,
    left: (preset.safeArea.left / 100) * frameWidth,
    right: (preset.safeArea.right / 100) * frameWidth,
  };
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
  return {
    presetId: preset.id,
    fontFamily: preset.fontFamily,
    fontSizePx: Math.round(preset.fontSizePx * scale),
    fontWeight: preset.fontWeight,
    uppercase: preset.uppercase,
    letterSpacingEm: preset.letterSpacingEm,
    textColor: preset.textColor,
    highlightColor: preset.highlightColor,
    spokenColor: preset.spokenColor,
    backgroundColor: preset.backgroundColor,
    outlineColor: preset.outlineColor,
    outlineWidthPx: Math.round(preset.outlineWidthPx * scale * 10) / 10,
    anchor: preset.anchor,
    align: preset.align,
    animation: preset.animation,
    activeScale: preset.activeScale,
    maxWordsPerLine: preset.maxWordsPerLine,
    xPx: Math.round(clamp((preset.position.xPercent / 100) * frameWidth, safeAreaPx.left, frameWidth - safeAreaPx.right)),
    yPx: Math.round(clamp((preset.position.yPercent / 100) * frameHeight, safeAreaPx.top, frameHeight - safeAreaPx.bottom)),
    safeAreaPx,
    maxWidthPx: Math.round(frameWidth - safeAreaPx.left - safeAreaPx.right),
  };
}

export interface KaraokeWordState {
  word: CaptionWord;
  state: "past" | "active" | "future";
  /** 0..1 through the active word; 1 for past, 0 for future. */
  progress: number;
  color: string;
  scale: number;
}

export function karaokeStateAt(
  preset: KaraokePreset, words: readonly CaptionWord[], atMs: number,
): { activeIndex: number; words: KaraokeWordState[] } {
  let activeIndex = -1;
  const states = words.map((word, i) => {
    const state = atMs >= word.endMs ? "past" : atMs >= word.startMs ? "active" : "future";
    if (state === "active") activeIndex = i;
    const progress = state === "past" ? 1 : state === "future" ? 0
      : Math.min(1, Math.max(0, (atMs - word.startMs) / Math.max(1, word.endMs - word.startMs)));
    const color = state === "active" ? preset.highlightColor
      : state === "past" && preset.animation === "karaoke-fill" ? preset.spokenColor
      : preset.textColor;
    return {
      word, state, progress, color,
      scale: state === "active" && preset.animation === "pop" ? preset.activeScale : 1,
    } as KaraokeWordState;
  });
  return { activeIndex, words: states };
}
