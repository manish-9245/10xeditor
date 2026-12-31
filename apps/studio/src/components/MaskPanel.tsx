/**
 * Mask / key / composite controls for one timeline clip.
 *
 * Controlled component: the parent owns the value and maps it onto the
 * engine's RenderRequest.composite[clipId] (packages/engine compositor.ts
 * + mask.ts — the shapes below intentionally mirror ClipCompositeSpec) or
 * onto clip keyframes (composite.* / transition.* / mask.* / key.*).
 * Not wired into App.tsx yet; parent integration mounts it in the inspector.
 */
import { useMemo } from 'react'

export type MaskKind = 'rect' | 'ellipse' | 'polygon'
export type KeyMode = 'chroma' | 'color' | 'luma'
export type TransitionKind = 'crossfade' | 'dip-to-black' | 'slide' | 'wipe' | 'zoom'

export interface MaskPanelValue {
  transform?: { x?: number; y?: number; scale?: number }
  blendMode?: string
  opacity?: number
  transition?: { kind: TransitionKind; durationMs: number }
  mask?: {
    kind: MaskKind; x?: number; y?: number; w?: number; h?: number
    points?: { x: number; y: number }[]; featherPx?: number; invert?: boolean; opacity?: number
  }
  key?: {
    mode: KeyMode; color?: string; similarity?: number; blend?: number; spill?: number
    threshold?: number; tolerance?: number; softness?: number
  }
}

export const DEFAULT_MASK_PANEL_VALUE: MaskPanelValue = {}

const BLEND_MODES = ['normal', 'multiply', 'screen', 'overlay', 'darken', 'lighten',
  'difference', 'exclusion', 'addition', 'subtract', 'dodge', 'burn',
  'hardlight', 'softlight', 'vividlight', 'linearlight', 'pinlight']
const TRANSITIONS: (TransitionKind | 'none')[] =
  ['none', 'crossfade', 'dip-to-black', 'slide', 'wipe', 'zoom']

/** Mirror of engine keyQcWarnings/maskQcWarnings (keep thresholds in sync). */
export function maskPanelWarnings(value: MaskPanelValue): string[] {
  const warnings: string[] = []
  const key = value.key
  if (key && key.mode !== 'luma') {
    if ((key.similarity ?? 0.1) < 0.03) warnings.push('Similarity is very tight — uneven screen will leave a colour fringe; try 0.08–0.2.')
    if ((key.similarity ?? 0.1) > 0.45) warnings.push('Similarity is aggressive — subject colours near the key will be eaten away.')
    if ((key.blend ?? 0.05) <= 0) warnings.push('Blend 0 gives a hard, aliased key edge; 0.03–0.1 usually looks cleaner.')
    if ((key.blend ?? 0.05) > 0.4) warnings.push('Blend above 0.4 makes much of the subject semi-transparent.')
    if ((key.spill ?? 0.6) <= 0) warnings.push('Spill suppression is off — expect key-colour spill on hair and edges.')
  }
  if (value.mask?.kind === 'polygon' && (value.mask.points?.length ?? 0) < 3) {
    warnings.push('Polygon mask needs at least 3 points; it will hide the whole clip.')
  }
  if (value.blendMode && value.blendMode !== 'normal' && value.key) {
    warnings.push('Key alpha cannot combine with a blend mode in one render pass; the key is ignored for the blend.')
  }
  return warnings
}

function Slider({ label, value, min, max, step, format, onChange }: {
  label: string; value: number; min: number; max: number; step: number
  format?: (v: number) => string; onChange: (v: number) => void
}) {
  return (
    <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12 }}>
      <span style={{ width: 92, flexShrink: 0 }}>{label}</span>
      <input type="range" min={min} max={max} step={step} value={value} aria-label={label}
        style={{ flex: 1 }} onChange={(e) => onChange(Number(e.target.value))} />
      <span style={{ width: 44, textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>
        {format ? format(value) : value.toFixed(2)}
      </span>
    </label>
  )
}

const pct = (v: number) => `${Math.round(v * 100)}%`

export default function MaskPanel({ value, onChange }: {
  value: MaskPanelValue
  onChange: (next: MaskPanelValue) => void
}) {
  const warnings = useMemo(() => maskPanelWarnings(value), [value])
  const set = (patch: Partial<MaskPanelValue>) => onChange({ ...value, ...patch })
  const t = value.transform ?? {}
  const mask = value.mask
  const key = value.key

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <section aria-label="Composite">
        <div className="sub-head"><strong>Composite</strong>
          <button className="mini-btn" onClick={() => set({ transform: undefined, blendMode: undefined, opacity: undefined, transition: undefined })}>reset</button>
        </div>
        <Slider label="PiP scale" value={t.scale ?? 1} min={0.05} max={1} step={0.01} format={pct}
          onChange={(scale) => set({ transform: { ...t, scale: scale >= 0.999 ? undefined : scale } })} />
        <Slider label="Position X" value={t.x ?? 0} min={-0.5} max={1} step={0.01} format={pct}
          onChange={(x) => set({ transform: { ...t, x } })} />
        <Slider label="Position Y" value={t.y ?? 0} min={-0.5} max={1} step={0.01} format={pct}
          onChange={(y) => set({ transform: { ...t, y } })} />
        <Slider label="Opacity" value={value.opacity ?? 1} min={0} max={1} step={0.01} format={pct}
          onChange={(opacity) => set({ opacity })} />
        <label style={{ display: 'flex', gap: 8, fontSize: 12, alignItems: 'center' }}>
          <span style={{ width: 92 }}>Blend mode</span>
          <select value={value.blendMode ?? 'normal'} aria-label="Blend mode"
            onChange={(e) => set({ blendMode: e.target.value })}>
            {BLEND_MODES.map((m) => <option key={m} value={m}>{m}</option>)}
          </select>
        </label>
        <label style={{ display: 'flex', gap: 8, fontSize: 12, alignItems: 'center' }}>
          <span style={{ width: 92 }}>Transition in</span>
          <select value={value.transition?.kind ?? 'none'} aria-label="Transition in"
            onChange={(e) => set({
              transition: e.target.value === 'none' ? undefined
                : { kind: e.target.value as TransitionKind, durationMs: value.transition?.durationMs ?? 500 },
            })}>
            {TRANSITIONS.map((k) => <option key={k} value={k}>{k}</option>)}
          </select>
        </label>
        {value.transition && (
          <Slider label="Trans. length" value={value.transition.durationMs} min={100} max={3000} step={50}
            format={(v) => `${(v / 1000).toFixed(2)}s`}
            onChange={(durationMs) => set({ transition: { ...value.transition!, durationMs } })} />
        )}
      </section>

      <section aria-label="Mask">
        <div className="sub-head"><strong>Mask</strong>
          <button className="mini-btn" onClick={() => set({ mask: undefined })}>clear</button>
        </div>
        <label style={{ display: 'flex', gap: 8, fontSize: 12, alignItems: 'center' }}>
          <span style={{ width: 92 }}>Shape</span>
          <select value={mask?.kind ?? 'none'} aria-label="Mask shape"
            onChange={(e) => set({
              mask: e.target.value === 'none' ? undefined
                : { x: 0.1, y: 0.1, w: 0.8, h: 0.8, featherPx: 8, ...mask, kind: e.target.value as MaskKind },
            })}>
            <option value="none">none</option><option value="rect">rectangle</option>
            <option value="ellipse">ellipse</option><option value="polygon">polygon</option>
          </select>
        </label>
        {mask && mask.kind !== 'polygon' && (<>
          <Slider label="Mask X" value={mask.x ?? 0.1} min={-0.5} max={1} step={0.01} format={pct}
            onChange={(x) => set({ mask: { ...mask, x } })} />
          <Slider label="Mask Y" value={mask.y ?? 0.1} min={-0.5} max={1} step={0.01} format={pct}
            onChange={(y) => set({ mask: { ...mask, y } })} />
          <Slider label="Mask width" value={mask.w ?? 0.8} min={0.02} max={1.5} step={0.01} format={pct}
            onChange={(w) => set({ mask: { ...mask, w } })} />
          <Slider label="Mask height" value={mask.h ?? 0.8} min={0.02} max={1.5} step={0.01} format={pct}
            onChange={(h) => set({ mask: { ...mask, h } })} />
        </>)}
        {mask?.kind === 'polygon' && (
          <label style={{ display: 'flex', gap: 8, fontSize: 12, alignItems: 'center' }}>
            <span style={{ width: 92 }}>Points</span>
            <input type="text" aria-label="Polygon points, x,y pairs separated by semicolons"
              placeholder="0.1,0.1; 0.9,0.2; 0.5,0.9" style={{ flex: 1 }}
              defaultValue={(mask.points ?? []).map((p) => `${p.x},${p.y}`).join('; ')}
              onBlur={(e) => {
                const points = e.target.value.split(';').map((pair) => {
                  const [x, y] = pair.split(',').map(Number)
                  return { x, y }
                }).filter((p) => Number.isFinite(p.x) && Number.isFinite(p.y))
                set({ mask: { ...mask, points } })
              }} />
          </label>
        )}
        {mask && (<>
          <Slider label="Feather" value={mask.featherPx ?? 0} min={0} max={128} step={1}
            format={(v) => `${v}px`} onChange={(featherPx) => set({ mask: { ...mask, featherPx } })} />
          <label style={{ display: 'flex', gap: 8, fontSize: 12, alignItems: 'center' }}>
            <input type="checkbox" checked={Boolean(mask.invert)}
              onChange={(e) => set({ mask: { ...mask, invert: e.target.checked } })} />
            Invert mask
          </label>
        </>)}
      </section>

      <section aria-label="Chroma key">
        <div className="sub-head"><strong>Key</strong>
          <button className="mini-btn" onClick={() => set({ key: undefined })}>clear</button>
        </div>
        <label style={{ display: 'flex', gap: 8, fontSize: 12, alignItems: 'center' }}>
          <span style={{ width: 92 }}>Mode</span>
          <select value={key?.mode ?? 'none'} aria-label="Key mode"
            onChange={(e) => set({
              key: e.target.value === 'none' ? undefined
                : { color: '#00ff00', similarity: 0.1, blend: 0.05, spill: 0.6, ...key, mode: e.target.value as KeyMode },
            })}>
            <option value="none">none</option><option value="chroma">chroma (YUV)</option>
            <option value="color">colour (RGB)</option><option value="luma">luma</option>
          </select>
        </label>
        {key && key.mode !== 'luma' && (<>
          <label style={{ display: 'flex', gap: 8, fontSize: 12, alignItems: 'center' }}>
            <span style={{ width: 92 }}>Key colour</span>
            <input type="color" value={key.color ?? '#00ff00'} aria-label="Key colour"
              onChange={(e) => set({ key: { ...key, color: e.target.value } })} />
            <span>{key.color ?? '#00ff00'}</span>
          </label>
          <Slider label="Similarity" value={key.similarity ?? 0.1} min={0.01} max={0.8} step={0.01}
            onChange={(similarity) => set({ key: { ...key, similarity } })} />
          <Slider label="Edge blend" value={key.blend ?? 0.05} min={0} max={0.6} step={0.01}
            onChange={(blend) => set({ key: { ...key, blend } })} />
          <Slider label="Spill suppress" value={key.spill ?? 0.6} min={0} max={1} step={0.01} format={pct}
            onChange={(spill) => set({ key: { ...key, spill } })} />
        </>)}
        {key?.mode === 'luma' && (<>
          <Slider label="Threshold" value={key.threshold ?? 0} min={0} max={1} step={0.01}
            onChange={(threshold) => set({ key: { ...key, threshold } })} />
          <Slider label="Tolerance" value={key.tolerance ?? 0.1} min={0} max={1} step={0.01}
            onChange={(tolerance) => set({ key: { ...key, tolerance } })} />
          <Slider label="Softness" value={key.softness ?? 0.05} min={0} max={1} step={0.01}
            onChange={(softness) => set({ key: { ...key, softness } })} />
        </>)}
      </section>

      {warnings.length > 0 && (
        <ul aria-label="Mask and key warnings" style={{ margin: 0, paddingLeft: 18, fontSize: 12 }}>
          {warnings.map((w) => <li key={w}>{w}</li>)}
        </ul>
      )}
    </div>
  )
}
