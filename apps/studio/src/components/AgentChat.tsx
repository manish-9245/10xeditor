import { useEffect, useRef, useState } from 'react'
import { SUGGESTIONS } from '../data'
import { useStudio } from '../store'
import { approveDirectorPlan, requestDirectorPlan, type RenderRequest } from '../api'
import type { AgentOp, StudioMode } from '../types'
import Dex, { DexLoop } from './Dex'

/** Agent panel with the core 10xeditor loop: prompt → plan → diff → approve.
 *  Planning goes to the daemon Director, which actually invokes the chosen
 *  provider (coding tool / local model / API key) or its builtin brain.
 *  The local demo planner below is only the labelled offline fallback. */

/** Demo planner (offline fallback only): turns a prompt into executable ops. Approving applies
 *  them to the real store (timeline clips, grade, aspect, music).
 *  Ops are gated on prompt intent — the current mode only routes an op to
 *  that studio's tracks/state, it never adds unrelated edits (an
 *  aspect-only prompt must not ripple-trim, a photo prompt must patch
 *  photo state, a trailer prompt must stay trailer). */
export interface PlannerContext { genre: string; musicKey: string; bpm: number }
export function planOps(text: string, mode: StudioMode, ctx: PlannerContext = { genre: 'Lo-fi', musicKey: 'A minor', bpm: 92 }): AgentOp[] {
  const t = text.toLowerCase()
  const ops: AgentOp[] = []
  const wantsTrim = /silence|filler|tighten|viral|punch|jump.?cut|remove.*(pause|gap)/.test(t)
    || (mode === 'video' && /\bcut\b/.test(t))
  if (wantsTrim && mode === 'video')
    ops.push({ kind: 'trim-silence', label: 'Trim silences & fillers (ripple)' })
  if (/9:16|shorts|reframe|vertical/.test(t)) ops.push({ kind: 'aspect', label: 'Reframe preview to 9:16', aspect: '9:16' })
  else if (/1:1|square/.test(t)) ops.push({ kind: 'aspect', label: 'Reframe preview to 1:1', aspect: '1:1' })
  else if (/4:5|portrait crop/.test(t)) ops.push({ kind: 'aspect', label: 'Reframe preview to 4:5', aspect: '4:5' })
  else if (/16:9|landscape|widescreen/.test(t)) ops.push({ kind: 'aspect', label: 'Reframe preview to 16:9', aspect: '16:9' })

  if (mode === 'video' && /caption|subtitle|viral/.test(t))
    ops.push({ kind: 'captions', label: 'Kinetic captions on, safe-area checked', captionStyle: 'kinetic' },
             { kind: 'add-clip', label: 'Add caption clip at playhead', trackId: 'cc', clipLabel: '“' + text.slice(0, 34) + '…”', hue: 45 })

  const wantsGrade = /teal|grade|colour|color|warm|golden|film|grain|halation|brighten|shadow|skin|match.*reference|carousel|cover|polish/.test(t)
  if (wantsGrade && mode === 'photo') {
    // Photo preview/export read photo/photoPreset — a generic grade op
    // would be a visible no-op here.
    const golden = /golden|warm/.test(t)
    ops.push({ kind: 'photo-grade',
      label: golden ? 'Photo grade: Golden Hour preset, warm + lifted' : 'Photo grade: lifted shadows, skin-true saturation',
      photoPreset: golden ? 'golden' : 'kodak',
      photo: { exposure: golden ? 16 : 12, contrast: 8, saturation: golden ? 26 : 14 } })
  } else if (wantsGrade && (mode === 'colour' || mode === 'video')) {
    ops.push({ kind: 'grade', label: 'Grade: teal shadows, warm skin, +saturation',
      grade: { saturation: 34, contrast: 20, temperature: 16, lut: /golden|warm/.test(t) ? 'golden' : 'teal-ember',
               lift: { x: -0.32, y: 0.18 }, gain: { x: 0.3, y: 0.1 } } })
  }

  const wantsMusic = /lo-?fi|music|remix|trailer|beat|vocal|score|house|ambient|loop|progression|chop/.test(t)
  if (wantsMusic && (mode === 'music' || mode === 'video')) {
    // Preserve requested genre/key/tempo; unspecified parts keep the
    // studio's current settings instead of resetting to lo-fi A minor 92.
    const genre = /trailer/.test(t) ? 'Trailer' : /house/.test(t) ? 'House'
      : /ambient/.test(t) ? 'Ambient' : /lo-?fi/.test(t) ? 'Lo-fi' : ctx.genre
    const musicKey = /a minor/.test(t) ? 'A minor' : /c major/.test(t) ? 'C major'
      : /f major/.test(t) ? 'F major' : /g major/.test(t) ? 'G major'
      : /d minor/.test(t) ? 'D minor' : ctx.musicKey
    const bpmMatch = t.match(/(\d{2,3})\s*bpm/)
    const bpm = bpmMatch ? Number(bpmMatch[1])
      : genre !== ctx.genre ? ({ Trailer: 76, House: 124, Ambient: 72, 'Lo-fi': 92 } as Record<string, number>)[genre]
      : ctx.bpm
    const vocal = /vocal|chop/.test(t)
    ops.push({ kind: 'music', genre, musicKey, bpm,
               label: vocal ? `Chop vocal on the beat (${genre}, ${musicKey}, ${bpm} BPM)`
                            : `Generate ${genre} progression (${musicKey}, ${bpm} BPM)` },
             { kind: 'add-clip', label: 'Add music clip at playhead',
               // Route to a track visible in the current studio.
               trackId: mode === 'music' ? (vocal ? 'vox' : 'lead') : 'a1',
               clipLabel: `${genre} · ${musicKey} · ${bpm} BPM`, hue: 330 })
  }

  if (/title|hook|carousel|cover|lower third/.test(t)) {
    const trackId = mode === 'photo' ? 'ov' : mode === 'video' ? 'v2' : null
    if (trackId)
      ops.push({ kind: 'add-clip', label: mode === 'photo' ? 'Add cover caption card' : 'Add title clip at playhead',
                 trackId, clipLabel: (mode === 'photo' ? 'COVER — ' : 'HOOK — ') + text.slice(0, 30), hue: 265 })
  }
  if (ops.length) return ops
  // No recognised intent: one honest, mode-appropriate polish op.
  if (mode === 'photo')
    return [{ kind: 'photo-grade', label: 'Polish photo (+exposure/saturation)', photo: { exposure: 10, contrast: 10, saturation: 18 } }]
  if (mode === 'music')
    return [{ kind: 'music', genre: ctx.genre, musicKey: ctx.musicKey, bpm: ctx.bpm,
              label: `Generate ${ctx.genre} progression (${ctx.musicKey}, ${ctx.bpm} BPM)` }]
  return [{ kind: 'grade', label: 'Polish grade (+saturation/contrast)', grade: { saturation: 30, contrast: 18 } }]
}

/** Daemon plans awaiting approval, by chat message id. */
const daemonPlans = new Map<number, { projectId: string }>()

export default function AgentChat() {
  const { messages, pushMessage, resolveMessage, mode, provider, providers, showToast, applyOps, genre, musicKey, bpm } = useStudio()
  const [draft, setDraft] = useState('')
  const [thinking, setThinking] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const providerLabel = providers.find((p) => p.id === provider)?.label ?? provider

  useEffect(() => { scrollRef.current?.scrollTo({ top: 1e9, behavior: 'smooth' }) }, [messages, thinking])

  const renderPayload = (): RenderRequest => {
    const s = useStudio.getState()
    return {
      label: 'studio-project', format: 'MP4', aspect: s.aspect,
      captionsOn: s.captionsOn, captionStyle: s.captionStyle,
      tracks: s.tracks.video.map((tr) => ({
        id: tr.id, label: tr.label,
        clips: tr.clips.map((c) => ({ id: c.id, label: c.label, start: c.start, duration: c.duration, kind: c.kind })),
      })),
      captionCues: s.captions,
      grade: { saturation: s.grade.saturation, contrast: s.grade.contrast,
               temperature: s.grade.temperature, tint: s.grade.tint, lut: s.grade.lut },
    }
  }

  const send = async (raw: string) => {
    const text = raw.trim(); if (!text || thinking) return
    setDraft('')
    pushMessage({ role: 'user', text })
    setThinking(true)
    try {
      const result = await requestDirectorPlan(text, provider, renderPayload())
      if (result.via === 'daemon' && result.projectId) {
        useStudio.getState().set({ daemonOnline: true, daemonProjectId: result.projectId })
        if (result.valid && result.steps?.length) {
          const id = pushMessage({
            role: 'agent',
            text: `Here's my plan for \u201c${text}\u201d — nothing changes until you approve. (Planned by ${result.brainLabel ?? 'daemon Director'}${result.providerError ? `; ${result.providerError}` : ''}.)`,
            plan: result.steps.map((step) => step.deferred ? `${step.title} (deferred)` : step.title),
            diff: result.diff ?? [],
            state: 'planned',
          })
          daemonPlans.set(id, { projectId: result.projectId })
          return
        }
        pushMessage({
          role: 'agent',
          text: `The daemon Director could not make a valid plan for \u201c${text}\u201d${result.issues?.length ? `: ${result.issues.join('; ')}` : ''}. Nothing was changed — try rephrasing, or check the timeline has real clips.`,
        })
        return
      }
      // Daemon unreachable: labelled demo planner, never passed off as real.
      const ops = planOps(text, mode, { genre, musicKey, bpm })
      pushMessage({
        role: 'agent',
        text: `Here's my plan for \u201c${text}\u201d — nothing changes until you approve. (Demo planner — daemon offline, ${providerLabel} not called.)`,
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
    } finally {
      setThinking(false)
    }
  }

  const decide = async (id: number, ok: boolean) => {
    const msg = messages.find((m) => m.id === id)
    const daemonPlan = daemonPlans.get(id)
    if (ok && daemonPlan) {
      const result = await approveDirectorPlan(daemonPlan.projectId)
      daemonPlans.delete(id)
      if (result.ok && result.project) {
        resolveMessage(id, 'approved')
        useStudio.getState().applyDaemonProject(result.project)
        showToast('Approved · daemon applied the plan, timeline updated')
        pushMessage({ role: 'system', text: '✓ Approved — ops applied on the daemon project and mirrored to this timeline. Original media untouched.' })
      } else {
        showToast(result.detail)
        pushMessage({ role: 'system', text: `✕ ${result.detail} — plan not applied.` })
      }
      return
    }
    daemonPlans.delete(id)
    resolveMessage(id, ok ? 'approved' : 'rejected')
    if (ok && msg?.ops) { applyOps(msg.ops); showToast(`Approved · ${msg.ops.length} ops applied to timeline`) }
    else if (ok) showToast('Approved')
    else showToast('Rejected · timeline unchanged')
    pushMessage({ role: 'system', text: ok ? '✓ Approved — ops applied to the timeline, grade and preview. Rejecting a future plan leaves everything untouched.' : '✕ Rejected — plan discarded, no changes made.' })
  }

  return (
    <section className="chat-card" aria-label="Agent">
      <div className="panel-head">
        <Dex pose="wave" size={30} interactive /><strong>Dex · Agent</strong>
        <span className="badge">{providerLabel}</span>
        <span className="badge ghost">plan → diff → approve</span>
      </div>

      <div className="chat-scroll" ref={scrollRef} role="log" aria-live="polite" aria-label="Agent conversation">
        {messages.length === 0 && (
          <div className="chat-empty">
            <DexLoop size={132} />
            <span><strong>Hi, I'm Dex!</strong><br />Tell me the edit you want — I'll draft a plan and diff for your approval. Nothing leaves this machine.</span>
          </div>
        )}
        {messages.map((m) => (
          <article key={m.id} className={`msg ${m.role}`}>
            {m.role !== 'system' && (
              <header className="msg-head">
                {m.role === 'agent' && <Dex pose="icon" size={20} />}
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
                <button className="approve" onClick={() => void decide(m.id, true)}>✓ Approve & apply</button>
                <button className="reject" onClick={() => void decide(m.id, false)}>Reject</button>
              </div>
            )}
            {m.state && m.state !== 'planned' && <span className={`state-pill ${m.state}`}>{m.state}</span>}
          </article>
        ))}
        {thinking && <div className="msg agent thinking"><Dex pose="thinking" size={30} state="loading" /><span className="thinking-dot" /><span className="thinking-dot" /><span className="thinking-dot" /> Dex is planning…</div>}
      </div>

      <div className="suggestions">
        {SUGGESTIONS[mode].map((s) => <button key={s} onClick={() => void send(s)}>{s}</button>)}
      </div>

      <form className="chat-input" onSubmit={(e) => { e.preventDefault(); void send(draft) }}>
        <input
          value={draft} onChange={(e) => setDraft(e.target.value)}
          placeholder={`Ask the agent to edit this ${mode}…`} aria-label="Prompt the agent"
        />
        <button type="submit" disabled={!draft.trim() || thinking}>Send</button>
      </form>
      <p className="chat-note">Plans run on the local daemon Director — {providerLabel} is actually invoked when selected. Daemon offline = labelled demo planner. Nothing is uploaded; no key required.</p>
    </section>
  )
}
