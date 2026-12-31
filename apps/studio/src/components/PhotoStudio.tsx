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
    // Same composition as the visible After scene (.photo-sky/.photo-sun/
    // .photo-ridge in styles.css), scaled to the export canvas: 160deg sky,
    // sun at right:18%/top:16%, two ridge layers with their clip polygons.
    ctx.filter = filter
    const sky = ctx.createLinearGradient(0, 0, w * 0.34, h)
    sky.addColorStop(0, `hsl(${current.hue} 75% 30%)`); sky.addColorStop(0.6, `hsl(${current.hue + 70} 80% 52%)`); sky.addColorStop(1, `hsl(${current.hue + 130} 85% 62%)`)
    ctx.fillStyle = sky; ctx.fillRect(0, 0, w, h)
    const sunR = (74 / 960) * w
    const sunX = w - 0.18 * w - sunR; const sunY = 0.16 * h + sunR
    const glow = ctx.createRadialGradient(sunX, sunY, sunR, sunX, sunY, sunR + 70 * (w / 960))
    glow.addColorStop(0, 'rgba(255,190,120,.55)'); glow.addColorStop(1, 'rgba(255,190,120,0)')
    ctx.fillStyle = glow; ctx.beginPath(); ctx.arc(sunX, sunY, sunR + 70 * (w / 960), 0, Math.PI * 2); ctx.fill()
    ctx.fillStyle = '#fff3d6'; ctx.beginPath(); ctx.arc(sunX, sunY, sunR, 0, Math.PI * 2); ctx.fill()
    const ridge = (heightFrac: number, pts: [number, number][], alpha: number) => {
      const top = h * (1 - heightFrac); const rh = h * heightFrac
      const grad = ctx.createLinearGradient(0, top, w * 0.34, h)
      grad.addColorStop(0, `rgba(16,16,40,${0.25 * alpha})`); grad.addColorStop(1, `rgba(10,10,26,${0.92 * alpha})`)
      ctx.fillStyle = grad; ctx.beginPath()
      pts.forEach(([x, y], i) => (i ? ctx.lineTo(x * w, top + y * rh) : ctx.moveTo(x * w, top + y * rh)))
      ctx.closePath(); ctx.fill()
    }
    ridge(0.52, [[0, 0.62], [0.26, 0.30], [0.48, 0.55], [0.72, 0.22], [1, 0.48], [1, 1], [0, 1]], 1)
    ridge(0.36, [[0, 0.55], [0.34, 0.24], [0.62, 0.50], [1, 0.30], [1, 1], [0, 1]], 0.85)
    ctx.filter = 'none'
    // After-tag pill, top-right like the preview.
    const label = `${current.name} · ${PHOTO_PRESETS.find((pr) => pr.id === s.photoPreset)?.name} · 10xeditor`
    ctx.font = '700 20px system-ui'
    const tw = ctx.measureText(label).width
    ctx.fillStyle = 'rgba(124,58,237,.85)'
    ctx.beginPath(); ctx.roundRect(w - tw - 44, 16, tw + 28, 36, 18); ctx.fill()
    ctx.fillStyle = '#fff'; ctx.fillText(label, w - tw - 30, 40)
    const exportedId = current.id; const exportedName = current.name
    canvas.toBlob((blob) => {
      if (!blob) return
      const a = document.createElement('a')
      a.href = URL.createObjectURL(blob)
      a.download = exportedName.replace(/\.RAW$/i, '') + '-10x.png'
      a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 4000)
      // Read latest state: batch may have changed while encoding; never
      // resurrect a deleted photo or drop a newly added one.
      const latest = useStudio.getState()
      latest.set({ batch: latest.batch.map((b) => (b.id === exportedId ? { ...b, status: 'exported' as const } : b)) })
      latest.showToast(`Exported ${a.download} — saved locally`)
    }, 'image/png')
  }

  const removePhoto = (id: string) => {
    const idx = s.batch.findIndex((b) => b.id === id)
    const batch = s.batch.filter((b) => b.id !== id)
    // Keep selection pointing at a real row (next, else previous).
    const selectedPhoto = s.selectedPhoto === id
      ? (batch[Math.min(idx, batch.length - 1)]?.id ?? '')
      : s.selectedPhoto
    s.set({ batch, selectedPhoto })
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
        <button className="approve export-photo" onClick={exportPng} disabled={!current}>Export PNG ⤒</button>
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
              onClick={() => removePhoto(b.id)}>✕</button>
          </li>
        ))}
      </ul>
      <small className="muted">Demo stills are synthetic; export renders the graded scene to a real PNG download.</small>
    </section>
  )
}
