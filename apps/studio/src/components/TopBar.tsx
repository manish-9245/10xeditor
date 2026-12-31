import { useState } from 'react'
import { MODES } from '../data'
import { useStudio } from '../store'
import Dex, { type DexPose } from './Dex'

const MODE_POSE: Record<string, DexPose> = { video: 'director', photo: 'photo', colour: 'colour', music: 'music' }

export default function TopBar() {
  const { mode, setMode, provider, providers, daemonOnline, daemonLabel, set, showToast } = useStudio()
  const [pickerOpen, setPickerOpen] = useState(false)
  const active = providers.find((p) => p.id === provider) ?? providers[0]

  return (
    <header className="topbar">
      <div className="brand">
        <Dex pose="icon" size={42} label="Dex, the 10xeditor mascot" />
        <div>
          <strong>10x<span>editor</span></strong>
          <small>local-first AI studio · open source</small>
        </div>
      </div>

      <nav className="mode-tabs" aria-label="Studio">
        {MODES.map((m) => (
          <button key={m.id} className={mode === m.id ? 'active' : ''} aria-pressed={mode === m.id} onClick={() => setMode(m.id)} title={m.hint}>
            <Dex pose={MODE_POSE[m.id]} size={22} animated={mode === m.id} /> {m.label}
          </button>
        ))}
      </nav>

      <div className="top-actions">
        <span className={`daemon ${daemonOnline ? 'on' : 'off'}`} title={daemonLabel}>
          <Dex pose="icon" size={18} state={daemonOnline ? 'idle' : 'error'} animated={!daemonOnline} /> <i /> {daemonOnline ? 'Daemon live' : 'Demo mode'}
        </span>

        <div className="provider-wrap">
          <button className="provider-btn" onClick={() => setPickerOpen((v) => !v)} aria-haspopup="listbox" aria-expanded={pickerOpen}>
            <span className="brain" aria-hidden>✦</span>
            <span><small>AI brain</small><strong>{active?.label}</strong></span>
            <span aria-hidden>▾</span>
          </button>
          {pickerOpen && (
            <div className="provider-menu" role="listbox" aria-label="Choose AI provider">
              <p>Pick your brain — <b>no API key required</b>.{daemonOnline ? '' : ' Statuses below are demo data until the daemon is running.'} Selection only for now — the planner is a demo until provider calls land.</p>
              {providers.map((p) => (
                <button
                  key={p.id} role="option" aria-selected={provider === p.id}
                  className={provider === p.id ? 'selected' : ''}
                  onClick={() => { set({ provider: p.id }); setPickerOpen(false); showToast(`AI brain · ${p.label}`) }}
                >
                  <span className={`dot ${p.status}`} />
                  <span className="grow"><strong>{p.label}</strong><small>{p.detail}</small></span>
                  <em>{p.statusLabel}</em>
                </button>
              ))}
            </div>
          )}
        </div>

        <button className="ghost-btn" aria-label="Open command palette" onClick={() => set({ paletteOpen: true })}>⌘K</button>
        <button className="export-btn" onClick={() => { if (mode !== 'video') setMode('video'); showToast('Render panel below the timeline — daemon first, demo fallback') }}>Export ⤒</button>
      </div>
    </header>
  )
}
