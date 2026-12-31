/**
 * Multicam podcast: angle model, audio sync by cross-correlation,
 * speaker-based auto-cut planning, and export to core-ir timeline ops.
 *
 * Pure module (no Node/ffmpeg imports) so the studio panel uses the
 * exact same planner the daemon will. Decoding angle audio to an
 * envelope lives in multicam-decode.ts.
 *
 * Sync convention: angle.syncOffsetMs is added to that angle's local
 * time to get master-timeline time (master = local + syncOffsetMs).
 * A camera that started 2 s after the reference has offset +2000.
 *
 * Auto-cut defaults follow the podcast craft budget
 * (packages/craft presets): min shot 2.5 s, at most 8 cuts/min,
 * ~450 ms switch delay so breaths and false starts don't steal the
 * camera. Restraint is the point: a backchannel "yeah" is not a cut.
 */
import type { Op } from "../../core-ir/src/types.ts";

export type AngleKind = "speaker" | "wide" | "detail" | "screen";

export interface MulticamAngle {
  id: string;
  label: string;
  assetId?: string;
  kind: AngleKind;
  /** Speaker this angle frames, for kind:"speaker". */
  speakerId?: string;
  durationMs?: number;
  /** master = local + syncOffsetMs. 0 for the reference angle. */
  syncOffsetMs: number;
  /** Correlation score 0..1 from the last sync, when known. */
  syncScore?: number;
}

export interface MulticamProject {
  angles: MulticamAngle[];
  referenceAngleId?: string;
  /** Master-timeline duration; derived from angles when omitted. */
  durationMs?: number;
}

export interface SpeakerSegment {
  speakerId: string;
  startMs: number;
  endMs: number;
  /** 0..1 relative energy/loudness, when known. */
  energy?: number;
  confidence?: number;
  source?: "diarization" | "energy" | "manual";
}

/* ---------------- envelopes + cross-correlation sync ---------------- */

export interface Envelope {
  /** RMS (or peak) amplitude per hop, linear 0..~1. */
  samples: number[];
  hopMs: number;
}

/** Pure: RMS envelope of mono PCM (float -1..1 or int16 range). */
export function pcmToEnvelope(
  pcm: ArrayLike<number>, sampleRate: number, hopMs = 10,
): Envelope {
  const hop = Math.max(1, Math.round(sampleRate * hopMs / 1000));
  const samples: number[] = [];
  const scale = pcm.length && Math.abs(pcm[0]) > 1.5 ? 1 / 32768 : 1;
  for (let start = 0; start < pcm.length; start += hop) {
    let sum = 0, n = 0;
    for (let i = start; i < Math.min(pcm.length, start + hop); i++) {
      const v = pcm[i] * scale;
      sum += v * v; n++;
    }
    samples.push(n ? Math.sqrt(sum / n) : 0);
  }
  return { samples, hopMs };
}

/** Log-ish compression: sync should match speech rhythm, not peaks. */
function prepared(samples: number[]): Float64Array {
  const out = new Float64Array(samples.length);
  let mean = 0;
  for (let i = 0; i < samples.length; i++) {
    out[i] = Math.log1p(Math.max(0, samples[i]) * 20);
    mean += out[i];
  }
  mean /= Math.max(1, samples.length);
  for (let i = 0; i < out.length; i++) out[i] -= mean;
  return out;
}

function fft(re: Float64Array, im: Float64Array, invert: boolean): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (invert ? 2 : -2) * Math.PI / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cwr = 1, cwi = 0;
      for (let j = 0; j < len / 2; j++) {
        const ur = re[i + j], ui = im[i + j];
        const vr = re[i + j + len / 2] * cwr - im[i + j + len / 2] * cwi;
        const vi = re[i + j + len / 2] * cwi + im[i + j + len / 2] * cwr;
        re[i + j] = ur + vr; im[i + j] = ui + vi;
        re[i + j + len / 2] = ur - vr; im[i + j + len / 2] = ui - vi;
        const nwr = cwr * wr - cwi * wi;
        cwi = cwr * wi + cwi * wr; cwr = nwr;
      }
    }
  }
  if (invert) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

export interface SyncResult {
  /** Add to b's local timestamps to align onto a's timeline. */
  offsetMs: number;
  lagSamples: number;
  /** Normalised correlation at the peak, -1..1. >0.3 is trustworthy. */
  score: number;
  /** Peak vs runner-up (outside ±5 hops): >1.5 = unambiguous. */
  peakRatio: number;
  /** Envelope resolution actually used (decimated for very long audio). */
  resolutionMs: number;
  reliable: boolean;
}

/**
 * Cross-correlate two envelopes (FFT-based, energy-normalised per lag)
 * and return the offset that aligns b onto a. Exact to one hop for
 * clean synthetic signals; speech envelopes land within a frame.
 */
export function crossCorrelateOffset(
  a: Envelope, b: Envelope,
  opts: { maxLagMs?: number; reliableScore?: number; minOverlapRatio?: number } = {},
): SyncResult {
  if (a.hopMs !== b.hopMs) {
    throw new Error(`envelope hop mismatch: ${a.hopMs}ms vs ${b.hopMs}ms`);
  }
  // Decimate very long envelopes so the FFT stays bounded (~2^21).
  let hopMs = a.hopMs;
  let as = a.samples, bs = b.samples;
  while (as.length + bs.length > 2_000_000) {
    const decimate = (s: number[]) => {
      const out: number[] = [];
      for (let i = 0; i < s.length; i += 2) out.push(((s[i] ?? 0) + (s[i + 1] ?? 0)) / 2);
      return out;
    };
    as = decimate(as); bs = decimate(bs); hopMs *= 2;
  }
  const pa = prepared(as), pb = prepared(bs);
  let size = 1;
  while (size < pa.length + pb.length) size <<= 1;
  const ar = new Float64Array(size), ai = new Float64Array(size);
  const br = new Float64Array(size), bi = new Float64Array(size);
  ar.set(pa); br.set(pb);
  fft(ar, ai, false); fft(br, bi, false);
  // corr[L] = sum_i a[i+L]*b[i]  ==  IFFT( FFT(a) * conj(FFT(b)) )[L]
  for (let i = 0; i < size; i++) {
    const re = ar[i] * br[i] + ai[i] * bi[i];
    const im = ai[i] * br[i] - ar[i] * bi[i];
    ar[i] = re; ai[i] = im;
  }
  fft(ar, ai, true);
  // Prefix energies for per-lag normalisation.
  const prefix = (p: Float64Array) => {
    const out = new Float64Array(p.length + 1);
    for (let i = 0; i < p.length; i++) out[i + 1] = out[i] + p[i] * p[i];
    return out;
  };
  const ea = prefix(pa), eb = prefix(pb);
  const maxLag = Math.min(
    Math.floor((opts.maxLagMs ?? 120_000) / hopMs),
    Math.max(pa.length, pb.length),
  );
  let bestLag = 0, bestScore = -Infinity;
  const scores = new Map<number, number>();
  for (let lag = -maxLag; lag <= maxLag; lag++) {
    const i0 = Math.max(0, -lag);
    const i1 = Math.min(pb.length, pa.length - lag);
    // Tiny overlaps correlate spuriously; require a real shared span.
    const minOverlap = Math.max(32, Math.floor(Math.min(pa.length, pb.length) * (opts.minOverlapRatio ?? 0.2)));
    if (i1 - i0 < minOverlap) continue;
    const denom = Math.sqrt((ea[i1 + lag] - ea[i0 + lag]) * (eb[i1] - eb[i0]));
    if (denom === 0) continue;
    const raw = lag >= 0 ? ar[lag] : ar[size + lag];
    const score = raw / denom;
    scores.set(lag, score);
    if (score > bestScore) { bestScore = score; bestLag = lag; }
  }
  let runnerUp = 0;
  for (const [lag, score] of scores) {
    if (Math.abs(lag - bestLag) > 5 && score > runnerUp) runnerUp = score;
  }
  const score = bestScore === -Infinity ? 0 : bestScore;
  return {
    offsetMs: Math.round(bestLag * hopMs),
    lagSamples: bestLag,
    score: Math.round(score * 1000) / 1000,
    peakRatio: runnerUp > 0 ? Math.round((score / runnerUp) * 100) / 100 : Infinity,
    resolutionMs: hopMs,
    reliable: score >= (opts.reliableScore ?? 0.3)
      && (runnerUp <= 0 || score / runnerUp >= 1.25),
  };
}

/** Sync every angle's envelope against the reference angle's. */
export function syncAngles(
  project: MulticamProject,
  envelopes: Record<string, Envelope>,
  opts: { maxLagMs?: number } = {},
): { project: MulticamProject; results: (SyncResult & { angleId: string })[]; warnings: string[] } {
  const warnings: string[] = [];
  const reference = project.angles.find((x) => x.id === project.referenceAngleId)
    ?? project.angles[0];
  if (!reference) return { project, results: [], warnings: ["no angles to sync"] };
  const refEnv = envelopes[reference.id];
  if (!refEnv) {
    return { project, results: [], warnings: [`no audio envelope for reference angle "${reference.label}"`] };
  }
  const results: (SyncResult & { angleId: string })[] = [];
  const angles = project.angles.map((angle) => {
    if (angle.id === reference.id) return { ...angle, syncScore: 1 };
    const env = envelopes[angle.id];
    if (!env) {
      warnings.push(`no audio envelope for "${angle.label}"; offset left at ${angle.syncOffsetMs}ms`);
      return angle;
    }
    const r = crossCorrelateOffset(refEnv, env, opts);
    results.push({ ...r, angleId: angle.id });
    if (!r.reliable) {
      warnings.push(`"${angle.label}" sync score ${r.score} is weak — check the offset by ear before cutting`);
    }
    return {
      ...angle,
      syncOffsetMs: reference.syncOffsetMs + r.offsetMs,
      syncScore: r.score,
    };
  });
  return { project: { ...project, angles, referenceAngleId: reference.id }, results, warnings };
}

/* ------------- speaker activity from per-angle energy ------------- */

export interface AngleEnergy {
  angleId: string;
  speakerId: string;
  envelope: Envelope;
  /** Envelope t=0 in master time (the angle's sync offset). */
  offsetMs?: number;
}

/**
 * Derive speaker segments from per-angle mic energy: at each hop the
 * loudest angle wins if it clears an absolute floor and beats the
 * runner-up by `dominanceRatio` (bleed from the other mic must not
 * read as that speaker talking). Runs are merged across short gaps
 * and short blips dropped. This is activity detection, not
 * diarization — it needs one mic/angle per speaker to mean anything.
 */
export function segmentsFromAngleEnergy(
  inputs: AngleEnergy[],
  opts: { floorRms?: number; dominanceRatio?: number; minSegmentMs?: number; mergeGapMs?: number } = {},
): SpeakerSegment[] {
  if (inputs.length === 0) return [];
  const hopMs = inputs[0].envelope.hopMs;
  const floor = opts.floorRms ?? 0.02;
  const ratio = opts.dominanceRatio ?? 1.6;
  const minMs = opts.minSegmentMs ?? 350;
  const mergeGap = opts.mergeGapMs ?? 450;
  const length = Math.max(...inputs.map((x) =>
    x.envelope.samples.length + Math.round((x.offsetMs ?? 0) / hopMs)));
  const winner: (string | undefined)[] = new Array(length).fill(undefined);
  const energy: number[] = new Array(length).fill(0);
  for (let i = 0; i < length; i++) {
    let best: { speakerId: string; v: number } | undefined;
    let second = 0;
    for (const input of inputs) {
      const idx = i - Math.round((input.offsetMs ?? 0) / hopMs);
      const v = idx >= 0 && idx < input.envelope.samples.length
        ? input.envelope.samples[idx] : 0;
      if (!best || v > best.v) { second = best?.v ?? 0; best = { speakerId: input.speakerId, v }; }
      else if (v > second) second = v;
    }
    if (best && best.v >= floor && best.v >= second * ratio) {
      winner[i] = best.speakerId;
      energy[i] = best.v;
    }
  }
  const segments: SpeakerSegment[] = [];
  let start: number | undefined, speaker: string | undefined, peak = 0;
  const flush = (endIdx: number) => {
    if (start === undefined || !speaker) return;
    segments.push({
      speakerId: speaker, startMs: start * hopMs, endMs: endIdx * hopMs,
      energy: Math.min(1, Math.round(peak * 100) / 100),
      source: "energy",
    });
    start = undefined; speaker = undefined; peak = 0;
  };
  for (let i = 0; i <= length; i++) {
    const w = i < length ? winner[i] : undefined;
    if (w !== speaker) { flush(i); if (w) { start = i; speaker = w; } }
    if (w) peak = Math.max(peak, energy[i]);
  }
  const merged: SpeakerSegment[] = [];
  for (const seg of segments) {
    const prev = merged[merged.length - 1];
    if (prev && prev.speakerId === seg.speakerId && seg.startMs - prev.endMs <= mergeGap) {
      prev.endMs = seg.endMs;
      prev.energy = Math.max(prev.energy ?? 0, seg.energy ?? 0);
    } else merged.push({ ...seg });
  }
  return merged.filter((s) => s.endMs - s.startMs >= minMs);
}

/* ------------------------ auto-cut planner ------------------------ */

export type ShotReason = "speaker" | "reaction" | "wide" | "hold" | "overlap";

export interface MulticamShot {
  angleId: string;
  startMs: number;
  endMs: number;
  reason: ShotReason;
  speakerId?: string;
}

export interface AutoCutOptions {
  /** Podcast craft default 2500. */
  minShotMs?: number;
  /** Podcast craft default 8. */
  maxCutsPerMin?: number;
  /** Desired angle must persist this long before cutting. Default 450. */
  switchDelayMs?: number;
  /** Interjections shorter than this never steal the camera. Default 900. */
  backchannelMs?: number;
  /** Insert a listener/wide reaction after this long on one angle. Default 20000; 0 disables. */
  reactionAfterMs?: number;
  reactionShotMs?: number;
  /** Silence longer than this cuts to wide (if any). Default 4000. */
  longSilenceMs?: number;
  startAngleId?: string;
}

export interface AutoCutPlan {
  shots: MulticamShot[];
  cuts: number;
  cutsPerMin: number;
  /** Share of runtime per angle id, 0..1. */
  angleShare: Record<string, number>;
  warnings: string[];
}

export function projectDurationMs(project: MulticamProject): number {
  if (project.durationMs) return project.durationMs;
  return Math.max(0, ...project.angles.map((a) => (a.durationMs ?? 0) + a.syncOffsetMs));
}

export function planAutoCut(
  project: MulticamProject,
  segments: SpeakerSegment[],
  opts: AutoCutOptions = {},
): AutoCutPlan {
  const warnings: string[] = [];
  const duration = projectDurationMs(project);
  const wide = project.angles.find((a) => a.kind === "wide");
  const bySpeaker = new Map<string, MulticamAngle>();
  for (const a of project.angles) if (a.speakerId) bySpeaker.set(a.speakerId, a);
  if (project.angles.length === 0 || duration <= 0) {
    return { shots: [], cuts: 0, cutsPerMin: 0, angleShare: {}, warnings: ["no angles or zero duration"] };
  }
  const minShot = opts.minShotMs ?? 2500;
  const maxCutsPerMin = opts.maxCutsPerMin ?? 8;
  const switchDelay = opts.switchDelayMs ?? 450;
  const backchannel = opts.backchannelMs ?? 900;
  const longSilence = opts.longSilenceMs ?? 4000;

  const usable = segments
    .filter((s) => s.endMs > s.startMs)
    .sort((a, b) => a.startMs - b.startMs);
  for (const s of usable) {
    if (!bySpeaker.has(s.speakerId) && !wide) {
      warnings.push(`speaker "${s.speakerId}" has no angle and there is no wide; their lines hold the current shot`);
      break;
    }
  }

  // Desired angle on a 100 ms grid. "hold" = keep whatever is up.
  const step = 100;
  const steps = Math.ceil(duration / step);
  const desired: { angleId: string; reason: ShotReason; speakerId?: string }[] = [];
  for (let i = 0; i < steps; i++) {
    const t = i * step;
    const active = usable.filter((s) => s.startMs <= t && t < s.endMs
      && (s.endMs - s.startMs >= backchannel || (s.energy ?? 0) >= 0.85));
    const speakers = [...new Set(active.map((s) => s.speakerId))];
    if (speakers.length > 1) {
      desired.push(wide
        ? { angleId: wide.id, reason: "overlap" }
        : { angleId: "hold", reason: "overlap" });
    } else if (speakers.length === 1) {
      const angle = bySpeaker.get(speakers[0]) ?? wide;
      desired.push(angle
        ? { angleId: angle.id, reason: "speaker", speakerId: speakers[0] }
        : { angleId: "hold", reason: "hold", speakerId: speakers[0] });
    } else {
      const prevEnd = Math.max(0, ...usable.filter((s) => s.endMs <= t).map((s) => s.endMs));
      const nextStart = Math.min(duration, ...usable.filter((s) => s.startMs > t).map((s) => s.startMs));
      const inLongSilence = t - prevEnd > 1000 && nextStart - prevEnd > longSilence;
      desired.push(inLongSilence && wide
        ? { angleId: wide.id, reason: "wide" }
        : { angleId: "hold", reason: "hold" });
    }
  }

  const startAngle = project.angles.find((a) => a.id === opts.startAngleId)
    ?? wide ?? project.angles[0];
  const shots: MulticamShot[] = [];
  let current = startAngle.id;
  // An opening wide is an establishing shot and earns its min-shot;
  // any other opening angle yields to the first speaker after the
  // switch delay instead of holding the wrong face for 2.5 s.
  let shotStart = startAngle.kind === "wide" ? 0 : -minShot;
  let shotReason: ShotReason = wide && current === wide.id ? "wide" : "hold";
  let shotSpeaker: string | undefined;
  let pending: { angleId: string; sinceMs: number; reason: ShotReason; speakerId?: string } | undefined;
  const cutTimes: number[] = [];

  const cutsInLastMinute = (t: number) => cutTimes.filter((c) => t - c < 60_000).length;

  for (let i = 0; i < steps; i++) {
    const t = i * step;
    const want = desired[i];
    if (want.angleId === "hold" || want.angleId === current) {
      pending = undefined;
      if (want.speakerId && want.angleId === current) shotSpeaker = want.speakerId;
      continue;
    }
    if (!pending || pending.angleId !== want.angleId) {
      pending = { angleId: want.angleId, sinceMs: t, reason: want.reason, speakerId: want.speakerId };
      continue;
    }
    const persisted = t - pending.sinceMs >= switchDelay;
    const shotOldEnough = t - shotStart >= minShot;
    if (!persisted || !shotOldEnough) continue;
    if (cutsInLastMinute(t) >= maxCutsPerMin) continue; // restraint budget; retry next step
    shots.push({ angleId: current, startMs: Math.max(0, shotStart), endMs: t, reason: shotReason, speakerId: shotSpeaker });
    cutTimes.push(t);
    current = pending.angleId;
    shotStart = t;
    shotReason = pending.reason;
    shotSpeaker = pending.speakerId;
    pending = undefined;
  }
  shots.push({ angleId: current, startMs: Math.max(0, shotStart), endMs: duration, reason: shotReason, speakerId: shotSpeaker });

  // Reaction cutaways inside long single-angle stretches: show the
  // listener (or wide) briefly, never violating min shot on either side.
  const reactionAfter = opts.reactionAfterMs ?? 20_000;
  const reactionMs = opts.reactionShotMs ?? 2200;
  let withReactions = shots;
  if (reactionAfter > 0 && project.angles.length > 1) {
    withReactions = [];
    for (const shot of shots) {
      const length = shot.endMs - shot.startMs;
      if (length < reactionAfter + minShot + reactionMs) { withReactions.push(shot); continue; }
      const listener = project.angles.find((a) =>
        a.id !== shot.angleId && a.kind === "speaker" && a.speakerId !== shot.speakerId)
        ?? (wide && wide.id !== shot.angleId ? wide : undefined);
      if (!listener) { withReactions.push(shot); continue; }
      const cutAt = shot.startMs + Math.floor(length / 2 / step) * step;
      withReactions.push(
        { ...shot, endMs: cutAt },
        { angleId: listener.id, startMs: cutAt, endMs: cutAt + reactionMs, reason: "reaction", speakerId: listener.speakerId },
        { ...shot, startMs: cutAt + reactionMs },
      );
    }
  }

  const merged: MulticamShot[] = [];
  for (const shot of withReactions) {
    const prev = merged[merged.length - 1];
    if (prev && prev.angleId === shot.angleId && prev.endMs === shot.startMs && shot.reason !== "reaction") {
      prev.endMs = shot.endMs;
    } else if (shot.endMs > shot.startMs) merged.push({ ...shot });
  }
  const cuts = Math.max(0, merged.length - 1);
  const angleShare: Record<string, number> = {};
  for (const shot of merged) {
    angleShare[shot.angleId] = (angleShare[shot.angleId] ?? 0) + (shot.endMs - shot.startMs) / duration;
  }
  for (const k of Object.keys(angleShare)) angleShare[k] = Math.round(angleShare[k] * 1000) / 1000;
  const cutsPerMin = duration > 0 ? Math.round((cuts / (duration / 60_000)) * 100) / 100 : 0;
  if (cutsPerMin > maxCutsPerMin) {
    warnings.push(`plan cuts ${cutsPerMin}/min, above the ${maxCutsPerMin}/min podcast budget (reaction cutaways included)`);
  }
  return { shots: merged, cuts, cutsPerMin, angleShare, warnings };
}

/* --------------------- export to timeline ops --------------------- */

export interface MulticamExportOptions {
  videoTrackId?: string;
  videoTrackName?: string;
  /** Also lay the reference angle's audio as one continuous clip. */
  audioTrackId?: string;
  audioTrackName?: string;
  startMs?: number;
  clipIdPrefix?: string;
}

/**
 * Shots -> core-ir ops: one video track of angle clips (inMs accounts
 * for each angle's sync offset) plus optionally the reference audio.
 * Applying the ops through applyOps makes the cut reproducible and
 * undoable like every other edit. Angle assetIds must already exist
 * in the project (asset.add first), as with any timeline clip.
 */
export function multicamToTimelineOps(
  project: MulticamProject,
  shots: MulticamShot[],
  opts: MulticamExportOptions = {},
): { ops: Op[]; warnings: string[] } {
  const warnings: string[] = [];
  const startMs = opts.startMs ?? 0;
  const trackId = opts.videoTrackId ?? "track_multicam";
  const prefix = opts.clipIdPrefix ?? "mc";
  const ops: Op[] = [{
    type: "timeline.addTrack",
    track: { id: trackId, kind: "video", name: opts.videoTrackName ?? "Multicam", clips: [] },
  }];
  const byId = new Map(project.angles.map((a) => [a.id, a]));
  shots.forEach((shot, i) => {
    const angle = byId.get(shot.angleId);
    if (!angle) { warnings.push(`shot ${i} references unknown angle "${shot.angleId}"; skipped`); return; }
    if (!angle.assetId) warnings.push(`angle "${angle.label}" has no assetId; clip is a labelled placeholder`);
    const inMs = shot.startMs - angle.syncOffsetMs;
    if (inMs < 0) {
      warnings.push(`shot ${i} on "${angle.label}" starts before that angle's recording; inMs clamped to 0`);
    }
    ops.push({
      type: "timeline.addClip", trackId,
      clip: {
        id: `${prefix}_${i}`,
        assetId: angle.assetId,
        startMs: startMs + shot.startMs,
        durationMs: shot.endMs - shot.startMs,
        inMs: Math.max(0, inMs),
        label: `${angle.label} · ${shot.reason}`,
      },
    });
  });
  if (opts.audioTrackId) {
    const reference = project.angles.find((a) => a.id === project.referenceAngleId)
      ?? project.angles[0];
    if (reference) {
      ops.push({
        type: "timeline.addTrack",
        track: { id: opts.audioTrackId, kind: "audio", name: opts.audioTrackName ?? "Podcast audio", clips: [] },
      });
      ops.push({
        type: "timeline.addClip", trackId: opts.audioTrackId,
        clip: {
          id: `${prefix}_audio`,
          assetId: reference.assetId,
          startMs,
          durationMs: projectDurationMs(project),
          inMs: Math.max(0, -reference.syncOffsetMs),
          label: `${reference.label} audio`,
        },
      });
    }
  }
  return { ops, warnings };
}
