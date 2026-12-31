import { useMemo, useRef, useState, type PointerEvent } from 'react'
import Dex from './Dex'
import { EFFECTS, effectParamProperty } from '../../../../packages/engine/src/effects.ts'
import {
  EASINGS, KEYFRAME_PROPERTIES, keyframeValueAt, moveKeyframe,
  normalizeKeyframes, removeKeyframe, sampleKeyframes, upsertKeyframe,
  type Easing, type NumericKeyframe,
} from '../../../../packages/engine/src/keyframes.ts'
import {
  outputDurationMs, validateSpeedRamp, type SpeedPoint, type SpeedRamp,
} from '../../../../packages/engine/src/speed.ts'

interface PropertyOption { id: string; label: string; min: number; max: number; fallback: number }

const PROPERTY_OPTIONS: PropertyOption[] = [
  ...Object.entries(KEYFRAME_PROPERTIES).map(([id, r]) => ({
    id, label: r.label, min: r.min, max: r.max, fallback: r.defaultValue,
  })),
  ...EFFECTS.flatMap((effect) => effect.params
    .filter((p) => p.keyframeable !== false)
    .map((p) => ({
      id: effectParamProperty(effect.id, p.key),
      label: `${effect.name} · ${p.label}`,
      min: p.min, max: p.max, fallback: p.defaultValue,
    }))),
]

export interface KeyframeEditorProps {
  durationMs?: number
  initialKeyframes?: NumericKeyframe[]
  initialSpeedRamp?: SpeedRamp
  /** Called on every edit (parent persists onto the clip / render request). */
  onChange?: (keyframes: NumericKeyframe[], speedRamp: SpeedRamp) => void
}

const W = 560, H = 180, PAD = 28

/**
 * Keyframe graph editor + speed-ramp editor. Click the graph to add a
 * keyframe, drag points to move them, select + Delete/easing to refine.
 * Curve sampling uses the same keyframeValueAt() the renderer turns
 * into ffmpeg expressions; the speed section shows the exact output
 * duration from the analytic ramp integral.
 */
export default function KeyframeEditor({
  durationMs = 4000, initialKeyframes, initialSpeedRamp, onChange,
}: KeyframeEditorProps) {
  const [keyframes, setKeyframes] = useState<NumericKeyframe[]>(() => initialKeyframes ?? [
    { atMs: 0, property: 'opacity', value: 0, easing: 'ease-out' },
    { atMs: 600, property: 'opacity', value: 1 },
  ])
  const [ramp, setRamp] = useState<SpeedRamp>(() => initialSpeedRamp ?? {
    points: [{ atMs: 0, speed: 1 }, { atMs: durationMs, speed: 1 }],
  })
  const [propertyId, setPropertyId] = useState('opacity')
  const [selectedAtMs, setSelectedAtMs] = useState<number | null>(0)
  const [playheadMs, setPlayheadMs] = useState(300)
  const svgRef = useRef<SVGSVGElement>(null)
  const dragging = useRef<number | null>(null)

  const property = PROPERTY_OPTIONS.find((p) => p.id === propertyId) ?? PROPERTY_OPTIONS[0]
  const points = useMemo(
    () => normalizeKeyframes(keyframes, propertyId), [keyframes, propertyId])
  const selected = points.find((p) => p.atMs === selectedAtMs)
  const curve = useMemo(
    () => sampleKeyframes(keyframes, propertyId, durationMs, property.fallback, 97),
    [keyframes, propertyId, durationMs, property.fallback])
  const rampIssues = validateSpeedRamp(ramp, durationMs)
  const rampOutMs = rampIssues.length === 0 ? outputDurationMs(ramp, durationMs) : undefined

  const emit = (kfs: NumericKeyframe[], r: SpeedRamp) => onChange?.(kfs, r)
  const setKfs = (kfs: NumericKeyframe[]) => { setKeyframes(kfs); emit(kfs, ramp) }
  const setRampAndEmit = (r: SpeedRamp) => { setRamp(r); emit(keyframes, r) }

  const x = (atMs: number) => PAD + (atMs / durationMs) * (W - PAD * 2)
  const y = (value: number) => H - PAD
    - ((value - property.min) / (property.max - property.min)) * (H - PAD * 2)
  const fromEvent = (e: PointerEvent) => {
    const rect = svgRef.current?.getBoundingClientRect()
    if (!rect) return { atMs: 0, value: property.fallback }
    const px = (e.clientX - rect.left) / rect.width * W
    const py = (e.clientY - rect.top) / rect.height * H
    return {
      atMs: Math.round(Math.min(durationMs, Math.max(0, (px - PAD) / (W - PAD * 2) * durationMs))),
      value: Math.min(property.max, Math.max(property.min,
        property.min + (H - PAD - py) / (H - PAD * 2) * (property.max - property.min))),
    }
  }

  const path = curve.map((s, i) => `${i === 0 ? 'M' : 'L'}${x(s.atMs).toFixed(1)},${y(s.value).toFixed(1)}`).join(' ')
  const valueNow = keyframeValueAt(keyframes, propertyId, playheadMs, property.fallback)

  const patchSpeedPoint = (index: number, patch: Partial<SpeedPoint>) => {
    const nextPoints = ramp.points.map((p, i) => i === index ? { ...p, ...patch } : p)
      .sort((a, b) => a.atMs - b.atMs)
    setRampAndEmit({ ...ramp, points: nextPoints })
  }

  return (
    <section className="side-card studio-panel" aria-label="Keyframe and speed editor">
      <div className="panel-head">
        <Dex pose="director" size={30} /><strong>Keyframes &amp; speed</strong>
        <span className="badge ghost">click graph to add · drag points</span>
      </div>

      <div className="music-controls">
        <label>Property
          <select aria-label="Keyframe property" value={propertyId}
            onChange={(e) => { setPropertyId(e.target.value); setSelectedAtMs(null) }}>
            {PROPERTY_OPTIONS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        <label>Playhead
          <input type="range" min={0} max={durationMs} step={16} aria-label="Playhead"
            value={playheadMs} onChange={(e) => setPlayheadMs(Number(e.target.value))} />
          <output>{(playheadMs / 1000).toFixed(2)}s · {valueNow.toFixed(3)}</output>
        </label>
        <button className="mini-btn"
          onClick={() => {
            const atMs = Math.round(playheadMs)
            setKfs(upsertKeyframe(keyframes,
              { atMs, property: propertyId, value: valueNow, easing: 'linear' }))
            setSelectedAtMs(atMs)
          }}>◆ Add at playhead</button>
      </div>

      <svg ref={svgRef} viewBox={`0 0 ${W} ${H}`} role="application"
        aria-label={`${property.label} keyframe graph`}
        style={{
          width: '100%', maxWidth: W, display: 'block', margin: '0 auto',
          background: 'rgba(255,255,255,.04)', borderRadius: 12, touchAction: 'none',
        }}
        onPointerDown={(e) => {
          if (dragging.current !== null) return
          const { atMs, value } = fromEvent(e)
          setKfs(upsertKeyframe(keyframes, { atMs, property: propertyId, value, easing: 'linear' }))
          setSelectedAtMs(atMs)
        }}
        onPointerMove={(e) => {
          if (dragging.current === null) return
          const { atMs, value } = fromEvent(e)
          const next = moveKeyframe(keyframes, propertyId, dragging.current,
            { atMs, value }, { durationMs, min: property.min, max: property.max })
          dragging.current = Math.min(durationMs, Math.max(0, atMs))
          setSelectedAtMs(dragging.current)
          setKfs(next)
        }}
        onPointerUp={() => { dragging.current = null }}
        onPointerLeave={() => { dragging.current = null }}
      >
        {[0, 0.25, 0.5, 0.75, 1].map((f) => (
          <line key={f} x1={PAD} x2={W - PAD} y1={y(property.min + f * (property.max - property.min))}
            y2={y(property.min + f * (property.max - property.min))}
            stroke="rgba(255,255,255,.09)" />
        ))}
        <path d={path} fill="none" stroke="#d4ff3a" strokeWidth={2.5} />
        <line x1={x(playheadMs)} x2={x(playheadMs)} y1={PAD / 2} y2={H - PAD / 2}
          stroke="#ec4899" strokeWidth={1.5} strokeDasharray="4 3" />
        {points.map((p) => (
          <circle key={p.atMs} cx={x(p.atMs)} cy={y(p.value)}
            r={p.atMs === selectedAtMs ? 8 : 6}
            fill={p.atMs === selectedAtMs ? '#ec4899' : '#8b5cf6'}
            stroke="#fff" strokeWidth={2} style={{ cursor: 'grab' }}
            onPointerDown={(e) => {
              e.stopPropagation()
              dragging.current = p.atMs
              setSelectedAtMs(p.atMs)
              svgRef.current?.setPointerCapture(e.pointerId)
            }}
          >
            <title>{`${(p.atMs / 1000).toFixed(2)}s · ${p.value.toFixed(3)} · ${p.easing ?? 'linear'}`}</title>
          </circle>
        ))}
        <text x={PAD} y={16} fill="var(--muted)" fontSize={11}>{property.max}</text>
        <text x={PAD} y={H - 8} fill="var(--muted)" fontSize={11}>{property.min}</text>
        <text x={W - PAD} y={H - 8} fill="var(--muted)" fontSize={11} textAnchor="end">
          {(durationMs / 1000).toFixed(1)}s
        </text>
      </svg>

      {selected ? (
        <div className="music-controls" style={{ marginTop: 10 }}>
          <span className="muted">◆ {(selected.atMs / 1000).toFixed(2)}s</span>
          <label>Value
            <input type="number" step={0.05} min={property.min} max={property.max}
              aria-label="Keyframe value" value={Number(selected.value.toFixed(3))}
              onChange={(e) => setKfs(upsertKeyframe(keyframes,
                { ...selected, value: Number(e.target.value) }))} />
          </label>
          <label>Easing to next
            <select aria-label="Keyframe easing" value={selected.easing ?? 'linear'}
              onChange={(e) => setKfs(upsertKeyframe(keyframes,
                { ...selected, easing: e.target.value as Easing }))}>
              {EASINGS.map((easing) => <option key={easing} value={easing}>{easing}</option>)}
            </select>
          </label>
          <button className="mini-btn"
            onClick={() => {
              setKfs(removeKeyframe(keyframes, propertyId, selected.atMs))
              setSelectedAtMs(null)
            }}>Delete keyframe</button>
        </div>
      ) : (
        <p className="muted">No keyframe selected — click the graph or a point.</p>
      )}

      <div className="sub-head" style={{ marginTop: 14 }}>
        <strong>Speed ramp</strong>
        <span className="muted">
          {rampOutMs !== undefined
            ? `${(durationMs / 1000).toFixed(2)}s → ${(rampOutMs / 1000).toFixed(2)}s out`
            : `⚠ ${rampIssues.join('; ')}`}
        </span>
      </div>
      {ramp.points.map((p, i) => (
        <div className="music-controls" key={`${i}-${p.atMs}`}>
          <label>At (s)
            <input type="number" min={0} max={durationMs / 1000} step={0.1}
              aria-label={`Speed point ${i} time`} value={p.atMs / 1000}
              onChange={(e) => patchSpeedPoint(i,
                { atMs: Math.round(Number(e.target.value) * 1000) })} />
          </label>
          <label>Speed ×
            <input type="range" min={0.1} max={4} step={0.05}
              aria-label={`Speed point ${i} speed`} value={Math.min(4, p.speed)}
              onChange={(e) => patchSpeedPoint(i, { speed: Number(e.target.value) })} />
            <output>{p.speed.toFixed(2)}×</output>
          </label>
          <label>Curve
            <select aria-label={`Speed point ${i} curve`} value={p.easing ?? 'linear'}
              onChange={(e) => patchSpeedPoint(i,
                { easing: e.target.value as SpeedPoint['easing'] })}>
              <option value="linear">ramp</option>
              <option value="hold">hold</option>
            </select>
          </label>
          <button className="mini-btn" disabled={ramp.points.length <= 1}
            onClick={() => setRampAndEmit(
              { ...ramp, points: ramp.points.filter((_, j) => j !== i) })}>
            Remove</button>
        </div>
      ))}
      <div className="music-controls">
        <button className="mini-btn"
          onClick={() => setRampAndEmit({
            ...ramp,
            points: [...ramp.points, { atMs: Math.round(playheadMs), speed: 0.5 }]
              .sort((a, b) => a.atMs - b.atMs),
          })}>+ Speed point at playhead</button>
        <button className="mini-btn"
          onClick={() => setRampAndEmit({
            ...ramp,
            freezes: [...(ramp.freezes ?? []), { atMs: Math.round(playheadMs), durationMs: 600 }],
          })}>❄ Freeze 0.6s at playhead</button>
        {(ramp.freezes ?? []).map((f, i) => (
          <button key={i} className="mini-btn" title="Remove freeze"
            onClick={() => setRampAndEmit(
              { ...ramp, freezes: (ramp.freezes ?? []).filter((_, j) => j !== i) })}>
            ❄ {(f.atMs / 1000).toFixed(2)}s +{(f.durationMs / 1000).toFixed(1)}s ✕
          </button>
        ))}
        <label>
          <input type="checkbox" checked={Boolean(ramp.reverse)} aria-label="Reverse clip"
            onChange={(e) => setRampAndEmit({ ...ramp, reverse: e.target.checked })} />
          Reverse clip
        </label>
      </div>
    </section>
  )
}
