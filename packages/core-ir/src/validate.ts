import type { ColourIR, Project } from "./types.ts";

export interface Issue {
  severity: "error" | "warning";
  code: string;
  path: string;
  message: string;
}

export class ValidationError extends Error {
  issues: Issue[];
  constructor(issues: Issue[]) {
    super(issues.map((i) => `${i.path}: ${i.message}`).join("; "));
    this.name = "ValidationError";
    this.issues = issues;
  }
}

function err(issues: Issue[], code: string, path: string, message: string): void {
  issues.push({ severity: "error", code, path, message });
}
function warn(issues: Issue[], code: string, path: string, message: string): void {
  issues.push({ severity: "warning", code, path, message });
}
function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}
function checkRgb(issues: Issue[], v: unknown, path: string): void {
  if (!Array.isArray(v) || v.length !== 3 || !v.every(isNum)) {
    err(issues, "invalid_rgb", path, "must be [r, g, b] of finite numbers");
  }
}

export function validateColour(grade: ColourIR, path = "grade"): Issue[] {
  const issues: Issue[] = [];
  if (!grade || typeof grade !== "object") {
    err(issues, "invalid_grade", path, "grade must be an object");
    return issues;
  }
  if (!grade.id) err(issues, "missing_id", `${path}.id`, "grade id is required");
  if (!grade.name) err(issues, "missing_name", `${path}.name`, "grade name is required");
  const cdl = grade.cdl;
  if (!cdl) {
    err(issues, "missing_cdl", `${path}.cdl`, "cdl is required");
  } else {
    checkRgb(issues, cdl.slope, `${path}.cdl.slope`);
    checkRgb(issues, cdl.offset, `${path}.cdl.offset`);
    checkRgb(issues, cdl.power, `${path}.cdl.power`);
    if (Array.isArray(cdl.slope) && cdl.slope.some((n) => isNum(n) && n < 0)) {
      err(issues, "invalid_slope", `${path}.cdl.slope`, "slope components must be >= 0");
    }
    if (Array.isArray(cdl.power) && cdl.power.some((n) => isNum(n) && n <= 0)) {
      err(issues, "invalid_power", `${path}.cdl.power`, "power components must be > 0");
    }
    if (!isNum(cdl.saturation) || cdl.saturation < 0 || cdl.saturation > 4) {
      err(issues, "invalid_saturation", `${path}.cdl.saturation`, "saturation must be between 0 and 4");
    }
  }
  if (grade.wheels) {
    checkRgb(issues, grade.wheels.lift, `${path}.wheels.lift`);
    checkRgb(issues, grade.wheels.gamma, `${path}.wheels.gamma`);
    checkRgb(issues, grade.wheels.gain, `${path}.wheels.gain`);
  }
  if (grade.lut && (!isNum(grade.lut.intensity) || grade.lut.intensity < 0 || grade.lut.intensity > 1)) {
    err(issues, "invalid_lut_intensity", `${path}.lut.intensity`, "LUT intensity must be between 0 and 1");
  }
  return issues;
}

/** Validate every project invariant. Returns issues; empty means valid. */
export function validateProject(project: Project): Issue[] {
  const issues: Issue[] = [];
  if (!project || typeof project !== "object") {
    return [{ severity: "error", code: "invalid_project", path: "project", message: "project must be an object" }];
  }
  if (!project.id) err(issues, "missing_id", "project.id", "project id is required");
  if (!project.name || typeof project.name !== "string") {
    err(issues, "missing_name", "project.name", "project name is required");
  }

  const assetIds = new Set<string>();
  (project.assets ?? []).forEach((asset, i) => {
    const p = `assets[${i}]`;
    if (!asset.id) err(issues, "missing_id", `${p}.id`, "asset id is required");
    else if (assetIds.has(asset.id)) err(issues, "duplicate_id", `${p}.id`, `duplicate asset id "${asset.id}"`);
    else assetIds.add(asset.id);
    if (!asset.uri) err(issues, "missing_uri", `${p}.uri`, "asset uri is required");
    if (asset.durationMs !== undefined && (!isNum(asset.durationMs) || asset.durationMs < 0)) {
      err(issues, "invalid_duration", `${p}.durationMs`, "durationMs must be >= 0");
    }
  });

  const gradeIds = new Set<string>();
  (project.colourGrades ?? []).forEach((grade, i) => {
    issues.push(...validateColour(grade, `colourGrades[${i}]`));
    if (grade.id) {
      if (gradeIds.has(grade.id)) err(issues, "duplicate_id", `colourGrades[${i}].id`, `duplicate grade id "${grade.id}"`);
      gradeIds.add(grade.id);
    }
    if (grade.lut?.assetId && !assetIds.has(grade.lut.assetId)) {
      err(issues, "dangling_ref", `colourGrades[${i}].lut.assetId`, `unknown asset "${grade.lut.assetId}"`);
    }
  });

  const tl = project.timeline;
  if (!tl) {
    err(issues, "missing_timeline", "timeline", "timeline is required");
  } else {
    if (!isNum(tl.fps) || tl.fps < 1 || tl.fps > 240) err(issues, "invalid_fps", "timeline.fps", "fps must be between 1 and 240");
    if (!isNum(tl.width) || tl.width <= 0) err(issues, "invalid_size", "timeline.width", "width must be > 0");
    if (!isNum(tl.height) || tl.height <= 0) err(issues, "invalid_size", "timeline.height", "height must be > 0");
    const trackIds = new Set<string>();
    const clipIds = new Set<string>();
    (tl.tracks ?? []).forEach((track, ti) => {
      const tp = `timeline.tracks[${ti}]`;
      if (!track.id) err(issues, "missing_id", `${tp}.id`, "track id is required");
      else if (trackIds.has(track.id)) err(issues, "duplicate_id", `${tp}.id`, `duplicate track id "${track.id}"`);
      else trackIds.add(track.id);

      const clips = [...(track.clips ?? [])].sort((a, b) => a.startMs - b.startMs);
      clips.forEach((clip, ci) => {
        const cp = `${tp}.clips[${ci}]`;
        if (!clip.id) err(issues, "missing_id", `${cp}.id`, "clip id is required");
        else if (clipIds.has(clip.id)) err(issues, "duplicate_id", `${cp}.id`, `duplicate clip id "${clip.id}"`);
        else clipIds.add(clip.id);
        if (!isNum(clip.startMs) || clip.startMs < 0) err(issues, "invalid_start", `${cp}.startMs`, "startMs must be >= 0");
        if (!isNum(clip.durationMs) || clip.durationMs <= 0) err(issues, "invalid_duration", `${cp}.durationMs`, "durationMs must be > 0");
        if (clip.inMs !== undefined && (!isNum(clip.inMs) || clip.inMs < 0)) err(issues, "invalid_in", `${cp}.inMs`, "inMs must be >= 0");
        if (clip.opacity !== undefined && (!isNum(clip.opacity) || clip.opacity < 0 || clip.opacity > 1)) {
          err(issues, "invalid_opacity", `${cp}.opacity`, "opacity must be between 0 and 1");
        }
        if (clip.assetId && !assetIds.has(clip.assetId)) {
          err(issues, "dangling_ref", `${cp}.assetId`, `unknown asset "${clip.assetId}"`);
        }
        if (clip.gradeId && !gradeIds.has(clip.gradeId)) {
          err(issues, "dangling_ref", `${cp}.gradeId`, `unknown grade "${clip.gradeId}"`);
        }
        if (track.kind === "caption" && clip.caption !== undefined && !clip.caption.text) {
          err(issues, "empty_caption", `${cp}.caption.text`, "caption text must not be empty");
        }
        (clip.caption?.words ?? []).forEach((word, wi) => {
          if (!isNum(word.startMs) || !isNum(word.endMs) || word.endMs <= word.startMs) {
            err(issues, "invalid_word_timing", `${cp}.caption.words[${wi}]`, "word endMs must be > startMs");
          }
        });
        (clip.keyframes ?? []).forEach((kf, ki) => {
          if (!isNum(kf.atMs) || kf.atMs < 0 || (isNum(clip.durationMs) && kf.atMs > clip.durationMs)) {
            err(issues, "invalid_keyframe", `${cp}.keyframes[${ki}].atMs`, "keyframe atMs must be within the clip");
          }
          if (!kf.property) err(issues, "invalid_keyframe", `${cp}.keyframes[${ki}].property`, "keyframe property is required");
        });
        const next = clips[ci + 1];
        if (next && isNum(clip.startMs) && isNum(clip.durationMs) && next.startMs < clip.startMs + clip.durationMs) {
          const msg = `clip "${clip.id}" overlaps clip "${next.id}" on track "${track.id}"`;
          if (track.kind === "audio") warn(issues, "clip_overlap", cp, msg);
          else err(issues, "clip_overlap", cp, msg);
        }
      });
    });
  }

  if (project.photo) {
    const photo = project.photo;
    if (!isNum(photo.width) || photo.width <= 0) err(issues, "invalid_size", "photo.width", "width must be > 0");
    if (!isNum(photo.height) || photo.height <= 0) err(issues, "invalid_size", "photo.height", "height must be > 0");
    const layerIds = new Set<string>();
    (photo.layers ?? []).forEach((layer, i) => {
      const p = `photo.layers[${i}]`;
      if (!layer.id) err(issues, "missing_id", `${p}.id`, "layer id is required");
      else if (layerIds.has(layer.id)) err(issues, "duplicate_id", `${p}.id`, `duplicate layer id "${layer.id}"`);
      else layerIds.add(layer.id);
      if (!isNum(layer.opacity) || layer.opacity < 0 || layer.opacity > 1) {
        err(issues, "invalid_opacity", `${p}.opacity`, "opacity must be between 0 and 1");
      }
      if (layer.assetId && !assetIds.has(layer.assetId)) err(issues, "dangling_ref", `${p}.assetId`, `unknown asset "${layer.assetId}"`);
      if (layer.adjustment?.gradeId && !gradeIds.has(layer.adjustment.gradeId)) {
        err(issues, "dangling_ref", `${p}.adjustment.gradeId`, `unknown grade "${layer.adjustment.gradeId}"`);
      }
    });
    const nodeIds = new Set((photo.nodes ?? []).map((n) => n.id));
    (photo.nodes ?? []).forEach((node, i) => {
      (node.inputs ?? []).forEach((input) => {
        if (!nodeIds.has(input)) err(issues, "dangling_ref", `photo.nodes[${i}].inputs`, `unknown node "${input}"`);
      });
    });
  }

  if (project.music) {
    const music = project.music;
    if (!isNum(music.bpm) || music.bpm < 20 || music.bpm > 300) {
      err(issues, "invalid_bpm", "music.bpm", "bpm must be between 20 and 300");
    }
    const musicTrackIds = new Set<string>();
    (music.tracks ?? []).forEach((track, ti) => {
      const tp = `music.tracks[${ti}]`;
      if (!track.id) err(issues, "missing_id", `${tp}.id`, "music track id is required");
      else if (musicTrackIds.has(track.id)) err(issues, "duplicate_id", `${tp}.id`, `duplicate music track id "${track.id}"`);
      else musicTrackIds.add(track.id);
      if (track.pan !== undefined && (!isNum(track.pan) || track.pan < -1 || track.pan > 1)) {
        err(issues, "invalid_pan", `${tp}.pan`, "pan must be between -1 and 1");
      }
      if (track.stemAssetId && !assetIds.has(track.stemAssetId)) {
        err(issues, "dangling_ref", `${tp}.stemAssetId`, `unknown asset "${track.stemAssetId}"`);
      }
      (track.notes ?? []).forEach((note, ni) => {
        const np = `${tp}.notes[${ni}]`;
        if (!Number.isInteger(note.pitch) || note.pitch < 0 || note.pitch > 127) {
          err(issues, "invalid_pitch", `${np}.pitch`, "pitch must be an integer 0-127");
        }
        if (!isNum(note.startBeat) || note.startBeat < 0) err(issues, "invalid_note", `${np}.startBeat`, "startBeat must be >= 0");
        if (!isNum(note.durationBeats) || note.durationBeats <= 0) err(issues, "invalid_note", `${np}.durationBeats`, "durationBeats must be > 0");
        if (note.velocity !== undefined && (!Number.isInteger(note.velocity) || note.velocity < 0 || note.velocity > 127)) {
          err(issues, "invalid_velocity", `${np}.velocity`, "velocity must be an integer 0-127");
        }
      });
    });
  }

  return issues;
}

export function assertValidProject(project: Project): void {
  const errors = validateProject(project).filter((i) => i.severity === "error");
  if (errors.length > 0) throw new ValidationError(errors);
}
