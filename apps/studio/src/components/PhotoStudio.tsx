import { useRef } from 'react'
import { useStudio } from '../store'
import Dex from './Dex'

export const PHOTO_PRESETS = [
  { id: 'original', name: 'Original', filter: 'none', swatch: 'linear-gradient(135deg,#64748b,#334155)' },
  { id: 'golden', name: 'Golden Hour', filter: 'sepia(.4) saturate(1.3) brightness(1.07)', swatch: 'linear-gradient(135deg,#f59e0b,#ef4444)' },
  { id: 'kodak', name: 'Kodak Sunday', filter: 'sepia(.28) contrast(.94) saturate(1.08) brightness(1.05)', swatch: 'linear-gradient(135deg,#fbbf24,#b45309)' },
  { id: 'mono', name: 'Noir Mono', filter: 'grayscale(1) contrast(1.22)', swatch: 'linear-gradient(135deg,#e5e7eb,#111827)' },
  { id: 'pastel', name: 'Pastel Pop', filter: 'saturate(.78) brightness(1.12) contrast(.9)', swatch: 'linear-gradient(135deg,#f9a8d4,#a78bfa)' },
  { id: 'vivid', name: 'Vivid Social', filter: 'saturate(1.55) contrast(1.12)', swatch: 'linear-gradient(135deg,#22d3ee,#ec4899)' },
]

export function photoFilter(preset: string, p: { exposure: number; contrast: number; saturation: number }) {
  const base = PHOTO_PRESETS.find((x) => x.id === preset)?.filter ?? 'none'
  const sliders = `brightness(${1 + p.exposure / 200}) contrast(${1 + p.contrast / 170}) saturate(${1 + p.saturation / 110})`
  return base === 'none' ? sliders : `${base} ${sliders}`
}

function Scene({ hue, filter, label }: { hue: number; filter: string; label: string }) {
  return (
    <div className="photo-scene" style={{ filter }} aria-label={label} role="img">
      <div className="photo-sky" style={{ background: `linear-gradient(160deg,hsl(${hue} 75% 30%),hsl(${hue + 70} 80% 52%) 60%,hsl(${hue + 130} 85% 62%))` }} />
      <div className="photo-sun" /><div className="photo-ridge r1" /><div className="photo-ridge r2" />
      <span className="photo-tag">{label}</span>
    </div>
  )
}

export default function PhotoStudio() {
  const s = useStudio()
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const current = s.batch.find((b) => b.id === s.selectedPhoto) ?? s.batch[0]
  const filter = photoFilter(s.photoPreset, s.photo)

  const exportPng = () => {
    const canvas = canvasRef.current; if (!canvas || !current) return
    const ctx = canvas.getContext('2d'); if (!ctx) return
    const { width: w, height: h } = canvas
    ctx.filter = filter
    const sky = ctx.createLinearGradient(0, 0, w, h)
    sky.addColorStop(0, `hsl(${current.hue} 75% 30%)`); sky.addColorStop(0.6, `hsl(${current.hue + 70} 80% 52%)`); sky.addColorStop(1, `hsl(${current.hue + 130} 85% 62%)`)
    ctx.fillStyle = sky; ctx.fillRect(0, 0, w, h)
    ctx.fillStyle = '#fff3d6'; ctx.beginPath(); ctx.arc(w * 0.68, h * 0.34, 54, 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = `hsla(${current.hue + 40} 60% 16% / .9)`
    ctx.beginPath(); ctx.moveTo(0, h); ctx.lineTo(w * 0.35, h * 0.55); ctx.lineTo(w * 0.62, h * 0.78); ctx.lineTo(w, h * 0.5); ctx.lineTo(w, h); ctx.closePath(); ctx.fill()
    ctx.filter = 'none'; ctx.fillStyle = 'rgba(255,255,255,.9)'; ctx.font = '700 22px system-ui'
    ctx.fillText(`${current.name} · ${PHOTO_PRESETS.find((p) => p.id === s.photoPreset)?.name} · 10xeditor`, 24, h - 24)
    canvas.toBlob((blob) => {
      if (!blob) return
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = current.name.replace(/\.RAW$/i, '') + '-10x.png'
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000)
      s.set({ batch: s.batch.map((b) => (b.id === current.id ? { ...b, status: 'exported' } : b)) })
      s.showToast(`Exported ${a.download} — saved locally`)
    }, 'image/png')
  }

  const applyToBatch = () => {
    const n = s.batch.filter((b) => b.selected).length
    s.set({ batch: s.batch.map((b) => (b.selected ? { ...b, status: 'edited' } : b)) })
    s.showToast(`Applied ${PHOTO_PRESETS.find((p) => p.id === s.photoPreset)?.name} to ${n} photo${n === 1 ? '' : 's'}`)
  }

  return (
    <section className="side-card studio-panel" aria-label="Photo studio">
      <div className="panel-head">
        <Dex pose="photo" size={30} /><strong>Photo studio</strong>
        <span className="badge ghost">{current?.name}</span><span className="spacer" />
        <button className="approve export-photo" onClick={exportPng}>Export PNG ⤒</button>
      </div>
      <canvas ref={canvasRef} width={960} height={640} hidden aria-hidden />
      <div className="ba-wrap">
        <Scene hue={current?.hue ?? 32} filter="saturate(.72) brightness(.92) contrast(.94)" label="Before" />
        <div className="ba-after" style={{ clipPath: `inset(0 0 0 ${s.photoSplit}%)` }}>
          <Scene hue={current?.hue ?? 32} filter={filter} label="After" />
        </div>
        <div className="ba-handle" style={{ left: `${s.photoSplit}%` }} aria-hidden><span>◂ ▸</span></div>
        <input className="ba-range" type="range" min={0} max={100} value={s.photoSplit}
          aria-label="Before after comparison slider"
          onChange={(e) => s.set({ photoSplit: Number(e.target.value) })} />
      </div>
      <div className="sub-head"><strong>Presets</strong><span className="muted">live CSS-filter grade on the preview</span></div>
      <div className="preset-gallery">
        {PHOTO_PRESETS.map((p) => (
          <button key={p.id} className={s.photoPreset === p.id ? 'selected' : ''} aria-pressed={s.photoPreset === p.id}
            onClick={() => s.set({ photoPreset: p.id })}>
            <span style={{ background: p.swatch, filter: p.filter }} aria-hidden /><strong>{p.name}</strong>
          </button>
        ))}
      </div>
      <div className="slider-grid">
        {([['exposure', 'Exposure'], ['contrast', 'Contrast'], ['saturation', 'Saturation']] as const).map(([key, label]) => (
          <label key={key} className="slider-row"><span>{label}</span>
            <input type="range" min={-70} max={70} value={s.photo[key]} aria-label={`Photo ${label}`}
              onChange={(e) => s.set({ photo: { ...s.photo, [key]: Number(e.target.value) } })} />
            <output>{s.photo[key] > 0 ? `+${s.photo[key]}` : s.photo[key]}</output>
          </label>
        ))}
      </div>
      <div className="sub-head"><strong>Batch</strong>
        <button className="mini-btn" onClick={applyToBatch}>Apply preset to selected</button>
        <button className="mini-btn" onClick={() => {
          const id = `b${Date.now()}`
          s.set({ batch: [...s.batch, { id, name: `IMG_${2070 + s.batch.length}.RAW`, hue: (s.batch.length * 67) % 360, selected: true, status: 'ready' }] })
        }}>+ Add photo</button>
      </div>
      <ul className="batch-list">
        {s.batch.map((b) => (
          <li key={b.id} className={b.id === s.selectedPhoto ? 'selected' : ''}>
            <input type="checkbox" checked={b.selected} aria-label={`Select ${b.name} for batch`}
              onChange={(e) => s.set({ batch: s.batch.map((x) => (x.id === b.id ? { ...x, selected: e.target.checked } : x)) })} />
            <button className="batch-main" onClick={() => s.set({ selectedPhoto: b.id })}>
              <span className="batch-thumb" style={{ background: `linear-gradient(135deg,hsl(${b.hue} 80% 45%),hsl(${b.hue + 90} 85% 55%))` }} aria-hidden />
              <strong>{b.name}</strong><small>{b.status}</small>
            </button>
            <button className="mini-btn" aria-label={`Remove ${b.name}`}
              onClick={() => s.set({ batch: s.batch.filter((x) => x.id !== b.id) })}>✕</button>
          </li>
        ))}
      </ul>
      <small className="muted">Demo stills are synthetic; export renders the graded scene to a real PNG download.</small>
    </section>
  )
}
