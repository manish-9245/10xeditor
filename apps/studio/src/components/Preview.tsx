import { useEffect, useRef } from 'react'
import { fmtTime, gradeFilter, useStudio } from '../store'
import { photoFilter } from './PhotoStudio'
import Dex from './Dex'

/** Canvas preview: animated synthetic scene (no network, no assets), grade
 *  sliders applied live, captions + safe areas as overlays. Swap the draw
 *  loop for a <video>/WebGPU surface when real media lands. */
export default function Preview() {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const { mode, playhead, playing, togglePlay, seek, captionsOn, safeAreas, grade, set, tick, aspect, captionStyle, showBefore, photo, photoPreset, bpm, musicKey, duration, captions } = useStudio()
  // Playback clock
  useEffect(() => {
    if (!playing) return
    let raf = 0; let last = performance.now()
    const loop = (now: number) => { tick((now - last) / 1000); last = now; raf = requestAnimationFrame(loop) }
    raf = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(raf)
  }, [playing, tick])

  // Scene render — redraws on playhead/grade/mode change only (cheap, no idle loop)
  useEffect(() => {
    const canvas = canvasRef.current; if (!canvas) return
    const ctx = canvas.getContext('2d'); if (!ctx) return
    const { width: w, height: h } = canvas
    const t = playhead
    const hue = mode === 'music' ? 285 : mode === 'photo' ? 32 : mode === 'colour' ? 190 : 232

    const sky = ctx.createLinearGradient(0, 0, w, h)
    sky.addColorStop(0, `hsl(${hue + Math.sin(t / 4) * 24} 72% 20%)`)
    sky.addColorStop(0.55, `hsl(${hue + 55} 78% 38%)`)
    sky.addColorStop(1, `hsl(${hue + 115} 85% 52%)`)
    ctx.fillStyle = sky; ctx.fillRect(0, 0, w, h)

    // Sun / disc drifting with the playhead
    const frac = Math.min(1, t / Math.max(1, duration))
    const sx = w * (0.2 + 0.6 * frac), sy = h * (0.62 - 0.3 * Math.sin(frac * Math.PI))
    const glow = ctx.createRadialGradient(sx, sy, 4, sx, sy, 150)
    glow.addColorStop(0, 'rgba(255,236,190,.95)'); glow.addColorStop(0.25, 'rgba(255,190,120,.55)'); glow.addColorStop(1, 'rgba(255,190,120,0)')
    ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(sx, sy, 150, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#fff3d6'; ctx.beginPath(); ctx.arc(sx, sy, 34, 0, Math.PI * 2); ctx.fill()

    // Mountain / waveform ridges
    for (let layer = 0; layer < 3; layer++) {
      ctx.beginPath(); ctx.moveTo(0, h)
      for (let x = 0; x <= w; x += 8) {
        const base = h * (0.58 + layer * 0.13)
        const y = mode === 'music'
          ? base - Math.abs(Math.sin(x / 26 + t * 3 + layer)) * 52 * (1 - layer * 0.22)
          : base - (Math.sin(x / 90 + layer * 2 + t / 6) * 34 + Math.sin(x / 31 + layer) * 14)
        ctx.lineTo(x, y)
      }
      ctx.lineTo(w, h); ctx.closePath()
      ctx.fillStyle = `hsla(${hue + layer * 28} 65% ${13 + layer * 5}% / ${0.72 + layer * 0.1})`
      ctx.fill()
    }
    // Stars / grain specks (deterministic)
    ctx.fillStyle = 'rgba(255,255,255,.75)'
    for (let i = 0; i < 70; i++) {
      const x = ((i * 137.5) % w), y = ((i * 89.3) % (h * 0.5))
      ctx.globalAlpha = 0.25 + ((i * 7) % 10) / 16
      ctx.fillRect(x, y, 2, 2)
    }
    ctx.globalAlpha = 1
  }, [playhead, mode, duration])

  const caption = captions.find(([a, b]) => playhead >= a && playhead < b)?.[2]
  // BEFORE is a Colour-studio comparison: it must not ungrade other modes.
  const before = showBefore && mode === 'colour'
  const filter = mode === 'photo' ? photoFilter(photoPreset, photo) : gradeFilter(grade, before)
  const aspectCss = aspect.replace(':', ' / ')
  const stageWidth = aspect === '9:16' ? 'min(400px,100%)' : aspect === '4:5' ? 'min(560px,100%)' : aspect === '1:1' ? 'min(620px,100%)' : '100%'

  return (
    <section className="preview-card" aria-label="Preview">
      <div className="preview-head">
        <span className="rec"><i /> {mode.toUpperCase()} · {mode === 'photo' ? 'IMG_2041.RAW' : mode === 'music' ? 'untitled-loop.wav' : 'launch-film_v3'}</span>
        <span className="preview-tools">
          <button className={captionsOn ? 'on' : ''} onClick={() => set({ captionsOn: !captionsOn })}>CC</button>
          <button className={safeAreas ? 'on' : ''} onClick={() => set({ safeAreas: !safeAreas })}>Safe areas</button>
          <span className="badge">{aspect} · 1080p · local</span>{before && <span className="badge before-badge">BEFORE</span>}
        </span>
      </div>

      <div className="stage" style={{ aspectRatio: aspectCss, width: stageWidth, marginInline: 'auto' }}>
        <canvas ref={canvasRef} width={960} height={540} style={{ filter }} aria-label="Program monitor (synthetic demo scene)" />
        {!before && mode !== 'photo' && <div className="vignette" style={{ opacity: grade.vignette / 130 }} />}
        {safeAreas && <><div className="safe safe-action" /><div className="safe safe-title" /><span className="safe-label">9:16 safe</span></>}
        {mode === 'video' && playhead < 3.6 && <div className="hook-title">I rebuilt it<br />in a weekend ✦</div>}
        {mode === 'music' && <div className="hook-title small">{musicKey} · {bpm} BPM · lo-fi</div>}
        {captionsOn && caption && mode !== 'photo' && <div className={`caption cs-${captionStyle}`} key={caption}>{caption}</div>}
        {!playing && (
          <div className="preview-dex">
            <Dex pose="director" size={44} state="empty" label="Dex the director, ready when you are" />
            Dex is ready — press play, or drop footage to start
          </div>
        )}
        <button className="stage-play" onClick={togglePlay} aria-label={playing ? 'Pause' : 'Play'}>{playing ? '❚❚' : '▶'}</button>
        <div className="transport glass-transport">
        <button onClick={() => seek(0)} aria-label="Back to start">⏮</button>
        <button className="play" onClick={togglePlay} aria-label={playing ? 'Pause' : 'Play'}>{playing ? '❚❚' : '▶'}</button>
        <button onClick={() => seek(duration)} aria-label="Go to end">⏭</button>
        <strong>{fmtTime(playhead)}</strong><span>/ {fmtTime(duration)}</span>
        <input aria-label="Scrub" type="range" min={0} max={duration} step={0.05} value={Math.min(playhead, duration)} onChange={(e) => seek(Number(e.target.value))} />
          <span className="badge ghost">Space = play · ⌘K = commands</span>
        </div>
      </div>

    </section>
  )
}
