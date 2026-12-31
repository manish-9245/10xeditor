import { useState } from 'react'
import Dex from './Dex'
import { analyseReference, gradeFromReferenceLink, ingestUrl, ingestYoutube } from '../api'
import { useStudio } from '../store'

const RIGHTS = [
  { id: 'own-content', label: 'My own content' },
  { id: 'licensed', label: 'I hold a licence' },
  { id: 'creative-commons', label: 'Creative Commons / public domain' },
  { id: 'personal-reference', label: 'Personal reference only (not for export)' },
]

/**
 * Reference ingest: paste a YouTube/reference link, download video or
 * audio, clone-a-reel analysis, or grade-from-reference-picture.
 * Rights must be confirmed before any download; provenance is recorded
 * by the daemon and personal-reference media is blocked from export.
 */
export default function ReferencePanel() {
  const s = useStudio()
  const [url, setUrl] = useState('')
  const [mode, setMode] = useState('reference')
  const [rightsBasis, setRightsBasis] = useState('personal-reference')
  const [licenceNote, setLicenceNote] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState('')
  const rights = { rightsBasis, licenceNote: licenceNote || undefined, rightsConfirmed: confirmed }
  const isYoutube = /youtube\.com|youtu\.be|vimeo\.com|tiktok\.com|instagram\.com/.test(url)

  const run = async (label: string, fn: () => Promise<{ ok: boolean; detail: string; data?: Record<string, unknown> }>) => {
    if (!confirmed) { setResult('Confirm your rights basis first — downloads need it, and provenance is recorded.'); return }
    setBusy(true); setResult(`${label}…`)
    const r = await fn()
    setBusy(false)
    setResult(r.detail + (r.data ? ` · ${JSON.stringify(r.data).slice(0, 280)}` : ''))
    if (r.ok) s.showToast(`${label} complete — provenance recorded`)
  }

  return (
    <section className="side-card studio-panel" aria-label="Reference ingest">
      <div className="panel-head">
        <Dex pose="director" size={30} />
        <strong>Reference / download</strong>
        <span className="badge ghost">{s.daemonOnline ? 'daemon · yt-dlp if installed' : 'needs daemon'}</span>
      </div>
      <p className="muted">
        Paste a YouTube or media link: download video/audio, analyse it as a clone-a-reel
        reference (pacing, captions, grade, tempo — matched on <em>your</em> footage), or
        grade from a reference picture. Inspired-by, never a copy.
      </p>
      <input
        value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://youtube.com/watch?v=… or https://…/reference.jpg"
        aria-label="Reference URL" style={{ width: '100%' }}
      />
      <div className="row" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
        <select value={mode} aria-label="Download mode" onChange={(e) => setMode(e.target.value)}>
          <option value="reference">Reference (720p + subs + thumbnail)</option>
          <option value="video">Video (1080p)</option>
          <option value="audio">Audio only (MP3)</option>
        </select>
        <select value={rightsBasis} aria-label="Rights basis" onChange={(e) => setRightsBasis(e.target.value)}>
          {RIGHTS.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
        </select>
        {rightsBasis === 'licensed' && (
          <input value={licenceNote} onChange={(e) => setLicenceNote(e.target.value)}
            placeholder="Licence note (required)" aria-label="Licence note" />
        )}
      </div>
      <label style={{ display: 'flex', gap: 8, marginTop: 8 }}>
        <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
        <span>I confirm I have the rights for this use. Provenance + licence will be recorded;
          personal-reference media cannot be exported. No DRM circumvention.</span>
      </label>
      <div className="row" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
        <button className="approve" disabled={busy || !url}
          onClick={() => run('Download', () => isYoutube
            ? ingestYoutube(url, mode, rights, mode === 'audio' ? 'mp3' : undefined)
            : ingestUrl(url, rights))}>
          Download
        </button>
        <button disabled={busy || !url}
          onClick={() => run('Grade from reference', () => gradeFromReferenceLink(url, rights, 0.6))}>
          Grade from this picture/link
        </button>
        <button disabled={busy || !url}
          onClick={() => run('Analyse reference', async () => {
            const dl = isYoutube ? await ingestYoutube(url, 'reference', rights) : await ingestUrl(url, rights)
            if (!dl.ok) return dl
            const files = (dl.data?.files as string[] | undefined) ?? []
            const media = files.find((f) => /\.(mp4|mov|webm)$/.test(f))
            return media ? analyseReference(media) : { ok: true, detail: 'Downloaded; analyse the file from the daemon', data: dl.data }
          })}>
          Clone-a-reel analysis
        </button>
      </div>
      {result && <p className="muted" role="status">{result}</p>}
    </section>
  )
}
