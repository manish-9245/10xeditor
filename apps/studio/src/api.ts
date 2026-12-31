import type { ProviderInfo } from './types'
import { MOCK_PROVIDERS } from './data'

export const DAEMON_URL = 'http://127.0.0.1:4317'

export interface DaemonState {
  online: boolean
  label: string
  providers: ProviderInfo[]
}

class HttpError extends Error { constructor(readonly status: number) { super(String(status)) } }

async function getJson(path: string, timeoutMs = 900): Promise<unknown> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${DAEMON_URL}${path}`, { signal: ctrl.signal })
    if (!res.ok) throw new HttpError(res.status)
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function normaliseProviders(raw: unknown): ProviderInfo[] | null {
  const list = Array.isArray(raw) ? raw : (raw as { providers?: unknown })?.providers
  if (!Array.isArray(list) || list.length === 0) return null
  const out: ProviderInfo[] = []
  const seen = new Set<string>()
  for (const item of list as Record<string, unknown>[]) {
    const kind = item.kind ?? item.type
    if (kind !== 'coding-tool' && kind !== 'api-key' && kind !== 'local-model') continue
    const detected = Boolean(item.detected ?? item.available ?? item.ready)
    // Concrete providers share a kind, so identity must be the daemon id
    // (falling back to kind+label), de-duplicated for stable React keys.
    let id = String(item.id ?? `${kind}:${String(item.label ?? item.name ?? kind)}`)
    if (seen.has(id)) id = `${id}#${out.length}`
    seen.add(id)
    out.push({
      id,
      kind,
      label: String(item.label ?? item.name ?? kind),
      detail: String(item.detail ?? item.description ?? ''),
      status: detected ? 'detected' : 'not-configured',
      statusLabel: String(item.statusLabel ?? item.status ?? (detected ? 'Detected' : 'Not configured')),
    })
  }
  return out.length ? out : null
}

/** Probe the local daemon; never throws — offline means demo mode. */
export async function probeDaemon(): Promise<DaemonState> {
  try {
    await getJson('/health')
    try {
      const providers = normaliseProviders(await getJson('/providers'))
      if (providers) return { online: true, label: 'Daemon connected · 127.0.0.1:4317', providers }
      return { online: true, label: 'Daemon connected · provider list empty — showing demo providers', providers: MOCK_PROVIDERS }
    } catch (err) {
      // /health is unauthenticated, so a token-protected daemon looks live
      // while /providers 401s. Never label mock data as connected then:
      // report auth-required and stay in (labelled) demo mode. The token is
      // deliberately not read into the browser bundle.
      if (err instanceof HttpError && (err.status === 401 || err.status === 403)) {
        return { online: false, label: 'Daemon live but auth required (TENX_TOKEN) — provider discovery unauthorized, showing demo providers', providers: MOCK_PROVIDERS }
      }
      return { online: true, label: 'Daemon connected · providers unavailable — showing demo providers', providers: MOCK_PROVIDERS }
    }
  } catch {
    return { online: false, label: 'Demo mode · daemon offline (127.0.0.1:4317)', providers: MOCK_PROVIDERS }
  }
}

/** Daemon render contract (apps/daemon/src/engine-routes.ts POST /render):
 *  { timeline, assets, grades, outputPath, aspect, captions: 'ass'|'drawtext'|'none' }
 *  -> 202 { job }. The studio builds that body from the active timeline. */
export interface RenderClipInput {
  id: string; label: string; start: number; duration: number; kind: string
  /** Real daemon asset id when this clip is imported media. */
  assetId?: string
  /** Offset into the source asset, seconds. */
  sourceIn?: number
}
export interface RenderAssetInput {
  id: string; kind: string; name: string
  /** "asset://<id>" for daemon-store media (daemon resolves the path). */
  uri: string
  durationMs?: number; width?: number; height?: number
}
export interface RenderTrackInput { id: string; label: string; clips: RenderClipInput[] }
export interface RenderRequest {
  label: string; format: string; aspect: string
  captionsOn: boolean; captionStyle: string
  tracks: RenderTrackInput[]
  captionCues: [number, number, string][]
  grade?: { saturation: number; contrast: number; temperature: number; tint: number; lut: string }
  outputPath?: string
  /** Real imported assets referenced by clips; defaults to the import registry. */
  assets?: RenderAssetInput[]
}
export interface RenderResult {
  ok: boolean; via: 'daemon' | 'demo'; detail: string; jobId?: string; outputPath?: string
  /** True when the daemon answered non-2xx: a real error, not offline. */
  daemonError?: boolean
}

const ASPECT_DIMS: Record<string, [number, number]> = {
  '16:9': [1920, 1080], '9:16': [1080, 1920], '1:1': [1080, 1080], '4:5': [1080, 1350],
}
const TRACK_KIND: Record<string, string> = {
  v1: 'video', v2: 'effect', cc: 'caption', a1: 'audio',
}
const FORMAT_EXT: [RegExp, string][] = [
  [/ProRes|MOV/i, 'mov'], [/WebM/i, 'webm'], [/GIF/i, 'gif'], [/H\.265|4K/i, 'mp4'],
]


/** Real imported media, as stored by the daemon asset store. */
export interface ImportedAsset {
  id: string; name: string; kind: 'video' | 'audio' | 'image'
  mime: string; sizeBytes: number; sha256: string
  /** Range-capable daemon content path, e.g. /assets/asset_x/content. */
  url: string
  durationMs?: number; width?: number; height?: number; fps?: number
  hasVideo?: boolean; hasAudio?: boolean; probeError?: string
  /** True when this is only a browser object URL (daemon was offline at
   *  import): previewable, but NOT renderable or transcribable. */
  localOnly?: boolean
  objectUrl?: string
}

/**
 * Import registry: clipId -> assetId and assetId -> asset, populated on
 * import. RenderPanel builds its payload from timeline clips alone, so
 * buildRenderBody consults this registry to attach real assetIds/assets
 * to the render request. (Passing payload.assets/clip.assetId explicitly
 * still wins.) Synthetic demo clips have no registry entry and render
 * exactly as before — labelled demo in the UI.
 */
const clipAssetRegistry = new Map<string, { assetId: string; sourceIn?: number }>()
const assetRegistry = new Map<string, ImportedAsset>()

export function registerImportedAsset(asset: ImportedAsset): void {
  assetRegistry.set(asset.id, asset)
}
export function registerClipAsset(clipId: string, assetId: string, sourceIn?: number): void {
  clipAssetRegistry.set(clipId, { assetId, sourceIn })
}
export function importedAssetForClip(clipId: string): ImportedAsset | undefined {
  const link = clipAssetRegistry.get(clipId)
  return link ? assetRegistry.get(link.assetId) : undefined
}
export function assetContentUrl(asset: ImportedAsset): string {
  return asset.localOnly && asset.objectUrl ? asset.objectUrl : `${DAEMON_URL}${asset.url}`
}

export interface UploadResult {
  ok: boolean; via: 'daemon' | 'local-only'; detail: string
  asset?: ImportedAsset; deduped?: boolean; daemonError?: boolean
}

/**
 * Import a file: raw-body POST /assets (content-addressed on the daemon,
 * probed with ffprobe). Only a transport failure falls back to a
 * browser object URL, labelled local-only — a daemon rejection (type,
 * size) is surfaced as an error, never papered over.
 */
export async function uploadAsset(file: File, projectId?: string): Promise<UploadResult> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 10 * 60_000)
  try {
    const query = new URLSearchParams({ name: file.name })
    if (projectId) query.set('projectId', projectId)
    const res = await fetch(`${DAEMON_URL}/assets?${query}`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': file.type || 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) },
      body: file,
    })
    const data = (await res.json().catch(() => ({}))) as {
      asset?: ImportedAsset; deduped?: boolean; error?: { code?: string; message?: string }
    }
    if (!res.ok || !data.asset) {
      return {
        ok: false, via: 'daemon', daemonError: true,
        detail: `Daemon rejected import (${res.status}${data.error?.code ? ` ${data.error.code}` : ''}): ${data.error?.message ?? 'unknown error'}`,
      }
    }
    registerImportedAsset(data.asset)
    return {
      ok: true, via: 'daemon', asset: data.asset, deduped: data.deduped,
      detail: data.deduped
        ? `Already in the library (same bytes) · ${data.asset.id}`
        : `Imported to daemon · ${data.asset.id}${data.asset.durationMs ? ` · ${(data.asset.durationMs / 1000).toFixed(1)}s` : ''}${data.asset.probeError ? ' · probe unavailable' : ''}`,
    }
  } catch {
    const kind = file.type.startsWith('audio/') ? 'audio' : file.type.startsWith('image/') ? 'image' : 'video'
    const asset: ImportedAsset = {
      id: `local-${Date.now()}`, name: file.name, kind, mime: file.type || 'application/octet-stream',
      sizeBytes: file.size, sha256: '', url: '', localOnly: true,
      objectUrl: URL.createObjectURL(file),
    }
    registerImportedAsset(asset)
    return {
      ok: true, via: 'local-only', asset,
      detail: 'Daemon offline — local preview only (not stored, not renderable). Start the daemon and re-import for real media.',
    }
  } finally { clearTimeout(timer) }
}

export async function listDaemonAssets(): Promise<ImportedAsset[] | null> {
  try {
    const data = (await getJson('/assets', 2500)) as { assets?: ImportedAsset[] }
    const assets = data.assets ?? []
    assets.forEach(registerImportedAsset)
    return assets
  } catch { return null }
}

/** Build the exact POST /render body the daemon accepts from studio state. */
export function buildRenderBody(payload: RenderRequest): Record<string, unknown> {
  const [width, height] = ASPECT_DIMS[payload.aspect] ?? ASPECT_DIMS['16:9']
  const ext = FORMAT_EXT.find(([re]) => re.test(payload.format))?.[1] ?? 'mp4'
  const slug = payload.label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || '10xeditor-render'
  const outputPath = payload.outputPath ?? `10xeditor-exports/${slug}.${ext}`
  const tracks = payload.tracks.map((track) => ({
    id: track.id,
    kind: TRACK_KIND[track.id] ?? 'effect',
    name: track.label,
    clips: track.clips.map((clip) => {
      const link = clipAssetRegistry.get(clip.id)
      const assetId = clip.assetId ?? link?.assetId
      const sourceIn = clip.sourceIn ?? link?.sourceIn
      return {
        id: clip.id,
        startMs: Math.round(clip.start * 1000),
        durationMs: Math.max(1, Math.round(clip.duration * 1000)),
        label: clip.label,
        // Real imported media: the daemon resolves asset:// ids to blob
        // paths in the asset store. Synthetic demo clips carry no assetId.
        ...(assetId && !assetId.startsWith('local-') ? { assetId } : {}),
        ...(sourceIn ? { inMs: Math.round(sourceIn * 1000) } : {}),
        // Caption cues ride on the caption track so the daemon can burn
        // them in (collectCaptions reads clip.caption.text).
        ...(track.id === 'cc' ? { caption: { text: clip.label.replace(/^[“"]|[”"]$/g, '') } } : {}),
      }
    }),
  }))
  // If the caption track was ripple-trimmed away, fall back to cue list.
  if (payload.captionsOn && !tracks.some((tr) => tr.kind === 'caption' && tr.clips.length) && payload.captionCues.length) {
    tracks.push({
      id: 'cc', kind: 'caption', name: 'Captions',
      clips: payload.captionCues.map(([a, b, text], i) => ({
        id: `cue-${i}`, startMs: Math.round(a * 1000),
        durationMs: Math.max(1, Math.round((b - a) * 1000)), label: text, caption: { text },
      })),
    } as never)
  }
  const g = payload.grade
  // Assets actually referenced by clips (explicit payload wins, else the
  // import registry). Local-only object-URL assets are excluded: the
  // daemon cannot render bytes it never received.
  const referenced = new Set<string>()
  for (const track of tracks) for (const clip of track.clips) {
    const assetId = (clip as { assetId?: string }).assetId
    if (assetId) referenced.add(assetId)
  }
  const assets: RenderAssetInput[] = (payload.assets ?? [...referenced]
    .map((id) => assetRegistry.get(id))
    .filter((a): a is ImportedAsset => a !== undefined && !a.localOnly)
    .map((a) => ({
      id: a.id, kind: a.kind, name: a.name, uri: `asset://${a.id}`,
      durationMs: a.durationMs, width: a.width, height: a.height,
    })))
    .filter((a) => referenced.has(a.id))
  return {
    timeline: { fps: 30, width, height, tracks },
    assets,
    grades: g ? [{
      id: 'studio-grade', name: `Studio grade (${g.lut})`,
      cdl: {
        slope: [1, 1, 1], offset: [0, 0, 0],
        power: [1, 1, 1], saturation: Math.max(0, 1 + g.saturation / 110),
      },
      ...(g.lut && g.lut !== 'none' ? { lut: { name: g.lut, intensity: 1 } } : {}),
      temperature: g.temperature, tint: g.tint,
    }] : [],
    outputPath,
    aspect: payload.aspect,
    // Caption style is a studio concern; the daemon mode is ass/none.
    captions: payload.captionsOn ? 'ass' : 'none',
  }
}

/** POST /render to the daemon; never throws. Only transport/timeout failures
 *  fall back to the labelled demo simulation — a non-2xx daemon response is
 *  surfaced as a render error with the daemon's own message. */
export async function requestRender(payload: RenderRequest): Promise<RenderResult> {
  const body = buildRenderBody(payload)
  const outputPath = String(body.outputPath)
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 4000)
  try {
    const res = await fetch(`${DAEMON_URL}/render`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    const data = (await res.json().catch(() => ({}))) as {
      job?: { id?: string }; id?: string; jobId?: string
      error?: { code?: string; message?: string }
    }
    if (!res.ok) {
      return {
        ok: false, via: 'daemon', daemonError: true, outputPath,
        detail: `Daemon rejected render (${res.status}${data.error?.code ? ` ${data.error.code}` : ''}): ${data.error?.message ?? 'unknown error'}`,
      }
    }
    const jobId = data.job?.id ?? data.jobId ?? data.id
    return {
      ok: true, via: 'daemon', jobId, outputPath,
      detail: `Queued on daemon · 127.0.0.1:4317 → ${outputPath}`,
    }
  } catch {
    return { ok: false, via: 'demo', outputPath, detail: 'Daemon offline — simulating render locally (demo, no file written)' }
  } finally { clearTimeout(timer) }
}

export interface DaemonJobState {
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'
  progress: number; detail: string
}

/** Poll GET /jobs/:id for a daemon render. Returns null on transport failure
 *  (caller keeps the last known state instead of fabricating progress). */
export async function pollRenderJob(jobId: string): Promise<DaemonJobState | null> {
  try {
    const data = (await getJson(`/jobs/${encodeURIComponent(jobId)}`, 2500)) as {
      job?: { status?: string; progress?: number; error?: { message?: string } }
    }
    const job = data.job
    if (!job?.status) return null
    const status = (['queued', 'running', 'done', 'failed', 'cancelled', 'interrupted'].includes(job.status)
      ? job.status : 'running') as DaemonJobState['status']
    return {
      status,
      progress: status === 'done' ? 100 : Math.max(0, Math.min(100, job.progress ?? 0)),
      detail: job.error?.message ? `Daemon job ${status}: ${job.error.message}` : `Daemon job ${status}`,
    }
  } catch {
    return null
  }
}

/** POST /jobs/:id/cancel — best effort; false on transport failure. */
export async function cancelRenderJob(jobId: string): Promise<boolean> {
  try {
    const res = await fetch(`${DAEMON_URL}/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' })
    return res.ok
  } catch { return false }
}

export interface RightsAssertion { rightsBasis: string; licenceNote?: string; rightsConfirmed: boolean }
export interface IngestResult { ok: boolean; via: 'daemon' | 'demo'; detail: string; data?: Record<string, unknown> }

async function postIngest(path: string, payload: Record<string, unknown>, timeoutMs = 120_000): Promise<IngestResult> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${DAEMON_URL}${path}`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const err = data.error as { message?: string } | undefined
      return { ok: false, via: 'daemon', detail: err?.message ?? `Daemon error ${res.status}`, data }
    }
    return { ok: true, via: 'daemon', detail: 'Done on daemon · provenance recorded', data }
  } catch {
    return { ok: false, via: 'demo', detail: 'Daemon offline — start it to download/analyse references locally' }
  } finally { clearTimeout(timer) }
}

/** Download a YouTube/reference URL (video, audio-only, or reference). */
export const ingestYoutube = (url: string, mode: string, rights: RightsAssertion, audioFormat?: string) =>
  postIngest('/ingest/youtube', { url, mode, rights, audioFormat, subtitles: true, thumbnail: true })
/** Direct https media file download with provenance. */
export const ingestUrl = (url: string, rights: RightsAssertion) => postIngest('/ingest/url', { url, rights })
/** Clone-a-reel: analyse a downloaded reference file into a profile + plan. */
export const analyseReference = (path: string) => postIngest('/ingest/reference', { path })
/** Grade from a reference picture/video link (or local path). */
export const gradeFromReferenceLink = (url: string, rights: RightsAssertion, intensity = 0.6) =>
  postIngest('/ingest/grade-reference', { url, rights, intensity })
export const gradeFromReferencePath = (path: string, intensity = 0.6) =>
  postIngest('/ingest/grade-reference', { path, intensity })

// ---------------------------------------------------------- daemon project

let cachedProjectId: string | null = null

async function postJson(path: string, payload: unknown, timeoutMs = 30_000): Promise<Record<string, unknown>> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${DAEMON_URL}${path}`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
    if (!res.ok) {
      const err = data.error as { code?: string; message?: string } | undefined
      throw Object.assign(
        new Error(err?.message ?? `daemon ${res.status}`),
        { status: res.status, code: err?.code },
      )
    }
    return data
  } finally { clearTimeout(timer) }
}

/** Create (once) the daemon project mirroring this studio session. */
export async function ensureDaemonProject(name = 'Studio project'): Promise<string | null> {
  if (cachedProjectId) return cachedProjectId
  try {
    const stored = localStorage.getItem('tenx-daemon-project')
    if (stored) {
      await getJson(`/projects/${encodeURIComponent(stored)}`, 2500)
      cachedProjectId = stored
      return stored
    }
  } catch { /* stale id or offline: fall through to create */ }
  try {
    const data = await postJson('/projects', { name }, 5000)
    const project = data.project as { id?: string } | undefined
    if (!project?.id) return null
    cachedProjectId = project.id
    try { localStorage.setItem('tenx-daemon-project', project.id) } catch { /* private mode */ }
    return project.id
  } catch { return null }
}

/**
 * Sync the studio timeline (real clips + assetIds) to the daemon project
 * so Director planning/approval and project renders see what the user
 * sees. Returns the project id, or null when the daemon is unreachable.
 */
export async function syncStudioProject(payload: RenderRequest): Promise<string | null> {
  const projectId = await ensureDaemonProject()
  if (!projectId) return null
  const body = buildRenderBody(payload)
  try {
    await postJson(`/projects/${encodeURIComponent(projectId)}/sync`, {
      timeline: body.timeline, assets: body.assets, colourGrades: body.grades,
    }, 10_000)
    return projectId
  } catch { return null }
}

export interface DaemonProjectClip {
  id: string; assetId?: string; startMs: number; durationMs: number; inMs?: number
  label?: string; caption?: { text: string }
}
export interface DaemonProject {
  id: string; name: string
  assets: { id: string; kind: string; name: string; uri: string; durationMs?: number; width?: number; height?: number }[]
  timeline: { fps: number; width: number; height: number
    tracks: { id: string; kind: string; name: string; clips: DaemonProjectClip[] }[] }
}

export async function fetchDaemonProject(projectId: string): Promise<DaemonProject | null> {
  try {
    const data = (await getJson(`/projects/${encodeURIComponent(projectId)}`, 5000)) as { project?: DaemonProject }
    return data.project ?? null
  } catch { return null }
}

// --------------------------------------------------------------- Director

export interface DirectorPlanResult {
  via: 'daemon' | 'offline'
  detail: string
  projectId?: string
  /** Plan steps as display lines + diff lines, straight from the daemon. */
  steps?: { id: string; title: string; deferred: boolean; confidence?: number }[]
  diff?: { sign: '+' | '-' | '~'; text: string }[]
  brainLabel?: string
  /** Set when the chosen provider failed and the builtin brain planned. */
  providerError?: string
  valid?: boolean
  issues?: string[]
}

/**
 * Ask the daemon Director to plan. When providerId names a real detected
 * provider, the daemon actually invokes it (coding tool / local model /
 * API key); mock/demo ids plan with the builtin brain. Transport failure
 * returns via:'offline' so the caller can use the labelled demo planner.
 */
export async function requestDirectorPlan(
  prompt: string,
  providerId: string | undefined,
  payload: RenderRequest,
): Promise<DirectorPlanResult> {
  const projectId = await syncStudioProject(payload)
  if (!projectId) return { via: 'offline', detail: 'Daemon offline' }
  const realProvider = providerId && !providerId.startsWith('mock:') ? providerId : undefined
  try {
    // Coding tools / local models can take minutes; the daemon caps at 180s.
    const data = await postJson('/director/plan', {
      projectId, prompt, ...(realProvider ? { providerId: realProvider } : {}),
    }, 200_000)
    const plan = data.plan as {
      steps?: { id: string; title: string; ops: unknown[]; deferredReason?: string; confidence?: number }[]
      diff?: { summaries?: string[] } | null
      validation?: { ok: boolean; issues: { severity: string; message: string }[] }
      brain?: { name: string; kind: string }
    } | undefined
    const brain = data.brain as { name?: string; providerName?: string; model?: string } | undefined
    const steps = (plan?.steps ?? []).map((s) => ({
      id: s.id, title: s.title, deferred: s.ops.length === 0, confidence: s.confidence,
    }))
    const diff: { sign: '+' | '-' | '~'; text: string }[] = (plan?.steps ?? []).map((s) => ({
      sign: s.ops.length === 0 ? '~' as const : '+' as const,
      text: s.deferredReason ? `${s.title} — deferred: ${s.deferredReason}` : `${s.title} (${s.ops.length} op${s.ops.length === 1 ? '' : 's'})`,
    }))
    return {
      via: 'daemon', projectId, steps, diff,
      detail: 'Planned on daemon',
      brainLabel: brain?.providerName
        ? `${brain.providerName}${brain.model ? ` · ${brain.model}` : ''}`
        : 'Builtin brain (on-device, no key)',
      providerError: typeof data.providerError === 'string' ? data.providerError : undefined,
      valid: plan?.validation?.ok ?? Boolean(plan?.diff),
      issues: (plan?.validation?.issues ?? []).map((i) => `${i.severity}: ${i.message}`),
    }
  } catch (e) {
    const status = (e as { status?: number })?.status
    if (status) {
      return { via: 'daemon', projectId, detail: `Daemon rejected plan (${status}): ${(e as Error).message}`, valid: false, issues: [(e as Error).message] }
    }
    return { via: 'offline', detail: 'Daemon offline' }
  }
}

export interface DirectorApproveResult {
  ok: boolean; detail: string; project?: DaemonProject
}

/** Approve the daemon-stored plan; returns the updated project to mirror. */
export async function approveDirectorPlan(projectId: string): Promise<DirectorApproveResult> {
  try {
    const data = await postJson('/director/approve', { projectId, acknowledgeFlagged: true }, 30_000)
    return { ok: true, detail: 'Approved on daemon', project: data.project as DaemonProject }
  } catch (e) {
    return { ok: false, detail: `Daemon approve failed: ${(e as Error).message}` }
  }
}

// -------------------------------------------------------------- transcribe

export interface TranscribeResult {
  available: boolean; detail: string
  cues: { startMs: number; endMs: number; text: string }[]
  words: { text: string; startMs: number; endMs: number }[]
}

/** Whisper transcription of an uploaded asset (graceful when absent). */
export async function transcribeAsset(assetId: string): Promise<TranscribeResult> {
  try {
    const data = await postJson('/captions/transcribe', { assetId }, 10 * 60_000)
    if (data.available !== true) {
      return {
        available: false, cues: [], words: [],
        detail: `Transcription unavailable: ${String(data.reason ?? 'whisper.cpp not installed')} — captions stay manual.`,
      }
    }
    return {
      available: true,
      detail: 'Transcribed locally with whisper.cpp',
      cues: (data.cues as TranscribeResult['cues']) ?? [],
      words: (data.words as TranscribeResult['words']) ?? [],
    }
  } catch (e) {
    return { available: false, cues: [], words: [], detail: `Transcription failed: ${(e as Error).message}` }
  }
}
