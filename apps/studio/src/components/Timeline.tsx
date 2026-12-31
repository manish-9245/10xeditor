import { useRef } from 'react'
import { DURATION } from '../data'
import { useStudio } from '../store'

export default function Timeline() {
  const { mode, playhead, seek, zoom, set, selectedClip, showToast, tracks: allTracks, duration: videoDuration } = useStudio()
  const duration = mode === 'video' ? videoDuration : DURATION
  const laneRef = useRef<HTMLDivElement>(null)
  const tracks = allTracks[mode]

  const seekFromPointer = (clientX: number) => {
    const el = laneRef.current; if (!el) return
    const r = el.getBoundingClientRect()
    seek(((clientX - r.left) / r.width) * duration)
  }
  const onPointerDown = (e: React.PointerEvent) => {
    seekFromPointer(e.clientX)
    const move = (ev: PointerEvent) => seekFromPointer(ev.clientX)
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', up)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
  }

  return (
    <section className="timeline-card" aria-label="Timeline">
      <div className="timeline-head">
        <strong>Timeline</strong>
        <span className="badge ghost">{tracks.length} tracks · snap on · ripple</span>
        <span className="spacer" />
        <button onClick={() => showToast('Split at playhead (demo)')}>✂ Split</button>
        <button onClick={() => showToast('Marker added (demo)')}>⚑ Marker</button>
        <label>Zoom <input aria-label="Timeline zoom" type="range" min={0.7} max={2.2} step={0.1} value={zoom} onChange={(e) => set({ zoom: Number(e.target.value) })} /></label>
      </div>

      <div className="timeline-body">
        <div className="track-labels">
          <div className="ruler-label">0s</div>
          {tracks.map((t) => <div key={t.id} className="track-label"><span aria-hidden>{t.icon}</span>{t.label}</div>)}
        </div>

        <div className="lanes-scroll">
          <div className="lanes" ref={laneRef} style={{ width: `${zoom * 100}%` }} onPointerDown={onPointerDown}>
            <div className="ruler">
              {Array.from({ length: Math.floor(duration / 5) + 1 }, (_, i) => (
                <span key={i} style={{ left: `${(i * 5 / duration) * 100}%` }}>{i * 5}s</span>
              ))}
            </div>
            {tracks.map((track) => (
              <div key={track.id} className="lane">
                {track.clips.map((clip) => (
                  <button
                    key={clip.id}
                    className={`clip ${clip.kind} ${selectedClip === clip.id ? 'selected' : ''}`}
                    style={{
                      left: `${(clip.start / duration) * 100}%`,
                      width: `${(clip.duration / duration) * 100}%`,
                      background: `linear-gradient(135deg, hsl(${clip.hue} 72% 42%), hsl(${clip.hue + 38} 78% 30%))`,
                    }}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => { set({ selectedClip: clip.id }); seek(clip.start + 0.01) }}
                    title={`${clip.label} · ${clip.duration}s`}
                  >
                    <span>{clip.label}</span>
                    {(clip.kind === 'audio' || clip.kind === 'midi') && (
                      <span className="wave" aria-hidden>{Array.from({ length: 28 }, (_, i) => <i key={i} style={{ height: `${22 + Math.abs(Math.sin(i * 1.7 + clip.hue)) * 62}%` }} />)}</span>
                    )}
                  </button>
                ))}
              </div>
            ))}
            <div className="playhead" style={{ left: `${(Math.min(playhead, duration) / duration) * 100}%` }} aria-hidden>
              <span className="playhead-handle" />
            </div>
          </div>
        </div>
      </div>
      <p className="timeline-hint">Drag anywhere on the ruler/lanes to scrub · click a clip to inspect it</p>
    </section>
  )
}
