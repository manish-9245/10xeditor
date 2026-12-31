import { useEffect, useRef } from 'react'
import { useStudio } from '../store'
import Dex from './Dex'

const BASE_PITCHES = [76, 74, 72, 71, 69, 67, 65, 64, 62, 60, 57, 53, 45] // E5..A2
const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B']
const pitchName = (midi: number) => `${NOTE_NAMES[midi % 12]}${Math.floor(midi / 12) - 1}`
const STEPS = 16
const freq = (midi: number) => 440 * Math.pow(2, (midi - 69) / 12)

export default function MusicStudio() {
  const s = useStudio()
  const audioRef = useRef<AudioContext | null>(null)
  const timerRef = useRef<number | undefined>(undefined)
  const waveRef = useRef<HTMLCanvasElement>(null)
  const stateRef = useRef(s); stateRef.current = s

  const stop = () => {
    window.clearTimeout(timerRef.current)
    stateRef.current.set({ musicPlaying: false, musicStep: -1 })
  }
  // Unmount kills playback, so reset the global flags too — otherwise
  // returning shows "Stop" for silent audio and eats the first click.
  useEffect(() => () => {
    window.clearTimeout(timerRef.current)
    stateRef.current.set({ musicPlaying: false, musicStep: -1 })
    void audioRef.current?.close()
  }, [])

  const playNote = (ctx: AudioContext, midi: number, when: number, dur: number) => {
    const osc = ctx.createOscillator(); const gain = ctx.createGain(); const filter = ctx.createBiquadFilter()
    osc.type = midi < 55 ? 'sine' : 'triangle'; osc.frequency.value = freq(midi)
    filter.type = 'lowpass'; filter.frequency.value = stateRef.current.genre === 'Lo-fi' ? 1400 : 3200
    gain.gain.setValueAtTime(0, when)
    gain.gain.linearRampToValueAtTime(midi < 55 ? 0.32 : 0.2, when + 0.02)
    gain.gain.exponentialRampToValueAtTime(0.001, when + dur)
    osc.connect(filter).connect(gain).connect(ctx.destination)
    osc.start(when); osc.stop(when + dur + 0.05)
  }

  const play = async () => {
    if (s.musicPlaying) { stop(); return }
    const ctx = audioRef.current ?? new AudioContext()
    audioRef.current = ctx
    await ctx.resume()
    let step = 0
    s.set({ musicPlaying: true })
    const tickStep = () => {
      const st = stateRef.current
      const stepDur = 60 / st.bpm / 2 // 8th notes
      st.set({ musicStep: step })
      st.notes.filter((n) => n.step === step).forEach((n) => playNote(ctx, n.pitch, ctx.currentTime + 0.01, stepDur * 1.9))
      step = (step + 1) % STEPS
      timerRef.current = window.setTimeout(tickStep, stepDur * 1000)
    }
    tickStep()
  }

  // Waveform from the note pattern (amplitude per step, smoothed)
  useEffect(() => {
    const cv = waveRef.current; const ctx = cv?.getContext('2d'); if (!cv || !ctx) return
    const { width: w, height: h } = cv
    ctx.fillStyle = '#07070d'; ctx.fillRect(0, 0, w, h)
    for (let x = 0; x < w; x += 3) {
      const step = Math.floor((x / w) * STEPS)
      const amp = 0.14 + s.notes.filter((n) => n.step === step).length * 0.2 + Math.abs(Math.sin(x / 9)) * 0.16
      const active = step === s.musicStep
      ctx.fillStyle = active ? '#d4ff3a' : 'rgba(167,139,250,.85)'
      ctx.fillRect(x, h / 2 - amp * h * 0.5, 2, amp * h)
    }
  }, [s.notes, s.musicStep])

  // Rows cover every pitch the generator can emit (any key), so generated
  // notes are always visible/editable in the roll, not just audible.
  const pitches = [...new Set([...BASE_PITCHES, ...s.notes.map((n) => n.pitch)])].sort((a, b) => b - a)
  return (
    <section className="side-card studio-panel" aria-label="Music studio"
      onKeyDown={(e) => { if (e.code === 'Space') e.stopPropagation() }}>
      <div className="panel-head">
        <Dex pose="music" size={30} /><strong>Music studio</strong>
        <span className="badge ghost">{s.genre} · {s.musicKey} · {s.bpm} BPM</span><span className="spacer" />
        <button className="approve" onClick={play}>{s.musicPlaying ? '❚❚ Stop' : '▶ Play (real audio)'}</button>
      </div>
      <div className="music-controls">
        <label>BPM <input type="range" min={60} max={140} value={s.bpm} aria-label="Tempo BPM"
          onChange={(e) => s.set({ bpm: Number(e.target.value) })} /><output>{s.bpm}</output></label>
        <label>Key <select value={s.musicKey} aria-label="Key" onChange={(e) => s.set({ musicKey: e.target.value })}>
          {['A minor', 'C major', 'F major', 'G major', 'D minor'].map((k) => <option key={k}>{k}</option>)}
        </select></label>
        <label>Genre <select value={s.genre} aria-label="Genre" onChange={(e) => s.set({ genre: e.target.value })}>
          {['Lo-fi', 'House', 'Trailer', 'Ambient'].map((g) => <option key={g}>{g}</option>)}
        </select></label>
        <button className="mini-btn" onClick={() => { s.generateMusic(); s.showToast(`Generated ${s.genre} progression in ${s.musicKey}`) }}>
          ✦ Generate progression
        </button>
        <button className="mini-btn" onClick={() => s.set({ notes: [] })}>Clear</button>
      </div>
      <canvas ref={waveRef} className="music-wave" width={880} height={72} aria-label="Waveform of the current pattern" />
      <div className="piano-roll" role="grid" aria-label="Piano roll, click cells to add or remove notes">
        {pitches.map((pitch) => (
          <div key={pitch} className="roll-row" role="row">
            <span className="roll-label">{pitchName(pitch)}</span>
            {Array.from({ length: STEPS }, (_, step) => {
              const on = s.notes.some((n) => n.pitch === pitch && n.step === step)
              return (
                <button key={step} role="gridcell" aria-selected={on}
                  aria-label={`${pitchName(pitch)} step ${step + 1}${on ? ', note on' : ''}`}
                  className={`roll-cell${on ? ' on' : ''}${step === s.musicStep ? ' now' : ''}${step % 4 === 0 ? ' bar' : ''}`}
                  onClick={() => s.toggleNote(pitch, step)} />
              )
            })}
          </div>
        ))}
      </div>
      <small className="muted">{s.notes.length} notes · click the grid to edit, then press play — sound is synthesised live with WebAudio, nothing uploaded.</small>
    </section>
  )
}
