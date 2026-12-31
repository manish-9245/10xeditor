import type { Clip, Id, Op, OpRecord, Project, Track } from "./types.ts";
import { validateProject } from "./validate.ts";

export class OpError extends Error {
  code: string;
  opIndex?: number;
  constructor(code: string, message: string, opIndex?: number) {
    super(message);
    this.name = "OpError";
    this.code = code;
    this.opIndex = opIndex;
  }
}

export interface DiffSummary {
  opsApplied: number;
  summaries: string[];
  affectedIds: Id[];
}

export interface ApplyResult {
  project: Project;
  diff: DiffSummary;
  records: OpRecord[];
}

let counter = 0;
export function newId(prefix = "id"): Id {
  counter += 1;
  return `${prefix}_${Date.now().toString(36)}${counter.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

export function createProject(
  name: string,
  opts: { id?: Id; width?: number; height?: number; fps?: number; now?: string } = {},
): Project {
  const now = opts.now ?? new Date().toISOString();
  return {
    id: opts.id ?? newId("proj"),
    name,
    version: 1,
    createdAt: now,
    updatedAt: now,
    assets: [],
    timeline: {
      fps: opts.fps ?? 30,
      width: opts.width ?? 1920,
      height: opts.height ?? 1080,
      tracks: [
        { id: "track_v1", kind: "video", name: "V1", clips: [] },
        { id: "track_a1", kind: "audio", name: "A1", clips: [] },
        { id: "track_captions", kind: "caption", name: "Captions", clips: [] },
      ],
    },
    colourGrades: [],
    opLog: [],
  };
}

const OP_TYPES = new Set([
  "project.rename", "asset.add", "asset.remove",
  "timeline.addTrack", "timeline.removeTrack", "timeline.addClip",
  "timeline.removeClip", "timeline.moveClip", "timeline.trimClip",
  "timeline.setCaption", "timeline.addKeyframe", "timeline.removeKeyframe",
  "colour.upsertGrade", "colour.removeGrade", "colour.applyToClip",
  "photo.set", "photo.clear", "photo.addLayer", "photo.updateLayer", "photo.removeLayer",
  "music.set", "music.clear", "music.addTrack", "music.removeTrack",
  "music.addNote", "music.removeNote", "music.setTempo",
]);

/** Runtime shape check for ops arriving as untrusted JSON (HTTP / MCP). */
export function assertOpShape(value: unknown, opIndex?: number): asserts value is Op {
  const bad = (msg: string): never => {
    throw new OpError("invalid_op", msg, opIndex);
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) bad("op must be an object");
  const op = value as Record<string, unknown>;
  if (typeof op.type !== "string" || !OP_TYPES.has(op.type)) {
    bad(`unknown op type ${JSON.stringify(op.type)}`);
  }
  const needString = (field: string) => {
    if (typeof op[field] !== "string" || op[field] === "") bad(`${op.type}: "${field}" must be a non-empty string`);
  };
  const needNumber = (field: string) => {
    if (typeof op[field] !== "number" || !Number.isFinite(op[field])) bad(`${op.type}: "${field}" must be a finite number`);
  };
  const needObject = (field: string) => {
    if (!op[field] || typeof op[field] !== "object" || Array.isArray(op[field])) bad(`${op.type}: "${field}" must be an object`);
  };
  switch (op.type) {
    case "project.rename": needString("name"); break;
    case "asset.add": needObject("asset"); break;
    case "asset.remove": needString("assetId"); break;
    case "timeline.addTrack": needObject("track"); break;
    case "timeline.removeTrack": needString("trackId"); break;
    case "timeline.addClip": needString("trackId"); needObject("clip"); break;
    case "timeline.removeClip": needString("trackId"); needString("clipId"); break;
    case "timeline.moveClip": needString("trackId"); needString("clipId"); needNumber("startMs"); break;
    case "timeline.trimClip": needString("trackId"); needString("clipId"); break;
    case "timeline.setCaption": needString("trackId"); needString("clipId"); needString("text"); break;
    case "timeline.addKeyframe": needString("trackId"); needString("clipId"); needObject("keyframe"); break;
    case "timeline.removeKeyframe": needString("trackId"); needString("clipId"); needNumber("index"); break;
    case "colour.upsertGrade": needObject("grade"); break;
    case "colour.removeGrade": needString("gradeId"); break;
    case "colour.applyToClip":
      needString("trackId"); needString("clipId");
      if (op.gradeId !== null && typeof op.gradeId !== "string") bad('colour.applyToClip: "gradeId" must be a string or null');
      break;
    case "photo.set": needObject("photo"); break;
    case "photo.addLayer": needObject("layer"); break;
    case "photo.updateLayer": needString("layerId"); needObject("patch"); break;
    case "photo.removeLayer": needString("layerId"); break;
    case "music.set": needObject("music"); break;
    case "music.addTrack": needObject("track"); break;
    case "music.removeTrack": needString("trackId"); break;
    case "music.addNote": needString("trackId"); needObject("note"); break;
    case "music.removeNote": needString("trackId"); needNumber("index"); break;
    case "music.setTempo": needNumber("bpm"); break;
    case "photo.clear": case "music.clear": break;
    default: bad(`unknown op type ${JSON.stringify(op.type)}`);
  }
}

function findTrack(project: Project, trackId: Id): Track {
  const track = project.timeline.tracks.find((t) => t.id === trackId);
  if (!track) throw new OpError("track_not_found", `no timeline track "${trackId}"`);
  return track;
}
function findClip(track: Track, clipId: Id): Clip {
  const clip = track.clips.find((c) => c.id === clipId);
  if (!clip) throw new OpError("clip_not_found", `no clip "${clipId}" on track "${track.id}"`);
  return clip;
}
function sortClips(track: Track): void {
  track.clips.sort((a, b) => a.startMs - b.startMs);
}
function clone<T>(value: T): T {
  return structuredClone(value);
}

interface Applied {
  inverse: Op[];
  summary: string;
  affectedIds: Id[];
}

/** Mutate a draft project by one op, returning its exact inverse. */
function applyOne(project: Project, op: Op): Applied {
  switch (op.type) {
    case "project.rename": {
      const old = project.name;
      project.name = op.name;
      return { inverse: [{ type: "project.rename", name: old }], summary: `Renamed project to "${op.name}"`, affectedIds: [project.id] };
    }
    case "asset.add": {
      if (project.assets.some((a) => a.id === op.asset.id)) {
        throw new OpError("duplicate_id", `asset "${op.asset.id}" already exists`);
      }
      project.assets.push(clone(op.asset));
      return { inverse: [{ type: "asset.remove", assetId: op.asset.id }], summary: `Added asset "${op.asset.name}"`, affectedIds: [op.asset.id] };
    }
    case "asset.remove": {
      const idx = project.assets.findIndex((a) => a.id === op.assetId);
      if (idx < 0) throw new OpError("asset_not_found", `no asset "${op.assetId}"`);
      const [removed] = project.assets.splice(idx, 1);
      return { inverse: [{ type: "asset.add", asset: clone(removed) }], summary: `Removed asset "${removed.name}"`, affectedIds: [op.assetId] };
    }
    case "timeline.addTrack": {
      if (project.timeline.tracks.some((t) => t.id === op.track.id)) {
        throw new OpError("duplicate_id", `track "${op.track.id}" already exists`);
      }
      const track = clone(op.track);
      track.clips = track.clips ?? [];
      sortClips(track);
      project.timeline.tracks.push(track);
      return { inverse: [{ type: "timeline.removeTrack", trackId: op.track.id }], summary: `Added ${op.track.kind} track "${op.track.name}"`, affectedIds: [op.track.id] };
    }
    case "timeline.removeTrack": {
      const idx = project.timeline.tracks.findIndex((t) => t.id === op.trackId);
      if (idx < 0) throw new OpError("track_not_found", `no timeline track "${op.trackId}"`);
      const [removed] = project.timeline.tracks.splice(idx, 1);
      return { inverse: [{ type: "timeline.addTrack", track: clone(removed) }], summary: `Removed track "${removed.name}" (${removed.clips.length} clips)`, affectedIds: [op.trackId] };
    }
    case "timeline.addClip": {
      const track = findTrack(project, op.trackId);
      if (track.locked) throw new OpError("track_locked", `track "${track.id}" is locked`);
      track.clips.push(clone(op.clip));
      sortClips(track);
      return {
        inverse: [{ type: "timeline.removeClip", trackId: op.trackId, clipId: op.clip.id }],
        summary: `Added clip "${op.clip.label ?? op.clip.id}" to ${track.name} at ${op.clip.startMs}ms`,
        affectedIds: [op.trackId, op.clip.id],
      };
    }
    case "timeline.removeClip": {
      const track = findTrack(project, op.trackId);
      const idx = track.clips.findIndex((c) => c.id === op.clipId);
      if (idx < 0) throw new OpError("clip_not_found", `no clip "${op.clipId}" on track "${track.id}"`);
      const [removed] = track.clips.splice(idx, 1);
      return {
        inverse: [{ type: "timeline.addClip", trackId: op.trackId, clip: clone(removed) }],
        summary: `Removed clip "${removed.label ?? removed.id}" from ${track.name}`,
        affectedIds: [op.trackId, op.clipId],
      };
    }
    case "timeline.moveClip": {
      const from = findTrack(project, op.trackId);
      const clip = findClip(from, op.clipId);
      const to = op.toTrackId && op.toTrackId !== op.trackId ? findTrack(project, op.toTrackId) : from;
      const oldStart = clip.startMs;
      if (to !== from) {
        from.clips = from.clips.filter((c) => c.id !== clip.id);
        to.clips.push(clip);
      }
      clip.startMs = op.startMs;
      sortClips(to);
      return {
        inverse: [{ type: "timeline.moveClip", trackId: to.id, clipId: clip.id, startMs: oldStart, toTrackId: from.id }],
        summary: `Moved clip "${clip.label ?? clip.id}" to ${op.startMs}ms on ${to.name}`,
        affectedIds: [from.id, to.id, clip.id],
      };
    }
    case "timeline.trimClip": {
      const track = findTrack(project, op.trackId);
      const clip = findClip(track, op.clipId);
      const inverse: Op = {
        type: "timeline.trimClip", trackId: op.trackId, clipId: op.clipId,
        startMs: clip.startMs, durationMs: clip.durationMs, inMs: clip.inMs ?? 0,
      };
      if (op.startMs !== undefined) clip.startMs = op.startMs;
      if (op.durationMs !== undefined) clip.durationMs = op.durationMs;
      if (op.inMs !== undefined) clip.inMs = op.inMs;
      sortClips(track);
      return { inverse: [inverse], summary: `Trimmed clip "${clip.label ?? clip.id}" to ${clip.durationMs}ms`, affectedIds: [op.trackId, clip.id] };
    }
    case "timeline.setCaption": {
      const track = findTrack(project, op.trackId);
      const clip = findClip(track, op.clipId);
      const old = clip.caption;
      clip.caption = op.words ? { text: op.text, words: clone(op.words) } : { text: op.text };
      const inverse: Op[] = old
        ? [{ type: "timeline.setCaption", trackId: op.trackId, clipId: op.clipId, text: old.text, words: old.words }]
        : [{ type: "timeline.setCaption", trackId: op.trackId, clipId: op.clipId, text: "" }];
      return { inverse, summary: `Set caption on "${clip.label ?? clip.id}": "${op.text.slice(0, 60)}"`, affectedIds: [op.trackId, clip.id] };
    }
    case "timeline.addKeyframe": {
      const track = findTrack(project, op.trackId);
      const clip = findClip(track, op.clipId);
      clip.keyframes = clip.keyframes ?? [];
      clip.keyframes.push(clone(op.keyframe));
      clip.keyframes.sort((a, b) => a.atMs - b.atMs);
      const index = clip.keyframes.indexOf(clip.keyframes.find((k) => k.atMs === op.keyframe.atMs && k.property === op.keyframe.property) ?? op.keyframe);
      return {
        inverse: [{ type: "timeline.removeKeyframe", trackId: op.trackId, clipId: op.clipId, index }],
        summary: `Added ${op.keyframe.property} keyframe at ${op.keyframe.atMs}ms on "${clip.label ?? clip.id}"`,
        affectedIds: [op.trackId, clip.id],
      };
    }
    case "timeline.removeKeyframe": {
      const track = findTrack(project, op.trackId);
      const clip = findClip(track, op.clipId);
      const keyframes = clip.keyframes ?? [];
      if (op.index < 0 || op.index >= keyframes.length) {
        throw new OpError("keyframe_not_found", `no keyframe at index ${op.index} on clip "${clip.id}"`);
      }
      const [removed] = keyframes.splice(op.index, 1);
      return {
        inverse: [{ type: "timeline.addKeyframe", trackId: op.trackId, clipId: op.clipId, keyframe: clone(removed) }],
        summary: `Removed ${removed.property} keyframe from "${clip.label ?? clip.id}"`,
        affectedIds: [op.trackId, clip.id],
      };
    }
    case "colour.upsertGrade": {
      const idx = project.colourGrades.findIndex((g) => g.id === op.grade.id);
      const old = idx >= 0 ? project.colourGrades[idx] : undefined;
      if (idx >= 0) project.colourGrades[idx] = clone(op.grade);
      else project.colourGrades.push(clone(op.grade));
      return {
        inverse: old ? [{ type: "colour.upsertGrade", grade: clone(old) }] : [{ type: "colour.removeGrade", gradeId: op.grade.id }],
        summary: `${old ? "Updated" : "Added"} grade "${op.grade.name}"`,
        affectedIds: [op.grade.id],
      };
    }
    case "colour.removeGrade": {
      const idx = project.colourGrades.findIndex((g) => g.id === op.gradeId);
      if (idx < 0) throw new OpError("grade_not_found", `no grade "${op.gradeId}"`);
      const [removed] = project.colourGrades.splice(idx, 1);
      return { inverse: [{ type: "colour.upsertGrade", grade: clone(removed) }], summary: `Removed grade "${removed.name}"`, affectedIds: [op.gradeId] };
    }
    case "colour.applyToClip": {
      const track = findTrack(project, op.trackId);
      const clip = findClip(track, op.clipId);
      const old = clip.gradeId ?? null;
      clip.gradeId = op.gradeId;
      return {
        inverse: [{ type: "colour.applyToClip", trackId: op.trackId, clipId: op.clipId, gradeId: old }],
        summary: op.gradeId ? `Applied grade "${op.gradeId}" to clip "${clip.label ?? clip.id}"` : `Cleared grade on clip "${clip.label ?? clip.id}"`,
        affectedIds: [op.trackId, clip.id],
      };
    }
    case "photo.set": {
      const old = project.photo;
      project.photo = clone(op.photo);
      return {
        inverse: old ? [{ type: "photo.set", photo: clone(old) }] : [{ type: "photo.clear" }],
        summary: `Set photo canvas ${op.photo.width}x${op.photo.height} (${op.photo.layers.length} layers)`,
        affectedIds: [project.id],
      };
    }
    case "photo.clear": {
      const old = project.photo;
      delete project.photo;
      return { inverse: old ? [{ type: "photo.set", photo: clone(old) }] : [], summary: "Cleared photo", affectedIds: [project.id] };
    }
    case "photo.addLayer": {
      if (!project.photo) throw new OpError("no_photo", "project has no photo; use photo.set first");
      if (project.photo.layers.some((l) => l.id === op.layer.id)) {
        throw new OpError("duplicate_id", `layer "${op.layer.id}" already exists`);
      }
      project.photo.layers.push(clone(op.layer));
      return { inverse: [{ type: "photo.removeLayer", layerId: op.layer.id }], summary: `Added photo layer "${op.layer.name}"`, affectedIds: [op.layer.id] };
    }
    case "photo.updateLayer": {
      if (!project.photo) throw new OpError("no_photo", "project has no photo; use photo.set first");
      const layer = project.photo.layers.find((l) => l.id === op.layerId);
      if (!layer) throw new OpError("layer_not_found", `no photo layer "${op.layerId}"`);
      const oldPatch: Record<string, unknown> = {};
      for (const key of Object.keys(op.patch)) {
        oldPatch[key] = clone((layer as unknown as Record<string, unknown>)[key]);
      }
      Object.assign(layer, clone(op.patch));
      return {
        inverse: [{ type: "photo.updateLayer", layerId: op.layerId, patch: oldPatch }],
        summary: `Updated photo layer "${layer.name}"`,
        affectedIds: [op.layerId],
      };
    }
    case "photo.removeLayer": {
      if (!project.photo) throw new OpError("no_photo", "project has no photo; use photo.set first");
      const idx = project.photo.layers.findIndex((l) => l.id === op.layerId);
      if (idx < 0) throw new OpError("layer_not_found", `no photo layer "${op.layerId}"`);
      const [removed] = project.photo.layers.splice(idx, 1);
      return { inverse: [{ type: "photo.addLayer", layer: clone(removed) }], summary: `Removed photo layer "${removed.name}"`, affectedIds: [op.layerId] };
    }
    case "music.set": {
      const old = project.music;
      project.music = clone(op.music);
      return {
        inverse: old ? [{ type: "music.set", music: clone(old) }] : [{ type: "music.clear" }],
        summary: `Set music ${op.music.bpm}bpm (${op.music.tracks.length} tracks)`,
        affectedIds: [project.id],
      };
    }
    case "music.clear": {
      const old = project.music;
      delete project.music;
      return { inverse: old ? [{ type: "music.set", music: clone(old) }] : [], summary: "Cleared music", affectedIds: [project.id] };
    }
    case "music.addTrack": {
      if (!project.music) throw new OpError("no_music", "project has no music; use music.set first");
      if (project.music.tracks.some((t) => t.id === op.track.id)) {
        throw new OpError("duplicate_id", `music track "${op.track.id}" already exists`);
      }
      const track = clone(op.track);
      track.notes = track.notes ?? [];
      project.music.tracks.push(track);
      return { inverse: [{ type: "music.removeTrack", trackId: op.track.id }], summary: `Added music track "${op.track.name}"`, affectedIds: [op.track.id] };
    }
    case "music.removeTrack": {
      if (!project.music) throw new OpError("no_music", "project has no music; use music.set first");
      const idx = project.music.tracks.findIndex((t) => t.id === op.trackId);
      if (idx < 0) throw new OpError("track_not_found", `no music track "${op.trackId}"`);
      const [removed] = project.music.tracks.splice(idx, 1);
      return { inverse: [{ type: "music.addTrack", track: clone(removed) }], summary: `Removed music track "${removed.name}"`, affectedIds: [op.trackId] };
    }
    case "music.addNote": {
      if (!project.music) throw new OpError("no_music", "project has no music; use music.set first");
      const track = project.music.tracks.find((t) => t.id === op.trackId);
      if (!track) throw new OpError("track_not_found", `no music track "${op.trackId}"`);
      track.notes.push(clone(op.note));
      track.notes.sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);
      const index = track.notes.findIndex(
        (n) => n.pitch === op.note.pitch && n.startBeat === op.note.startBeat && n.durationBeats === op.note.durationBeats,
      );
      return {
        inverse: [{ type: "music.removeNote", trackId: op.trackId, index }],
        summary: `Added note ${op.note.pitch} at beat ${op.note.startBeat} on "${track.name}"`,
        affectedIds: [op.trackId],
      };
    }
    case "music.removeNote": {
      if (!project.music) throw new OpError("no_music", "project has no music; use music.set first");
      const track = project.music.tracks.find((t) => t.id === op.trackId);
      if (!track) throw new OpError("track_not_found", `no music track "${op.trackId}"`);
      if (op.index < 0 || op.index >= track.notes.length) {
        throw new OpError("note_not_found", `no note at index ${op.index} on music track "${track.id}"`);
      }
      const [removed] = track.notes.splice(op.index, 1);
      return {
        inverse: [{ type: "music.addNote", trackId: op.trackId, note: clone(removed) }],
        summary: `Removed note ${removed.pitch} from "${track.name}"`,
        affectedIds: [op.trackId],
      };
    }
    case "music.setTempo": {
      if (!project.music) throw new OpError("no_music", "project has no music; use music.set first");
      const old = project.music.bpm;
      project.music.bpm = op.bpm;
      return { inverse: [{ type: "music.setTempo", bpm: old }], summary: `Set tempo to ${op.bpm}bpm`, affectedIds: [project.id] };
    }
  }
}

/**
 * Apply a batch of ops atomically. The input project is never mutated;
 * on any error an OpError is thrown and the original is untouched.
 * Each applied op is appended to the op-log with its inverse.
 */
export function applyOps(
  project: Project,
  ops: Op[],
  opts: { actor?: string; now?: string } = {},
): ApplyResult {
  if (!Array.isArray(ops)) throw new OpError("invalid_ops", "ops must be an array");
  const draft = clone(project);
  const actor = opts.actor ?? "studio";
  const now = opts.now ?? new Date().toISOString();
  const records: OpRecord[] = [];
  const affected = new Set<Id>();

  ops.forEach((op, index) => {
    assertOpShape(op, index);
    let applied: Applied;
    try {
      applied = applyOne(draft, clone(op));
    } catch (e) {
      if (e instanceof OpError && e.opIndex === undefined) e.opIndex = index;
      throw e;
    }
    const errors = validateProject(draft).filter((i) => i.severity === "error");
    if (errors.length > 0) {
      throw new OpError(
        "validation_failed",
        `op ${index} (${op.type}) would make the project invalid: ` +
          errors.map((i) => `${i.path}: ${i.message}`).join("; "),
        index,
      );
    }
    const record: OpRecord = {
      seq: draft.opLog.length + 1,
      at: now,
      actor,
      op: clone(op),
      inverse: applied.inverse,
      summary: applied.summary,
    };
    draft.opLog.push(record);
    records.push(record);
    applied.affectedIds.forEach((id) => affected.add(id));
  });

  draft.updatedAt = now;
  return {
    project: draft,
    diff: {
      opsApplied: records.length,
      summaries: records.map((r) => r.summary),
      affectedIds: [...affected],
    },
    records,
  };
}

/** Undo the most recent logged op by applying its captured inverse. */
export function undoLast(project: Project, opts: { now?: string } = {}): { project: Project; undone: OpRecord } {
  if (project.opLog.length === 0) throw new OpError("nothing_to_undo", "op-log is empty");
  const draft = clone(project);
  const record = draft.opLog.pop() as OpRecord;
  for (const inverseOp of record.inverse) {
    applyOne(draft, clone(inverseOp));
  }
  const errors = validateProject(draft).filter((i) => i.severity === "error");
  if (errors.length > 0) {
    throw new OpError("validation_failed", `undo would make the project invalid: ${errors.map((i) => i.message).join("; ")}`);
  }
  draft.updatedAt = opts.now ?? new Date().toISOString();
  return { project: draft, undone: record };
}

/** Total timeline duration in ms (end of the last clip on any track). */
export function timelineDurationMs(project: Project): number {
  let end = 0;
  for (const track of project.timeline.tracks) {
    for (const clip of track.clips) end = Math.max(end, clip.startMs + clip.durationMs);
  }
  return end;
}
