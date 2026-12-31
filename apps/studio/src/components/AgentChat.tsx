import { useEffect, useRef, useState } from 'react'
import { SUGGESTIONS } from '../data'
import { useStudio } from '../store'
import Dex from './Dex'

/** Agent panel with the core 10xeditor loop: prompt → plan → diff → approve.
 *  Mock planner for now; the daemon will stream real plans from the chosen
 *  provider (coding tool / API key / local model). */
export default function AgentChat() {
  const { messages, pushMessage, resolveMessage, mode, provider, providers, showToast, setGrade } = useStudio()
  const [draft, setDraft] = useState('')
  const [thinking, setThinking] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const providerLabel = providers.find((p) => p.kind === provider)?.label ?? provider

  useEffect(() => { scrollRef.current?.scrollTo({ top: 1e9, behavior: 'smooth' }) }, [messages, thinking])

  const send = (raw: string) => {
    const text = raw.trim(); if (!text || thinking) return
    setDraft('')
    pushMessage({ role: 'user', text })
    setThinking(true)
    window.setTimeout(() => {
      setThinking(false)
      pushMessage({
        role: 'agent',
        text: `Here's my plan for “${text}” — nothing changes until you approve. (Demo planner via ${providerLabel}.)`,
        plan: [
          `Analyse the ${mode} timeline & transcript locally`,
          'Draft the edit as a reviewable diff',
          'Render a preview; keep the original untouched',
        ],
        diff: [
          { sign: '+', text: `Add: ${text}` },
          { sign: '~', text: 'Trim silences · tighten pacing to the beat' },
          { sign: '+', text: 'Captions + safe-area check (9:16 & 16:9)' },
          { sign: '-', text: 'Remove: 2.4s dead air at 00:11' },
        ],
        state: 'planned',
      })
    }, 650)
  }

  const decide = (id: number, ok: boolean) => {
    resolveMessage(id, ok ? 'approved' : 'rejected')
    if (ok) { setGrade({ saturation: 34, contrast: 20 }); showToast('Approved · applied to timeline (demo)') }
    else showToast('Rejected · timeline unchanged')
    pushMessage({ role: 'system', text: ok ? '✓ Approved — diff applied. Undo is one ⌘Z away.' : '✕ Rejected — no changes made.' })
  }

  return (
    <section className="chat-card" aria-label="Agent">
      <div className="panel-head">
        <Dex pose="wave" size={28} /><strong>Dex · Agent</strong>
        <span className="badge">{providerLabel}</span>
        <span className="badge ghost">plan → diff → approve</span>
      </div>

      <div className="chat-scroll" ref={scrollRef}>
        {!messages.some((m) => m.role === 'user') && (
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
        {thinking && <div className="msg agent thinking"><Dex pose="director" size={30} state="loading" /><span /><span /><span /> Dex is planning…</div>}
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
      <p className="chat-note">Runs on your machine via {providerLabel}. No key required, nothing uploaded.</p>
    </section>
  )
}
