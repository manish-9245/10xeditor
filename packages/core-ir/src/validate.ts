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
function isObj(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}
function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}
/**
 * A required collection: missing or non-array is an error, never silently
 * treated as empty (that hid malformed projects until core ops crashed).
 * Returns the array, or [] after recording the issue so checking can go on.
 */
function reqArray(issues: Issue[], v: unknown, path: string): unknown[] {
  if (!Array.isArray(v)) {
    err(issues, "invalid_collection", path, `${path} is required and must be an array`);
    return [];
  }
  return v;
}
/** An optional collection: absent is fine, present-but-not-an-array is not. */
function optArray(issues: Issue[], v: unknown, path: string): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) {
    err(issues, "invalid_collection", path, `${path} must be an array when present`);
    return [];
  }
  return v;
}
function checkRgb(issues: Issue[], v: unknown, path: string): void {
  if (!Array.isArray(v) || v.length !== 3 || !v.every(isNum)) {
    err(issues, "invalid_rgb", path, "must be [r, g, b] of finite numbers");
  }
}

const EASINGS = new Set(["linear", "ease-in", "ease-out", "ease-in-out", "hold"]);

export function validateColour(grade: ColourIR, path = "grade"): Issue[] {
  const issues: Issue[] = [];
  if (!isObj(grade)) {
    err(issues, "invalid_grade", path, "grade must be an object");
    return issues;
  }
  if (!isNonEmptyString(grade.id)) err(issues, "missing_id", `${path}.id`, "grade id is required");
  if (!isNonEmptyString(grade.name)) err(issues, "missing_name", `${path}.name`, "grade name is required");
  const cdl = grade.cdl;
  if (!isObj(cdl)) {
    err(issues, "missing_cdl", `${path}.cdl`, "cdl is required and must be an object");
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
  if (grade.wheels !== undefined) {
    if (!isObj(grade.wheels)) {
      err(issues, "invalid_wheels", `${path}.wheels`, "wheels must be an object");
    } else {
      checkRgb(issues, grade.wheels.lift, `${path}.wheels.lift`);
      checkRgb(issues, grade.wheels.gamma, `${path}.wheels.gamma`);
      checkRgb(issues, grade.wheels.gain, `${path}.wheels.gain`);
    }
  }
  if (grade.lut !== undefined) {
    if (!isObj(grade.lut)) {
      err(issues, "invalid_lut", `${path}.lut`, "lut must be an object");
    } else {
      if (!isNonEmptyString(grade.lut.name)) {
        err(issues, "invalid_lut", `${path}.lut.name`, "lut name is required");
      }
      if (grade.lut.assetId !== undefined && !isNonEmptyString(grade.lut.assetId)) {
        err(issues, "invalid_lut", `${path}.lut.assetId`, "lut assetId must be a non-empty string");
      }
      if (!isNum(grade.lut.intensity) || grade.lut.intensity < 0 || grade.lut.intensity > 1) {
        err(issues, "invalid_lut_intensity", `${path}.lut.intensity`, "LUT intensity must be between 0 and 1");
      }
    }
  }
  for (const field of ["temperature", "tint"] as const) {
    if (grade[field] !== undefined && !isNum(grade[field])) {
      err(issues, "invalid_grade", `${path}.${field}`, `${field} must be a finite number`);
    }
  }
  return issues;
}

/**
 * Validate every project invariant. Returns issues; empty means valid.
 * Never throws on malformed (untrusted JSON) input: every dereference is
 * guarded and shape problems are reported as issues instead.
 */
export function validateProject(project: Project): Issue[] {
  const issues: Issue[] = [];
  if (!isObj(project)) {
    return [{ severity: "error", code: "invalid_project", path: "project", message: "project must be an object" }];
  }
  if (!isNonEmptyString(project.id)) err(issues, "missing_id", "project.id", "project id is required");
  if (!isNonEmptyString(project.name)) {
    err(issues, "missing_name", "project.name", "project name is required");
  }

  const assetIds = new Set<string>();
  reqArray(issues, project.assets, "assets").forEach((raw, i) => {
    const p = `assets[${i}]`;
    if (!isObj(raw)) { err(issues, "invalid_asset", p, "asset must be an object"); return; }
    const asset = raw as unknown as Project["assets"][number];
    if (!isNonEmptyString(asset.id)) err(issues, "missing_id", `${p}.id`, "asset id is required");
    else if (assetIds.has(asset.id)) err(issues, "duplicate_id", `${p}.id`, `duplicate asset id "${asset.id}"`);
    else assetIds.add(asset.id);
    if (!isNonEmptyString(asset.uri)) err(issues, "missing_uri", `${p}.uri`, "asset uri is required");
    if (asset.durationMs !== undefined && (!isNum(asset.durationMs) || asset.durationMs < 0)) {
      err(issues, "invalid_duration", `${p}.durationMs`, "durationMs must be >= 0");
    }
  });

  const gradeIds = new Set<string>();
  reqArray(issues, project.colourGrades, "colourGrades").forEach((raw, i) => {
    issues.push(...validateColour(raw as unknown as ColourIR, `colourGrades[${i}]`));
    if (!isObj(raw)) return; // validateColour already reported it; never deref
    const grade = raw as unknown as ColourIR;
    if (isNonEmptyString(grade.id)) {
      if (gradeIds.has(grade.id)) err(issues, "duplicate_id", `colourGrades[${i}].id`, `duplicate grade id "${grade.id}"`);
      gradeIds.add(grade.id);
    }
    const lutAssetId = isObj(grade.lut) ? grade.lut.assetId : undefined;
    if (isNonEmptyString(lutAssetId) && !assetIds.has(lutAssetId)) {
      err(issues, "dangling_ref", `colourGrades[${i}].lut.assetId`, `unknown asset "${lutAssetId}"`);
    }
  });

  const tl = project.timeline;
  if (!isObj(tl)) {
    err(issues, "missing_timeline", "timeline", "timeline is required and must be an object");
  } else {
    if (!isNum(tl.fps) || tl.fps < 1 || tl.fps > 240) err(issues, "invalid_fps", "timeline.fps", "fps must be between 1 and 240");
    if (!isNum(tl.width) || tl.width <= 0) err(issues, "invalid_size", "timeline.width", "width must be > 0");
    if (!isNum(tl.height) || tl.height <= 0) err(issues, "invalid_size", "timeline.height", "height must be > 0");
    const trackIds = new Set<string>();
    const clipIds = new Set<string>();
    reqArray(issues, tl.tracks, "timeline.tracks").forEach((rawTrack, ti) => {
      const tp = `timeline.tracks[${ti}]`;
      if (!isObj(rawTrack)) { err(issues, "invalid_track", tp, "track must be an object"); return; }
      const track = rawTrack as unknown as Project["timeline"]["tracks"][number];
      if (!isNonEmptyString(track.id)) err(issues, "missing_id", `${tp}.id`, "track id is required");
      else if (trackIds.has(track.id)) err(issues, "duplicate_id", `${tp}.id`, `duplicate track id "${track.id}"`);
      else trackIds.add(track.id);

      const rawClips = reqArray(issues, track.clips, `${tp}.clips`);
      const clips = rawClips
        .map((raw, ci) => ({ raw, ci }))
        .sort((a, b) => {
          const av = isObj(a.raw) && isNum(a.raw.startMs) ? a.raw.startMs : 0;
          const bv = isObj(b.raw) && isNum(b.raw.startMs) ? b.raw.startMs : 0;
          return av - bv;
        });
      clips.forEach(({ raw, ci }, sortedIndex) => {
        const cp = `${tp}.clips[${ci}]`;
        if (!isObj(raw)) { err(issues, "invalid_clip", cp, "clip must be an object"); return; }
        const clip = raw as unknown as Project["timeline"]["tracks"][number]["clips"][number];
        if (!isNonEmptyString(clip.id)) err(issues, "missing_id", `${cp}.id`, "clip id is required");
        else if (clipIds.has(clip.id)) err(issues, "duplicate_id", `${cp}.id`, `duplicate clip id "${clip.id}"`);
        else clipIds.add(clip.id);
        if (!isNum(clip.startMs) || clip.startMs < 0) err(issues, "invalid_start", `${cp}.startMs`, "startMs must be >= 0");
        if (!isNum(clip.durationMs) || clip.durationMs <= 0) err(issues, "invalid_duration", `${cp}.durationMs`, "durationMs must be > 0");
        if (clip.inMs !== undefined && (!isNum(clip.inMs) || clip.inMs < 0)) err(issues, "invalid_in", `${cp}.inMs`, "inMs must be >= 0");
        if (clip.opacity !== undefined && (!isNum(clip.opacity) || clip.opacity < 0 || clip.opacity > 1)) {
          err(issues, "invalid_opacity", `${cp}.opacity`, "opacity must be between 0 and 1");
        }
        if (clip.assetId !== undefined && !isNonEmptyString(clip.assetId)) {
          err(issues, "invalid_ref", `${cp}.assetId`, "assetId must be a non-empty string");
        } else if (clip.assetId && !assetIds.has(clip.assetId)) {
          err(issues, "dangling_ref", `${cp}.assetId`, `unknown asset "${clip.assetId}"`);
        }
        if (clip.gradeId !== undefined && clip.gradeId !== null && !isNonEmptyString(clip.gradeId)) {
          err(issues, "invalid_ref", `${cp}.gradeId`, "gradeId must be a non-empty string or null");
        } else if (clip.gradeId && !gradeIds.has(clip.gradeId)) {
          err(issues, "dangling_ref", `${cp}.gradeId`, `unknown grade "${clip.gradeId}"`);
        }
        if (clip.caption !== undefined) {
          if (!isObj(clip.caption)) {
            err(issues, "invalid_caption", `${cp}.caption`, "caption must be an object");
          } else {
            if (typeof clip.caption.text !== "string") {
              err(issues, "invalid_caption", `${cp}.caption.text`, "caption text must be a string");
            } else if (track.kind === "caption" && !clip.caption.text) {
              err(issues, "empty_caption", `${cp}.caption.text`, "caption text must not be empty");
            }
            optArray(issues, clip.caption.words, `${cp}.caption.words`).forEach((rawWord, wi) => {
              const wp = `${cp}.caption.words[${wi}]`;
              if (!isObj(rawWord)) { err(issues, "invalid_word_timing", wp, "caption word must be an object"); return; }
              if (typeof rawWord.text !== "string") err(issues, "invalid_caption", `${wp}.text`, "word text must be a string");
              if (!isNum(rawWord.startMs) || !isNum(rawWord.endMs) || rawWord.endMs <= rawWord.startMs) {
                err(issues, "invalid_word_timing", wp, "word endMs must be > startMs");
              }
            });
          }
        }
        optArray(issues, clip.keyframes, `${cp}.keyframes`).forEach((rawKf, ki) => {
          const kp = `${cp}.keyframes[${ki}]`;
          if (!isObj(rawKf)) { err(issues, "invalid_keyframe", kp, "keyframe must be an object"); return; }
          const kf = rawKf as { atMs?: unknown; property?: unknown; value?: unknown; easing?: unknown };
          if (!isNum(kf.atMs) || kf.atMs < 0 || (isNum(clip.durationMs) && kf.atMs > clip.durationMs)) {
            err(issues, "invalid_keyframe", `${kp}.atMs`, "keyframe atMs must be within the clip");
          }
          if (!isNonEmptyString(kf.property)) err(issues, "invalid_keyframe", `${kp}.property`, "keyframe property is required");
          if (!isNum(kf.value) && typeof kf.value !== "string") {
            err(issues, "invalid_keyframe", `${kp}.value`, "keyframe value must be a finite number or a string");
          }
          if (kf.easing !== undefined && (typeof kf.easing !== "string" || !EASINGS.has(kf.easing))) {
            err(issues, "invalid_keyframe", `${kp}.easing`, `keyframe easing must be one of ${[...EASINGS].join(", ")}`);
          }
        });
        const nextRaw = clips[sortedIndex + 1]?.raw;
        if (isObj(nextRaw) && isNum(clip.startMs) && isNum(clip.durationMs) && isNum(nextRaw.startMs)
          && nextRaw.startMs < clip.startMs + clip.durationMs) {
          const msg = `clip "${clip.id}" overlaps clip "${String(nextRaw.id)}" on track "${track.id}"`;
          if (track.kind === "audio") warn(issues, "clip_overlap", cp, msg);
          else err(issues, "clip_overlap", cp, msg);
        }
      });
    });
  }

  if (project.photo !== undefined) {
    if (!isObj(project.photo)) {
      err(issues, "invalid_photo", "photo", "photo must be an object");
    } else {
      const photo = project.photo;
      if (!isNum(photo.width) || photo.width <= 0) err(issues, "invalid_size", "photo.width", "width must be > 0");
      if (!isNum(photo.height) || photo.height <= 0) err(issues, "invalid_size", "photo.height", "height must be > 0");
      const layerIds = new Set<string>();
      reqArray(issues, photo.layers, "photo.layers").forEach((raw, i) => {
        const p = `photo.layers[${i}]`;
        if (!isObj(raw)) { err(issues, "invalid_layer", p, "layer must be an object"); return; }
        const layer = raw as unknown as NonNullable<Project["photo"]>["layers"][number];
        if (!isNonEmptyString(layer.id)) err(issues, "missing_id", `${p}.id`, "layer id is required");
        else if (layerIds.has(layer.id)) err(issues, "duplicate_id", `${p}.id`, `duplicate layer id "${layer.id}"`);
        else layerIds.add(layer.id);
        if (!isNum(layer.opacity) || layer.opacity < 0 || layer.opacity > 1) {
          err(issues, "invalid_opacity", `${p}.opacity`, "opacity must be between 0 and 1");
        }
        if (layer.assetId !== undefined && !isNonEmptyString(layer.assetId)) {
          err(issues, "invalid_ref", `${p}.assetId`, "assetId must be a non-empty string");
        } else if (layer.assetId && !assetIds.has(layer.assetId)) {
          err(issues, "dangling_ref", `${p}.assetId`, `unknown asset "${layer.assetId}"`);
        }
        if (layer.adjustment !== undefined && !isObj(layer.adjustment)) {
          err(issues, "invalid_layer", `${p}.adjustment`, "adjustment must be an object");
        } else if (layer.adjustment?.gradeId !== undefined) {
          if (!isNonEmptyString(layer.adjustment.gradeId)) {
            err(issues, "invalid_ref", `${p}.adjustment.gradeId`, "gradeId must be a non-empty string");
          } else if (!gradeIds.has(layer.adjustment.gradeId)) {
            err(issues, "dangling_ref", `${p}.adjustment.gradeId`, `unknown grade "${layer.adjustment.gradeId}"`);
          }
        }
      });
      const rawNodes = optArray(issues, photo.nodes, "photo.nodes");
      const nodeIds = new Set(rawNodes.filter(isObj).map((n) => n.id).filter(isNonEmptyString));
      rawNodes.forEach((raw, i) => {
        const p = `photo.nodes[${i}]`;
        if (!isObj(raw)) { err(issues, "invalid_node", p, "photo node must be an object"); return; }
        if (!isNonEmptyString(raw.id)) err(issues, "missing_id", `${p}.id`, "node id is required");
        reqArray(issues, raw.inputs, `${p}.inputs`).forEach((input) => {
          if (!isNonEmptyString(input) || !nodeIds.has(input)) {
            err(issues, "dangling_ref", `${p}.inputs`, `unknown node "${String(input)}"`);
          }
        });
      });
    }
  }

  if (project.music !== undefined) {
    if (!isObj(project.music)) {
      err(issues, "invalid_music", "music", "music must be an object");
    } else {
      const music = project.music;
      if (!isNum(music.bpm) || music.bpm < 20 || music.bpm > 300) {
        err(issues, "invalid_bpm", "music.bpm", "bpm must be between 20 and 300");
      }
      const musicTrackIds = new Set<string>();
      reqArray(issues, music.tracks, "music.tracks").forEach((rawTrack, ti) => {
        const tp = `music.tracks[${ti}]`;
        if (!isObj(rawTrack)) { err(issues, "invalid_track", tp, "music track must be an object"); return; }
        const track = rawTrack as unknown as NonNullable<Project["music"]>["tracks"][number];
        if (!isNonEmptyString(track.id)) err(issues, "missing_id", `${tp}.id`, "music track id is required");
        else if (musicTrackIds.has(track.id)) err(issues, "duplicate_id", `${tp}.id`, `duplicate music track id "${track.id}"`);
        else musicTrackIds.add(track.id);
        if (track.pan !== undefined && (!isNum(track.pan) || track.pan < -1 || track.pan > 1)) {
          err(issues, "invalid_pan", `${tp}.pan`, "pan must be between -1 and 1");
        }
        if (track.stemAssetId !== undefined && !isNonEmptyString(track.stemAssetId)) {
          err(issues, "invalid_ref", `${tp}.stemAssetId`, "stemAssetId must be a non-empty string");
        } else if (track.stemAssetId && !assetIds.has(track.stemAssetId)) {
          err(issues, "dangling_ref", `${tp}.stemAssetId`, `unknown asset "${track.stemAssetId}"`);
        }
        reqArray(issues, track.notes, `${tp}.notes`).forEach((rawNote, ni) => {
          const np = `${tp}.notes[${ni}]`;
          if (!isObj(rawNote)) { err(issues, "invalid_note", np, "note must be an object"); return; }
          const note = rawNote as unknown as NonNullable<Project["music"]>["tracks"][number]["notes"][number];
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
  }

  // The op-log powers undo; a missing/non-array log (or malformed records)
  // must be reported here, not crash undoLast/applyOps later.
  reqArray(issues, project.opLog, "opLog").forEach((raw, i) => {
    const p = `opLog[${i}]`;
    if (!isObj(raw)) { err(issues, "invalid_op_record", p, "op record must be an object"); return; }
    if (!isNum(raw.seq)) err(issues, "invalid_op_record", `${p}.seq`, "op record seq must be a number");
    if (typeof raw.at !== "string") err(issues, "invalid_op_record", `${p}.at`, "op record at must be a string");
    if (typeof raw.actor !== "string") err(issues, "invalid_op_record", `${p}.actor`, "op record actor must be a string");
    if (!isObj(raw.op) || typeof raw.op.type !== "string") {
      err(issues, "invalid_op_record", `${p}.op`, "op record op must be an object with a type");
    }
    if (!Array.isArray(raw.inverse)) {
      err(issues, "invalid_op_record", `${p}.inverse`, "op record inverse must be an array");
    } else {
      raw.inverse.forEach((inv, ii) => {
        if (!isObj(inv) || typeof inv.type !== "string") {
          err(issues, "invalid_op_record", `${p}.inverse[${ii}]`, "inverse op must be an object with a type");
        }
      });
    }
    if (typeof raw.summary !== "string") err(issues, "invalid_op_record", `${p}.summary`, "op record summary must be a string");
  });

  return issues;
}

export function assertValidProject(project: Project): void {
  const errors = validateProject(project).filter((i) => i.severity === "error");
  if (errors.length > 0) throw new ValidationError(errors);
}
