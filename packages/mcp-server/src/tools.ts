/**
 * Semantic editing tools exposed over MCP. A coding tool (Claude Code,
 * Codex, Cursor, ...) edits by submitting ops — it never touches project
 * files directly, so every change is validated, logged and undoable.
 */
export interface McpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const projectId = { type: "string", description: "Project id from list_projects / create_project" };
const str = { type: "string" };
const num = { type: "number" };
const obj = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object", properties, required,
});

/**
 * One schema per supported op variant, so MCP clients can construct valid
 * edits from the advertised apply_ops schema alone. Each variant pins its
 * `type` const and required fields (including nested payload requirements);
 * the daemon/core still validates the full nested shape and semantics.
 */
export const OP_SCHEMAS: Record<string, unknown>[] = [
  obj({ type: { const: "project.rename" }, name: str }, ["type", "name"]),
  obj({ type: { const: "asset.add" },
    asset: obj({ id: str, kind: { type: "string", enum: ["video", "audio", "image", "lut", "font", "other"] }, name: str, uri: str },
      ["id", "kind", "name", "uri"]), index: { type: "integer", minimum: 0 } }, ["type", "asset"]),
  obj({ type: { const: "asset.remove" }, assetId: str }, ["type", "assetId"]),
  obj({ type: { const: "timeline.addTrack" },
    track: obj({ id: str, kind: { type: "string", enum: ["video", "audio", "caption", "effect"] }, name: str,
      clips: { type: "array", items: { type: "object" } } }, ["id", "kind", "name", "clips"]),
    index: { type: "integer", minimum: 0 } }, ["type", "track"]),
  obj({ type: { const: "timeline.removeTrack" }, trackId: str }, ["type", "trackId"]),
  obj({ type: { const: "timeline.addClip" }, trackId: str,
    clip: obj({ id: str, startMs: num, durationMs: num }, ["id", "startMs", "durationMs"]) },
    ["type", "trackId", "clip"]),
  obj({ type: { const: "timeline.removeClip" }, trackId: str, clipId: str }, ["type", "trackId", "clipId"]),
  obj({ type: { const: "timeline.moveClip" }, trackId: str, clipId: str, startMs: num, toTrackId: str },
    ["type", "trackId", "clipId", "startMs"]),
  obj({ type: { const: "timeline.trimClip" }, trackId: str, clipId: str,
    startMs: num, durationMs: num, inMs: { type: ["number", "null"], description: "null clears the source offset" } },
    ["type", "trackId", "clipId"]),
  obj({ type: { const: "timeline.setCaption" }, trackId: str, clipId: str, text: str,
    words: { type: "array", items: obj({ text: str, startMs: num, endMs: num }, ["text", "startMs", "endMs"]) } },
    ["type", "trackId", "clipId", "text"]),
  obj({ type: { const: "timeline.clearCaption" }, trackId: str, clipId: str }, ["type", "trackId", "clipId"]),
  obj({ type: { const: "timeline.addKeyframe" }, trackId: str, clipId: str,
    keyframe: obj({ atMs: num, property: str, value: { type: ["number", "string"] },
      easing: { type: "string", enum: ["linear", "ease-in", "ease-out", "ease-in-out", "hold"] } },
      ["atMs", "property", "value"]) }, ["type", "trackId", "clipId", "keyframe"]),
  obj({ type: { const: "timeline.removeKeyframe" }, trackId: str, clipId: str,
    index: { type: "integer", minimum: 0 } }, ["type", "trackId", "clipId", "index"]),
  obj({ type: { const: "colour.upsertGrade" },
    grade: obj({ id: str, name: str, cdl: obj({
      slope: { type: "array", items: num, minItems: 3, maxItems: 3 },
      offset: { type: "array", items: num, minItems: 3, maxItems: 3 },
      power: { type: "array", items: num, minItems: 3, maxItems: 3 },
      saturation: num }, ["slope", "offset", "power", "saturation"]) }, ["id", "name", "cdl"]),
    index: { type: "integer", minimum: 0 } }, ["type", "grade"]),
  obj({ type: { const: "colour.removeGrade" }, gradeId: str }, ["type", "gradeId"]),
  obj({ type: { const: "colour.applyToClip" }, trackId: str, clipId: str,
    gradeId: { type: ["string", "null"] } }, ["type", "trackId", "clipId", "gradeId"]),
  obj({ type: { const: "photo.set" },
    photo: obj({ width: num, height: num, layers: { type: "array", items: { type: "object" } } },
      ["width", "height", "layers"]) }, ["type", "photo"]),
  obj({ type: { const: "photo.clear" } }, ["type"]),
  obj({ type: { const: "photo.addLayer" },
    layer: obj({ id: str, name: str, kind: { type: "string", enum: ["image", "adjustment", "text", "mask"] },
      visible: { type: "boolean" }, opacity: num }, ["id", "name", "kind", "visible", "opacity"]),
    index: { type: "integer", minimum: 0 } }, ["type", "layer"]),
  obj({ type: { const: "photo.updateLayer" }, layerId: str,
    patch: { type: "object", description: "Partial layer fields; id is immutable and must not be patched" } },
    ["type", "layerId", "patch"]),
  obj({ type: { const: "photo.removeLayer" }, layerId: str }, ["type", "layerId"]),
  obj({ type: { const: "music.set" },
    music: obj({ bpm: num, tracks: { type: "array", items: { type: "object" } } }, ["bpm", "tracks"]) },
    ["type", "music"]),
  obj({ type: { const: "music.clear" } }, ["type"]),
  obj({ type: { const: "music.addTrack" },
    track: obj({ id: str, name: str, kind: { type: "string", enum: ["midi", "audio", "stem"] },
      notes: { type: "array", items: { type: "object" } } }, ["id", "name", "kind", "notes"]),
    index: { type: "integer", minimum: 0 } }, ["type", "track"]),
  obj({ type: { const: "music.removeTrack" }, trackId: str }, ["type", "trackId"]),
  obj({ type: { const: "music.addNote" }, trackId: str,
    note: obj({ pitch: num, startBeat: num, durationBeats: num }, ["pitch", "startBeat", "durationBeats"]) },
    ["type", "trackId", "note"]),
  obj({ type: { const: "music.removeNote" }, trackId: str, index: { type: "integer", minimum: 0 } },
    ["type", "trackId", "index"]),
  obj({ type: { const: "music.setTempo" }, bpm: num }, ["type", "bpm"]),
];

export const TOOLS: McpTool[] = [
  {
    name: "list_projects",
    description: "List projects in the local 10xeditor daemon.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "create_project",
    description: "Create a new project (defaults: 1920x1080, 30fps, V1/A1/Captions tracks).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        width: { type: "number", exclusiveMinimum: 0, description: "Timeline width in px (> 0)" },
        height: { type: "number", exclusiveMinimum: 0, description: "Timeline height in px (> 0)" },
        fps: { type: "number", minimum: 1, maximum: 240, description: "Frames per second (1-240)" },
      },
    },
  },
  {
    name: "get_project",
    description: "Fetch the full project IR (timeline, photo, music, grades, op-log).",
    inputSchema: { type: "object", properties: { projectId }, required: ["projectId"] },
  },
  {
    name: "apply_ops",
    description:
      "Apply a batch of editing ops atomically. Each op matches one variant of the ops item schema " +
      "(timeline, colour, photo, music, asset and project ops). " +
      "Returns the updated project and a human-readable diff. Invalid batches change nothing.",
    inputSchema: {
      type: "object",
      properties: {
        projectId,
        actor: { type: "string", description: 'Who is editing, e.g. "claude-code"' },
        ops: {
          type: "array", minItems: 1, description: "Ops to apply in order",
          items: { oneOf: OP_SCHEMAS },
        },
      },
      required: ["projectId", "ops"],
    },
  },
  {
    name: "undo",
    description: "Undo the most recent op on a project (exact inverse from the op-log).",
    inputSchema: { type: "object", properties: { projectId }, required: ["projectId"] },
  },
  {
    name: "list_packs",
    description: "List installed packs: editing recipes, colour grades, caption styles, music genres.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "list_providers",
    description:
      "List detected AI brains (coding tools, local models, API-key presence) with privacy/cost/latency " +
      "badges. Pass capability to get a ranked routing recommendation.",
    inputSchema: {
      type: "object",
      properties: {
        capability: { type: "string", enum: ["director", "vision", "asr", "tts", "music", "image"] },
        allowCloud: { type: "boolean", description: "Set false to restrict routing to local providers" },
      },
    },
  },
  {
    name: "render",
    description: "Queue a real render job for a project to outputPath on the daemon machine. Returns a job id; poll with get_job.",
    inputSchema: {
      type: "object",
      properties: {
        projectId,
        outputPath: { type: "string", description: "Local output file path, e.g. /tmp/cut.mp4" },
        aspect: { type: "string", enum: ["9:16", "1:1", "16:9", "4:5"] },
      },
      required: ["projectId", "outputPath"],
    },
  },
  {
    name: "qc",
    description: "Queue a quality-check job (loudness, black frames, caption overflow). (Stub in this foundation release.)",
    inputSchema: { type: "object", properties: { projectId }, required: ["projectId"] },
  },
  {
    name: "analyse",
    description: "Queue an analysis job (transcription, scene detection, beat tracking). (Stub in this foundation release.)",
    inputSchema: { type: "object", properties: { projectId }, required: ["projectId"] },
  },
  {
    name: "preview",
    description: "Render a single preview frame at a timestamp. Not implemented yet — returns a structured error until the renderer lands.",
    inputSchema: {
      type: "object",
      properties: { projectId, atMs: { type: "number" } },
      required: ["projectId", "atMs"],
    },
  },
  {
    name: "get_job",
    description: "Poll a render/qc/analyse job by id.",
    inputSchema: {
      type: "object",
      properties: { jobId: { type: "string" } },
      required: ["jobId"],
    },
  },
];
