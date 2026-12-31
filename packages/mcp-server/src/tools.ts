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
        width: { type: "number" },
        height: { type: "number" },
        fps: { type: "number" },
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
      "Apply a batch of editing ops atomically. Op types include timeline.addClip, timeline.moveClip, " +
      "timeline.trimClip, timeline.setCaption, timeline.addKeyframe, colour.upsertGrade, colour.applyToClip, " +
      "photo.addLayer, photo.updateLayer, music.addNote, music.setTempo, asset.add, project.rename. " +
      "Returns the updated project and a human-readable diff. Invalid batches change nothing.",
    inputSchema: {
      type: "object",
      properties: {
        projectId,
        actor: { type: "string", description: 'Who is editing, e.g. "claude-code"' },
        ops: { type: "array", items: { type: "object" }, description: "Ops to apply in order" },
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
    description: "Queue a render job for a project. Returns a job id; poll with get_job. (Renderer is a stub in this foundation release.)",
    inputSchema: { type: "object", properties: { projectId }, required: ["projectId"] },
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
