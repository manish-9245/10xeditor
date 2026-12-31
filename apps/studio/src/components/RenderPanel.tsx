import { useEffect, useRef, useState } from 'react'
import { cancelRenderJob, pollRenderJob, requestRender } from '../api'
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

  const stopTimer = (id: string) => {
    const timer = timers.current.get(id)
    if (timer) { window.clearInterval(timer); timers.current.delete(id) }
  }
  // Unmount only drops timers; jobs stay in the store and are resumed on
  // remount below, so switching studios never stalls a render forever.
  useEffect(() => () => { timers.current.forEach((timer) => window.clearInterval(timer)); timers.current.clear() }, [])

  /** Demo jobs simulate locally (labelled); daemon jobs are polled for real
   *  progress — never fabricate progress or completion for a daemon job. */
  const track = (job: RenderJob) => {
    if (timers.current.has(job.id)) return
    const timer = window.setInterval(async () => {
      const current = useStudio.getState().renderJobs.find((j) => j.id === job.id)
      if (!current || current.status === 'cancelled' || current.status === 'done' || current.status === 'failed') {
        stopTimer(job.id); return
      }
      if (current.via === 'daemon' && current.daemonJobId) {
        const polled = await pollRenderJob(current.daemonJobId)
        if (!polled) return // transport hiccup: keep last known state
        const latest = useStudio.getState().renderJobs.find((j) => j.id === job.id)
        if (!latest || latest.status === 'cancelled') { stopTimer(job.id); return }
        const status = polled.status === 'running' || polled.status === 'interrupted' ? 'rendering'
          : polled.status
        useStudio.getState().upsertJob({
          ...latest, progress: polled.progress, status,
          detail: polled.status === 'done' && latest.outputPath
            ? `Render complete on daemon → ${latest.outputPath}` : polled.detail,
        })
        if (status === 'done' || status === 'failed' || status === 'cancelled') {
          stopTimer(job.id)
          useStudio.getState().showToast(status === 'done' ? 'Render complete on daemon' : polled.detail)
        }
        return
      }
      const progress = Math.min(100, current.progress + 4 + Math.random() * 7)
      const done = progress >= 100
      useStudio.getState().upsertJob({ ...current, progress, status: done ? 'done' : 'rendering' })
      if (done) {
        stopTimer(job.id)
        useStudio.getState().showToast('Demo render complete — connect the daemon to write a real file')
      }
    }, 700)
    timers.current.set(job.id, timer)
  }

  // Resume tracking any active jobs left over from before an unmount.
  useEffect(() => {
    useStudio.getState().renderJobs
      .filter((j) => j.status === 'queued' || j.status === 'rendering')
      .forEach(track)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const startRender = async () => {
    const id = `job-${Date.now()}`
    const label = `launch-film_v3 · ${s.aspect}`
    s.upsertJob({ id, label, format, aspect: s.aspect, progress: 2, status: 'queued', via: 'demo', detail: 'Asking daemon (POST /render)…' })
    const result = await requestRender({
      label, format, aspect: s.aspect, captionsOn: s.captionsOn, captionStyle: s.captionStyle,
      tracks: s.tracks.video.map((tr) => ({
        id: tr.id, label: tr.label,
        clips: tr.clips.map((c) => ({ id: c.id, label: c.label, start: c.start, duration: c.duration, kind: c.kind })),
      })),
      captionCues: s.captions,
      grade: { saturation: s.grade.saturation, contrast: s.grade.contrast,
               temperature: s.grade.temperature, tint: s.grade.tint, lut: s.grade.lut },
    })
    if (result.daemonError) {
      // Daemon answered and rejected: surface it, do not fake a demo render.
      s.upsertJob({ id, label, format, aspect: s.aspect, progress: 0, status: 'failed',
        via: 'daemon', detail: result.detail, outputPath: result.outputPath })
      s.set({ daemonOnline: true })
      s.showToast(result.detail)
      return
    }
    const job: RenderJob = {
      id, label, format, aspect: s.aspect, progress: result.ok ? 0 : 4, status: 'rendering',
      via: result.via, daemonJobId: result.jobId, outputPath: result.outputPath,
      detail: result.detail + (result.jobId ? ` · job ${result.jobId}` : ''),
    }
    s.upsertJob(job)
    s.set({ daemonOnline: result.ok ? true : s.daemonOnline })
    track(job)
  }

  const cancel = (job: RenderJob) => {
    stopTimer(job.id)
    if (job.via === 'daemon' && job.daemonJobId) void cancelRenderJob(job.daemonJobId)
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
        <button className="approve" onClick={startRender}>Render {s.aspect}</button>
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
              {(job.status === 'rendering' || job.status === 'queued') && <button className="mini-btn" onClick={() => cancel(job)}>Cancel</button>}
              {job.status === 'done' && <Dex pose="celebrate" size={26} />}
            </div>
            <div className="job-bar" role="progressbar" aria-valuenow={Math.round(job.progress)} aria-valuemin={0} aria-valuemax={100} aria-label={`Render progress ${job.label}`}>
              <span style={{ width: `${job.progress}%` }} />
              {(job.status === 'rendering' || job.status === 'queued') && (
                <span className="job-dex" style={{ left: `${job.progress}%` }} aria-hidden>
                  <Dex pose="director" size={30} state="loading" />
                </span>
              )}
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
