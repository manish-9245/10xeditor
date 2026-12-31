import type { ProviderInfo } from './types'
import { MOCK_PROVIDERS } from './data'

export const DAEMON_URL = 'http://127.0.0.1:4317'

export interface DaemonState {
  online: boolean
  label: string
  providers: ProviderInfo[]
}

async function getJson(path: string, timeoutMs = 900): Promise<unknown> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetch(`${DAEMON_URL}${path}`, { signal: ctrl.signal })
    if (!res.ok) throw new Error(String(res.status))
    return await res.json()
  } finally {
    clearTimeout(timer)
  }
}

function normaliseProviders(raw: unknown): ProviderInfo[] | null {
  const list = Array.isArray(raw) ? raw : (raw as { providers?: unknown })?.providers
  if (!Array.isArray(list) || list.length === 0) return null
  const out: ProviderInfo[] = []
  for (const item of list as Record<string, unknown>[]) {
    const kind = item.kind ?? item.id ?? item.type
    if (kind !== 'coding-tool' && kind !== 'api-key' && kind !== 'local-model') continue
    const detected = Boolean(item.detected ?? item.available ?? item.ready)
    out.push({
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
    let providers = MOCK_PROVIDERS
    try {
      providers = normaliseProviders(await getJson('/providers')) ?? MOCK_PROVIDERS
    } catch { /* health ok, providers optional */ }
    return { online: true, label: 'Daemon connected · 127.0.0.1:4317', providers }
  } catch {
    return { online: false, label: 'Demo mode · daemon offline (127.0.0.1:4317)', providers: MOCK_PROVIDERS }
  }
}
