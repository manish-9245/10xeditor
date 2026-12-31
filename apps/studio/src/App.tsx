import { useEffect } from 'react'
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
import { probeDaemon } from './api'
import { useStudio } from './store'

export default function App() {
  const { set, togglePlay, toast, daemonLabel, mode } = useStudio()

  // Probe the optional local daemon once; offline = demo mode, never blocking.
  useEffect(() => {
    let alive = true
    probeDaemon().then((d) => {
      if (alive) set({ daemonOnline: d.online, daemonLabel: d.label, providers: d.providers })
    })
    return () => { alive = false }
  }, [set])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement
      const typing = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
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
    <div className="app">
      <div className="aurora" aria-hidden />
      <TopBar />
      <main className="layout">
        <div className="center-col">
          <Preview />
          <Timeline />
          {mode === 'video' && <><TranscriptPanel /><RenderPanel /></>}
          {mode === 'colour' && <ColourStudio />}
          {mode === 'photo' && <PhotoStudio />}
          {mode === 'music' && <MusicStudio />}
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
