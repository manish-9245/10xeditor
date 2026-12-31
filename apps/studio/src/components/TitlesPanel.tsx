import { useMemo, useState } from 'react'
import Dex from './Dex'
import {
  TITLE_TEMPLATES, getTitleTemplate, resolveTitleLayout, safeAreaForAspect,
  titleAnimationStateAt, titlesToAss, validateTitleCard,
  type TitleAnimationKind, type TitleCard, type TitleTemplateId,
} from '../../../../packages/captions/src/titles.ts'

const ASPECTS = [
  { id: '9:16', width: 1080, height: 1920 },
  { id: '16:9', width: 1920, height: 1080 },
  { id: '1:1', width: 1080, height: 1080 },
  { id: '4:5', width: 1080, height: 1350 },
] as const

const ANIMATIONS: TitleAnimationKind[] = [
  'none', 'fade', 'slide-up', 'slide-down', 'slide-left', 'slide-right', 'typewriter', 'pop',
]

let seq = 0
const newCard = (templateId: TitleTemplateId): TitleCard => ({
  id: `title_${++seq}`,
  templateId,
  text: templateId === 'lower-third' ? 'Your Name'
    : templateId === 'quote' ? 'Make it obvious, then make it beautiful'
    : templateId === 'credits' ? 'Directed by'
    : templateId === 'subtitle' ? 'A quiet subtitle line'
    : 'Big Title',
  subtext: templateId === 'lower-third' ? 'Role / handle'
    : templateId === 'credits' ? 'Your Name' : undefined,
  startMs: 0,
  durationMs: 3000,
})

export interface TitlesPanelProps {
  initialCards?: TitleCard[]
  /** Called with the full card list on every edit (parent persists/renders). */
  onChange?: (cards: TitleCard[]) => void
}

/**
 * Titles & lower-thirds editor: template picker, text/timing/animation
 * controls, safe-area preview per aspect with a scrubber driven by the
 * same titleAnimationStateAt() the ASS/drawtext builders use, and an
 * ASS export preview. Self-contained; parent mounts it and receives
 * cards via onChange.
 */
export default function TitlesPanel({ initialCards, onChange }: TitlesPanelProps) {
  const [cards, setCards] = useState<TitleCard[]>(
    () => initialCards?.length ? initialCards : [newCard('lower-third')],
  )
  const [selectedId, setSelectedId] = useState(cards[0]?.id)
  const [aspect, setAspect] = useState<(typeof ASPECTS)[number]>(ASPECTS[0])
  const [scrubMs, setScrubMs] = useState(600)
  const [showAss, setShowAss] = useState(false)

  const card = cards.find((c) => c.id === selectedId) ?? cards[0]
  const template = card ? getTitleTemplate(card.templateId) : undefined
  const issues = card ? validateTitleCard(card) : []
  const ass = useMemo(() => {
    try { return titlesToAss(cards, aspect.width, aspect.height) } catch { return '' }
  }, [cards, aspect])

  const update = (next: TitleCard[]) => { setCards(next); onChange?.(next) }
  const patch = (p: Partial<TitleCard>) => {
    if (!card) return
    update(cards.map((c) => c.id === card.id ? { ...c, ...p } : c))
  }
  const patchAnim = (p: Partial<NonNullable<TitleCard['animation']>>) => {
    if (!card || !template) return
    patch({ animation: { ...(card.animation ?? template.defaultAnimation), ...p } })
  }

  const layout = card ? resolveTitleLayout(card, aspect.width, aspect.height) : undefined
  const state = card ? titleAnimationStateAt(card, scrubMs) : undefined
  const safe = safeAreaForAspect(aspect.width, aspect.height)
  const previewW = aspect.width >= aspect.height ? 420 : 240
  const previewH = Math.round(previewW * aspect.height / aspect.width)
  const scale = previewW / aspect.width
  const anim = card?.animation ?? template?.defaultAnimation

  return (
    <section className="side-card studio-panel" aria-label="Titles and lower thirds">
      <div className="panel-head">
        <Dex pose="director" size={30} /><strong>Titles &amp; lower thirds</strong>
        <span className="badge ghost">templates · safe areas · ASS burn-in</span>
        <span className="spacer" />
        <button className="mini-btn" onClick={() => setShowAss(!showAss)}>
          {showAss ? 'Hide ASS' : 'ASS export'}
        </button>
      </div>

      <div className="music-controls" role="group" aria-label="Add title from template">
        {TITLE_TEMPLATES.map((t) => (
          <button key={t.id} className="mini-btn" title={t.description}
            onClick={() => {
              const c = newCard(t.id)
              update([...cards, c]); setSelectedId(c.id); setScrubMs(600)
            }}>+ {t.name}</button>
        ))}
        <label>Aspect
          <select aria-label="Preview aspect" value={aspect.id}
            onChange={(e) => setAspect(ASPECTS.find((a) => a.id === e.target.value) ?? ASPECTS[0])}>
            {ASPECTS.map((a) => <option key={a.id} value={a.id}>{a.id}</option>)}
          </select>
        </label>
      </div>

      {cards.length > 1 && (
        <div className="music-controls" role="group" aria-label="Title cards">
          {cards.map((c) => (
            <button key={c.id} className={`mini-btn${c.id === card?.id ? ' on' : ''}`}
              onClick={() => setSelectedId(c.id)}>
              {getTitleTemplate(c.templateId).name}: {c.text.slice(0, 18) || '…'}
            </button>
          ))}
        </div>
      )}

      {card && template && layout && state && (
        <>
          <div style={{
            position: 'relative', width: previewW, height: previewH, margin: '0 auto 12px',
            borderRadius: 12, overflow: 'hidden', flex: 'none',
            background: 'linear-gradient(160deg,#1e1b4b,#831843 70%,#78350f)',
          }} aria-label={`Title preview ${aspect.id}`}>
            <div style={{
              position: 'absolute',
              left: `${safe.left}%`, right: `${safe.right}%`,
              top: `${safe.top}%`, bottom: `${safe.bottom}%`,
              border: '1px dashed rgba(212,255,58,.65)', borderRadius: 6, pointerEvents: 'none',
            }} />
            {state.visible && (
              <div style={{
                position: 'absolute',
                left: layout.xPx * scale + state.offsetX * previewW,
                top: layout.yPx * scale + state.offsetY * previewH,
                transform: `translate(${layout.align === 'center' ? '-50%' : layout.align === 'right' ? '-100%' : '0'},`
                  + `${layout.alignment >= 7 ? '0' : layout.alignment >= 4 ? '-50%' : '-100%'}) scale(${state.scale})`,
                textAlign: layout.align, opacity: state.opacity,
                maxWidth: layout.maxWidthPx * scale, pointerEvents: 'none',
              }}>
                {layout.accentBar && (
                  <span style={{
                    position: 'absolute', left: -10, top: 2, bottom: 2, width: 4,
                    borderRadius: 2, background: card.accentColor ?? template.accentColor,
                  }} />
                )}
                <div style={{
                  fontSize: Math.max(9, layout.primarySizePx * scale),
                  fontWeight: template.primaryWeight, lineHeight: 1.12,
                  color: card.textColor ?? template.textColor,
                  textTransform: template.primaryUppercase ? 'uppercase' : 'none',
                  background: template.boxColor, padding: template.boxColor ? '2px 8px' : 0,
                  borderRadius: 6, textShadow: template.boxColor ? 'none' : '0 2px 10px rgba(0,0,0,.7)',
                  whiteSpace: 'pre-wrap',
                }}>
                  {card.templateId === 'quote' && !/^[“"]/.test(card.text) ? '“' : ''}
                  {[...card.text].slice(0, state.visibleChars).join('')}
                  {anim?.in === 'typewriter' && state.phase === 'in' ? '▌' : ''}
                  {card.templateId === 'quote' && state.phase !== 'in' ? '”' : ''}
                </div>
                {card.subtext && state.phase !== 'in' && (
                  <div style={{
                    fontSize: Math.max(8, layout.secondarySizePx * scale),
                    fontWeight: template.secondaryWeight, color: template.subtextColor,
                    textTransform: template.secondaryUppercase ? 'uppercase' : 'none',
                    letterSpacing: template.secondaryUppercase ? '.08em' : 0,
                    background: template.boxColor, padding: template.boxColor ? '1px 8px' : 0,
                    borderRadius: 6,
                  }}>{card.templateId === 'quote' ? `— ${card.subtext}` : card.subtext}</div>
                )}
              </div>
            )}
            <span className="muted" style={{ position: 'absolute', right: 8, top: 6 }}>
              safe area {aspect.id}
            </span>
          </div>

          <div className="music-controls">
            <label style={{ flex: '1 1 220px' }}>Text
              <input value={card.text} aria-label="Title text" style={{ flex: 1 }}
                onChange={(e) => patch({ text: e.target.value })} />
            </label>
            <label style={{ flex: '1 1 180px' }}>Subtext
              <input value={card.subtext ?? ''} aria-label="Title subtext" style={{ flex: 1 }}
                onChange={(e) => patch({ subtext: e.target.value || undefined })} />
            </label>
          </div>
          <div className="music-controls">
            <label>Start (s)
              <input type="number" min={0} step={0.1} aria-label="Start seconds"
                value={card.startMs / 1000}
                onChange={(e) => patch({ startMs: Math.max(0, Math.round(Number(e.target.value) * 1000)) })} />
            </label>
            <label>Duration (s)
              <input type="number" min={0.2} step={0.1} aria-label="Duration seconds"
                value={card.durationMs / 1000}
                onChange={(e) => patch({ durationMs: Math.max(200, Math.round(Number(e.target.value) * 1000)) })} />
            </label>
            <label>In
              <select aria-label="In animation" value={anim?.in}
                onChange={(e) => patchAnim({ in: e.target.value as TitleAnimationKind })}>
                {ANIMATIONS.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            </label>
            <label>Out
              <select aria-label="Out animation" value={anim?.out}
                onChange={(e) => patchAnim({ out: e.target.value as TitleAnimationKind })}>
                {ANIMATIONS.map((a) => <option key={a} value={a}>{a}</option>)}
              </select>
            </label>
            <label>Accent
              <input type="color" aria-label="Accent colour"
                value={card.accentColor ?? template.accentColor}
                onChange={(e) => patch({ accentColor: e.target.value })} />
            </label>
            <button className="mini-btn" disabled={cards.length <= 1}
              onClick={() => {
                const next = cards.filter((c) => c.id !== card.id)
                update(next); setSelectedId(next[0]?.id)
              }}>Delete card</button>
          </div>
          <div className="music-controls">
            <label style={{ flex: 1 }}>Preview scrub
              <input type="range" min={0} max={card.startMs + card.durationMs} step={16}
                aria-label="Preview time" value={scrubMs} style={{ flex: 1 }}
                onChange={(e) => setScrubMs(Number(e.target.value))} />
              <output>{(scrubMs / 1000).toFixed(2)}s · {state.phase}</output>
            </label>
          </div>
          {issues.length > 0 && <p className="muted">⚠ {issues.join('; ')}</p>}
        </>
      )}

      {showAss && (
        <textarea readOnly value={ass} aria-label="Generated ASS"
          style={{ width: '100%', minHeight: 180, fontFamily: 'monospace', fontSize: 11 }} />
      )}
    </section>
  )
}
