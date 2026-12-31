import { useEffect, useRef } from 'react'
import { LUTS } from '../data'
import { DEFAULT_GRADE, useStudio } from '../store'
import type { Grade, Wheel } from '../types'
import Dex from './Dex'

function ColourWheel({ label, value, onChange }: { label: string; value: Wheel; onChange: (w: Wheel) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const move = (clientX: number, clientY: number) => {
    const r = ref.current?.getBoundingClientRect(); if (!r) return
    const x = ((clientX - r.left) / r.width) * 2 - 1
    const y = ((clientY - r.top) / r.height) * 2 - 1
    const len = Math.hypot(x, y) || 1
    const cl = Math.min(1, len)
    onChange({ x: +(x / len * cl).toFixed(2), y: +(y / len * cl).toFixed(2) })
  }
  return (
    <div className="wheel-wrap">
      <div ref={ref} className="colour-wheel" role="slider" aria-label={`${label} wheel`}
        aria-valuetext={`x ${value.x}, y ${value.y}`} tabIndex={0}
        onPointerDown={(e) => {
          (e.target as HTMLElement).setPointerCapture(e.pointerId); move(e.clientX, e.clientY)
          const mv = (ev: PointerEvent) => move(ev.clientX, ev.clientY)
          const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up) }
          window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up)
        }}
        onKeyDown={(e) => {
          const d = 0.08
          if (!e.key.startsWith('Arrow')) return
          e.preventDefault()
          let x = value.x + (e.key === 'ArrowRight' ? d : e.key === 'ArrowLeft' ? -d : 0)
          let y = value.y + (e.key === 'ArrowDown' ? d : e.key === 'ArrowUp' ? -d : 0)
          // Same unit-circle limit as pointer drag: diagonals must not
          // reach (1,1) outside the wheel.
          const len = Math.hypot(x, y)
          if (len > 1) { x /= len; y /= len }
          onChange({ x: +x.toFixed(2), y: +y.toFixed(2) })
        }}>
        <span className="wheel-dot" style={{ left: `${50 + value.x * 44}%`, top: `${50 + value.y * 44}%` }} />
      </div>
      <span>{label}<small>{value.x.toFixed(2)}, {value.y.toFixed(2)}</small></span>
      <button className="mini-btn" onClick={() => onChange({ x: 0, y: 0 })}>centre</button>
    </div>
  )
}

function Curves({ grade, setGrade }: { grade: Grade; setGrade: (p: Partial<Grade>) => void }) {
  const ref = useRef<SVGSVGElement>(null)
  const gradeRef = useRef(grade); gradeRef.current = grade
  const setPoint = (i: number, x: number, y: number) => {
    const curves = gradeRef.current.curves
    const cx = i === 0 ? 0 : i === curves.length - 1 ? 1 : Math.max(0.05, Math.min(0.95, x))
    const cy = Math.max(0, Math.min(1, y))
    setGrade({ curves: curves.map((pt, j) => (j === i ? { x: +cx.toFixed(2), y: +cy.toFixed(2) } : pt)) })
  }
  const drag = (i: number) => (e: React.PointerEvent) => {
    e.preventDefault()
    const move = (ev: PointerEvent) => {
      const r = ref.current?.getBoundingClientRect(); if (!r) return
      // preserveAspectRatio="none" below makes client<->viewBox mapping linear.
      setPoint(i, (ev.clientX - r.left) / r.width, 1 - (ev.clientY - r.top) / r.height)
    }
    const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
  }
  const pts = grade.curves.map((p) => `${p.x * 200},${(1 - p.y) * 120}`).join(' ')
  return (
    <div className="curves-box">
      <div className="sub-head"><strong>Curves</strong><button className="mini-btn" onClick={() => setGrade({ curves: DEFAULT_GRADE.curves })}>reset</button></div>
      <svg ref={ref} viewBox="0 0 200 120" preserveAspectRatio="none" className="curves-svg" aria-label="Tone curve editor, drag points or focus a point and use arrow keys">
        {[0.25, 0.5, 0.75].map((f) => <g key={f} stroke="rgba(255,255,255,.12)"><line x1={f * 200} y1="0" x2={f * 200} y2="120" /><line x1="0" y1={f * 120} x2="200" y2={f * 120} /></g>)}
        <line x1="0" y1="120" x2="200" y2="0" stroke="rgba(255,255,255,.25)" strokeDasharray="4 4" />
        <polyline points={pts} fill="none" stroke="#d4ff3a" strokeWidth="2.5" vectorEffect="non-scaling-stroke" />
        {grade.curves.map((p, i) => (
          <circle key={i} cx={p.x * 200} cy={(1 - p.y) * 120} r="7" fill="#7c3aed" stroke="#fff" strokeWidth="2"
            style={{ cursor: 'grab', touchAction: 'none' }} onPointerDown={drag(i)}
            tabIndex={0} role="slider" aria-label={`Curve point ${i + 1}`}
            aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(p.y * 100)}
            aria-valuetext={`input ${Math.round(p.x * 100)}%, output ${Math.round(p.y * 100)}%`}
            onKeyDown={(e) => {
              const d = e.shiftKey ? 0.01 : 0.04
              if (e.key === 'ArrowUp') { e.preventDefault(); setPoint(i, p.x, p.y + d) }
              else if (e.key === 'ArrowDown') { e.preventDefault(); setPoint(i, p.x, p.y - d) }
              else if (e.key === 'ArrowRight') { e.preventDefault(); setPoint(i, p.x + d, p.y) }
              else if (e.key === 'ArrowLeft') { e.preventDefault(); setPoint(i, p.x - d, p.y) }
            }} />
        ))}
      </svg>
      <small className="muted">Drag points, or focus one and use arrow keys — preview updates live.</small>
    </div>
  )
}

/** Scopes drawn from synthetic preview-like pixels, shifted by the grade. */
function Scopes({ grade, playhead }: { grade: Grade; playhead: number }) {
  const hist = useRef<HTMLCanvasElement>(null)
  const wave = useRef<HTMLCanvasElement>(null)
  const vec = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    // Apply the same grade the preview shows — sliders, wheels, curves and
    // LUT — to the synthetic scope samples, so scopes move with every control.
    const lutSat: Record<string, number> = {
      none: 1, 'teal-ember': 1.12, 'kodak-sunday': 1.08, noir: 0, 'pastel-pop': 0.82, golden: 1.25,
    }
    const lutBright: Record<string, number> = {
      none: 1, 'teal-ember': 1, 'kodak-sunday': 1.04, noir: 1, 'pastel-pop': 1.09, golden: 1.06,
    }
    const sat = Math.max(0, (1 + grade.saturation / 110) * (lutSat[grade.lut] ?? 1))
    const wheelMag = Math.hypot(grade.lift.x, grade.lift.y) + Math.hypot(grade.gamma.x, grade.gamma.y)
      + Math.hypot(grade.gain.x, grade.gain.y)
    const wheelShift = (grade.lift.y + grade.gamma.y + grade.gain.y) * 0.06
    const curveAt = (x: number) => {
      const pts = grade.curves
      for (let i = 1; i < pts.length; i++) {
        if (x <= pts[i].x) {
          const [a, b] = [pts[i - 1], pts[i]]
          return a.y + (b.y - a.y) * ((x - a.x) / Math.max(0.001, b.x - a.x))
        }
      }
      return pts[pts.length - 1].y
    }
    const bins = new Array(48).fill(0) as number[]
    const cols: number[] = []
    for (let i = 0; i < 2400; i++) {
      const v = Math.abs(Math.sin(i * 0.37 + playhead) * 0.6 + Math.sin(i * 0.041) * 0.4)
      const graded = Math.max(0, Math.min(1,
        curveAt(v) * (1 + grade.contrast / 160) * (lutBright[grade.lut] ?? 1)
        + grade.exposure / 400 + wheelShift + grade.temperature / 4000))
      bins[Math.min(47, Math.floor(graded * 48))]++
      if (i % 10 === 0) cols.push(graded)
    }
    const draw = (cv: HTMLCanvasElement | null, fn: (c: CanvasRenderingContext2D, w: number, h: number) => void) => {
      const ctx = cv?.getContext('2d'); if (!cv || !ctx) return
      ctx.fillStyle = '#07070d'; ctx.fillRect(0, 0, cv.width, cv.height); fn(ctx, cv.width, cv.height)
    }
    draw(hist.current, (ctx, w, h) => {
      const max = Math.max(...bins)
      bins.forEach((b, i) => {
        ctx.fillStyle = `hsl(${190 + i * 3} 85% 62%)`
        ctx.fillRect((i / 48) * w, h - (b / max) * h, w / 48 - 1, (b / max) * h)
      })
    })
    draw(wave.current, (ctx, w, h) => {
      ctx.strokeStyle = 'rgba(52,211,153,.85)'; ctx.beginPath()
      cols.forEach((v, i) => { const x = (i / cols.length) * w; const y = h - v * h; i ? ctx.lineTo(x, y) : ctx.moveTo(x, y) })
      ctx.stroke()
      ctx.strokeStyle = 'rgba(255,255,255,.18)'; ctx.beginPath(); ctx.moveTo(0, h * 0.25); ctx.lineTo(w, h * 0.25); ctx.stroke()
    })
    draw(vec.current, (ctx, w, h) => {
      ctx.strokeStyle = 'rgba(255,255,255,.22)'
      ctx.beginPath(); ctx.arc(w / 2, h / 2, h * 0.42, 0, Math.PI * 2); ctx.stroke()
      ctx.beginPath(); ctx.moveTo(w / 2, 0); ctx.lineTo(w / 2, h); ctx.moveTo(0, h / 2); ctx.lineTo(w, h / 2); ctx.stroke()
      for (let i = 0; i < 420; i++) {
        const a = i * 2.399 + grade.temperature / 40 + grade.tint / 60
          + (grade.lift.x + grade.gamma.x + grade.gain.x) * 0.8
        const r = (0.12 + Math.abs(Math.sin(i * 0.7 + playhead)) * 0.3) * sat * (1 + wheelMag * 0.12) * h
        ctx.fillStyle = `hsla(${(a * 57) % 360} 90% 65% / .75)`
        ctx.fillRect(w / 2 + Math.cos(a) * r, h / 2 + Math.sin(a) * r, 2, 2)
      }
    })
  }, [grade, playhead])
  return (
    <div className="scopes-grid">
      {([['Histogram', hist], ['Waveform', wave], ['Vectorscope', vec]] as const).map(([label, ref]) => (
        <figure key={label}><canvas ref={ref} width={220} height={110} aria-label={`${label} scope`} /><figcaption>{label}</figcaption></figure>
      ))}
    </div>
  )
}

const SLIDERS: { key: 'temperature' | 'tint' | 'saturation' | 'exposure' | 'contrast'; label: string; min: number; max: number }[] = [
  { key: 'temperature', label: 'Temperature', min: -60, max: 60 },
  { key: 'tint', label: 'Tint', min: -60, max: 60 },
  { key: 'saturation', label: 'Saturation', min: -80, max: 80 },
  { key: 'exposure', label: 'Exposure', min: -60, max: 60 },
  { key: 'contrast', label: 'Contrast', min: -60, max: 60 },
]

export default function ColourStudio() {
  const { grade, setGrade, showBefore, set, playhead, showToast } = useStudio()
  return (
    <section className="side-card studio-panel" aria-label="Colour studio">
      <div className="panel-head">
        <Dex pose="colour" size={30} /><strong>Colour studio</strong>
        <span className="badge ghost">lift · gamma · gain</span><span className="spacer" />
        <button className={`mini-btn ${showBefore ? 'on' : ''}`} aria-pressed={showBefore}
          onClick={() => set({ showBefore: !showBefore })}>{showBefore ? 'Showing BEFORE' : 'Before / after'}</button>
        <button className="mini-btn" onClick={() => { setGrade(DEFAULT_GRADE); showToast('Grade reset') }}>Reset grade</button>
      </div>
      <div className="wheels-row">
        <ColourWheel label="Lift" value={grade.lift} onChange={(lift) => setGrade({ lift })} />
        <ColourWheel label="Gamma" value={grade.gamma} onChange={(gamma) => setGrade({ gamma })} />
        <ColourWheel label="Gain" value={grade.gain} onChange={(gain) => setGrade({ gain })} />
        <Curves grade={grade} setGrade={setGrade} />
      </div>
      <div className="slider-grid">
        {SLIDERS.map((s) => (
          <label key={s.key} className="slider-row">
            <span>{s.label}</span>
            <input type="range" min={s.min} max={s.max} value={grade[s.key]} aria-label={s.label}
              onChange={(e) => setGrade({ [s.key]: Number(e.target.value) })} />
            <output>{grade[s.key] > 0 ? `+${grade[s.key]}` : grade[s.key]}</output>
          </label>
        ))}
      </div>
      <div className="sub-head"><strong>LUT presets</strong><span className="muted">applied to preview instantly</span></div>
      <div className="lut-list" role="listbox" aria-label="LUT presets">
        {LUTS.map((lut) => (
          <button key={lut.id} role="option" aria-selected={grade.lut === lut.id}
            className={grade.lut === lut.id ? 'selected' : ''} onClick={() => setGrade({ lut: lut.id })}>
            <span className={`lut-swatch lut-${lut.id}`} aria-hidden /><strong>{lut.name}</strong><small>{lut.blurb}</small>
          </button>
        ))}
      </div>
      <Scopes grade={grade} playhead={playhead} />
      <small className="muted">Scopes are computed from synthetic preview pixels in demo mode; with the daemon they read the real frame.</small>
    </section>
  )
}
