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
export interface RenderClipInput { id: string; label: string; start: number; duration: number; kind: string }
export interface RenderTrackInput { id: string; label: string; clips: RenderClipInput[] }
export interface RenderRequest {
  label: string; format: string; aspect: string
  captionsOn: boolean; captionStyle: string
  tracks: RenderTrackInput[]
  captionCues: [number, number, string][]
  grade?: { saturation: number; contrast: number; temperature: number; tint: number; lut: string }
  outputPath?: string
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
    clips: track.clips.map((clip) => ({
      id: clip.id,
      startMs: Math.round(clip.start * 1000),
      durationMs: Math.max(1, Math.round(clip.duration * 1000)),
      label: clip.label,
      // Caption cues ride on the caption track so the daemon can burn them
      // in (collectCaptions reads clip.caption.text); other clips carry no
      // assetId because studio media is synthetic until real files land.
      ...(track.id === 'cc' ? { caption: { text: clip.label.replace(/^[“"]|[”"]$/g, '') } } : {}),
    })),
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
  return {
    timeline: { fps: 30, width, height, tracks },
    assets: [],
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

/** Direct https media file download with provenance. The daemon returns the
 *  asset as `{ asset, probe }`; normalise it to `files` so the clone-a-reel
 *  flow can find the downloaded media the same way it does for yt-dlp. */
export async function ingestUrl(url: string, rights: RightsAssertion): Promise<IngestResult> {
  const r = await postIngest('/ingest/url', { url, rights })
  if (r.ok && r.data && !Array.isArray(r.data.files)) {
    const asset = r.data.asset as { uri?: string } | undefined
    if (asset?.uri) r.data = { ...r.data, files: [asset.uri] }
  }
  return r
}

/** Clone-a-reel: analyse a downloaded reference file into a profile + plan. */
export const analyseReference = (path: string) => postIngest('/ingest/reference', { path })
/** Grade from a reference picture/video link (or local path). */
export const gradeFromReferenceLink = (url: string, rights: RightsAssertion, intensity = 0.6) =>
  postIngest('/ingest/grade-reference', { url, rights, intensity })
export const gradeFromReferencePath = (path: string, intensity = 0.6) =>
  postIngest('/ingest/grade-reference', { path, intensity })
