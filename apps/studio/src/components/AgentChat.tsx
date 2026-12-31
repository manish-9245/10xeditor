import { useEffect, useRef, useState } from 'react'
import { SUGGESTIONS } from '../data'
import { useStudio } from '../store'
import type { AgentOp, StudioMode } from '../types'
import Dex from './Dex'

/** Agent panel with the core 10xeditor loop: prompt → plan → diff → approve.
 *  Mock planner for now; the daemon will stream real plans from the chosen
 *  provider (coding tool / API key / local model). */

/** Demo planner: turns a prompt into executable ops. Approving applies
 *  them to the real store (timeline clips, grade, aspect, music). */
function planOps(text: string, mode: StudioMode): AgentOp[] {
  const t = text.toLowerCase()
  const ops: AgentOp[] = []
  if (/silence|filler|tighten|viral|cut|punch/.test(t) || mode === 'video')
    ops.push({ kind: 'trim-silence', label: 'Trim silences & fillers (ripple)', seconds: 2.4 })
  if (/9:16|shorts|reframe|vertical/.test(t)) ops.push({ kind: 'aspect', label: 'Reframe preview to 9:16', aspect: '9:16' })
  if (/caption|viral|short/.test(t) || mode === 'video')
    ops.push({ kind: 'captions', label: 'Kinetic captions on, safe-area checked', captionStyle: 'kinetic' },
             { kind: 'add-clip', label: 'Add caption clip at playhead', trackId: 'cc', clipLabel: '“' + text.slice(0, 34) + '…”', hue: 45 })
  if (/teal|grade|colour|color|warm|golden|film|grain|halation/.test(t) || mode === 'colour' || mode === 'photo')
    ops.push({ kind: 'grade', label: 'Grade: teal shadows, warm skin, +saturation',
      grade: { saturation: 34, contrast: 20, temperature: 16, lut: /golden|warm/.test(t) ? 'golden' : 'teal-ember',
               lift: { x: -0.32, y: 0.18 }, gain: { x: 0.3, y: 0.1 } } })
  if (/lo-?fi|music|remix|trailer|beat|vocal|score/.test(t) || mode === 'music')
    ops.push({ kind: 'music', label: 'Generate lo-fi progression (A minor, 92 BPM)' },
             { kind: 'add-clip', label: 'Add music clip at playhead', trackId: 'a1', clipLabel: 'Lo-fi loop · agent', hue: 330 })
  if (/title|hook|carousel|cover/.test(t) || mode === 'video')
    ops.push({ kind: 'add-clip', label: 'Add title clip at playhead', trackId: 'v2', clipLabel: 'HOOK — ' + text.slice(0, 30), hue: 265 })
  return ops.length ? ops : [{ kind: 'grade', label: 'Polish grade (+saturation/contrast)', grade: { saturation: 30, contrast: 18 } }]
}

export default function AgentChat() {
  const { messages, pushMessage, resolveMessage, mode, provider, providers, showToast, applyOps } = useStudio()
  const [draft, setDraft] = useState('')
  const [thinking, setThinking] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const providerLabel = providers.find((p) => p.id === provider)?.label ?? provider

  useEffect(() => { scrollRef.current?.scrollTo({ top: 1e9, behavior: 'smooth' }) }, [messages, thinking])

  const send = (raw: string) => {
    const text = raw.trim(); if (!text || thinking) return
    setDraft('')
    pushMessage({ role: 'user', text })
    setThinking(true)
    window.setTimeout(() => {
      setThinking(false)
      const ops = planOps(text, mode)
      pushMessage({
        role: 'agent',
        text: `Here's my plan for \u201c${text}\u201d \u2014 nothing changes until you approve. (Demo planner via ${providerLabel}.)`,
        plan: [
          `Analyse the ${mode} timeline & transcript locally`,
          'Draft the edit as a reviewable diff',
          'Apply on approval; original media untouched',
        ],
        diff: ops.map((op) => ({
          sign: op.kind === 'trim-silence' ? '-' as const : op.kind === 'add-clip' || op.kind === 'music' ? '+' as const : '~' as const,
          text: op.label,
        })),
        ops,
        state: 'planned',
      })
    }, 650)
  }

  const decide = (id: number, ok: boolean) => {
    const msg = messages.find((m) => m.id === id)
    resolveMessage(id, ok ? 'approved' : 'rejected')
    if (ok && msg?.ops) { applyOps(msg.ops); showToast(`Approved · ${msg.ops.length} ops applied to timeline`) }
    else if (ok) showToast('Approved')
    else showToast('Rejected · timeline unchanged')
    pushMessage({ role: 'system', text: ok ? '✓ Approved — ops applied to the timeline, grade and preview. Rejecting a future plan leaves everything untouched.' : '✕ Rejected — plan discarded, no changes made.' })
  }

  return (
    <section className="chat-card" aria-label="Agent">
      <div className="panel-head">
        <Dex pose="wave" size={28} /><strong>Dex · Agent</strong>
        <span className="badge">{providerLabel}</span>
        <span className="badge ghost">plan → diff → approve</span>
      </div>

      <div className="chat-scroll" ref={scrollRef} role="log" aria-live="polite" aria-label="Agent conversation">
        {messages.length === 0 && (
          <div className="chat-empty">
            <Dex pose="wave" size={84} state="empty" label="Dex waving hello" />
            <span><strong>Hi, I'm Dex!</strong><br />Tell me the edit you want — I'll draft a plan and diff for your approval. Nothing leaves this machine.</span>
          </div>
        )}
        {messages.map((m) => (
          <article key={m.id} className={`msg ${m.role}`}>
            {m.role !== 'system' && (
              <header className="msg-head">
                {m.role === 'agent' && <Dex pose="icon" size={20} animated={false} />}
                {m.role === 'user' ? 'You' : 'Dex · 10x agent'}
              </header>
            )}
            <p>{m.text}</p>
            {m.plan && (
              <ol className="plan">{m.plan.map((s, i) => <li key={i}><span>{i + 1}</span>{s}</li>)}</ol>
            )}
            {m.diff && (
              <div className="diff" aria-label="Proposed changes">
                {m.diff.map((d, i) => <div key={i} className={`diff-line ${d.sign === '+' ? 'add' : d.sign === '-' ? 'del' : 'mod'}`}><b>{d.sign}</b>{d.text}</div>)}
              </div>
            )}
            {m.state === 'planned' && (
              <div className="approve-row">
                <button className="approve" onClick={() => decide(m.id, true)}>✓ Approve & apply</button>
                <button className="reject" onClick={() => decide(m.id, false)}>Reject</button>
              </div>
            )}
            {m.state && m.state !== 'planned' && <span className={`state-pill ${m.state}`}>{m.state}</span>}
          </article>
        ))}
        {thinking && <div className="msg agent thinking"><Dex pose="thinking" size={30} state="loading" /><span className="thinking-dot" /><span className="thinking-dot" /><span className="thinking-dot" /> Dex is planning…</div>}
      </div>

      <div className="suggestions">
        {SUGGESTIONS[mode].map((s) => <button key={s} onClick={() => send(s)}>{s}</button>)}
      </div>

      <form className="chat-input" onSubmit={(e) => { e.preventDefault(); send(draft) }}>
        <input
          value={draft} onChange={(e) => setDraft(e.target.value)}
          placeholder={`Ask the agent to edit this ${mode}…`} aria-label="Prompt the agent"
        />
        <button type="submit" disabled={!draft.trim() || thinking}>Send ↑</button>
      </form>
      <p className="chat-note">Demo planner for now — {providerLabel} is selected but not called yet. Nothing is uploaded; no key required.</p>
    </section>
  )
}
