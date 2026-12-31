/**
 * Titles / lower-thirds: model, templates, safe areas, animation timing,
 * ASS generation and an ffmpeg drawtext filter builder.
 *
 * Render integration (parent wires this into engine/src/render.ts):
 *   import { titlesToAss, titleAssParts } from "../../captions/src/titles.ts";
 *   // Option A (standalone): write titlesToAss(cards, width, height) to a
 *   //   temp .ass and append `[${videoOut}]subtitles=filename='...'[vtitle]`
 *   //   AFTER the captions step (titles sit above captions).
 *   // Option B (merged): splice titleAssParts(cards, w, h).styles into the
 *   //   captions ASS [V4+ Styles] section and .events into [Events], so one
 *   //   subtitles filter burns both. Title style names are prefixed
 *   //   "Title-" so they never collide with the caption "Default" style.
 *   // Option C (no libass): titleDrawtextFilters(cards, { width, height })
 *   //   returns drawtext filter strings to join into the video chain.
 * Card times are timeline-absolute ms, same convention as caption cues.
 *
 * Sizes are authored against a 1080px-tall reference frame and scaled,
 * matching presets.ts.
 */

export type TitleTemplateId =
  | "lower-third" | "big-title" | "subtitle" | "quote" | "credits";

export type TitleAnimationKind =
  | "none" | "fade" | "slide-up" | "slide-down" | "slide-left"
  | "slide-right" | "typewriter" | "pop";

export interface TitleAnimation {
  in: TitleAnimationKind;
  out: TitleAnimationKind;
  /** In-animation length ms (default 400; typewriter uses per-char pace). */
  inMs?: number;
  /** Out-animation length ms (default 300). */
  outMs?: number;
  /** Typewriter pace, ms per character (default 45). */
  typewriterMsPerChar?: number;
}

export interface TitleCard {
  id: string;
  templateId: TitleTemplateId;
  /** Primary line (name / headline / quote body / credit role). */
  text: string;
  /** Secondary line (role / kicker / attribution / credit names). */
  subtext?: string;
  startMs: number;
  durationMs: number;
  animation?: TitleAnimation;
  /** Overrides; colours are #rrggbb. */
  textColor?: string;
  accentColor?: string;
  fontFamily?: string;
  /** Multiplier on template font sizes, 0.5..2 (default 1). */
  scale?: number;
  /** Nudge from template anchor, percent of frame (-20..20). */
  offsetXPercent?: number;
  offsetYPercent?: number;
}

export interface TitleSafeArea {
  /** Percent of frame kept clear on each side (platform UI chrome). */
  top: number; right: number; bottom: number; left: number;
}

/**
 * Safe areas per aspect. 9:16 keeps clear of the top search bar, the
 * bottom caption/description block and the right action rail; 4:5 and
 * 1:1 keep clear of feed chrome; 16:9 uses broadcast-ish margins.
 */
export function safeAreaForAspect(width: number, height: number): TitleSafeArea {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new RangeError("frame size must be finite and positive");
  }
  const ratio = width / height;
  if (ratio < 0.7) return { top: 12, right: 14, bottom: 20, left: 6 }; // 9:16
  if (ratio < 0.9) return { top: 6, right: 8, bottom: 12, left: 8 }; // 4:5
  if (ratio < 1.2) return { top: 6, right: 7, bottom: 10, left: 7 }; // 1:1
  return { top: 5, right: 5, bottom: 7, left: 5 }; // 16:9 and wider
}

export interface TitleTemplate {
  id: TitleTemplateId;
  name: string;
  description: string;
  /** ASS numpad alignment (1=bottom-left ... 5=center ... 9=top-right). */
  alignment: number;
  align: "left" | "center" | "right";
  /** Anchor point, percent of frame, before safe-area clamping. */
  anchor: { xPercent: number; yPercent: number };
  /** Font sizes at 1080px frame height. */
  primarySizePx: number;
  secondarySizePx: number;
  primaryWeight: number;
  secondaryWeight: number;
  primaryUppercase: boolean;
  secondaryUppercase: boolean;
  textColor: string;
  subtextColor: string;
  accentColor: string;
  /** Translucent box behind text (ASS BorderStyle 3 / drawtext box). */
  boxColor?: string;
  outlineWidthPx: number;
  /** Accent bar drawn beside the text (lower-third). */
  accentBar: boolean;
  defaultAnimation: TitleAnimation;
}

export const TITLE_TEMPLATES: readonly TitleTemplate[] = [
  {
    id: "lower-third", name: "Lower Third",
    description: "Name + role, bottom-left with accent bar. Interviews, talking heads.",
    alignment: 1, align: "left",
    anchor: { xPercent: 9, yPercent: 84 },
    primarySizePx: 54, secondarySizePx: 34,
    primaryWeight: 800, secondaryWeight: 500,
    primaryUppercase: false, secondaryUppercase: true,
    textColor: "#ffffff", subtextColor: "#d4d4d8", accentColor: "#d4ff3a",
    boxColor: "rgba(0,0,0,0.45)", outlineWidthPx: 0, accentBar: true,
    defaultAnimation: { in: "slide-left", out: "fade", inMs: 450, outMs: 300 },
  },
  {
    id: "big-title", name: "Big Title",
    description: "Centred headline with optional kicker line. Openers, chapters.",
    alignment: 5, align: "center",
    anchor: { xPercent: 50, yPercent: 46 },
    primarySizePx: 110, secondarySizePx: 40,
    primaryWeight: 900, secondaryWeight: 600,
    primaryUppercase: true, secondaryUppercase: true,
    textColor: "#ffffff", subtextColor: "#d4ff3a", accentColor: "#d4ff3a",
    outlineWidthPx: 3, accentBar: false,
    defaultAnimation: { in: "pop", out: "fade", inMs: 500, outMs: 350 },
  },
  {
    id: "subtitle", name: "Subtitle",
    description: "Quiet centred line near the bottom. Translations, asides.",
    alignment: 2, align: "center",
    anchor: { xPercent: 50, yPercent: 90 },
    primarySizePx: 42, secondarySizePx: 34,
    primaryWeight: 500, secondaryWeight: 500,
    primaryUppercase: false, secondaryUppercase: false,
    textColor: "#f5f5f4", subtextColor: "#d6d3d1", accentColor: "#ffffff",
    boxColor: "rgba(0,0,0,0.6)", outlineWidthPx: 0, accentBar: false,
    defaultAnimation: { in: "fade", out: "fade", inMs: 250, outMs: 250 },
  },
  {
    id: "quote", name: "Quote",
    description: "Centred pull-quote with attribution. Testimonials, hooks.",
    alignment: 5, align: "center",
    anchor: { xPercent: 50, yPercent: 50 },
    primarySizePx: 64, secondarySizePx: 36,
    primaryWeight: 700, secondaryWeight: 500,
    primaryUppercase: false, secondaryUppercase: true,
    textColor: "#ffffff", subtextColor: "#c4b5fd", accentColor: "#8b5cf6",
    outlineWidthPx: 2, accentBar: false,
    defaultAnimation: { in: "fade", out: "fade", inMs: 600, outMs: 400 },
  },
  {
    id: "credits", name: "Credits",
    description: "Role over names, bottom-centre small caps. End cards, sources.",
    alignment: 2, align: "center",
    anchor: { xPercent: 50, yPercent: 88 },
    primarySizePx: 32, secondarySizePx: 44,
    primaryWeight: 600, secondaryWeight: 700,
    primaryUppercase: true, secondaryUppercase: false,
    textColor: "#a1a1aa", subtextColor: "#ffffff", accentColor: "#ffffff",
    outlineWidthPx: 1, accentBar: false,
    defaultAnimation: { in: "fade", out: "fade", inMs: 500, outMs: 500 },
  },
];

export function getTitleTemplate(id: TitleTemplateId): TitleTemplate {
  const t = TITLE_TEMPLATES.find((x) => x.id === id);
  if (!t) throw new Error(`unknown title template "${id}" (have: ${TITLE_TEMPLATES.map((x) => x.id).join(", ")})`);
  return t;
}

const HEX_RE = /^#[0-9a-fA-F]{6}$/;
const ANIMATIONS: readonly string[] = [
  "none", "fade", "slide-up", "slide-down", "slide-left", "slide-right", "typewriter", "pop",
];

/** Human-readable problems with a card; empty array means renderable. */
export function validateTitleCard(card: TitleCard): string[] {
  const issues: string[] = [];
  if (!card || typeof card !== "object") return ["title card must be an object"];
  if (!card.id) issues.push("id is required");
  if (!TITLE_TEMPLATES.some((t) => t.id === card.templateId)) {
    issues.push(`unknown templateId "${card.templateId}"`);
  }
  if (typeof card.text !== "string" || card.text.trim() === "") issues.push("text is required");
  if (!Number.isFinite(card.startMs) || card.startMs < 0) issues.push("startMs must be >= 0");
  if (!Number.isFinite(card.durationMs) || card.durationMs < 200) {
    issues.push("durationMs must be at least 200");
  }
  for (const key of ["textColor", "accentColor"] as const) {
    if (card[key] !== undefined && !HEX_RE.test(card[key] as string)) {
      issues.push(`${key} must be #rrggbb`);
    }
  }
  if (card.scale !== undefined && (!Number.isFinite(card.scale) || card.scale < 0.5 || card.scale > 2)) {
    issues.push("scale must be within 0.5..2");
  }
  for (const key of ["offsetXPercent", "offsetYPercent"] as const) {
    const v = card[key];
    if (v !== undefined && (!Number.isFinite(v) || v < -20 || v > 20)) {
      issues.push(`${key} must be within -20..20`);
    }
  }
  const anim = card.animation;
  if (anim) {
    if (!ANIMATIONS.includes(anim.in)) issues.push(`unknown in-animation "${anim.in}"`);
    if (!ANIMATIONS.includes(anim.out)) issues.push(`unknown out-animation "${anim.out}"`);
    for (const key of ["inMs", "outMs"] as const) {
      const v = anim[key];
      if (v !== undefined && (!Number.isFinite(v) || v < 0 || v > 5000)) {
        issues.push(`animation.${key} must be within 0..5000`);
      }
    }
    if (anim.typewriterMsPerChar !== undefined
      && (!Number.isFinite(anim.typewriterMsPerChar) || anim.typewriterMsPerChar < 10 || anim.typewriterMsPerChar > 500)) {
      issues.push("animation.typewriterMsPerChar must be within 10..500");
    }
  }
  return issues;
}

export function assertValidTitleCard(card: TitleCard): void {
  const issues = validateTitleCard(card);
  if (issues.length > 0) throw new Error(`invalid title card "${card?.id}": ${issues.join("; ")}`);
}

export interface ResolvedTitleLayout {
  templateId: TitleTemplateId;
  alignment: number;
  align: "left" | "center" | "right";
  /** Anchor point in px, clamped inside the aspect safe area. */
  xPx: number;
  yPx: number;
  primarySizePx: number;
  secondarySizePx: number;
  maxWidthPx: number;
  safeAreaPx: { top: number; right: number; bottom: number; left: number };
  accentBar: boolean;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function resolveTitleLayout(
  card: TitleCard, frameWidth: number, frameHeight: number,
): ResolvedTitleLayout {
  const template = getTitleTemplate(card.templateId);
  const safe = safeAreaForAspect(frameWidth, frameHeight);
  const safeAreaPx = {
    top: (safe.top / 100) * frameHeight,
    bottom: (safe.bottom / 100) * frameHeight,
    left: (safe.left / 100) * frameWidth,
    right: (safe.right / 100) * frameWidth,
  };
  const scale = (frameHeight / 1080) * (card.scale ?? 1);
  const xPercent = template.anchor.xPercent + (card.offsetXPercent ?? 0);
  const yPercent = template.anchor.yPercent + (card.offsetYPercent ?? 0);
  return {
    templateId: template.id,
    alignment: template.alignment,
    align: template.align,
    xPx: Math.round(clamp((xPercent / 100) * frameWidth, safeAreaPx.left, frameWidth - safeAreaPx.right)),
    yPx: Math.round(clamp((yPercent / 100) * frameHeight, safeAreaPx.top, frameHeight - safeAreaPx.bottom)),
    primarySizePx: Math.max(10, Math.round(template.primarySizePx * scale)),
    secondarySizePx: Math.max(8, Math.round(template.secondarySizePx * scale)),
    maxWidthPx: Math.round(frameWidth - safeAreaPx.left - safeAreaPx.right),
    safeAreaPx,
    accentBar: template.accentBar,
  };
}

/** Animation with template defaults filled in and lengths clamped to duration. */
export function resolvedAnimation(card: TitleCard): Required<TitleAnimation> {
  const d = getTitleTemplate(card.templateId).defaultAnimation;
  const a = card.animation ?? d;
  const inMs = clamp(a.inMs ?? d.inMs ?? 400, 0, card.durationMs);
  const outMs = clamp(a.outMs ?? d.outMs ?? 300, 0, Math.max(0, card.durationMs - inMs));
  return {
    in: a.in, out: a.out, inMs, outMs,
    typewriterMsPerChar: a.typewriterMsPerChar ?? d.typewriterMsPerChar ?? 45,
  };
}

export interface TitleAnimationState {
  visible: boolean;
  phase: "before" | "in" | "hold" | "out" | "after";
  /** 0..1 overall opacity (fade/pop/typewriter cursor handled by caller). */
  opacity: number;
  /** Slide offset as a fraction of frame width/height, decaying to 0. */
  offsetX: number;
  offsetY: number;
  /** Scale factor for pop (1 otherwise). */
  scale: number;
  /** Characters of primary text revealed (typewriter); full length otherwise. */
  visibleChars: number;
}

const easeOutCubic = (u: number) => 1 - Math.pow(1 - u, 3);
const easeInCubic = (u: number) => u * u * u;

/**
 * Pure animation state at a timeline time — the studio preview and the
 * ASS/drawtext builders all derive from these same timings.
 */
export function titleAnimationStateAt(card: TitleCard, atMs: number): TitleAnimationState {
  const anim = resolvedAnimation(card);
  const local = atMs - card.startMs;
  const full = card.text.length;
  const hidden = (phase: TitleAnimationState["phase"]): TitleAnimationState => ({
    visible: false, phase, opacity: 0, offsetX: 0, offsetY: 0, scale: 1, visibleChars: 0,
  });
  if (local < 0) return hidden("before");
  if (local >= card.durationMs) return hidden("after");

  let opacity = 1, offsetX = 0, offsetY = 0, scale = 1, visibleChars = full;
  let phase: TitleAnimationState["phase"] = "hold";

  const applyIn = (kind: TitleAnimationKind, u: number) => {
    const e = easeOutCubic(u);
    if (kind === "fade") opacity = e;
    else if (kind === "slide-up") { offsetY = 0.06 * (1 - e); opacity = e; }
    else if (kind === "slide-down") { offsetY = -0.06 * (1 - e); opacity = e; }
    else if (kind === "slide-left") { offsetX = -0.08 * (1 - e); opacity = e; }
    else if (kind === "slide-right") { offsetX = 0.08 * (1 - e); opacity = e; }
    else if (kind === "pop") { scale = 0.7 + 0.3 * e; opacity = Math.min(1, u * 2); }
    else if (kind === "typewriter") {
      visibleChars = Math.min(full, Math.floor(local / anim.typewriterMsPerChar));
    }
  };
  const applyOut = (kind: TitleAnimationKind, u: number) => {
    const e = easeInCubic(u);
    if (kind === "fade" || kind === "typewriter") opacity = 1 - e;
    else if (kind === "slide-up") { offsetY = -0.06 * e; opacity = 1 - e; }
    else if (kind === "slide-down") { offsetY = 0.06 * e; opacity = 1 - e; }
    else if (kind === "slide-left") { offsetX = -0.08 * e; opacity = 1 - e; }
    else if (kind === "slide-right") { offsetX = 0.08 * e; opacity = 1 - e; }
    else if (kind === "pop") { scale = 1 - 0.15 * e; opacity = 1 - e; }
  };

  const typewriterMs = anim.in === "typewriter"
    ? Math.min(card.durationMs, full * anim.typewriterMsPerChar) : anim.inMs;
  if (local < typewriterMs && anim.in !== "none") {
    phase = "in";
    applyIn(anim.in, typewriterMs > 0 ? local / typewriterMs : 1);
  } else if (anim.out !== "none" && local >= card.durationMs - anim.outMs) {
    phase = "out";
    applyOut(anim.out, anim.outMs > 0 ? (local - (card.durationMs - anim.outMs)) / anim.outMs : 1);
  }
  return { visible: true, phase, opacity, offsetX, offsetY, scale, visibleChars };
}

/* ------------------------------------------------------------------ ASS */

function assTime(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${sec.toFixed(2).padStart(5, "0")}`;
}

/** #rrggbb -> ASS &HAABBGGRR (alpha 00 = opaque). */
export function hexToAssColour(hex: string, alpha = 0): string {
  if (!HEX_RE.test(hex)) throw new Error(`colour must be #rrggbb, got "${hex}"`);
  const r = hex.slice(1, 3), g = hex.slice(3, 5), b = hex.slice(5, 7);
  const a = Math.round(clamp(alpha, 0, 1) * 255).toString(16).padStart(2, "0");
  return `&H${a}${b}${g}${r}`.toUpperCase();
}

function rgbaToAssColour(rgba: string): string {
  const m = rgba.match(/^rgba\((\d+),(\d+),(\d+),([\d.]+)\)$/);
  if (!m) return "&H80000000";
  const hex = "#" + [m[1], m[2], m[3]]
    .map((v) => Number(v).toString(16).padStart(2, "0")).join("");
  return hexToAssColour(hex, 1 - Number(m[4]));
}

/** Escape user text for an ASS Dialogue line (braces are override tags). */
export function escapeAssText(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\{/g, "\\{").replace(/\}/g, "\\}")
    .replace(/\r\n|\r|\n/g, "\\N");
}

function displayText(card: TitleCard, template: TitleTemplate): { primary: string; secondary?: string } {
  let primary = card.text.trim();
  if (template.id === "quote" && !/^[“"]/.test(primary)) primary = `“${primary}”`;
  if (template.primaryUppercase) primary = primary.toUpperCase();
  let secondary = card.subtext?.trim() || undefined;
  if (secondary && template.secondaryUppercase) secondary = secondary.toUpperCase();
  if (secondary && template.id === "quote" && !secondary.startsWith("—")) secondary = `— ${secondary}`;
  return { primary, secondary };
}

function styleName(card: TitleCard): string {
  return `Title-${card.templateId}-${card.id.replace(/[^A-Za-z0-9_-]/g, "_")}`;
}

function assStyleLine(card: TitleCard, frameWidth: number, frameHeight: number): string {
  const t = getTitleTemplate(card.templateId);
  const layout = resolveTitleLayout(card, frameWidth, frameHeight);
  const font = (card.fontFamily ?? "Arial").replace(/[,{}\n]/g, " ").trim() || "Arial";
  const primary = hexToAssColour(card.textColor ?? t.textColor);
  const back = t.boxColor ? rgbaToAssColour(t.boxColor) : "&H80000000";
  const bold = t.primaryWeight >= 700 ? -1 : 0;
  const borderStyle = t.boxColor ? 3 : 1;
  const outline = t.boxColor ? Math.max(2, Math.round(layout.primarySizePx * 0.18)) : t.outlineWidthPx;
  // Format matches render.ts captionsToAss so parts splice into that doc:
  // Name, Fontname, Fontsize, PrimaryColour, BackColour, Bold,
  // BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV
  return `Style: ${styleName(card)},${font},${layout.primarySizePx},${primary},${back},${bold},`
    + `${borderStyle},${outline},1,${layout.alignment},`
    + `${Math.round(layout.safeAreaPx.left)},${Math.round(layout.safeAreaPx.right)},`
    + `${Math.round(layout.safeAreaPx.bottom)}`;
}

/** Override tags for position + in/out animation at event start. */
function assAnimTags(
  card: TitleCard, layout: ResolvedTitleLayout, frameWidth: number, frameHeight: number,
): string {
  const anim = resolvedAnimation(card);
  const tags: string[] = [`\\an${layout.alignment}`];
  const dx = Math.round(frameWidth * 0.08), dy = Math.round(frameHeight * 0.06);
  const slideFrom = (kind: TitleAnimationKind): [number, number] | undefined => {
    if (kind === "slide-left") return [layout.xPx - dx, layout.yPx];
    if (kind === "slide-right") return [layout.xPx + dx, layout.yPx];
    if (kind === "slide-up") return [layout.xPx, layout.yPx + dy];
    if (kind === "slide-down") return [layout.xPx, layout.yPx - dy];
    return undefined;
  };
  const from = slideFrom(anim.in);
  const outTo = anim.out.startsWith("slide")
    ? slideFrom(anim.out === "slide-up" ? "slide-down"
      : anim.out === "slide-down" ? "slide-up" : anim.out)
    : undefined;
  if (from && anim.inMs > 0) {
    tags.push(`\\move(${from[0]},${from[1]},${layout.xPx},${layout.yPx},0,${Math.round(anim.inMs)})`);
  } else if (outTo && anim.outMs > 0) {
    const t0 = Math.round(card.durationMs - anim.outMs);
    tags.push(`\\move(${layout.xPx},${layout.yPx},${outTo[0]},${outTo[1]},${t0},${Math.round(card.durationMs)})`);
  } else {
    tags.push(`\\pos(${layout.xPx},${layout.yPx})`);
  }
  const fadeIn = anim.in === "fade" || anim.in.startsWith("slide") || anim.in === "pop"
    ? Math.round(anim.inMs) : 0;
  const fadeOut = anim.out !== "none" ? Math.round(anim.outMs) : 0;
  if (fadeIn > 0 || fadeOut > 0) tags.push(`\\fad(${fadeIn},${fadeOut})`);
  if (anim.in === "pop" && anim.inMs > 0) {
    tags.push(`\\fscx70\\fscy70\\t(0,${Math.round(anim.inMs)},\\fscx100\\fscy100)`);
  }
  return `{${tags.join("")}}`;
}

function assEventsForCard(
  card: TitleCard, frameWidth: number, frameHeight: number,
): string[] {
  const t = getTitleTemplate(card.templateId);
  const layout = resolveTitleLayout(card, frameWidth, frameHeight);
  const anim = resolvedAnimation(card);
  const { primary, secondary } = displayText(card, t);
  const name = styleName(card);
  const start = card.startMs, end = card.startMs + card.durationMs;
  const events: string[] = [];

  if (t.accentBar) {
    // Accent bar: ASS vector rectangle left of the text block.
    const barW = Math.max(4, Math.round(frameHeight * 0.008));
    const barH = Math.round(layout.primarySizePx * (secondary ? 1.9 : 1.15));
    const barX = Math.max(0, layout.xPx - barW - Math.round(frameWidth * 0.012));
    const barY = layout.yPx - barH;
    const colour = hexToAssColour(card.accentColor ?? t.accentColor);
    const fadeIn = anim.in !== "none" ? Math.round(anim.inMs) : 0;
    const fadeOut = anim.out !== "none" ? Math.round(anim.outMs) : 0;
    events.push(
      `Dialogue: 1,${assTime(start)},${assTime(end)},${name},`
      + `{\\an7\\pos(${barX},${barY})\\1c${colour}\\bord0\\shad0\\fad(${fadeIn},${fadeOut})\\p1}`
      + `m 0 0 l ${barW} 0 l ${barW} ${barH} l 0 ${barH}{\\p0}`,
    );
  }

  const subTag = secondary
    ? `\\N{\\fs${layout.secondarySizePx}\\1c${hexToAssColour(t.subtextColor)}`
      + `${t.secondaryWeight >= 700 ? "\\b1" : "\\b0"}}${escapeAssText(secondary)}`
    : "";
  // Credits read role-over-names: primary is the small role line already
  // sized via template; keep primary first for every template.
  const tags = assAnimTags(card, layout, frameWidth, frameHeight);

  if (anim.in === "typewriter") {
    // One event per revealed chunk; step keeps event count bounded.
    const chars = [...primary];
    const step = Math.max(1, Math.ceil(chars.length / 120));
    const perChar = anim.typewriterMsPerChar;
    // Chunk events carry no fade (\fad is relative to each event); only
    // the final full-text event fades out.
    const chunkTags = `{\\an${layout.alignment}\\pos(${layout.xPx},${layout.yPx})}`;
    let lastChunk = 0;
    for (let n = step; n < chars.length; n += step) {
      const evStart = start + (n - step) * perChar;
      const evEnd = Math.min(end, start + n * perChar);
      if (evEnd <= evStart) continue;
      lastChunk = n;
      events.push(
        `Dialogue: 2,${assTime(evStart)},${assTime(evEnd)},${name},`
        + `${chunkTags}${escapeAssText(chars.slice(0, n).join(""))}▌`,
      );
    }
    const fullStart = start + lastChunk * perChar;
    const fadeOut = anim.out !== "none" ? Math.round(anim.outMs) : 0;
    events.push(
      `Dialogue: 2,${assTime(Math.min(fullStart, end - 1))},${assTime(end)},${name},`
      + `{\\an${layout.alignment}\\pos(${layout.xPx},${layout.yPx})\\fad(0,${fadeOut})}`
      + `${escapeAssText(primary)}${subTag}`,
    );
    return events;
  }

  events.push(
    `Dialogue: 2,${assTime(start)},${assTime(end)},${name},`
    + `${tags}${escapeAssText(primary)}${subTag}`,
  );
  return events;
}

export interface TitleAssParts { styles: string[]; events: string[] }

/**
 * Style + event lines for splicing into an existing ASS document (e.g.
 * the captions ASS from engine render.ts). Style Format must match:
 * Name, Fontname, Fontsize, PrimaryColour, BackColour, Bold,
 * BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV.
 */
export function titleAssParts(
  cards: readonly TitleCard[], frameWidth: number, frameHeight: number,
): TitleAssParts {
  const styles: string[] = [], events: string[] = [];
  for (const card of cards) {
    assertValidTitleCard(card);
    styles.push(assStyleLine(card, frameWidth, frameHeight));
    events.push(...assEventsForCard(card, frameWidth, frameHeight));
  }
  return { styles, events };
}

/** Standalone ASS document containing only the title cards. */
export function titlesToAss(
  cards: readonly TitleCard[], frameWidth: number, frameHeight: number,
): string {
  const { styles, events } = titleAssParts(cards, frameWidth, frameHeight);
  return [
    "[Script Info]", "ScriptType: v4.00+",
    `PlayResX: ${frameWidth}`, `PlayResY: ${frameHeight}`, "WrapStyle: 0", "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV",
    ...styles, "",
    "[Events]",
    "Format: Layer, Start, End, Style, Text",
    ...events, "",
  ].join("\n");
}

/* -------------------------------------------------------------- drawtext */

/**
 * Escape text for an ffmpeg drawtext `text='...'` value inside a
 * filtergraph. Backslash first, then the filtergraph/drawtext specials.
 * (For arbitrary user text the textfile= route in render.ts is still
 * safer; this builder is for when a single filter string is needed.)
 */
export function escapeDrawtextText(text: string): string {
  // Filtergraph quoting cannot escape a single quote, so apostrophes
  // become typographic (nicer on screen anyway). "%" stays literal
  // because the builder sets expansion=none.
  return text
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "’")
    .replace(/:/g, "\\:")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/\r\n|\r|\n/g, "\\n");
}

export interface TitleDrawtextOptions {
  width: number;
  height: number;
  /** Font file path; escaped for the filtergraph. Omit for fontconfig default. */
  fontFile?: string;
}

const sec = (ms: number) => (ms / 1000).toFixed(3);

/**
 * drawtext filters (one per line of text) for the cards, with enable
 * windows, alpha fades and slide expressions in timeline seconds.
 * Join with "," into the video filter chain. Typewriter becomes one
 * filter per revealed chunk (bounded like the ASS path).
 */
export function titleDrawtextFilters(
  cards: readonly TitleCard[], opts: TitleDrawtextOptions,
): string[] {
  const { width, height } = opts;
  const filters: string[] = [];
  const font = opts.fontFile
    ? `:fontfile='${opts.fontFile.replace(/\\/g, "\\\\").replace(/:/g, "\\:").replace(/'/g, "\\'")}'`
    : "";
  for (const card of cards) {
    assertValidTitleCard(card);
    const t = getTitleTemplate(card.templateId);
    const layout = resolveTitleLayout(card, width, height);
    const anim = resolvedAnimation(card);
    const { primary, secondary } = displayText(card, t);
    const startS = card.startMs / 1000, endS = (card.startMs + card.durationMs) / 1000;
    const inS = anim.inMs / 1000, outS = anim.outMs / 1000;

    const alpha = (): string => {
      const parts: string[] = [];
      if ((anim.in === "fade" || anim.in.startsWith("slide") || anim.in === "pop") && inS > 0) {
        parts.push(`if(lt(t\\,${sec(card.startMs + anim.inMs)})\\,(t-${sec(card.startMs)})/${inS.toFixed(3)}\\,1)`);
      }
      if (anim.out !== "none" && outS > 0) {
        const outStart = card.startMs + card.durationMs - anim.outMs;
        parts.push(`if(gt(t\\,${sec(outStart)})\\,max(0\\,(${sec(card.startMs + card.durationMs)}-t)/${outS.toFixed(3)})\\,1)`);
      }
      return parts.length ? `:alpha='${parts.join("*")}'` : "";
    };
    const xExpr = (base: string): string => {
      if (anim.in === "slide-left" && inS > 0) {
        return `(${base})-${Math.round(width * 0.08)}*max(0\\,1-(t-${sec(card.startMs)})/${inS.toFixed(3)})`;
      }
      if (anim.in === "slide-right" && inS > 0) {
        return `(${base})+${Math.round(width * 0.08)}*max(0\\,1-(t-${sec(card.startMs)})/${inS.toFixed(3)})`;
      }
      return base;
    };
    const yExpr = (base: string): string => {
      if (anim.in === "slide-up" && inS > 0) {
        return `(${base})+${Math.round(height * 0.06)}*max(0\\,1-(t-${sec(card.startMs)})/${inS.toFixed(3)})`;
      }
      if (anim.in === "slide-down" && inS > 0) {
        return `(${base})-${Math.round(height * 0.06)}*max(0\\,1-(t-${sec(card.startMs)})/${inS.toFixed(3)})`;
      }
      return base;
    };
    const xBase = layout.align === "center" ? "(w-text_w)/2"
      : layout.align === "right" ? `${layout.xPx}-text_w` : String(layout.xPx);
    const lineH = Math.round(layout.primarySizePx * 1.25);
    const yBasePrimary = layout.alignment >= 7 ? String(layout.yPx)
      : layout.alignment >= 4 ? `${layout.yPx}-text_h/2`
      : `${layout.yPx}-text_h${secondary ? `-${Math.round(layout.secondarySizePx * 1.3)}` : ""}`;
    const box = t.boxColor
      ? `:box=1:boxcolor=${t.boxColor.replace(/rgba\((\d+),(\d+),(\d+),([\d.]+)\)/,
          (_m, r, g, b, a) => `0x${[r, g, b].map((v: string) => Number(v).toString(16).padStart(2, "0")).join("")}@${a}`)}:boxborderw=${Math.max(4, Math.round(layout.primarySizePx * 0.22))}`
      : `:borderw=${t.outlineWidthPx}:bordercolor=black`;
    const common = (sizePx: number, color: string) =>
      `drawtext=expansion=none:text='%TEXT%'${font}:fontsize=${sizePx}:fontcolor=${color}${box}`
      + `:x='${xExpr(xBase)}'`;
    const enable = (a: number, b: number) => `:enable='between(t,${a.toFixed(3)},${b.toFixed(3)})'`;

    const primaryColor = (card.textColor ?? t.textColor).replace("#", "0x");
    if (anim.in === "typewriter") {
      const chars = [...primary];
      const step = Math.max(1, Math.ceil(chars.length / 60));
      for (let n = step; n <= chars.length; n += step) {
        const a = startS + ((n - step) * anim.typewriterMsPerChar) / 1000;
        const b = n >= chars.length ? endS
          : Math.min(endS, startS + (n * anim.typewriterMsPerChar) / 1000);
        if (b <= a) continue;
        const text = escapeDrawtextText(chars.slice(0, n).join("") + (n < chars.length ? "▌" : ""));
        filters.push(
          common(layout.primarySizePx, primaryColor).replace("%TEXT%", text)
          + `:y='${yExpr(yBasePrimary)}'${alpha()}${enable(a, b)}`,
        );
      }
    } else {
      filters.push(
        common(layout.primarySizePx, primaryColor)
          .replace("%TEXT%", escapeDrawtextText(primary))
        + `:y='${yExpr(yBasePrimary)}'${alpha()}${enable(startS, endS)}`,
      );
    }
    if (secondary) {
      const ySub = layout.alignment >= 7 ? String(layout.yPx + lineH)
        : layout.alignment >= 4 ? `${layout.yPx}+${Math.round(layout.primarySizePx * 0.7)}`
        : `${layout.yPx}-text_h`;
      filters.push(
        common(layout.secondarySizePx, t.subtextColor.replace("#", "0x"))
          .replace("%TEXT%", escapeDrawtextText(secondary))
        + `:y='${yExpr(ySub)}'${alpha()}${enable(startS, endS)}`,
      );
    }
  }
  return filters;
}
