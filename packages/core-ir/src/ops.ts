import type { Clip, Id, Op, OpRecord, Project, Track } from "./types.ts";
import { validateColour, validateProject } from "./validate.ts";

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
  // Same ranges validateProject enforces, checked up front so an invalid
  // project is never created/persisted only to fail every later op.
  const bad = (msg: string): never => { throw new OpError("invalid_project", msg); };
  if (typeof name !== "string" || !name) bad("project name must be a non-empty string");
  if (opts.id !== undefined && (typeof opts.id !== "string" || !opts.id)) bad("project id must be a non-empty string");
  if (opts.width !== undefined && (!Number.isFinite(opts.width) || opts.width <= 0)) bad("width must be > 0");
  if (opts.height !== undefined && (!Number.isFinite(opts.height) || opts.height <= 0)) bad("height must be > 0");
  if (opts.fps !== undefined && (!Number.isFinite(opts.fps) || opts.fps < 1 || opts.fps > 240)) {
    bad("fps must be between 1 and 240");
  }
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
  "timeline.setCaption", "timeline.clearCaption", "timeline.addKeyframe", "timeline.removeKeyframe",
  "colour.upsertGrade", "colour.removeGrade", "colour.applyToClip",
  "photo.set", "photo.clear", "photo.addLayer", "photo.updateLayer", "photo.removeLayer",
  "music.set", "music.clear", "music.addTrack", "music.removeTrack",
  "music.addNote", "music.removeNote", "music.setTempo",
]);

/**
 * Runtime shape check for ops arriving as untrusted JSON (HTTP / MCP).
 * Validates the complete nested payload of every op variant — not just the
 * top level — so malformed JSON is rejected with OpError("invalid_op")
 * before any mutation, instead of throwing a raw TypeError in applyOne or
 * being stored as invalid IR. Unknown extra fields are tolerated (forward
 * compatibility, e.g. asset provenance); known fields must be well-typed.
 * Range/semantic rules (overlaps, dangling refs, ...) remain
 * validateProject's job, run after each op in applyOps.
 */
export function assertOpShape(value: unknown, opIndex?: number): asserts value is Op {
  const bad = (msg: string): never => {
    throw new OpError("invalid_op", msg, opIndex);
  };
  if (!value || typeof value !== "object" || Array.isArray(value)) bad("op must be an object");
  const op = value as Record<string, unknown>;
  if (typeof op.type !== "string" || !OP_TYPES.has(op.type)) {
    bad(`unknown op type ${JSON.stringify(op.type)}`);
  }
  const isObj = (v: unknown): v is Record<string, unknown> =>
    !!v && typeof v === "object" && !Array.isArray(v);
  const ctx = (path: string) => `${op.type}: "${path}"`;
  const reqString = (o: Record<string, unknown>, field: string, path = field): void => {
    if (typeof o[field] !== "string" || o[field] === "") bad(`${ctx(path)} must be a non-empty string`);
  };
  const optString = (o: Record<string, unknown>, field: string, path = field): void => {
    if (o[field] !== undefined && typeof o[field] !== "string") bad(`${ctx(path)} must be a string`);
  };
  const reqNumber = (o: Record<string, unknown>, field: string, path = field): void => {
    if (typeof o[field] !== "number" || !Number.isFinite(o[field])) bad(`${ctx(path)} must be a finite number`);
  };
  const optNumber = (o: Record<string, unknown>, field: string, path = field): void => {
    if (o[field] !== undefined) reqNumber(o, field, path);
  };
  const optBool = (o: Record<string, unknown>, field: string, path = field): void => {
    if (o[field] !== undefined && typeof o[field] !== "boolean") bad(`${ctx(path)} must be a boolean`);
  };
  const reqEnum = (o: Record<string, unknown>, field: string, allowed: string[], path = field): void => {
    if (typeof o[field] !== "string" || !allowed.includes(o[field] as string)) {
      bad(`${ctx(path)} must be one of ${allowed.join(", ")}`);
    }
  };
  const optIndex = (o: Record<string, unknown>, field = "index"): void => {
    if (o[field] !== undefined && (!Number.isInteger(o[field]) || (o[field] as number) < 0)) {
      bad(`${ctx(field)} must be a non-negative integer`);
    }
  };
  const reqObject = (o: Record<string, unknown>, field: string, path = field): Record<string, unknown> => {
    if (!isObj(o[field])) bad(`${ctx(path)} must be an object`);
    return o[field] as Record<string, unknown>;
  };
  const reqArray = (o: Record<string, unknown>, field: string, path = field): unknown[] => {
    if (!Array.isArray(o[field])) bad(`${ctx(path)} must be an array`);
    return o[field] as unknown[];
  };

  const checkWords = (words: unknown, path: string): void => {
    if (!Array.isArray(words)) bad(`${ctx(path)} must be an array`);
    (words as unknown[]).forEach((w, i) => {
      if (!isObj(w)) bad(`${ctx(`${path}[${i}]`)} must be an object`);
      const word = w as Record<string, unknown>;
      if (typeof word.text !== "string") bad(`${ctx(`${path}[${i}].text`)} must be a string`);
      reqNumber(word, "startMs", `${path}[${i}].startMs`);
      reqNumber(word, "endMs", `${path}[${i}].endMs`);
    });
  };
  const checkKeyframe = (kf: unknown, path: string): void => {
    if (!isObj(kf)) bad(`${ctx(path)} must be an object`);
    const k = kf as Record<string, unknown>;
    reqNumber(k, "atMs", `${path}.atMs`);
    reqString(k, "property", `${path}.property`);
    if (typeof k.value !== "number" && typeof k.value !== "string") {
      bad(`${ctx(`${path}.value`)} must be a number or a string`);
    }
    if (typeof k.value === "number" && !Number.isFinite(k.value)) {
      bad(`${ctx(`${path}.value`)} must be a finite number`);
    }
    if (k.easing !== undefined) {
      reqEnum(k, "easing", ["linear", "ease-in", "ease-out", "ease-in-out", "hold"], `${path}.easing`);
    }
  };
  const checkClip = (clip: unknown, path: string): void => {
    if (!isObj(clip)) bad(`${ctx(path)} must be an object`);
    const c = clip as Record<string, unknown>;
    reqString(c, "id", `${path}.id`);
    optString(c, "assetId", `${path}.assetId`);
    reqNumber(c, "startMs", `${path}.startMs`);
    reqNumber(c, "durationMs", `${path}.durationMs`);
    optNumber(c, "inMs", `${path}.inMs`);
    optString(c, "label", `${path}.label`);
    optNumber(c, "opacity", `${path}.opacity`);
    optNumber(c, "gainDb", `${path}.gainDb`);
    if (c.gradeId !== undefined && c.gradeId !== null && typeof c.gradeId !== "string") {
      bad(`${ctx(`${path}.gradeId`)} must be a string or null`);
    }
    if (c.caption !== undefined) {
      const caption = reqObject(c, "caption", `${path}.caption`);
      if (typeof caption.text !== "string" || caption.text === "") {
        bad(`${ctx(`${path}.caption.text`)} must be a non-empty string`);
      }
      if (caption.words !== undefined) checkWords(caption.words, `${path}.caption.words`);
    }
    if (c.keyframes !== undefined) {
      if (!Array.isArray(c.keyframes)) bad(`${ctx(`${path}.keyframes`)} must be an array`);
      (c.keyframes as unknown[]).forEach((kf, i) => checkKeyframe(kf, `${path}.keyframes[${i}]`));
    }
  };
  const checkAsset = (asset: unknown, path: string): void => {
    if (!isObj(asset)) bad(`${ctx(path)} must be an object`);
    const a = asset as Record<string, unknown>;
    reqString(a, "id", `${path}.id`);
    reqEnum(a, "kind", ["video", "audio", "image", "lut", "font", "other"], `${path}.kind`);
    reqString(a, "name", `${path}.name`);
    reqString(a, "uri", `${path}.uri`);
    for (const f of ["durationMs", "width", "height", "sampleRate"]) optNumber(a, f, `${path}.${f}`);
    optString(a, "hash", `${path}.hash`);
  };
  const checkTrack = (track: unknown, path: string): void => {
    if (!isObj(track)) bad(`${ctx(path)} must be an object`);
    const t = track as Record<string, unknown>;
    reqString(t, "id", `${path}.id`);
    reqEnum(t, "kind", ["video", "audio", "caption", "effect"], `${path}.kind`);
    reqString(t, "name", `${path}.name`);
    optBool(t, "muted", `${path}.muted`);
    optBool(t, "locked", `${path}.locked`);
    reqArray(t, "clips", `${path}.clips`).forEach((clip, i) => checkClip(clip, `${path}.clips[${i}]`));
  };
  const checkLayerFields = (l: Record<string, unknown>, path: string, partial: boolean): void => {
    if (!partial || l.name !== undefined) reqString(l, "name", `${path}.name`);
    if (!partial || l.kind !== undefined) {
      reqEnum(l, "kind", ["image", "adjustment", "text", "mask"], `${path}.kind`);
    }
    optString(l, "assetId", `${path}.assetId`);
    if (!partial || l.visible !== undefined) {
      if (typeof l.visible !== "boolean") bad(`${ctx(`${path}.visible`)} must be a boolean`);
    }
    if (!partial || l.opacity !== undefined) reqNumber(l, "opacity", `${path}.opacity`);
    optString(l, "blendMode", `${path}.blendMode`);
    optString(l, "text", `${path}.text`);
    if (l.adjustment !== undefined) {
      const adj = reqObject(l, "adjustment", `${path}.adjustment`);
      for (const f of ["exposure", "contrast", "saturation", "temperature"]) {
        optNumber(adj, f, `${path}.adjustment.${f}`);
      }
      optString(adj, "gradeId", `${path}.adjustment.gradeId`);
    }
  };
  const checkLayer = (layer: unknown, path: string): void => {
    if (!isObj(layer)) bad(`${ctx(path)} must be an object`);
    const l = layer as Record<string, unknown>;
    reqString(l, "id", `${path}.id`);
    checkLayerFields(l, path, false);
  };
  const checkNote = (note: unknown, path: string): void => {
    if (!isObj(note)) bad(`${ctx(path)} must be an object`);
    const n = note as Record<string, unknown>;
    reqNumber(n, "pitch", `${path}.pitch`);
    reqNumber(n, "startBeat", `${path}.startBeat`);
    reqNumber(n, "durationBeats", `${path}.durationBeats`);
    optNumber(n, "velocity", `${path}.velocity`);
  };
  const checkMusicTrack = (track: unknown, path: string): void => {
    if (!isObj(track)) bad(`${ctx(path)} must be an object`);
    const t = track as Record<string, unknown>;
    reqString(t, "id", `${path}.id`);
    reqString(t, "name", `${path}.name`);
    reqEnum(t, "kind", ["midi", "audio", "stem"], `${path}.kind`);
    optString(t, "instrument", `${path}.instrument`);
    optString(t, "stemAssetId", `${path}.stemAssetId`);
    optNumber(t, "gainDb", `${path}.gainDb`);
    optNumber(t, "pan", `${path}.pan`);
    reqArray(t, "notes", `${path}.notes`).forEach((note, i) => checkNote(note, `${path}.notes[${i}]`));
  };

  switch (op.type) {
    case "project.rename": reqString(op, "name"); break;
    case "asset.add": checkAsset(op.asset, "asset"); optIndex(op); break;
    case "asset.remove": reqString(op, "assetId"); break;
    case "timeline.addTrack": checkTrack(op.track, "track"); optIndex(op); break;
    case "timeline.removeTrack": reqString(op, "trackId"); break;
    case "timeline.addClip": reqString(op, "trackId"); checkClip(op.clip, "clip"); break;
    case "timeline.removeClip": reqString(op, "trackId"); reqString(op, "clipId"); break;
    case "timeline.moveClip":
      reqString(op, "trackId"); reqString(op, "clipId"); reqNumber(op, "startMs");
      optString(op, "toTrackId");
      break;
    case "timeline.trimClip":
      reqString(op, "trackId"); reqString(op, "clipId");
      optNumber(op, "startMs"); optNumber(op, "durationMs");
      if (op.inMs !== undefined && op.inMs !== null) reqNumber(op, "inMs");
      break;
    case "timeline.setCaption":
      reqString(op, "trackId"); reqString(op, "clipId"); reqString(op, "text");
      if (op.words !== undefined) checkWords(op.words, "words");
      break;
    case "timeline.clearCaption": reqString(op, "trackId"); reqString(op, "clipId"); break;
    case "timeline.addKeyframe":
      reqString(op, "trackId"); reqString(op, "clipId"); checkKeyframe(op.keyframe, "keyframe");
      break;
    case "timeline.removeKeyframe":
      reqString(op, "trackId"); reqString(op, "clipId");
      if (!Number.isInteger(op.index) || (op.index as number) < 0) {
        bad(`${ctx("index")} must be a non-negative integer`);
      }
      break;
    case "colour.upsertGrade": {
      reqObject(op, "grade");
      const issues = validateColour(op.grade as never, "grade");
      if (issues.length > 0) {
        bad(`${op.type}: ${issues.map((i) => `${i.path}: ${i.message}`).join("; ")}`);
      }
      optIndex(op);
      break;
    }
    case "colour.removeGrade": reqString(op, "gradeId"); break;
    case "colour.applyToClip":
      reqString(op, "trackId"); reqString(op, "clipId");
      if (op.gradeId !== undefined && op.gradeId !== null && typeof op.gradeId !== "string") {
        bad(`${ctx("gradeId")} must be a string or null`);
      }
      break;
    case "photo.set": {
      const photo = reqObject(op, "photo");
      reqNumber(photo, "width", "photo.width");
      reqNumber(photo, "height", "photo.height");
      reqArray(photo, "layers", "photo.layers")
        .forEach((layer, i) => checkLayer(layer, `photo.layers[${i}]`));
      if (photo.nodes !== undefined) {
        reqArray(photo, "nodes", "photo.nodes").forEach((node, i) => {
          if (!isObj(node)) bad(`${ctx(`photo.nodes[${i}]`)} must be an object`);
          const n = node as Record<string, unknown>;
          reqString(n, "id", `photo.nodes[${i}].id`);
          reqString(n, "type", `photo.nodes[${i}].type`);
          reqArray(n, "inputs", `photo.nodes[${i}].inputs`).forEach((input, ii) => {
            if (typeof input !== "string" || input === "") {
              bad(`${ctx(`photo.nodes[${i}].inputs[${ii}]`)} must be a non-empty string`);
            }
          });
          if (n.params !== undefined && !isObj(n.params)) {
            bad(`${ctx(`photo.nodes[${i}].params`)} must be an object`);
          }
        });
      }
      break;
    }
    case "photo.addLayer": checkLayer(op.layer, "layer"); optIndex(op); break;
    case "photo.updateLayer": {
      reqString(op, "layerId");
      const patch = reqObject(op, "patch");
      // Renaming a layer id would strand the captured inverse (it looks the
      // layer up by the old id), so id is not a patchable field.
      if ("id" in patch) bad(`${ctx("patch.id")} must not be patched; layer ids are immutable`);
      const allowed = new Set(["name", "kind", "assetId", "visible", "opacity", "blendMode", "text", "adjustment"]);
      for (const key of Object.keys(patch)) {
        if (!allowed.has(key)) bad(`${ctx(`patch.${key}`)} is not a patchable layer field`);
      }
      checkLayerFields(patch, "patch", true);
      break;
    }
    case "photo.removeLayer": reqString(op, "layerId"); break;
    case "music.set": {
      const music = reqObject(op, "music");
      reqNumber(music, "bpm", "music.bpm");
      optString(music, "key", "music.key");
      if (music.timeSignature !== undefined) {
        const ts = music.timeSignature;
        if (!Array.isArray(ts) || ts.length !== 2 || !ts.every((n) => typeof n === "number" && Number.isFinite(n))) {
          bad(`${ctx("music.timeSignature")} must be [beats, beatUnit] numbers`);
        }
      }
      reqArray(music, "tracks", "music.tracks")
        .forEach((track, i) => checkMusicTrack(track, `music.tracks[${i}]`));
      break;
    }
    case "music.addTrack": checkMusicTrack(op.track, "track"); optIndex(op); break;
    case "music.removeTrack": reqString(op, "trackId"); break;
    case "music.addNote": reqString(op, "trackId"); checkNote(op.note, "note"); break;
    case "music.removeNote":
      reqString(op, "trackId");
      if (!Number.isInteger(op.index) || (op.index as number) < 0) {
        bad(`${ctx("index")} must be a non-negative integer`);
      }
      break;
    case "music.setTempo": reqNumber(op, "bpm"); break;
    case "photo.clear": case "music.clear": break;
    default: bad(`unknown op type ${JSON.stringify(op.type)}`);
  }
}

function findTrack(project: Project, trackId: Id): Track {
  const tracks = project.timeline?.tracks;
  if (!Array.isArray(tracks)) throw new OpError("invalid_project", "project timeline.tracks must be an array");
  const track = tracks.find((t) => t?.id === trackId);
  if (!track) throw new OpError("track_not_found", `no timeline track "${trackId}"`);
  return track;
}
function findClip(track: Track, clipId: Id): Clip {
  if (!Array.isArray(track.clips)) throw new OpError("invalid_project", `track "${track.id}" clips must be an array`);
  const clip = track.clips.find((c) => c?.id === clipId);
  if (!clip) throw new OpError("clip_not_found", `no clip "${clipId}" on track "${track.id}"`);
  return clip;
}
function sortClips(track: Track): void {
  track.clips.sort((a, b) => a.startMs - b.startMs);
}
function clone<T>(value: T): T {
  return structuredClone(value);
}
/** Insert at an optional index (clamped); appends when index is absent. */
function insertAt<T>(list: T[], item: T, index: number | undefined): void {
  if (index === undefined) list.push(item);
  else list.splice(Math.max(0, Math.min(index, list.length)), 0, item);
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
      insertAt(project.assets, clone(op.asset), op.index);
      return { inverse: [{ type: "asset.remove", assetId: op.asset.id }], summary: `Added asset "${op.asset.name}"`, affectedIds: [op.asset.id] };
    }
    case "asset.remove": {
      const idx = project.assets.findIndex((a) => a.id === op.assetId);
      if (idx < 0) throw new OpError("asset_not_found", `no asset "${op.assetId}"`);
      const [removed] = project.assets.splice(idx, 1);
      return { inverse: [{ type: "asset.add", asset: clone(removed), index: idx }], summary: `Removed asset "${removed.name}"`, affectedIds: [op.assetId] };
    }
    case "timeline.addTrack": {
      if (project.timeline.tracks.some((t) => t.id === op.track.id)) {
        throw new OpError("duplicate_id", `track "${op.track.id}" already exists`);
      }
      const track = clone(op.track);
      track.clips = Array.isArray(track.clips) ? track.clips : [];
      sortClips(track);
      insertAt(project.timeline.tracks, track, op.index);
      return { inverse: [{ type: "timeline.removeTrack", trackId: op.track.id }], summary: `Added ${op.track.kind} track "${op.track.name}"`, affectedIds: [op.track.id] };
    }
    case "timeline.removeTrack": {
      const idx = project.timeline.tracks.findIndex((t) => t.id === op.trackId);
      if (idx < 0) throw new OpError("track_not_found", `no timeline track "${op.trackId}"`);
      const [removed] = project.timeline.tracks.splice(idx, 1);
      return { inverse: [{ type: "timeline.addTrack", track: clone(removed), index: idx }], summary: `Removed track "${removed.name}" (${removed.clips?.length ?? 0} clips)`, affectedIds: [op.trackId] };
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
      // Locked tracks reject moves in either direction (as addClip does),
      // checked before the clip is removed from its source.
      if (from.locked) throw new OpError("track_locked", `track "${from.id}" is locked`);
      if (to.locked) throw new OpError("track_locked", `track "${to.id}" is locked`);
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
        // null (not 0) when inMs was absent, so undo restores the absence
        // exactly instead of inventing a 0 source offset.
        startMs: clip.startMs, durationMs: clip.durationMs, inMs: clip.inMs ?? null,
      };
      if (op.startMs !== undefined) clip.startMs = op.startMs;
      if (op.durationMs !== undefined) clip.durationMs = op.durationMs;
      if (op.inMs === null) delete clip.inMs;
      else if (op.inMs !== undefined) clip.inMs = op.inMs;
      sortClips(track);
      return { inverse: [inverse], summary: `Trimmed clip "${clip.label ?? clip.id}" to ${clip.durationMs}ms`, affectedIds: [op.trackId, clip.id] };
    }
    case "timeline.setCaption": {
      const track = findTrack(project, op.trackId);
      const clip = findClip(track, op.clipId);
      const old = clip.caption;
      // Empty text only arrives as a legacy pre-clearCaption inverse in an
      // old op-log; treat it as clearing rather than storing an empty
      // caption that validation rejects on caption tracks.
      if (op.text === "") delete clip.caption;
      else clip.caption = op.words ? { text: op.text, words: clone(op.words) } : { text: op.text };
      const inverse: Op[] = old
        ? [{ type: "timeline.setCaption", trackId: op.trackId, clipId: op.clipId, text: old.text, words: old.words }]
        : [{ type: "timeline.clearCaption", trackId: op.trackId, clipId: op.clipId }];
      return { inverse, summary: `Set caption on "${clip.label ?? clip.id}": "${op.text.slice(0, 60)}"`, affectedIds: [op.trackId, clip.id] };
    }
    case "timeline.clearCaption": {
      const track = findTrack(project, op.trackId);
      const clip = findClip(track, op.clipId);
      const old = clip.caption;
      delete clip.caption;
      const inverse: Op[] = old
        ? [{ type: "timeline.setCaption", trackId: op.trackId, clipId: op.clipId, text: old.text, words: old.words }]
        : [{ type: "timeline.clearCaption", trackId: op.trackId, clipId: op.clipId }];
      return { inverse, summary: `Cleared caption on "${clip.label ?? clip.id}"`, affectedIds: [op.trackId, clip.id] };
    }
    case "timeline.addKeyframe": {
      const track = findTrack(project, op.trackId);
      const clip = findClip(track, op.clipId);
      clip.keyframes = Array.isArray(clip.keyframes) ? clip.keyframes : [];
      // Track the inserted object itself: a duplicate (same atMs+property)
      // must not make the inverse remove the pre-existing keyframe.
      const inserted = clone(op.keyframe);
      clip.keyframes.push(inserted);
      clip.keyframes.sort((a, b) => a.atMs - b.atMs);
      const index = clip.keyframes.indexOf(inserted);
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
      if (keyframes.length === 0) delete clip.keyframes;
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
      else insertAt(project.colourGrades, clone(op.grade), op.index);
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
      return { inverse: [{ type: "colour.upsertGrade", grade: clone(removed), index: idx }], summary: `Removed grade "${removed.name}"`, affectedIds: [op.gradeId] };
    }
    case "colour.applyToClip": {
      const track = findTrack(project, op.trackId);
      const clip = findClip(track, op.clipId);
      const old = clip.gradeId;
      if (op.gradeId === undefined) delete clip.gradeId;
      else clip.gradeId = op.gradeId;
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
        summary: `Set photo canvas ${op.photo.width}x${op.photo.height} (${op.photo.layers?.length ?? 0} layers)`,
        affectedIds: [project.id],
      };
    }
    case "photo.clear": {
      const old = project.photo;
      delete project.photo;
      return { inverse: old ? [{ type: "photo.set", photo: clone(old) }] : [], summary: "Cleared photo", affectedIds: [project.id] };
    }
    case "photo.addLayer": {
      if (!project.photo || !Array.isArray(project.photo.layers)) throw new OpError("no_photo", "project has no photo; use photo.set first");
      if (project.photo.layers.some((l) => l.id === op.layer.id)) {
        throw new OpError("duplicate_id", `layer "${op.layer.id}" already exists`);
      }
      insertAt(project.photo.layers, clone(op.layer), op.index);
      return { inverse: [{ type: "photo.removeLayer", layerId: op.layer.id }], summary: `Added photo layer "${op.layer.name}"`, affectedIds: [op.layer.id] };
    }
    case "photo.updateLayer": {
      if (!project.photo || !Array.isArray(project.photo.layers)) throw new OpError("no_photo", "project has no photo; use photo.set first");
      const layer = project.photo.layers.find((l) => l.id === op.layerId);
      if (!layer) throw new OpError("layer_not_found", `no photo layer "${op.layerId}"`);
      // Ids are immutable: renaming one would strand the inverse, which
      // looks the layer up by its original id.
      if (op.patch && "id" in op.patch) {
        throw new OpError("invalid_op", "photo.updateLayer: patch.id must not be patched; layer ids are immutable");
      }
      const oldPatch: Record<string, unknown> = {};
      for (const key of Object.keys(op.patch)) {
        oldPatch[key] = clone((layer as unknown as Record<string, unknown>)[key]);
      }
      // A patch value of undefined deletes the field, so undoing a patch
      // that added an optional field restores its absence exactly.
      for (const [key, value] of Object.entries(clone(op.patch))) {
        if (value === undefined) delete (layer as unknown as Record<string, unknown>)[key];
        else (layer as unknown as Record<string, unknown>)[key] = value;
      }
      return {
        inverse: [{ type: "photo.updateLayer", layerId: op.layerId, patch: oldPatch }],
        summary: `Updated photo layer "${layer.name}"`,
        affectedIds: [op.layerId],
      };
    }
    case "photo.removeLayer": {
      if (!project.photo || !Array.isArray(project.photo.layers)) throw new OpError("no_photo", "project has no photo; use photo.set first");
      const idx = project.photo.layers.findIndex((l) => l.id === op.layerId);
      if (idx < 0) throw new OpError("layer_not_found", `no photo layer "${op.layerId}"`);
      const [removed] = project.photo.layers.splice(idx, 1);
      return { inverse: [{ type: "photo.addLayer", layer: clone(removed), index: idx }], summary: `Removed photo layer "${removed.name}"`, affectedIds: [op.layerId] };
    }
    case "music.set": {
      const old = project.music;
      project.music = clone(op.music);
      return {
        inverse: old ? [{ type: "music.set", music: clone(old) }] : [{ type: "music.clear" }],
        summary: `Set music ${op.music.bpm}bpm (${op.music.tracks?.length ?? 0} tracks)`,
        affectedIds: [project.id],
      };
    }
    case "music.clear": {
      const old = project.music;
      delete project.music;
      return { inverse: old ? [{ type: "music.set", music: clone(old) }] : [], summary: "Cleared music", affectedIds: [project.id] };
    }
    case "music.addTrack": {
      if (!project.music || !Array.isArray(project.music.tracks)) throw new OpError("no_music", "project has no music; use music.set first");
      if (project.music.tracks.some((t) => t.id === op.track.id)) {
        throw new OpError("duplicate_id", `music track "${op.track.id}" already exists`);
      }
      const track = clone(op.track);
      track.notes = Array.isArray(track.notes) ? track.notes : [];
      insertAt(project.music.tracks, track, op.index);
      return { inverse: [{ type: "music.removeTrack", trackId: op.track.id }], summary: `Added music track "${op.track.name}"`, affectedIds: [op.track.id] };
    }
    case "music.removeTrack": {
      if (!project.music || !Array.isArray(project.music.tracks)) throw new OpError("no_music", "project has no music; use music.set first");
      const idx = project.music.tracks.findIndex((t) => t.id === op.trackId);
      if (idx < 0) throw new OpError("track_not_found", `no music track "${op.trackId}"`);
      const [removed] = project.music.tracks.splice(idx, 1);
      return { inverse: [{ type: "music.addTrack", track: clone(removed), index: idx }], summary: `Removed music track "${removed.name}"`, affectedIds: [op.trackId] };
    }
    case "music.addNote": {
      if (!project.music || !Array.isArray(project.music.tracks)) throw new OpError("no_music", "project has no music; use music.set first");
      const track = project.music.tracks.find((t) => t.id === op.trackId);
      if (!track) throw new OpError("track_not_found", `no music track "${op.trackId}"`);
      if (!Array.isArray(track.notes)) throw new OpError("invalid_project", `music track "${track.id}" notes must be an array`);
      // Track the inserted object itself: a duplicate note (same pitch,
      // timing and duration) must not make the inverse remove the original.
      const inserted = clone(op.note);
      track.notes.push(inserted);
      track.notes.sort((a, b) => a.startBeat - b.startBeat || a.pitch - b.pitch);
      const index = track.notes.indexOf(inserted);
      return {
        inverse: [{ type: "music.removeNote", trackId: op.trackId, index }],
        summary: `Added note ${op.note.pitch} at beat ${op.note.startBeat} on "${track.name}"`,
        affectedIds: [op.trackId],
      };
    }
    case "music.removeNote": {
      if (!project.music || !Array.isArray(project.music.tracks)) throw new OpError("no_music", "project has no music; use music.set first");
      const track = project.music.tracks.find((t) => t.id === op.trackId);
      if (!track) throw new OpError("track_not_found", `no music track "${op.trackId}"`);
      if (!Array.isArray(track.notes) || op.index < 0 || op.index >= track.notes.length) {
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
      if (!project.music || !Array.isArray(project.music.tracks)) throw new OpError("no_music", "project has no music; use music.set first");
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
  if (!project || typeof project !== "object" || Array.isArray(project)) {
    throw new OpError("invalid_project", "project must be an object");
  }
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
      if (e instanceof OpError) {
        if (e.opIndex === undefined) e.opIndex = index;
        throw e;
      }
      // A malformed stored project (or any residual shape gap) must surface
      // as a client error, never a raw TypeError / HTTP 500.
      if (e instanceof TypeError) {
        throw new OpError("invalid_op", `op ${index} (${op.type}) could not be applied: ${e.message}`, index);
      }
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
    if (!Array.isArray(draft.opLog)) {
      throw new OpError("invalid_project", "project opLog must be an array", index);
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
  if (!project || typeof project !== "object" || !Array.isArray(project.opLog)) {
    throw new OpError("invalid_project", "project opLog must be an array");
  }
  if (project.opLog.length === 0) throw new OpError("nothing_to_undo", "op-log is empty");
  const draft = clone(project);
  const record = draft.opLog.pop() as OpRecord;
  if (!record || !Array.isArray(record.inverse)) {
    throw new OpError("invalid_project", "op-log record inverse must be an array");
  }
  for (const inverseOp of record.inverse) {
    try {
      applyOne(draft, clone(inverseOp));
    } catch (e) {
      if (e instanceof TypeError) {
        throw new OpError("invalid_project", `undo could not be applied: ${e.message}`);
      }
      throw e;
    }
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
  for (const track of project.timeline?.tracks ?? []) {
    for (const clip of track?.clips ?? []) {
      if (Number.isFinite(clip?.startMs) && Number.isFinite(clip?.durationMs)) {
        end = Math.max(end, clip.startMs + clip.durationMs);
      }
    }
  }
  return end;
}
