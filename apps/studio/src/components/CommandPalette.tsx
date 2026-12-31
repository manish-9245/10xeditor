import { useEffect, useMemo, useRef, useState } from 'react'
import { MODES, PACKS } from '../data'
import { useStudio } from '../store'

interface Command { id: string; label: string; hint: string; run: () => void }

export default function CommandPalette() {
  const s = useStudio()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)

  const commands: Command[] = useMemo(() => [
    ...MODES.map((m) => ({ id: `mode-${m.id}`, label: `Switch to ${m.label} studio`, hint: m.hint, run: () => s.setMode(m.id) })),
    { id: 'play', label: s.playing ? 'Pause preview' : 'Play preview', hint: 'Space', run: () => s.togglePlay() },
    { id: 'start', label: 'Go to start', hint: '00:00', run: () => s.seek(0) },
    { id: 'cc', label: `${s.captionsOn ? 'Hide' : 'Show'} captions`, hint: 'CC overlay', run: () => s.set({ captionsOn: !s.captionsOn }) },
    { id: 'safe', label: `${s.safeAreas ? 'Hide' : 'Show'} safe areas`, hint: '9:16 guides', run: () => s.set({ safeAreas: !s.safeAreas }) },
    { id: 'export', label: 'Export / render panel', hint: 'Daemon first, demo fallback', run: () => { s.setMode('video'); s.showToast('Render panel below the timeline') } },
    ...(['16:9', '9:16', '1:1', '4:5'] as const).map((a) => ({ id: `aspect-${a}`, label: `Reframe preview to ${a}`, hint: 'Aspect variant', run: () => s.set({ aspect: a }) })),
    { id: 'clean', label: 'Remove fillers & silences', hint: 'Transcript cleanup', run: () => { const n = s.removeTranscript('all'); s.showToast(n ? `Removed ${n} cuts — timeline ripple-trimmed` : 'Transcript already clean') } },
    ...PACKS.map((p) => ({ id: `pack-${p.id}`, label: `Apply pack · ${p.name}`, hint: p.category, run: () => { s.setMode(p.mode); s.applyPack(p.id, p.name) } })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [s.playing, s.captionsOn, s.safeAreas])

  const filtered = commands.filter((c) => c.label.toLowerCase().includes(query.toLowerCase()))

  useEffect(() => { if (s.paletteOpen) { setQuery(''); setIndex(0); inputRef.current?.focus() } }, [s.paletteOpen])
  if (!s.paletteOpen) return null

  const close = () => s.set({ paletteOpen: false })
  const run = (c?: Command) => { if (!c) return; close(); c.run() }

  return (
    <div className="palette-backdrop" onClick={close} role="presentation">
      <div className="palette" role="dialog" aria-label="Command palette" onClick={(e) => e.stopPropagation()}>
        <input
          ref={inputRef} value={query} placeholder="Type a command… (studios, packs, export)"
          aria-label="Search commands"
          onChange={(e) => { setQuery(e.target.value); setIndex(0) }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') close()
            if (e.key === 'ArrowDown') { e.preventDefault(); setIndex((i) => Math.min(filtered.length - 1, i + 1)) }
            if (e.key === 'ArrowUp') { e.preventDefault(); setIndex((i) => Math.max(0, i - 1)) }
            if (e.key === 'Enter') run(filtered[index])
          }}
        />
        <ul>
          {filtered.map((c, i) => (
            <li key={c.id}>
              <button className={i === index ? 'active' : ''} onMouseEnter={() => setIndex(i)} onClick={() => run(c)}>
                <span>{c.label}</span><small>{c.hint}</small>
              </button>
            </li>
          ))}
          {filtered.length === 0 && <li className="empty">No commands match “{query}”</li>}
        </ul>
        <footer>↑↓ navigate · ↵ run · esc close</footer>
      </div>
    </div>
  )
}
