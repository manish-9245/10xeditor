import { useMemo, useState } from 'react'
import Dex from './Dex'
import {
  interpolateSeeds, reframeFromTrack, summariseTrack,
  type TrackSample, type TrackSeed,
} from '../../../../packages/engine/src/tracking.ts'

/**
 * Tracking + stabilisation panel: shows the subject track, the calm
 * camera path the deadzone/pan-clamp produces from it, and whether
 * this machine's ffmpeg can stabilise (vidstab / deshake / neither).
 * Parent passes real samples + support; defaults are a labelled
 * sample track so the controls demo before media wiring lands.
 */

export interface StabiliseSupportSummary {
  vidstab: boolean
  deshake: boolean
  cropdetect: boolean
  reason?: string
}

const SAMPLE_SEEDS: TrackSeed[] = [
  { atMs: 0, box: { x: 0.18, y: 0.15, width: 0.24, height: 0.4 } },
  { atMs: 4000, box: { x: 0.2, y: 0.16, width: 0.24, height: 0.4 } },
  { atMs: 9000, box: { x: 0.55, y: 0.14, width: 0.24, height: 0.4 } },
  { atMs: 14_000, box: { x: 0.58, y: 0.17, width: 0.24, height: 0.4 } },
]

export interface TrackingPanelProps {
  samples?: TrackSample[]
  support?: StabiliseSupportSummary
  onStabilise?: () => void
  onApplyReframe?: () => void
}

export default function TrackingPanel(props: TrackingPanelProps) {
  const [deadzone, setDeadzone] = useState(0.06)
  const [maxPan, setMaxPan] = useState(0.18)
  const samples = useMemo(
    () => props.samples ?? interpolateSeeds(SAMPLE_SEEDS, { durationMs: 14_000, sampleEveryMs: 250 }),
    [props.samples],
  )
  const summary = useMemo(() => summariseTrack('panel', samples), [samples])
  const reframe = useMemo(
    () => reframeFromTrack(samples, { deadzone, maxPanPerSec: maxPan }),
    [samples, deadzone, maxPan],
  )
  const support = props.support
  const method = support?.vidstab ? 'vidstab (two-pass)'
    : support?.deshake ? 'deshake (fallback — vidstab missing in this ffmpeg)'
    : support ? 'unavailable in this ffmpeg build' : 'not probed yet'

  const path = (pts: { x: number; y: number }[]) =>
    pts.map((p) => `${(p.x * 100).toFixed(1)},${(p.y * 56).toFixed(1)}`).join(' ')

  return (
    <section className="side-card studio-panel" aria-label="Tracking and stabilisation">
      <div className="panel-head">
        <Dex pose="director" size={30} /><strong>Tracking &amp; stabilise</strong>
        <span className="badge ghost">deadzone camera · no jitter</span>
        {!props.samples && <span className="badge ghost">sample</span>}
      </div>

      <svg viewBox="0 0 100 56" role="img" aria-label="Subject track and camera focal path"
        style={{ width: '100%', borderRadius: 8, background: 'rgba(127,127,127,0.12)' }}>
        <polyline points={path(samples)} fill="none" stroke="#8b5cf6" strokeWidth="1.2" strokeDasharray="2 1.5" />
        <polyline points={path(reframe.focalPath)} fill="none" stroke="#d4ff3a" strokeWidth="1.6" />
      </svg>
      <p className="muted">
        <span style={{ color: '#8b5cf6' }}>- - subject</span>{' · '}
        <span>— camera focal path</span>{' · '}
        coverage {Math.round(summary.coverage * 100)}% · mean confidence{' '}
        {Math.round(summary.meanConfidence * 100)}% · camera travel {reframe.travel.toFixed(2)}
        {summary.lostSpans.length > 0 && ` · lost ${summary.lostSpans.length} span(s), camera holds`}
      </p>

      <div className="music-controls">
        <label>
          Deadzone {deadzone.toFixed(2)}
          <input type="range" min={0} max={0.15} step={0.01} value={deadzone}
            aria-label="Reframe deadzone" onChange={(e) => setDeadzone(Number(e.target.value))} />
        </label>
        <label>
          Max pan {maxPan.toFixed(2)}/s
          <input type="range" min={0.05} max={0.4} step={0.01} value={maxPan}
            aria-label="Maximum pan speed" onChange={(e) => setMaxPan(Number(e.target.value))} />
        </label>
        {props.onApplyReframe && (
          <button className="mini-btn" onClick={props.onApplyReframe}>
            Apply reframe ({reframe.keyframes.length / 2} keyframes)
          </button>
        )}
      </div>

      <p className="muted">
        Stabiliser: <strong>{method}</strong>
        {support?.cropdetect ? ' · cropdetect available for black borders' : ''}
        {support?.reason ? ` — ${support.reason}` : ''}
      </p>
      {props.onStabilise && support && (support.vidstab || support.deshake) && (
        <button className="mini-btn" onClick={props.onStabilise}>Stabilise clip</button>
      )}
      {reframe.warnings.map((w) => <p key={w} className="muted">⚠ {w}</p>)}
    </section>
  )
}
