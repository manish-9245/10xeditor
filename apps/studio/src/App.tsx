import { useEffect, useState } from 'react'
import TopBar from './components/TopBar'
import Preview from './components/Preview'
import Timeline from './components/Timeline'
import AgentChat from './components/AgentChat'
import CommandPalette from './components/CommandPalette'
import { Inspector, Packs } from './components/SidePanels'
import Dex from './components/Dex'
import ColourStudio from './components/ColourStudio'
import PhotoStudio from './components/PhotoStudio'
import MusicStudio from './components/MusicStudio'
import TranscriptPanel from './components/TranscriptPanel'
import RenderPanel from './components/RenderPanel'
import ReferencePanel from './components/ReferencePanel'
import LyricsPanel from './components/LyricsPanel'
import { probeDaemon } from './api'
import TitlesPanel from './components/TitlesPanel'
import KeyframeEditor from './components/KeyframeEditor'
import MaskPanel, { DEFAULT_MASK_PANEL_VALUE, type MaskPanelValue } from './components/MaskPanel'
import MulticamPanel from './components/MulticamPanel'
import TrackingPanel from './components/TrackingPanel'
import PhotoToolsPanel from './components/PhotoToolsPanel'
import { useStudio } from './store'

export default function App() {
  const { set, togglePlay, toast, daemonLabel, mode } = useStudio()
  const [maskValue, setMaskValue] = useState<MaskPanelValue>(DEFAULT_MASK_PANEL_VALUE)

  // Probe the optional local daemon once; offline = demo mode, never blocking.
  useEffect(() => {
    let alive = true
    probeDaemon().then((d) => {
      if (!alive) return
      // Keep the selection valid when mock providers are replaced by the
      // daemon's concrete list: map a mock kind to its first real provider.
      const cur = useStudio.getState().provider
      const provider = d.providers.some((p) => p.id === cur)
        ? cur
        : (d.providers.find((p) => cur === `mock:${p.kind}`) ?? d.providers[0])?.id ?? cur
      set({ daemonOnline: d.online, daemonLabel: d.label, providers: d.providers, provider })
    })
    return () => { alive = false }
  }, [set])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      // Space must keep its native job on buttons/links/controls (activation,
      // slider stepping); only bare-canvas focus toggles playback.
      const typing = target.isContentEditable
        || ['INPUT', 'TEXTAREA', 'SELECT', 'BUTTON', 'A'].includes(target.tagName)
        || target.closest('[role="button"],[role="slider"],[role="option"],[role="listbox"]') !== null
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        set({ paletteOpen: !useStudio.getState().paletteOpen })
      } else if (e.code === 'Space' && !typing) {
        e.preventDefault(); togglePlay()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [set, togglePlay])

  return (
    <div className="app" data-mode={mode}>
      <div className="aurora" aria-hidden />
      <TopBar />
      <main className="layout">
        <div className="center-col">
          <Preview />
          <Timeline />
          {mode === 'video' && <><ReferencePanel /><TranscriptPanel /><TitlesPanel /><KeyframeEditor /><MaskPanel value={maskValue} onChange={setMaskValue} /><TrackingPanel /><MulticamPanel /><RenderPanel /></>}
          {mode === 'colour' && <><ReferencePanel /><ColourStudio /></>}
          {mode === 'photo' && <><PhotoStudio /><PhotoToolsPanel /></>}
          {mode === 'music' && <><ReferencePanel /><MusicStudio /><LyricsPanel /></>}
          <Packs />
        </div>
        <aside className="right-col">
          <AgentChat />
          <Inspector />
        </aside>
      </main>
      <footer className="statusbar">
        <span>{daemonLabel}</span>
        <span className="spacer" />
        <span>Local-first · your media never leaves this machine</span>
        <span className="badge ghost">v0.2 wired studio</span>
      </footer>
      <CommandPalette />
      {toast && (
        <div className="toast" role="status">
          {/export|approved|applied/i.test(toast)
            ? <Dex pose="celebrate" size={36} state="success" label="Dex celebrating" />
            : <Dex pose="wave" size={36} />}
          {toast}
        </div>
      )}
    </div>
  )
}
