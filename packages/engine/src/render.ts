/**
 * TimelineIR -> MP4 renderer.
 *
 * Model (v1, deliberately explicit):
 * - The first non-muted video track is the picture track; its clips are laid
 *   out sequentially by startMs (gaps become black). Additional video tracks
 *   are not composited yet — see caveats in the engine README/report.
 * - Embedded audio of picture clips plus every clip on audio tracks is mixed
 *   (gainDb honoured, clips delayed to startMs). Tracks/clips whose name or
 *   label matches /music|bgm|score/i are the "music" stem; everything else
 *   is "dialogue". With ducking enabled the music stem is sidechain-
 *   compressed by the dialogue stem.
 * - Captions come from caption-track clips and clip.caption on picture
 *   clips, burned in via a generated ASS file (default) or drawtext.
 * - Grades (ColourIR) map to eq + colorbalance (+ colortemperature, lut3d).
 */
import { mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Asset, Clip, ColourIR, TimelineIR, Track } from "../../core-ir/src/types.ts";
import {
  EngineError, FFMPEG, assertReadableFile, ensureParentDir, escapeFilterValue,
  localPath, probe, progressLine, run,
} from "./ffmpeg.ts";

export type Aspect = "9:16" | "1:1" | "16:9" | "4:5";
export const ASPECTS: Record<Aspect, [number, number]> = {
  "9:16": [9, 16], "1:1": [1, 1], "16:9": [16, 9], "4:5": [4, 5],
};

const even = (n: number) => Math.max(2, Math.round(n / 2) * 2);

/**
 * Output size for an aspect variant, preserving the timeline's long edge
 * (so a 320x180 timeline yields a 102x180-ish 9:16, a 1920x1080 timeline
 * yields 1080x1920). Explicit width/height in the request wins over this.
 */
export function dimensionsForAspect(
  timeline: TimelineIR, aspect: Aspect | { w: number; h: number },
): { width: number; height: number } {
  const [aw, ah] = typeof aspect === "string" ? ASPECTS[aspect] : [aspect.w, aspect.h];
  const longEdge = Math.max(timeline.width, timeline.height);
  if (aw >= ah) return { width: even(longEdge), height: even((longEdge * ah) / aw) };
  return { width: even((longEdge * aw) / ah), height: even(longEdge) };
}

export interface DuckingOptions {
  enabled?: boolean;
  /** Sidechain threshold 0..1 (default 0.02), ratio (default 8), attack/release ms. */
  threshold?: number; ratio?: number; attackMs?: number; releaseMs?: number;
}

export interface RenderRequest {
  timeline: TimelineIR;
  assets: Asset[];
  grades?: ColourIR[];
  outputPath: string;
  aspect?: Aspect;
  width?: number;
  height?: number;
  /** How picture fills a differently-shaped frame. Default "crop" for variants, "pad" otherwise. */
  fit?: "crop" | "pad";
  padColor?: string;
  /** Focal point 0..1 for crop fit; per-clip reframe.focalX/Y keyframes override. */
  focal?: { x: number; y: number };
  captions?: "ass" | "drawtext" | "none";
  fontFile?: string;
  /** Explicit .cube LUT applied to every picture clip (grade LUTs also apply per clip). */
  lutPath?: string;
  ducking?: DuckingOptions;
  crf?: number;
  preset?: string;
  audioBitrateKbps?: number;
}

export interface RenderResult {
  path: string; width: number; height: number; durationMs: number;
  videoClips: number; audioClips: number; captions: number; aspect?: Aspect;
}

export interface RenderHooks {
  signal?: AbortSignal;
  onProgress?: (pct: number) => void;
}

interface CaptionCue { text: string; startMs: number; endMs: number }

/** The picture track the renderer uses: first unmuted video track with clips. */
export function pictureTrackOf(timeline: TimelineIR): Track | undefined {
  return timeline.tracks.find((t) => t.kind === "video" && !t.muted && t.clips.length > 0);
}

export function collectCaptions(timeline: TimelineIR): CaptionCue[] {
  const cues: CaptionCue[] = [];
  const picture = pictureTrackOf(timeline);
  for (const track of timeline.tracks) {
    if (track.muted) continue;
    // Clip captions only from the rendered picture track; captions on
    // ignored video tracks must not be burned into the output.
    if (track.kind !== "caption" && track !== picture) continue;
    for (const clip of track.clips) {
      const text = clip.caption?.text?.trim();
      if (text) {
        cues.push({ text, startMs: clip.startMs, endMs: clip.startMs + clip.durationMs });
      }
    }
  }
  return cues.sort((a, b) => a.startMs - b.startMs);
}

function assTime(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return `${h}:${String(m).padStart(2, "0")}:${sec.toFixed(2).padStart(5, "0")}`;
}

/** Pure: build an ASS subtitle document with bottom safe-area margins. */
export function captionsToAss(cues: CaptionCue[], width: number, height: number): string {
  const fontSize = Math.max(14, Math.round(height * 0.045));
  const marginV = Math.round(height * 0.08);
  const marginH = Math.round(width * 0.06);
  const lines = [
    "[Script Info]", "ScriptType: v4.00+", `PlayResX: ${width}`, `PlayResY: ${height}`, "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, BackColour, Bold, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV",
    `Style: Default,Arial,${fontSize},&H00FFFFFF,&H80000000,-1,1,2,1,2,${marginH},${marginH},${marginV}`,
    "", "[Events]",
    "Format: Layer, Start, End, Style, Text",
  ];
  for (const cue of cues) {
    const text = cue.text.replace(/[{}\r\n]+/g, " ").trim();
    if (text) lines.push(`Dialogue: 0,${assTime(cue.startMs)},${assTime(cue.endMs)},Default,${text}`);
  }
  return lines.join("\n") + "\n";
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const avg = (rgb: [number, number, number]) => (rgb[0] + rgb[1] + rgb[2]) / 3;

/**
 * ColourIR -> filter chain fragment. CDL slope/offset/power approximate to
 * eq contrast/brightness/gamma, saturation to eq saturation, wheels to
 * colorbalance shadows(lift)/midtones(gamma)/highlights(gain). Returns
 * filters to append in a chain; a LUT with intensity < 1 needs split/blend
 * and is returned via `lut` for the caller to wire with labels.
 */
export function gradeFilters(grade: ColourIR | undefined): { filters: string[]; lutAssetId?: string; lutIntensity: number } {
  if (!grade) return { filters: [], lutIntensity: 1 };
  const { slope, offset, power, saturation } = grade.cdl;
  const filters: string[] = [
    `eq=contrast=${clamp(avg(slope), 0.2, 3).toFixed(3)}:brightness=${clamp(avg(offset), -1, 1).toFixed(3)}` +
    `:gamma=${clamp(1 / Math.max(0.2, avg(power)), 0.1, 10).toFixed(3)}:saturation=${clamp(saturation, 0, 3).toFixed(3)}`,
  ];
  if (grade.wheels) {
    const w = grade.wheels;
    const bal = (rgb: [number, number, number], centre: number) =>
      rgb.map((v) => clamp(v - centre, -1, 1).toFixed(3)).join(":");
    // lift is centred at 0, gamma/gain at 1 in the wheels model.
    const [rs, gs, bs] = bal(w.lift, 0).split(":");
    const [rm, gm, bm] = bal(w.gamma, 1).split(":");
    const [rh, gh, bh] = bal(w.gain, 1).split(":");
    filters.push(`colorbalance=rs=${rs}:gs=${gs}:bs=${bs}:rm=${rm}:gm=${gm}:bm=${bm}:rh=${rh}:gh=${gh}:bh=${bh}`);
  }
  if (grade.temperature) {
    // ColourIR temperature is a -100..100 warm/cool offset around 6500K.
    const kelvin = Math.round(clamp(6500 + grade.temperature * 30, 1000, 40000));
    filters.push(`colortemperature=temperature=${kelvin}`);
  }
  return { filters, lutAssetId: grade.lut?.assetId, lutIntensity: clamp(grade.lut?.intensity ?? 1, 0, 1) };
}

interface FocalPoint { atMs: number; value: number; hold: boolean }

/** Sorted, de-duplicated (last wins per time) focal keyframes for one axis. */
function focalPoints(clip: Clip, property: string, fallback: number): FocalPoint[] {
  const byTime = new Map<number, FocalPoint>();
  for (const kf of clip.keyframes ?? []) {
    if (kf.property === property && typeof kf.value === "number" && Number.isFinite(kf.value)) {
      const atMs = Math.max(0, kf.atMs);
      byTime.set(atMs, { atMs, value: clamp(kf.value, 0, 1), hold: kf.easing === "hold" });
    }
  }
  const points = [...byTime.values()].sort((a, b) => a.atMs - b.atMs);
  if (points.length === 0) return [{ atMs: 0, value: clamp(fallback, 0, 1), hold: false }];
  // Cap expression size on dense tracker data by even downsampling.
  if (points.length > 64) {
    const step = (points.length - 1) / 63;
    return Array.from({ length: 64 }, (_, i) => points[Math.round(i * step)]);
  }
  return points;
}

/** Pure: focal value at clip-relative time (linear, or hold). Exported for tests. */
export function focalValueAt(points: FocalPoint[], atMs: number): number {
  if (atMs <= points[0].atMs) return points[0].value;
  for (let i = 1; i < points.length; i++) {
    if (atMs < points[i].atMs) {
      const prev = points[i - 1], next = points[i];
      if (prev.hold) return prev.value;
      const f = (atMs - prev.atMs) / Math.max(1, next.atMs - prev.atMs);
      return prev.value + (next.value - prev.value) * f;
    }
  }
  return points[points.length - 1].value;
}

/**
 * ffmpeg expression (in `t`, clip-relative seconds after trim+setpts) for
 * one focal axis: piecewise-linear between keyframes, held at the ends.
 * Animated tracker keyframes are honoured, not collapsed to the last one.
 */
export function focalExpression(points: FocalPoint[]): string {
  if (points.length === 1) return points[0].value.toFixed(4);
  let expr = points[points.length - 1].value.toFixed(4);
  for (let i = points.length - 1; i >= 1; i--) {
    const prev = points[i - 1], next = points[i];
    const t0 = (prev.atMs / 1000).toFixed(3), t1 = (next.atMs / 1000).toFixed(3);
    const segment = prev.hold
      ? prev.value.toFixed(4)
      : `${prev.value.toFixed(4)}+(${(next.value - prev.value).toFixed(4)})*(t-${t0})/${Math.max(0.001, (next.atMs - prev.atMs) / 1000).toFixed(3)}`;
    expr = `if(lt(t\\,${t1})\\,${segment}\\,${expr})`;
  }
  return expr;
}

/**
 * Aspect recorded by reframe.aspectW/H keyframes (variant ops), so a
 * timeline carrying variant ops renders at the variant aspect/fit even
 * without an explicit aspect in the render request.
 */
export function aspectFromKeyframes(timeline: TimelineIR): { w: number; h: number } | undefined {
  const track = pictureTrackOf(timeline);
  let w: number | undefined, h: number | undefined;
  for (const clip of track?.clips ?? []) {
    for (const kf of clip.keyframes ?? []) {
      if (typeof kf.value !== "number" || !(kf.value > 0)) continue;
      if (kf.property === "reframe.aspectW") w = kf.value;
      if (kf.property === "reframe.aspectH") h = kf.value;
    }
    if (w && h) return { w, h };
  }
  return undefined;
}

/**
 * Pure: crop offset (px) centring a source-frame focal fraction in the
 * crop window, clamped to the frame. Focal 0.5 -> centred; focal at an
 * edge -> window flush to that edge. (Using the focal fraction directly
 * as the offset fraction does NOT centre off-centre subjects.)
 */
export function cropOffsetPx(framePx: number, cropPx: number, focalFraction: number): number {
  return Math.max(0, Math.min(framePx - cropPx, focalFraction * framePx - cropPx / 2));
}

/** Opacity over black: full eq brightness range, opacity 0 -> black. */
export function opacityBrightness(opacity: number): number {
  return 0 - (1 - clamp(opacity, 0, 1));
}

export function fitFilter(
  width: number, height: number, fit: "crop" | "pad",
  focal: { x: string; y: string }, padColor: string,
): string {
  if (fit === "crop") {
    // x = clamp(focalX*in_w - W/2, 0, in_w-W), evaluated per frame so
    // animated focal expressions move the crop with the subject.
    const x = `max(0\\,min(in_w-${width}\\,in_w*(${focal.x})-${width / 2}))`;
    const y = `max(0\\,min(in_h-${height}\\,in_h*(${focal.y})-${height / 2}))`;
    return `scale=${width}:${height}:force_original_aspect_ratio=increase,` +
      `crop=${width}:${height}:${x}:${y}`;
  }
  return `scale=${width}:${height}:force_original_aspect_ratio=decrease,` +
    `pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=${padColor}`;
}

const MUSIC_RE = /music|bgm|score|soundtrack/i;
const sec = (ms: number) => (Math.max(0, ms) / 1000).toFixed(3);

export async function renderTimeline(req: RenderRequest, hooks: RenderHooks = {}): Promise<RenderResult> {
  const { timeline } = req;
  if (!timeline || !Array.isArray(timeline.tracks)) throw new EngineError("invalid_timeline", "timeline.tracks must be an array");
  if (!Array.isArray(req.assets)) throw new EngineError("invalid_assets", "assets must be an array");
  const output = await ensureParentDir(req.outputPath);
  if (!/\.(mp4|mov|mkv|webm)$/i.test(output)) {
    throw new EngineError("invalid_output", "outputPath must end in .mp4/.mov/.mkv/.webm");
  }
  const kfAspect = !(req.width && req.height) && !req.aspect
    ? aspectFromKeyframes(timeline) : undefined;
  const dims = req.width && req.height
    ? { width: req.width, height: req.height }
    : req.aspect
      ? dimensionsForAspect(timeline, req.aspect)
      : kfAspect
        ? dimensionsForAspect(timeline, kfAspect)
        : { width: req.width ?? timeline.width, height: req.height ?? timeline.height };
  const width = even(dims.width), height = even(dims.height);
  const fps = clamp(Math.round(timeline.fps || 30), 1, 120);
  const fit = req.fit ?? (req.aspect || kfAspect ? "crop" : "pad");
  const padColor = /^[a-zA-Z0-9#]+$/.test(req.padColor ?? "") ? (req.padColor as string) : "black";
  const assetById = new Map(req.assets.map((a) => [a.id, a]));
  const gradeById = new Map((req.grades ?? []).map((g) => [g.id, g]));

  const pictureTrack: Track | undefined = pictureTrackOf(timeline);
  const pictureClips = [...(pictureTrack?.clips ?? [])].sort((a, b) => a.startMs - b.startMs);
  const audioClips: { clip: Clip; track: Track }[] = [];
  for (const track of timeline.tracks) {
    if (track.kind !== "audio" || track.muted) continue;
    for (const clip of track.clips) audioClips.push({ clip, track });
  }
  // Output length spans every timeline clip (as timelineDurationMs does),
  // so captions extending past the last picture/audio clip are not cut off.
  const totalMs = Math.max(0,
    ...timeline.tracks.flatMap((t) => t.clips.map((c) => c.startMs + c.durationMs)));
  if (totalMs <= 0) throw new EngineError("empty_timeline", "timeline has no clips with duration");
  for (const clip of [...pictureClips, ...audioClips.map(({ clip }) => clip)]) {
    if (!Number.isFinite(clip.startMs) || !Number.isFinite(clip.durationMs)
        || clip.startMs < 0 || clip.durationMs <= 0) {
      throw new EngineError("invalid_clip",
        `clip "${clip.id}" has invalid startMs/durationMs (${clip.startMs}/${clip.durationMs})`);
    }
  }
  // The picture track is concatenated sequentially; overlapping clips
  // would be shifted end-to-end and truncated by -t. Reject instead of
  // silently misplacing them (compositing is not supported in v1).
  for (let i = 1; i < pictureClips.length; i++) {
    const prev = pictureClips[i - 1], next = pictureClips[i];
    if (next.startMs < prev.startMs + prev.durationMs) {
      throw new EngineError("overlapping_clips",
        `picture clips "${prev.id}" and "${next.id}" overlap on track "${pictureTrack?.id}"; ` +
        "overlapping picture clips are not composited yet — trim or move one");
    }
  }

  // Resolve + validate every referenced asset up front (fail before spawning).
  const resolveAsset = async (clip: Clip): Promise<{ asset: Asset; path: string }> => {
    const asset = clip.assetId ? assetById.get(clip.assetId) : undefined;
    if (!asset) throw new EngineError("asset_not_found", `clip "${clip.id}" references unknown asset "${clip.assetId}"`);
    return { asset, path: await assertReadableFile(asset.uri) };
  };
  const picture: { clip: Clip; asset: Asset; path: string; hasAudio: boolean }[] = [];
  for (const clip of pictureClips) {
    const { asset, path } = await resolveAsset(clip);
    let hasAudio = false;
    if (asset.kind !== "image") {
      // A probe failure is not "no audio": propagate it rather than
      // silently dropping the clip's embedded audio from the render.
      hasAudio = (await probe(path, { signal: hooks.signal })).hasAudio;
    }
    picture.push({ clip, asset, path, hasAudio });
  }
  const audio: { clip: Clip; track: Track; asset: Asset; path: string }[] = [];
  for (const { clip, track } of audioClips) {
    const { asset, path } = await resolveAsset(clip);
    audio.push({ clip, track, asset, path });
  }
  let globalLut: string | undefined;
  if (req.lutPath) {
    globalLut = await assertReadableFile(req.lutPath);
    if (!/\.cube$/i.test(globalLut)) throw new EngineError("invalid_lut", "lutPath must be a .cube file");
  }

  {
    const inputPaths = new Set<string>([
      ...picture.map((x) => x.path), ...audio.map((x) => x.path),
      ...(globalLut ? [globalLut] : []),
      ...[...gradeById.values()]
        .map((g) => g.lut?.assetId ? assetById.get(g.lut.assetId)?.uri : undefined)
        .filter((u): u is string => Boolean(u))
        .map((u) => localPath(u)),
    ]);
    let outputReal = output;
    let outputStat: { dev: number; ino: number } | undefined;
    try { outputReal = await realpath(output); outputStat = await stat(output); } catch { /* new file */ }
    for (const input of inputPaths) {
      let same = input === output || input === outputReal;
      if (!same && outputStat) {
        try {
          const [inputReal, inputStat] = await Promise.all([realpath(input), stat(input)]);
          same = inputReal === outputReal
            || (inputStat.dev === outputStat.dev && inputStat.ino === outputStat.ino);
        } catch { /* input already validated readable */ }
      }
      if (same) {
        throw new EngineError("output_overwrites_input",
          `outputPath "${output}" resolves to input asset "${input}"; refusing destructive in-place render`);
      }
    }
  }

  // Inputs: shared per asset path, except images (looped per clip).
  const inputArgs: string[] = [];
  const inputIndexByPath = new Map<string, number>();
  let inputCount = 0;
  const inputFor = (path: string): number => {
    const existing = inputIndexByPath.get(path);
    if (existing !== undefined) return existing;
    inputArgs.push("-i", path);
    inputIndexByPath.set(path, inputCount);
    return inputCount++;
  };
  const imageInputFor = (path: string, durationMs: number): number => {
    inputArgs.push("-loop", "1", "-framerate", String(fps), "-t", sec(durationMs), "-i", path);
    return inputCount++;
  };

  const graph: string[] = [];
  const videoLabels: string[] = [];
  let cursorMs = 0;
  const addBlack = (durationMs: number) => {
    if (durationMs <= 0) return;
    const label = `v${videoLabels.length}`;
    graph.push(`color=c=black:s=${width}x${height}:r=${fps}:d=${sec(durationMs)},format=yuv420p,setsar=1[${label}]`);
    videoLabels.push(label);
  };

  for (const { clip, asset, path } of picture) {
    if (clip.startMs > cursorMs) addBlack(clip.startMs - cursorMs);
    const idx = asset.kind === "image" ? imageInputFor(path, clip.durationMs) : inputFor(path);
    const label = `v${videoLabels.length}`;
    const inMs = clip.inMs ?? 0;
    const grade = clip.gradeId ? gradeById.get(clip.gradeId) : undefined;
    const { filters, lutAssetId, lutIntensity } = gradeFilters(grade);
    let lut = globalLut;
    if (lutAssetId) {
      const lutAsset = assetById.get(lutAssetId);
      if (lutAsset) lut = await assertReadableFile(lutAsset.uri);
    }
    const chain = [
      `trim=start=${sec(inMs)}:end=${sec(inMs + clip.durationMs)}`,
      "setpts=PTS-STARTPTS",
      fitFilter(width, height, fit, {
        x: focalExpression(focalPoints(clip, "reframe.focalX", req.focal?.x ?? 0.5)),
        y: focalExpression(focalPoints(clip, "reframe.focalY", req.focal?.y ?? 0.5)),
      }, padColor),
      `fps=${fps}`, "setsar=1", ...filters,
    ];
    if (clip.opacity !== undefined && clip.opacity < 1) {
      // No compositing in v1: opacity over black approximated by darkening
      // across the FULL brightness range, so opacity 0 is actually black.
      chain.push(`eq=brightness=${opacityBrightness(clip.opacity).toFixed(3)}`);
    }
    if (lut && lutIntensity >= 0.999) {
      chain.push(`lut3d=file='${escapeFilterValue(lut)}'`, "format=yuv420p");
      graph.push(`[${idx}:v]${chain.join(",")}[${label}]`);
    } else if (lut && lutIntensity > 0) {
      graph.push(`[${idx}:v]${chain.join(",")},split[${label}base][${label}lut]`);
      graph.push(`[${label}lut]lut3d=file='${escapeFilterValue(lut)}'[${label}graded]`);
      graph.push(`[${label}base][${label}graded]blend=all_mode=normal:all_opacity=${lutIntensity.toFixed(3)},format=yuv420p[${label}]`);
    } else {
      chain.push("format=yuv420p");
      graph.push(`[${idx}:v]${chain.join(",")}[${label}]`);
    }
    videoLabels.push(label);
    cursorMs = Math.max(cursorMs, clip.startMs + clip.durationMs);
  }
  if (cursorMs < totalMs) addBlack(totalMs - cursorMs);
  if (videoLabels.length === 0) addBlack(totalMs);

  let videoOut = videoLabels[0];
  if (videoLabels.length > 1) {
    graph.push(`${videoLabels.map((l) => `[${l}]`).join("")}concat=n=${videoLabels.length}:v=1:a=0[vcat]`);
    videoOut = "vcat";
  }

  // Captions.
  const cues = req.captions === "none" ? [] : collectCaptions(timeline);
  const tmp = await mkdtemp(join(tmpdir(), "10xeditor-render-"));
  try {
    if (cues.length > 0 && (req.captions ?? "ass") === "ass") {
      const assPath = join(tmp, "captions.ass");
      await writeFile(assPath, captionsToAss(cues, width, height), "utf8");
      graph.push(`[${videoOut}]subtitles=filename='${escapeFilterValue(assPath)}'[vcap]`);
      videoOut = "vcap";
    } else if (cues.length > 0) {
      const fontSize = Math.max(14, Math.round(height * 0.045));
      const filters: string[] = [];
      for (let i = 0; i < cues.length; i++) {
        const textPath = join(tmp, `caption-${i}.txt`);
        await writeFile(textPath, cues[i].text, "utf8");
        const font = req.fontFile ? `:fontfile='${escapeFilterValue(localPath(req.fontFile))}'` : "";
        filters.push(
          `drawtext=textfile='${escapeFilterValue(textPath)}'${font}:fontsize=${fontSize}:fontcolor=white` +
          `:borderw=2:bordercolor=black:x=(w-text_w)/2:y=h-text_h-${Math.round(height * 0.08)}` +
          `:enable='between(t,${sec(cues[i].startMs)},${sec(cues[i].endMs)})'`);
      }
      graph.push(`[${videoOut}]${filters.join(",")}[vcap]`);
      videoOut = "vcap";
    }

    // Audio stems.
    const dialogue: string[] = [], music: string[] = [];
    let audioSeq = 0;
    const addAudio = (path: string, clip: Clip, isMusic: boolean) => {
      const idx = inputFor(path);
      const label = `a${audioSeq++}`;
      const inMs = clip.inMs ?? 0;
      const gain = clip.gainDb ? `,volume=${clamp(clip.gainDb, -60, 24).toFixed(2)}dB` : "";
      const delay = Math.max(0, Math.round(clip.startMs));
      graph.push(
        `[${idx}:a]atrim=start=${sec(inMs)}:end=${sec(inMs + clip.durationMs)},asetpts=PTS-STARTPTS,` +
        `aresample=48000,aformat=channel_layouts=stereo${gain},adelay=${delay}|${delay}[${label}]`);
      (isMusic ? music : dialogue).push(label);
    };
    for (const { clip, path, hasAudio } of picture) {
      if (hasAudio) addAudio(path, clip, MUSIC_RE.test(clip.label ?? ""));
    }
    for (const { clip, track, path } of audio) {
      addAudio(path, clip, MUSIC_RE.test(track.name) || MUSIC_RE.test(clip.label ?? ""));
    }

    const mixStem = (labels: string[], out: string) => {
      if (labels.length === 1) graph.push(`[${labels[0]}]anull[${out}]`);
      else graph.push(`${labels.map((l) => `[${l}]`).join("")}amix=inputs=${labels.length}:duration=longest:normalize=0[${out}]`);
    };
    let audioOut: string;
    if (dialogue.length === 0 && music.length === 0) {
      graph.push(`anullsrc=r=48000:cl=stereo,atrim=0:${sec(totalMs)}[aout]`);
      audioOut = "aout";
    } else if (req.ducking?.enabled && dialogue.length > 0 && music.length > 0) {
      mixStem(dialogue, "dlg");
      mixStem(music, "mus");
      const d = req.ducking;
      graph.push("[dlg]asplit=2[dlgout][dlgside]");
      graph.push(
        `[mus][dlgside]sidechaincompress=threshold=${clamp(d.threshold ?? 0.02, 0.0001, 1)}` +
        `:ratio=${clamp(d.ratio ?? 8, 1, 20)}:attack=${clamp(d.attackMs ?? 20, 0.01, 2000)}` +
        `:release=${clamp(d.releaseMs ?? 300, 0.01, 9000)}[musduck]`);
      graph.push("[dlgout][musduck]amix=inputs=2:duration=longest:normalize=0[aout]");
      audioOut = "aout";
    } else {
      mixStem([...dialogue, ...music], "aout");
      audioOut = "aout";
    }

    const preset = /^[a-z]+$/.test(req.preset ?? "") ? (req.preset as string) : "medium";
    const ext = output.slice(output.lastIndexOf(".") + 1).toLowerCase();
    const crf = clamp(Math.round(req.crf ?? 18), 0, 51);
    const audioKbps = `${clamp(Math.round(req.audioBitrateKbps ?? 192), 32, 512)}k`;
    // Codecs/muxer flags per container: WebM needs VP9+Opus (no faststart),
    // Matroska takes H.264+AAC but not MP4 movflags.
    const codecArgs = ext === "webm"
      ? ["-c:v", "libvpx-vp9", "-crf", String(clamp(crf + 12, 0, 63)), "-b:v", "0",
         "-deadline", preset === "ultrafast" || preset === "veryfast" ? "realtime" : "good",
         "-cpu-used", preset === "ultrafast" ? "8" : "2", "-pix_fmt", "yuv420p",
         "-c:a", "libopus", "-b:a", audioKbps, "-ar", "48000"]
      : ["-c:v", "libx264", "-preset", preset, "-crf", String(crf),
         "-pix_fmt", "yuv420p",
         "-c:a", "aac", "-b:a", audioKbps, "-ar", "48000",
         ...(ext === "mp4" || ext === "mov" ? ["-movflags", "+faststart"] : [])];
    const args = [
      "-y", "-v", "error", "-progress", "pipe:1",
      ...inputArgs,
      "-filter_complex", graph.join(";"),
      "-map", `[${videoOut}]`, "-map", `[${audioOut}]`,
      "-t", sec(totalMs), "-r", String(fps),
      ...codecArgs, output,
    ];
    hooks.onProgress?.(0);
    await run(FFMPEG, args, { signal: hooks.signal, onStdoutLine: progressLine(totalMs, hooks.onProgress) });
    hooks.onProgress?.(100);
  } finally {
    await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
  }

  const info = await probe(output).catch(() => undefined);
  return {
    path: output, width, height,
    durationMs: info?.durationMs ?? totalMs,
    videoClips: picture.length,
    audioClips: audio.length,
    captions: cues.length,
    aspect: req.aspect,
  };
}
