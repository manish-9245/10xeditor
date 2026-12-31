import { useEffect, useMemo, useRef, useState } from 'react'
import { MODES, PACKS } from '../data'
import { useStudio } from '../store'

interface Command { id: string; label: string; hint: string; run: () => void }

export default function CommandPalette() {
  const s = useStudio()
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const openerRef = useRef<HTMLElement | null>(null)
  const wasOpenRef = useRef(false)

  const commands: Command[] = useMemo(() => [
    ...MODES.map((m) => ({ id: `mode-${m.id}`, label: `Switch to ${m.label} studio`, hint: m.hint, run: () => { if (s.mode !== m.id) s.setMode(m.id) } })),
    { id: 'play', label: s.playing ? 'Pause preview' : 'Play preview', hint: 'Space', run: () => s.togglePlay() },
    { id: 'start', label: 'Go to start', hint: '00:00', run: () => s.seek(0) },
    { id: 'cc', label: `${s.captionsOn ? 'Hide' : 'Show'} captions`, hint: 'CC overlay', run: () => s.set({ captionsOn: !s.captionsOn }) },
    { id: 'safe', label: `${s.safeAreas ? 'Hide' : 'Show'} safe areas`, hint: '9:16 guides', run: () => s.set({ safeAreas: !s.safeAreas }) },
    { id: 'export', label: 'Export / render panel', hint: 'Daemon first, demo fallback', run: () => { if (s.mode !== 'video') s.setMode('video'); s.showToast('Render panel below the timeline') } },
    ...(['16:9', '9:16', '1:1', '4:5'] as const).map((a) => ({ id: `aspect-${a}`, label: `Reframe preview to ${a}`, hint: 'Aspect variant', run: () => s.set({ aspect: a }) })),
    { id: 'clean', label: 'Remove fillers & silences', hint: 'Transcript cleanup', run: () => { const n = s.removeTranscript('all'); s.showToast(n ? `Removed ${n} cuts — timeline ripple-trimmed` : 'Transcript already clean') } },
    // Guard the mode switch: setMode clears selectedClip, which must not
    // happen when applying a pack for the studio already on screen.
    ...PACKS.map((p) => ({ id: `pack-${p.id}`, label: `Apply pack · ${p.name}`, hint: p.category, run: () => { if (p.mode !== s.mode) s.setMode(p.mode); s.applyPack(p.id, p.name) } })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
  ], [s.playing, s.captionsOn, s.safeAreas, s.mode])

  const filtered = commands.filter((c) => c.label.toLowerCase().includes(query.toLowerCase()))
  const activeId = filtered[index] ? `palette-option-${filtered[index].id}` : undefined

  // Focus management: remember the opener, focus the search box on open,
  // restore focus to the opener on close.
  useEffect(() => {
    if (s.paletteOpen && !wasOpenRef.current) {
      openerRef.current = document.activeElement as HTMLElement | null
      setQuery(''); setIndex(0)
      inputRef.current?.focus()
    } else if (!s.paletteOpen && wasOpenRef.current) {
      openerRef.current?.focus?.()
      openerRef.current = null
    }
    wasOpenRef.current = s.paletteOpen
  }, [s.paletteOpen])

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
  }, [activeId])

  if (!s.paletteOpen) return null

  const close = () => s.set({ paletteOpen: false })
  const run = (c?: Command) => { if (!c) return; close(); c.run() }

  // Modal focus trap: Tab/Shift+Tab cycle inside the dialog only.
  const onDialogKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') { e.preventDefault(); close(); return }
    if (e.key !== 'Tab') return
    const focusable = dialogRef.current?.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, a[href], [tabindex]:not([tabindex="-1"])',
    )
    if (!focusable || focusable.length === 0) { e.preventDefault(); return }
    const first = focusable[0]
    const last = focusable[focusable.length - 1]
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
  }

  return (
    <div className="palette-backdrop" onClick={close} role="presentation">
      <div
        ref={dialogRef} className="palette" role="dialog" aria-modal="true" aria-label="Command palette"
        onClick={(e) => e.stopPropagation()} onKeyDown={onDialogKeyDown}
      >
        <input
          ref={inputRef} value={query} placeholder="Type a command… (studios, packs, export)"
          role="combobox" aria-expanded="true" aria-controls="palette-listbox"
          aria-activedescendant={activeId} aria-label="Search commands"
          onChange={(e) => { setQuery(e.target.value); setIndex(0) }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setIndex((i) => Math.min(filtered.length - 1, i + 1)) }
            if (e.key === 'ArrowUp') { e.preventDefault(); setIndex((i) => Math.max(0, i - 1)) }
            if (e.key === 'Enter') run(filtered[index])
          }}
        />
        <ul id="palette-listbox" role="listbox" aria-label="Commands">
          {filtered.map((c, i) => (
            <li
              key={c.id} id={`palette-option-${c.id}`} role="option" aria-selected={i === index}
              className={i === index ? 'active' : ''}
              onMouseEnter={() => setIndex(i)} onClick={() => run(c)}
            >
              <span>{c.label}</span><small>{c.hint}</small>
            </li>
          ))}
          {filtered.length === 0 && <li className="empty">No commands match “{query}”</li>}
        </ul>
        <footer>↑↓ navigate · ↵ run · esc close</footer>
      </div>
    </div>
  )
}
