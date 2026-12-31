import { useMemo, useState } from 'react'
import Dex from './Dex'
import {
  planAutoCut,
  type MulticamProject, type SpeakerSegment,
} from '../../../../packages/engine/src/multicam.ts'

/**
 * Multicam podcast panel: angle grid (click to switch / preview),
 * sync offsets from audio correlation, and the speaker auto-cut plan
 * as a preview list. Parent wires real angles/segments + applies the
 * ops from multicamToTimelineOps; defaults are a labelled sample so
 * the panel demos before media wiring lands.
 */

const SAMPLE_PROJECT: MulticamProject = {
  referenceAngleId: 'wide',
  durationMs: 60_000,
  angles: [
    { id: 'wide', label: 'Wide', kind: 'wide', syncOffsetMs: 0, syncScore: 1 },
    { id: 'cam-maya', label: 'Maya', kind: 'speaker', speakerId: 'maya', syncOffsetMs: 1240, syncScore: 0.93 },
    { id: 'cam-arjun', label: 'Arjun', kind: 'speaker', speakerId: 'arjun', syncOffsetMs: -380, syncScore: 0.88 },
  ],
}

const SAMPLE_SEGMENTS: SpeakerSegment[] = [
  { speakerId: 'maya', startMs: 0, endMs: 14_000, source: 'diarization' },
  { speakerId: 'arjun', startMs: 14_000, endMs: 14_600, source: 'diarization' },
  { speakerId: 'maya', startMs: 14_600, endMs: 26_000, source: 'diarization' },
  { speakerId: 'arjun', startMs: 26_000, endMs: 44_000, source: 'diarization' },
  { speakerId: 'maya', startMs: 44_000, endMs: 60_000, source: 'diarization' },
]

const fmt = (ms: number) => `${Math.floor(ms / 60_000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, '0')}`

export interface MulticamPanelProps {
  project?: MulticamProject
  segments?: SpeakerSegment[]
  /** Called when the user clicks an angle (live switch / preview). */
  onSwitchAngle?: (angleId: string) => void
  /** Called with the previewed plan when the user accepts it. */
  onApplyAutoCut?: () => void
}

export default function MulticamPanel(props: MulticamPanelProps) {
  const project = props.project ?? SAMPLE_PROJECT
  const segments = props.segments ?? SAMPLE_SEGMENTS
  const isSample = !props.project
  const [activeId, setActiveId] = useState(project.referenceAngleId ?? project.angles[0]?.id)
  const [minShotMs, setMinShotMs] = useState(2500)
  const [reactions, setReactions] = useState(true)

  const plan = useMemo(
    () => planAutoCut(project, segments, {
      minShotMs,
      reactionAfterMs: reactions ? 20_000 : 0,
    }),
    [project, segments, minShotMs, reactions],
  )
  const labelOf = (id: string) => project.angles.find((a) => a.id === id)?.label ?? id

  return (
    <section className="side-card studio-panel" aria-label="Multicam podcast">
      <div className="panel-head">
        <Dex pose="director" size={30} /><strong>Multicam podcast</strong>
        <span className="badge ghost">audio sync · speaker auto-cut</span>
        {isSample && <span className="badge ghost">sample</span>}
      </div>

      <div
        role="group" aria-label="Camera angles"
        style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.min(4, project.angles.length)}, 1fr)`, gap: 8 }}
      >
        {project.angles.map((angle) => {
          const active = angle.id === activeId
          const share = plan.angleShare[angle.id] ?? 0
          return (
            <button
              key={angle.id}
              className="mini-btn"
              aria-pressed={active}
              onClick={() => { setActiveId(angle.id); props.onSwitchAngle?.(angle.id) }}
              style={{
                display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 2,
                padding: '10px 12px', textAlign: 'left',
                outline: active ? '2px solid var(--accent, #d4ff3a)' : undefined,
              }}
            >
              <strong>{angle.label}{active ? ' ●' : ''}</strong>
              <span className="muted">
                {angle.kind}
                {angle.speakerId ? ` · ${angle.speakerId}` : ''}
                {' · sync '}{angle.syncOffsetMs > 0 ? '+' : ''}{angle.syncOffsetMs}ms
                {angle.syncScore !== undefined ? ` (${Math.round(angle.syncScore * 100)}%)` : ''}
              </span>
              <span className="muted">{Math.round(share * 100)}% of cut</span>
            </button>
          )
        })}
      </div>

      <div className="music-controls">
        <label>
          Min shot
          <select value={minShotMs} aria-label="Minimum shot length" onChange={(e) => setMinShotMs(Number(e.target.value))}>
            <option value={1500}>1.5s · lively</option>
            <option value={2500}>2.5s · podcast</option>
            <option value={4000}>4s · calm</option>
          </select>
        </label>
        <label>
          <input type="checkbox" checked={reactions} onChange={(e) => setReactions(e.target.checked)} />
          {' '}Reaction cutaways
        </label>
        {props.onApplyAutoCut && (
          <button className="mini-btn" onClick={props.onApplyAutoCut}>Apply auto-cut</button>
        )}
      </div>

      <p className="muted">
        {plan.shots.length} shots · {plan.cuts} cuts · {plan.cutsPerMin}/min
        {' '}(podcast budget ≤8/min; backchannels don’t steal the camera)
      </p>
      <ol aria-label="Auto-cut preview" style={{ margin: 0, paddingLeft: 20, maxHeight: 220, overflowY: 'auto' }}>
        {plan.shots.map((shot, i) => (
          <li key={i}>
            <button
              className="mini-btn"
              onClick={() => { setActiveId(shot.angleId); props.onSwitchAngle?.(shot.angleId) }}
              aria-label={`Preview ${labelOf(shot.angleId)} at ${fmt(shot.startMs)}`}
            >
              {fmt(shot.startMs)}–{fmt(shot.endMs)}
            </button>{' '}
            <strong>{labelOf(shot.angleId)}</strong>{' '}
            <span className="muted">{shot.reason}{shot.speakerId ? ` · ${shot.speakerId}` : ''}</span>
          </li>
        ))}
      </ol>
      {plan.warnings.map((w) => <p key={w} className="muted">⚠ {w}</p>)}
    </section>
  )
}
