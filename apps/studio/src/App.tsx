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
import ReferencePanel from './components/ReferencePanel'
import LyricsPanel from './components/LyricsPanel'
import RenderPanel from './components/RenderPanel'
import { probeDaemon } from './api'
import { useStudio } from './store'

/** One panel at a time under the timeline — the studio stays scannable
 *  instead of stacking every tool into one long page. */
const MODE_TABS: Record<string, { id: string; label: string }[]> = {
  video: [
    { id: 'transcript', label: 'Transcript' },
    { id: 'grade', label: 'Grade' },
    { id: 'reference', label: 'Reference' },
    { id: 'render', label: 'Render & QC' },
  ],
  photo: [
    { id: 'photo', label: 'Photo' },
    { id: 'grade', label: 'Grade' },
  ],
  music: [
    { id: 'studio', label: 'Studio' },
    { id: 'lyrics', label: 'Lyrics' },
  ],
}

export default function App() {
  const { set, togglePlay, toast, mode, panelTab: tab } = useStudio()
  const setTab = (panelTab: string) => set({ panelTab })
  const [rail, setRail] = useState<'agent' | 'inspector'>('agent')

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
          <div className="mini-tabs" role="tablist" aria-label="Studio panel">
            {MODE_TABS[mode].map((t) => (
              <button key={t.id} role="tab" aria-selected={tab === t.id}
                className={tab === t.id ? 'active' : ''} onClick={() => setTab(t.id)}>{t.label}</button>
            ))}
            <span className="spacer" />
            <button role="tab" aria-selected={tab === 'packs'}
              className={tab === 'packs' ? 'active' : ''} onClick={() => setTab('packs')}>Packs</button>
          </div>
          {tab === 'packs' ? <Packs />
            : tab === 'grade' ? <ColourStudio />
            : mode === 'video' ? (tab === 'reference' ? <ReferencePanel /> : tab === 'render' ? <RenderPanel /> : <TranscriptPanel />)
            : mode === 'photo' ? <PhotoStudio />
            : tab === 'lyrics' ? <LyricsPanel /> : <MusicStudio />}
        </div>
        <aside className="right-col">
          <div className="mini-tabs" role="tablist" aria-label="Side panel">
            <button role="tab" aria-selected={rail === 'agent'}
              className={rail === 'agent' ? 'active' : ''} onClick={() => setRail('agent')}>Agent</button>
            <button role="tab" aria-selected={rail === 'inspector'}
              className={rail === 'inspector' ? 'active' : ''} onClick={() => setRail('inspector')}>Inspector</button>
          </div>
          {rail === 'agent' ? <AgentChat /> : <Inspector />}
        </aside>
      </main>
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
