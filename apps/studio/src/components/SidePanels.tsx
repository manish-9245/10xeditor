import { PACKS } from '../data'
import { DEFAULT_GRADE, useStudio } from '../store'
import Dex, { type DexPose } from './Dex'

const PACK_POSE: Record<string, DexPose> = { video: 'director', photo: 'photo', colour: 'colour', music: 'music' }

const SLIDERS: { key: 'exposure' | 'contrast' | 'saturation' | 'temperature' | 'vignette'; label: string; min: number; max: number }[] = [
  { key: 'exposure', label: 'Exposure', min: -60, max: 60 },
  { key: 'contrast', label: 'Contrast', min: -60, max: 60 },
  { key: 'saturation', label: 'Saturation', min: -80, max: 80 },
  { key: 'temperature', label: 'Temperature', min: -60, max: 60 },
  { key: 'vignette', label: 'Vignette', min: 0, max: 80 },
]

export function Inspector() {
  const { mode, grade, setGrade, selectedClip, showToast, tracks } = useStudio()
  const clip = tracks[mode].flatMap((t) => t.clips).find((c) => c.id === selectedClip)

  return (
    <section className="side-card" aria-label="Inspector">
      <div className="panel-head"><strong>Inspector</strong><span className="badge ghost">{mode}</span></div>
      <div className="clip-meta">
        <strong>{clip?.label ?? 'Nothing selected'}</strong>
        <small>{clip ? `${clip.kind} · starts ${clip.start.toFixed(1)}s · ${clip.duration}s` : 'Click a clip on the timeline'}</small>
      </div>
      {SLIDERS.map((s) => (
        <label key={s.key} className="slider-row">
          <span>{s.label}</span>
          <input type="range" min={s.min} max={s.max} value={grade[s.key]}
            onChange={(e) => setGrade({ [s.key]: Number(e.target.value) })} aria-label={s.label} />
          <output>{grade[s.key] > 0 ? `+${grade[s.key]}` : grade[s.key]}</output>
        </label>
      ))}
      <div className="inspector-actions">
        <button onClick={() => setGrade(DEFAULT_GRADE)}>Reset grade</button>
        <button onClick={() => showToast('Saved as a reusable Grade pack (demo)')}>Save as pack</button>
      </div>
      <div className="scopes" aria-hidden>
        {Array.from({ length: 36 }, (_, i) => (
          <i key={i} style={{ height: `${14 + Math.abs(Math.sin(i / 3.1 + grade.saturation / 30)) * (44 + Math.max(0, grade.saturation))}%`, background: `hsl(${190 + i * 3} 80% 60%)` }} />
        ))}
      </div>
      <small className="muted">Full scopes live in the Colour studio; this strip follows saturation.</small>
    </section>
  )
}

export function Packs() {
  const { mode, appliedPacks, applyPack, setMode, set } = useStudio()
  const ordered = [...PACKS].sort((a, b) => Number(b.mode === mode) - Number(a.mode === mode))

  return (
    <section className="packs-card" aria-label="Packs gallery">
      <div className="panel-head">
        <Dex pose="celebrate" size={30} /><strong>Packs</strong>
        <span className="badge ghost">recipes · grades · titles · music</span>
        <span className="spacer" />
        <small className="muted">Community packs, install locally</small>
      </div>
      <div className="packs-grid">
        {ordered.map((p) => {
          const applied = appliedPacks.includes(p.id)
          return (
            <article key={p.id} className={`pack ${p.mode === mode ? 'relevant' : ''}`}>
              <div className="pack-art" style={{ background: p.gradient }}>
                <span>{p.category}</span><em>⬇ {p.downloads}</em>
                <Dex pose={PACK_POSE[p.mode]} size={34} animated={applied} className="pack-dex" />
              </div>
              <strong>{p.name}</strong>
              <p>{p.blurb}</p>
              <button
                className={applied ? 'applied' : ''}
                onClick={() => {
                  // Grade packs open the Grade tab inside Photo/Video.
                  if (p.category === 'Grade') set({ mode: p.mode, panelTab: 'grade' })
                  else if (p.mode !== mode) setMode(p.mode)
                  applyPack(p.id, p.name)
                }}
              >{applied ? '✓ Applied' : p.category === 'Grade' ? 'Open Grade →' : p.mode === mode ? 'Apply pack' : `Open in ${p.mode} →`}</button>
            </article>
          )
        })}
      </div>
    </section>
  )
}
