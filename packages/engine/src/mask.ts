/**
 * Shape masks + chroma/luma keying for the compositor.
 *
 * Additive model (core-ir Clip has no mask/key fields): a clip carries its
 * mask/key either as keyframes — property "mask.kind" | "mask.x" | "mask.y"
 * | "mask.w" | "mask.h" | "mask.feather" | "mask.invert" | "mask.points"
 * ("x,y;x,y;…" in 0..1 frame fractions) and "key.mode" | "key.color" |
 * "key.similarity" | "key.blend" | "key.spill" | "key.threshold" |
 * "key.tolerance" | "key.softness" — or via RenderRequest.composite[clipId]
 * (see compositor.ts). Keyframe values are read at clip start (static mask;
 * animated mask paths are not rendered yet).
 *
 * Rendering: masks become a geq alpha expression (rect/ellipse signed
 * distance, polygon ray-cast parity + point-to-segment distance for
 * feather). Keys use ffmpeg chromakey (YUV) / colorkey (RGB) / lumakey,
 * plus a geq despill approximation that pulls the key's dominant channel
 * down toward the max of the other two.
 */
import type { Clip } from "../../core-ir/src/types.ts";

export type MaskKind = "rect" | "ellipse" | "polygon";
export interface ShapeMask {
  kind: MaskKind;
  /** Top-left + size as frame fractions 0..1 (rect/ellipse). */
  x?: number; y?: number; w?: number; h?: number;
  /** Polygon vertices as frame fractions. */
  points?: { x: number; y: number }[];
  /** Feather radius in pixels at output size (0 = hard edge, ~1px AA). */
  featherPx?: number;
  invert?: boolean;
  /** Mask strength 0..1: alpha is mixed toward fully opaque by (1-opacity). */
  opacity?: number;
}

export type KeyMode = "chroma" | "color" | "luma";
export interface KeySpec {
  mode: KeyMode;
  /** Key colour "#rrggbb" / "0xrrggbb" (chroma/color modes). Default green. */
  color?: string;
  /** chromakey/colorkey similarity 0..1 (default 0.1). */
  similarity?: number;
  /** chromakey/colorkey edge blend 0..1 (default 0.05). */
  blend?: number;
  /** Spill suppression strength 0..1 (default 0.6 when a key is set). */
  spill?: number;
  /** lumakey: luma threshold / tolerance / softness, each 0..1. */
  threshold?: number; tolerance?: number; softness?: number;
}

export interface KeyQcWarning { code: string; severity: "warn" | "error"; message: string }

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const finite = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** Normalise "#0f0" / "#00ff00" / "0x00ff00" / "green" to 0xrrggbb, or undefined. */
export function normalizeKeyColor(color: string | undefined): string | undefined {
  if (!color) return undefined;
  const c = color.trim().toLowerCase();
  const named: Record<string, string> = {
    green: "0x00ff00", blue: "0x0000ff", red: "0xff0000",
    black: "0x000000", white: "0xffffff", magenta: "0xff00ff",
  };
  if (named[c]) return named[c];
  const hex = c.replace(/^#/, "").replace(/^0x/, "");
  if (/^[0-9a-f]{3}$/.test(hex)) return "0x" + [...hex].map((ch) => ch + ch).join("");
  if (/^[0-9a-f]{6}$/.test(hex)) return "0x" + hex;
  return undefined;
}

export function keyColorRgb(color: string | undefined): [number, number, number] {
  const norm = normalizeKeyColor(color) ?? "0x00ff00";
  const n = parseInt(norm.slice(2), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function kf(clip: Clip, property: string): number | string | undefined {
  // Static model: last keyframe for the property wins.
  let value: number | string | undefined;
  for (const k of clip.keyframes ?? []) if (k.property === property) value = k.value;
  return value;
}
const kfNum = (clip: Clip, p: string) => { const v = kf(clip, p); return finite(v) ? v : undefined; };
const kfStr = (clip: Clip, p: string) => { const v = kf(clip, p); return typeof v === "string" ? v : undefined; };

/** Parse a shape mask from clip keyframes; undefined when no mask.kind. */
export function maskFromClip(clip: Clip): ShapeMask | undefined {
  const kind = kfStr(clip, "mask.kind");
  if (kind !== "rect" && kind !== "ellipse" && kind !== "polygon") return undefined;
  const pointsRaw = kfStr(clip, "mask.points");
  const points = pointsRaw?.split(";").map((pair) => {
    const [x, y] = pair.split(",").map(Number);
    return { x, y };
  }).filter((p) => finite(p.x) && finite(p.y));
  return sanitizeMask({
    kind,
    x: kfNum(clip, "mask.x"), y: kfNum(clip, "mask.y"),
    w: kfNum(clip, "mask.w"), h: kfNum(clip, "mask.h"),
    featherPx: kfNum(clip, "mask.feather"),
    invert: (kfNum(clip, "mask.invert") ?? 0) > 0,
    opacity: kfNum(clip, "mask.opacity"),
    points: points?.length ? points : undefined,
  });
}

/** Parse a key spec from clip keyframes; undefined when no key.mode. */
export function keyFromClip(clip: Clip): KeySpec | undefined {
  const mode = kfStr(clip, "key.mode");
  if (mode !== "chroma" && mode !== "color" && mode !== "luma") return undefined;
  return sanitizeKey({
    mode,
    color: kfStr(clip, "key.color"),
    similarity: kfNum(clip, "key.similarity"),
    blend: kfNum(clip, "key.blend"),
    spill: kfNum(clip, "key.spill"),
    threshold: kfNum(clip, "key.threshold"),
    tolerance: kfNum(clip, "key.tolerance"),
    softness: kfNum(clip, "key.softness"),
  });
}

export function sanitizeMask(mask: ShapeMask): ShapeMask {
  return {
    kind: mask.kind,
    x: clamp(finite(mask.x) ? mask.x : 0.1, -1, 2),
    y: clamp(finite(mask.y) ? mask.y : 0.1, -1, 2),
    w: clamp(finite(mask.w) ? mask.w : 0.8, 0.001, 3),
    h: clamp(finite(mask.h) ? mask.h : 0.8, 0.001, 3),
    points: mask.points?.filter((p) => finite(p.x) && finite(p.y))
      .slice(0, 32).map((p) => ({ x: clamp(p.x, -1, 2), y: clamp(p.y, -1, 2) })),
    featherPx: clamp(finite(mask.featherPx) ? mask.featherPx : 0, 0, 512),
    invert: Boolean(mask.invert),
    opacity: clamp(finite(mask.opacity) ? mask.opacity : 1, 0, 1),
  };
}

export function sanitizeKey(key: KeySpec): KeySpec {
  return {
    mode: key.mode,
    color: normalizeKeyColor(key.color) ?? "0x00ff00",
    similarity: clamp(finite(key.similarity) ? key.similarity : 0.1, 0.00001, 1),
    blend: clamp(finite(key.blend) ? key.blend : 0.05, 0, 1),
    spill: clamp(finite(key.spill) ? key.spill : 0.6, 0, 1),
    threshold: clamp(finite(key.threshold) ? key.threshold : 0, 0, 1),
    tolerance: clamp(finite(key.tolerance) ? key.tolerance : 0.1, 0, 1),
    softness: clamp(finite(key.softness) ? key.softness : 0.05, 0, 1),
  };
}

/** Signed distance (px, + inside) from a point to the mask shape. Pure. */
export function maskSignedDistancePx(
  mask: ShapeMask, px: number, py: number, width: number, height: number,
): number {
  const m = sanitizeMask(mask);
  if (m.kind === "polygon") {
    const pts = (m.points ?? []).map((p) => [p.x * width, p.y * height] as const);
    if (pts.length < 3) return -1e6;
    let inside = false;
    let dMin = Infinity;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      if ((yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
      dMin = Math.min(dMin, pointSegmentDistance(px, py, xi, yi, xj, yj));
    }
    return inside ? dMin : -dMin;
  }
  const x0 = (m.x ?? 0) * width, y0 = (m.y ?? 0) * height;
  const w = (m.w ?? 0) * width, h = (m.h ?? 0) * height;
  if (m.kind === "ellipse") {
    const rx = Math.max(0.5, w / 2), ry = Math.max(0.5, h / 2);
    const r = Math.hypot((px - (x0 + rx)) / rx, (py - (y0 + ry)) / ry);
    return (1 - r) * Math.min(rx, ry); // approx. distance, exact on axes
  }
  return Math.min(px - x0, x0 + w - px, py - y0, y0 + h - py);
}

function pointSegmentDistance(
  px: number, py: number, x1: number, y1: number, x2: number, y2: number,
): number {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy || 1;
  const t = clamp(((px - x1) * dx + (py - y1) * dy) / len2, 0, 1);
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

/** Mask alpha 0..1 at a frame-fraction point. Mirrors the geq expression. */
export function maskAlphaAt(
  mask: ShapeMask, fx: number, fy: number, width: number, height: number,
): number {
  const m = sanitizeMask(mask);
  const feather = Math.max(1, m.featherPx ?? 0);
  const d = maskSignedDistancePx(m, fx * width, fy * height, width, height);
  let a = clamp(0.5 + d / feather, 0, 1);
  if (m.invert) a = 1 - a;
  return (1 - (m.opacity ?? 1)) + (m.opacity ?? 1) * a;
}

const f3 = (n: number) => Number(n.toFixed(3)).toString();
/** Escape commas for an ffmpeg filter option value (expressions use \,). */
const esc = (expr: string) => expr.replace(/,/g, "\\,");

/** ffmpeg expression (X,Y,W,H in px) for signed distance to the shape. */
export function maskDistanceExpression(mask: ShapeMask, width: number, height: number): string {
  const m = sanitizeMask(mask);
  if (m.kind === "polygon") {
    const pts = (m.points ?? []).map((p) => [p.x * width, p.y * height] as const);
    if (pts.length < 3) return "-1000000";
    const crossings: string[] = [];
    const distances: string[] = [];
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const [xi, yi] = pts[i], [xj, yj] = pts[j];
      // Ray-cast parity: edge straddles Y and crossing is right of X.
      crossings.push(
        `if(gt(${f3(yi)},Y)*lte(${f3(yj)},Y)+lte(${f3(yi)},Y)*gt(${f3(yj)},Y),` +
        `lt(X,(${f3(xj - xi)})*(Y-(${f3(yi)}))/(${f3(yj - yi) || "0.001"})+(${f3(xi)})),0)`);
      const dx = xj - xi, dy = yj - yi;
      const len2 = Math.max(1, dx * dx + dy * dy);
      const t = `clip(((X-(${f3(xi)}))*(${f3(dx)})+(Y-(${f3(yi)}))*(${f3(dy)}))/${f3(len2)},0,1)`;
      distances.push(`hypot(X-((${f3(xi)})+(${t})*(${f3(dx)})),Y-((${f3(yi)})+(${t})*(${f3(dy)})))`);
    }
    const inside = `mod(${crossings.join("+")},2)`;
    let dMin = distances[0];
    for (const d of distances.slice(1)) dMin = `min(${dMin},${d})`;
    return `(2*(${inside})-1)*(${dMin})`;
  }
  const x0 = (m.x ?? 0) * width, y0 = (m.y ?? 0) * height;
  const w = (m.w ?? 0) * width, h = (m.h ?? 0) * height;
  if (m.kind === "ellipse") {
    const rx = Math.max(0.5, w / 2), ry = Math.max(0.5, h / 2);
    return `(1-sqrt(pow((X-${f3(x0 + rx)})/${f3(rx)},2)+pow((Y-${f3(y0 + ry)})/${f3(ry)},2)))*${f3(Math.min(rx, ry))}`;
  }
  return `min(min(X-(${f3(x0)}),${f3(x0 + w)}-X),min(Y-(${f3(y0)}),${f3(y0 + h)}-Y))`;
}

/**
 * Filter chain fragment applying the mask as alpha. Input may be any
 * format; output is yuva420p at the same size. Multiply with existing
 * alpha (so mask + key compose) rather than replacing it.
 */
export function maskFilterChain(mask: ShapeMask, width: number, height: number): string[] {
  const m = sanitizeMask(mask);
  const feather = Math.max(1, m.featherPx ?? 0);
  const dist = maskDistanceExpression(m, width, height);
  let a = `clip(0.5+(${dist})/${f3(feather)},0,1)`;
  if (m.invert) a = `(1-(${a}))`;
  const opacity = m.opacity ?? 1;
  if (opacity < 1) a = `(${f3(1 - opacity)}+${f3(opacity)}*(${a}))`;
  return [
    "format=rgba",
    `geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='${esc(`alpha(X,Y)*(${a})`)}'`,
    "format=yuva420p",
  ];
}

/**
 * Despill approximation: pull the key colour's dominant channel toward
 * max(other two), scaled by strength. Returns [] when spill is 0 or the
 * key colour has no dominant channel (grey/white/black keys).
 */
export function despillFilterChain(key: KeySpec): string[] {
  const k = sanitizeKey(key);
  if (k.mode === "luma" || (k.spill ?? 0) <= 0) return [];
  const rgb = keyColorRgb(k.color);
  const dom = rgb.indexOf(Math.max(...rgb));
  const others = rgb.map((v, i) => (i === dom ? -1 : v));
  if (rgb[dom] - Math.max(...others) < 32) return [];
  const ch = ["r", "g", "b"][dom];
  const [o1, o2] = ["r", "g", "b"].filter((_, i) => i !== dom);
  const s = f3(k.spill ?? 0);
  const expr = (c: string) => c === ch
    ? `${ch}(X,Y)*(1-${s})+min(${ch}(X,Y),max(${o1}(X,Y),${o2}(X,Y)))*${s}`
    : `${c}(X,Y)`;
  return [
    "format=rgba",
    `geq=r='${esc(expr("r"))}':g='${esc(expr("g"))}':b='${esc(expr("b"))}':a='alpha(X,Y)'`,
    "format=yuva420p",
  ];
}

/** Filter chain fragment for a key (+ despill). Output yuva420p. */
export function keyFilterChain(key: KeySpec): string[] {
  const k = sanitizeKey(key);
  const chain: string[] = ["format=yuva420p"];
  if (k.mode === "chroma") {
    chain.push(`chromakey=color=${k.color}:similarity=${f3(k.similarity ?? 0.1)}:blend=${f3(k.blend ?? 0)}`);
  } else if (k.mode === "color") {
    chain.push("format=rgba", `colorkey=color=${k.color}:similarity=${f3(k.similarity ?? 0.1)}:blend=${f3(k.blend ?? 0)}`, "format=yuva420p");
  } else {
    chain.push(`lumakey=threshold=${f3(k.threshold ?? 0)}:tolerance=${f3(k.tolerance ?? 0.1)}:softness=${f3(k.softness ?? 0)}`);
  }
  chain.push(...despillFilterChain(k));
  return chain;
}

/** Pure QC heuristics for a key spec: fringe / spill / erosion risks. */
export function keyQcWarnings(key: KeySpec): KeyQcWarning[] {
  const k = sanitizeKey(key);
  const warnings: KeyQcWarning[] = [];
  if (k.mode === "luma") {
    if ((k.tolerance ?? 0) < 0.02) warnings.push({ code: "key_fringe", severity: "warn", message: "lumakey tolerance is very tight — expect a hard fringe around the subject" });
    if ((k.softness ?? 0) > 0.5) warnings.push({ code: "key_ghosting", severity: "warn", message: "lumakey softness > 0.5 makes dark subject areas semi-transparent" });
    if ((k.threshold ?? 0) > 0.9) warnings.push({ code: "key_erosion", severity: "warn", message: "lumakey threshold near 1 keys out most of the frame" });
    return warnings;
  }
  const sim = k.similarity ?? 0.1, blend = k.blend ?? 0;
  if (sim < 0.03) warnings.push({ code: "key_fringe", severity: "warn", message: `similarity ${sim} is very tight — uneven screen will leave a colour fringe; try 0.08–0.2` });
  if (sim > 0.45) warnings.push({ code: "key_erosion", severity: "warn", message: `similarity ${sim} is aggressive — subject colours near the key will be eaten away` });
  if (blend <= 0) warnings.push({ code: "key_hard_edge", severity: "warn", message: "blend 0 gives a hard, aliased key edge; 0.03–0.1 usually looks cleaner" });
  if (blend > 0.4) warnings.push({ code: "key_ghosting", severity: "warn", message: `blend ${blend} makes much of the subject semi-transparent` });
  const rgb = keyColorRgb(k.color);
  const saturation = Math.max(...rgb) - Math.min(...rgb);
  if (saturation > 120 && (k.spill ?? 0) <= 0) {
    warnings.push({ code: "key_spill", severity: "warn", message: "saturated key colour with spill suppression off — expect colour spill on hair/edges" });
  }
  if (saturation < 32) warnings.push({ code: "key_unsaturated", severity: "warn", message: "key colour is near-grey; chroma keys work best on a saturated green/blue screen" });
  return warnings;
}

/** Pure QC heuristics for a mask spec. */
export function maskQcWarnings(mask: ShapeMask, width: number, height: number): KeyQcWarning[] {
  const m = sanitizeMask(mask);
  const warnings: KeyQcWarning[] = [];
  if (m.kind === "polygon" && (m.points?.length ?? 0) < 3) {
    warnings.push({ code: "mask_polygon_points", severity: "error", message: "polygon mask needs at least 3 points; it will hide the whole clip" });
  }
  if ((m.featherPx ?? 0) > Math.min(width, height) / 2) {
    warnings.push({ code: "mask_feather_huge", severity: "warn", message: "feather is larger than half the frame — mask will be a soft wash, not a shape" });
  }
  if (m.kind !== "polygon") {
    const cx = (m.x ?? 0) + (m.w ?? 0) / 2, cy = (m.y ?? 0) + (m.h ?? 0) / 2;
    if (cx < 0 || cx > 1 || cy < 0 || cy > 1) {
      warnings.push({ code: "mask_off_frame", severity: "warn", message: "mask centre is outside the frame" });
    }
    if ((m.w ?? 0) * width < 4 || (m.h ?? 0) * height < 4) {
      warnings.push({ code: "mask_tiny", severity: "warn", message: "mask is only a few pixels across at output size" });
    }
  }
  return warnings;
}

export interface KeySampleStats {
  /** Fraction of pixels fully transparent / semi-transparent / opaque. */
  transparent: number; partial: number; opaque: number;
  /** Mean dominant-key-channel excess (0..1) over opaque pixels: spill. */
  spillScore: number;
  warnings: KeyQcWarning[];
}

/**
 * Analyse keyed RGBA pixels (e.g. one decoded frame) for fringe/spill QC:
 * lots of partial alpha = fringe/ghosting; dominant-channel excess in the
 * opaque subject = residual spill.
 */
export function analyzeKeySamples(rgba: Uint8Array, key: KeySpec): KeySampleStats {
  const k = sanitizeKey(key);
  const pixels = Math.floor(rgba.length / 4);
  if (pixels === 0) return { transparent: 0, partial: 0, opaque: 0, spillScore: 0, warnings: [] };
  const rgb = keyColorRgb(k.color);
  const dom = rgb.indexOf(Math.max(...rgb));
  let transparent = 0, partial = 0, opaque = 0, spillSum = 0;
  for (let i = 0; i < pixels; i++) {
    const a = rgba[i * 4 + 3];
    if (a < 8) { transparent++; continue; }
    if (a < 247) { partial++; continue; }
    opaque++;
    const others = [0, 1, 2].filter((c) => c !== dom).map((c) => rgba[i * 4 + c]);
    spillSum += Math.max(0, rgba[i * 4 + dom] - Math.max(...others)) / 255;
  }
  const stats: KeySampleStats = {
    transparent: transparent / pixels,
    partial: partial / pixels,
    opaque: opaque / pixels,
    spillScore: opaque ? spillSum / opaque : 0,
    warnings: [],
  };
  if (stats.partial > 0.25) stats.warnings.push({ code: "key_fringe_pixels", severity: "warn", message: `${Math.round(stats.partial * 100)}% of pixels are semi-transparent — fringe/ghosting; lower blend or similarity` });
  if (stats.spillScore > 0.12) stats.warnings.push({ code: "key_spill_pixels", severity: "warn", message: `opaque subject carries key-colour spill (score ${stats.spillScore.toFixed(2)}); raise spill suppression` });
  if (stats.transparent < 0.02 && k.mode !== "luma") stats.warnings.push({ code: "key_no_screen", severity: "warn", message: "almost nothing keyed out — check the key colour matches the screen" });
  if (stats.opaque < 0.02) stats.warnings.push({ code: "key_all_transparent", severity: "error", message: "almost everything keyed out — similarity is far too high or colour is wrong" });
  return stats;
}
