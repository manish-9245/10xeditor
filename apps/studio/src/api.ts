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

export interface RenderRequest { label: string; format: string; aspect: string; captions: boolean; captionStyle: string }
export interface RenderResult { ok: boolean; via: 'daemon' | 'demo'; detail: string; jobId?: string }

/** POST /render to the daemon; never throws — offline falls back to a
 *  clearly-labelled local demo simulation in the UI. */
export async function requestRender(payload: RenderRequest): Promise<RenderResult> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 1400)
  try {
    const res = await fetch(`${DAEMON_URL}/render`, {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
    })
    if (!res.ok) throw new Error(String(res.status))
    const data = (await res.json().catch(() => ({}))) as { id?: string; jobId?: string }
    return { ok: true, via: 'daemon', jobId: data.jobId ?? data.id, detail: 'Queued on daemon · 127.0.0.1:4317' }
  } catch {
    return { ok: false, via: 'demo', detail: 'Daemon offline — simulating render locally (demo, no file written)' }
  } finally { clearTimeout(timer) }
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
