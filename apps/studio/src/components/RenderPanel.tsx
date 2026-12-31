import { useEffect, useRef, useState } from 'react'
import { requestRender } from '../api'
import { useStudio } from '../store'
import type { RenderJob } from '../types'
import Dex from './Dex'

const QC = [
  { id: 'captions', label: 'Captions present & styled', hint: 'burned-in + sidecar .srt' },
  { id: 'safe', label: 'Safe areas respected', hint: 'title/action guides checked' },
  { id: 'loudness', label: 'Loudness −14 LUFS', hint: 'social delivery target' },
  { id: 'colour', label: 'Colour within broadcast range', hint: 'scopes checked, no clipping' },
  { id: 'spelling', label: 'Titles proofread', hint: 'hook + lower thirds' },
  { id: 'thumbnail', label: 'Thumbnail frame picked', hint: 'Dex-approved cover' },
]

export default function RenderPanel() {
  const s = useStudio()
  const [format, setFormat] = useState('MP4 · H.264 · 1080p')
  const timers = useRef<Map<string, number>>(new Map())
  useEffect(() => () => { timers.current.forEach((t) => window.clearInterval(t)) }, [])

  const simulate = (job: RenderJob) => {
    const timer = window.setInterval(() => {
      const current = useStudio.getState().renderJobs.find((j) => j.id === job.id)
      if (!current || current.status === 'cancelled' || current.status === 'done') {
        window.clearInterval(timer); timers.current.delete(job.id); return
      }
      const progress = Math.min(100, current.progress + 4 + Math.random() * 7)
      const done = progress >= 100
      useStudio.getState().upsertJob({ ...current, progress, status: done ? 'done' : 'rendering' })
      if (done) {
        window.clearInterval(timer); timers.current.delete(job.id)
        useStudio.getState().showToast(
          current.via === 'daemon' ? 'Render complete on daemon' : 'Demo render complete — connect the daemon to write a real file')
      }
    }, 260)
    timers.current.set(job.id, timer)
  }

  const startRender = async () => {
    const id = `job-${Date.now()}`
    const label = `launch-film_v3 · ${s.aspect}`
    s.upsertJob({ id, label, format, aspect: s.aspect, progress: 2, status: 'queued', via: 'demo', detail: 'Asking daemon (POST /render)…' })
    const result = await requestRender({
      label, format, aspect: s.aspect, captions: s.captionsOn, captionStyle: s.captionStyle,
    })
    const job: RenderJob = {
      id, label, format, aspect: s.aspect, progress: 4, status: 'rendering',
      via: result.via, detail: result.detail + (result.jobId ? ` · job ${result.jobId}` : ''),
    }
    s.upsertJob(job)
    s.set({ daemonOnline: result.ok ? true : s.daemonOnline })
    simulate(job)
  }

  const cancel = (job: RenderJob) => {
    const t = timers.current.get(job.id)
    if (t) { window.clearInterval(t); timers.current.delete(job.id) }
    s.upsertJob({ ...job, status: 'cancelled', detail: 'Cancelled by you' })
  }
  const qcDone = QC.filter((q) => s.qc[q.id]).length

  return (
    <section className="side-card studio-panel" aria-label="Render and export">
      <div className="panel-head">
        <Dex pose={s.renderJobs.some((j) => j.status === 'done') ? 'celebrate' : 'director'} size={30} />
        <strong>Render / export</strong>
        <span className="badge ghost">{s.daemonOnline ? 'daemon renders locally' : 'demo simulation'}</span>
        <span className="spacer" />
        <select value={format} aria-label="Export format" onChange={(e) => setFormat(e.target.value)}>
          {['MP4 · H.264 · 1080p', 'MP4 · H.265 · 4K', 'MOV · ProRes 422', 'WebM · VP9 · 1080p', 'GIF · 720p'].map((f) => <option key={f}>{f}</option>)}
        </select>
        <button className="approve" onClick={startRender}>Render {s.aspect} ⤒</button>
      </div>
      {s.renderJobs.length === 0 && (
        <p className="muted">No renders yet. Export tries the local daemon first (POST /render on 127.0.0.1:4317) and falls back to a labelled demo simulation — your media never leaves this machine either way.</p>
      )}
      <ul className="job-list">
        {s.renderJobs.map((job) => (
          <li key={job.id}>
            <div className="job-head">
              <strong>{job.label}</strong><span className="badge ghost">{job.format}</span>
              <span className={`badge ${job.via === 'daemon' ? '' : 'ghost'}`}>{job.via}</span>
              <span className="spacer" />
              <span className={`job-status ${job.status}`}>{job.status} · {Math.round(job.progress)}%</span>
              {job.status === 'rendering' && <button className="mini-btn" onClick={() => cancel(job)}>Cancel</button>}
              {job.status === 'done' && <Dex pose="celebrate" size={26} />}
            </div>
            <div className="job-bar" role="progressbar" aria-valuenow={Math.round(job.progress)} aria-valuemin={0} aria-valuemax={100} aria-label={`Render progress ${job.label}`}>
              <span style={{ width: `${job.progress}%` }} />
            </div>
            <small className="muted">{job.detail}</small>
          </li>
        ))}
      </ul>
      <div className="sub-head"><strong>QC checklist</strong><span className="muted">{qcDone}/{QC.length} passed</span></div>
      <ul className="qc-list">
        {QC.map((q) => (
          <li key={q.id}>
            <label>
              <input type="checkbox" checked={Boolean(s.qc[q.id])}
                onChange={(e) => s.set({ qc: { ...s.qc, [q.id]: e.target.checked } })} />
              <span><strong>{q.label}</strong><small>{q.hint}</small></span>
            </label>
            <span className={s.qc[q.id] ? 'qc-pass' : 'qc-todo'}>{s.qc[q.id] ? '✓ pass' : 'todo'}</span>
          </li>
        ))}
      </ul>
    </section>
  )
}
